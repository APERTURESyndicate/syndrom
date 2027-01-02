// The side of a client in TLS 1.3, only for tests on this computer: it can send what a good library never would. It knows
// one cipher (TLS_AES_128_GCM_SHA256) and checks nothing about the other side.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import type { Socket } from "node:net";

const sha = (data: Buffer): Buffer => createHash("sha256").update(data).digest();
const hmac = (key: Buffer, data: Buffer): Buffer => createHmac("sha256", key).update(data).digest();
const u8 = (n: number): Buffer => Buffer.from([n]);
const u16 = (n: number): Buffer => Buffer.from([n >> 8, n & 255]);
const vec8 = (data: Buffer): Buffer => Buffer.concat([u8(data.length), data]);
const vec16 = (data: Buffer): Buffer => Buffer.concat([u16(data.length), data]);
const message = (type: number, body: Buffer): Buffer => Buffer.concat([u8(type), u8(body.length >> 16), u16(body.length & 0xffff), body]);
const extension = (type: number, body: Buffer): Buffer => Buffer.concat([u16(type), vec16(body)]);
const none = Buffer.alloc(0);
const zeros = Buffer.alloc(32);

// No key or secret here is longer than one hash.
function label(secret: Buffer, name: string, context: Buffer, length: number): Buffer {
  const info = Buffer.concat([u16(length), vec8(Buffer.from(`tls13 ${name}`)), vec8(context)]);
  return hmac(secret, Buffer.concat([info, u8(1)])).subarray(0, length);
}

const derive = (secret: Buffer, name: string, said: Buffer): Buffer => label(secret, name, sha(said), 32);

class Keys {
  private readonly key: Buffer;
  private readonly iv: Buffer;
  private number = 0n;

  constructor(readonly secret: Buffer) {
    this.key = label(secret, "key", none, 16);
    this.iv = label(secret, "iv", none, 12);
  }

  private nonce(): Buffer {
    const out = Buffer.from(this.iv);
    out.writeBigUInt64BE(out.readBigUInt64BE(4) ^ this.number++, 4);
    return out;
  }

  close(head: Buffer, inner: Buffer): Buffer {
    const cipher = createCipheriv("aes-128-gcm", this.key, this.nonce());
    cipher.setAAD(head);
    return Buffer.concat([head, cipher.update(inner), cipher.final(), cipher.getAuthTag()]);
  }

  open(head: Buffer, body: Buffer): Buffer {
    const cipher = createDecipheriv("aes-128-gcm", this.key, this.nonce());
    cipher.setAAD(head);
    cipher.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([cipher.update(body.subarray(0, body.length - 16)), cipher.final()]);
  }

  next(): Keys {
    return new Keys(label(this.secret, "traffic upd", none, 32));
  }
}

const pointP256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

function agree(mine: KeyObject, theirs: Buffer): Buffer {
  const publicKey = createPublicKey({ key: Buffer.concat([pointP256, theirs]), format: "der", type: "spki" });
  return diffieHellman({ privateKey: mine, publicKey });
}

export class Tls13 {
  private raw: Buffer = none;
  private hand: Buffer = none;
  private said: Buffer = none;
  private readKeys: Keys | undefined;
  private writeKeys: Keys | undefined;
  private wake = (): void => {};
  isOver = false;

  constructor(readonly socket: Socket) {
    const end = (): void => {
      this.isOver = true;
      this.wake();
    };
    socket.on("data", (data: Buffer) => {
      this.raw = Buffer.concat([this.raw, data]);
      this.wake();
    });
    socket.on("end", end).on("close", end).on("error", end);
  }

  private async take(size: number): Promise<Buffer> {
    while (this.raw.length < size) {
      if (this.isOver) throw new Error("the connection was cut during the handshake");
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    const taken = this.raw.subarray(0, size);
    this.raw = this.raw.subarray(size);
    return taken;
  }

  // The next message of the handshake.
  private async hear(): Promise<Buffer> {
    while (this.hand.length < 4 || this.hand.length < 4 + this.hand.readUIntBE(1, 3)) {
      const head = await this.take(5);
      const body = await this.take(head.readUInt16BE(3));
      if (head[0] === 20) continue;
      if (head[0] === 23 && this.readKeys) {
        const plain = this.readKeys.open(head, body);
        this.hand = Buffer.concat([this.hand, plain.subarray(0, plain.length - 1)]);
      } else this.hand = Buffer.concat([this.hand, body]);
    }
    const size = 4 + this.hand.readUIntBE(1, 3);
    const one = this.hand.subarray(0, size);
    this.hand = this.hand.subarray(size);
    this.said = Buffer.concat([this.said, one]);
    return one;
  }

  // 22 is the handshake, 23 what the program says.
  private seal(type: number, data: Buffer): Buffer {
    if (!this.writeKeys) return Buffer.concat([u8(type), u16(0x0301), vec16(data)]);
    const inner = Buffer.concat([data, u8(type)]);
    return this.writeKeys.close(Buffer.concat([u8(23), u16(0x0303), u16(inner.length + 16)]), inner);
  }

  private pair(master: Buffer, client: string, server: string): [Keys, Keys] {
    return [new Keys(derive(master, client, this.said)), new Keys(derive(master, server, this.said))];
  }

  async agree(name: string): Promise<this> {
    const mine = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const point = mine.publicKey.export({ type: "spki", format: "der" }).subarray(-65);
    const extensions = Buffer.concat([
      extension(0, vec16(Buffer.concat([u8(0), vec16(Buffer.from(name))]))),
      extension(10, vec16(u16(0x17))),
      extension(13, vec16(Buffer.concat([0x0403, 0x0804, 0x0805, 0x0503, 0x0401].map(u16)))),
      extension(43, vec8(u16(0x0304))),
      extension(45, vec8(u8(1))),
      extension(51, vec16(Buffer.concat([u16(0x17), vec16(point)]))),
    ]);
    const hello = message(1, Buffer.concat([u16(0x0303), randomBytes(32), vec8(randomBytes(32)), vec16(u16(0x1301)), vec8(u8(0)), vec16(extensions)]));
    this.said = hello;
    this.socket.write(this.seal(22, hello));
    const answer = await this.hear();
    let at = 38 + 1 + (answer[38] ?? 0) + 5;
    let theirs: Buffer | undefined;
    while (at < answer.length) {
      const size = answer.readUInt16BE(at + 2);
      if (answer.readUInt16BE(at) === 51) theirs = answer.subarray(at + 8, at + 4 + size);
      at += 4 + size;
    }
    if (theirs?.length !== 65) throw new Error("the server has not sent its key");
    const first = hmac(derive(hmac(zeros, zeros), "derived", none), agree(mine.privateKey, theirs));
    const [writing, reading] = this.pair(first, "c hs traffic", "s hs traffic");
    this.readKeys = reading;
    while ((await this.hear())[0] !== 20);
    const [client, server] = this.pair(hmac(derive(first, "derived", none), zeros), "c ap traffic", "s ap traffic");
    this.writeKeys = writing;
    this.socket.write(this.seal(22, message(20, hmac(label(writing.secret, "finished", none, 32), sha(this.said)))));
    [this.writeKeys, this.readKeys] = [client, server];
    return this;
  }

  // A message without anything in it.
  nothing(): Buffer {
    return this.seal(23, none);
  }

  say(text: string): Buffer {
    return this.seal(23, Buffer.from(text));
  }

  // The news that this side has got new keys; the other side may be asked to change its own.
  update(isAsking = false): Buffer {
    const news = this.seal(22, message(24, u8(isAsking ? 1 : 0)));
    this.writeKeys = this.writeKeys?.next();
    return news;
  }

  // Everything that the other side says until it says goodbye, and how many times it has changed its keys.
  async hearAll(): Promise<{ data: Buffer; updates: number }> {
    const parts: Buffer[] = [];
    let updates = 0;
    for (;;) {
      const head = await this.take(5);
      const body = await this.take(head.readUInt16BE(3));
      const plain = this.readKeys?.open(head, body) ?? none;
      const [type, inner] = [plain[plain.length - 1], plain.subarray(0, plain.length - 1)];
      if (type === 21) return { data: Buffer.concat(parts), updates };
      if (type === 23) parts.push(inner);
      if (type === 22 && inner[0] === 24) {
        this.readKeys = this.readKeys?.next();
        updates++;
      }
    }
  }
}
