// Written by synd: loads the program beside this file and carries values between it and JavaScript.
const program = /* program */ null;

const encoder = new TextEncoder();
const isWhole = { i8: [-128, 127], i16: [-32768, 32767], i32: [-2147483648, 2147483647], u8: [0, 255], u16: [0, 65535], u32: [0, 4294967295] };
const isWide = { i64: [-(2n ** 63n), 2n ** 63n - 1n], u64: [0n, 2n ** 64n - 1n] };
const arrays = { i8: Int8Array, i16: Int16Array, i32: Int32Array, u8: Uint8Array, u16: Uint16Array, u32: Uint32Array, f32: Float32Array, f64: Float64Array };

// The program has ended by itself: `exit`, `abort` or a trap. Its functions cannot be called any more.
export class ProgramExit extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ProgramExit";
    this.code = code;
  }
}

/**
 * options.wasm     the program as bytes, a Response or a WebAssembly.Module, if it does not lie beside this file
 * options.args     what `args` gives in the program
 * options.env      what `env` gives, an object
 * options.stdout   gets the text that the program prints; so does options.stderr
 * options.stdin    text or a function (size) => Uint8Array
 * options.files    what the program sees as files, an object with texts or bytes; what it writes gets there as bytes
 * options.imports  functions for `extern "c" "name"`: { name: { function } }
 * options.bigint   true: numbers of 64 bits come as bigint, not as number
 * options.place    the element that the window of the program appears in; without it, it takes the whole page
 */
export async function load(options = {}) {
  if (program.isPage && WebAssembly.Suspending === undefined) throw new Error("this browser is too old for the program: it needs Chrome or Edge 137, Firefox 153, Safari 27, or a newer one");
  const host = new Host(options);
  const { module, instance } = await start(options.wasm, { ...options.imports, syndrom: host.imports(), ...(host.page && { syndrom_page: host.page.imports() }) });
  host.attach(instance.exports);
  void module;
  return host.functions();
}

export default load;

async function start(given, imports) {
  let source = given;
  if (source === undefined) {
    const url = new URL(`./${program.file}`, import.meta.url);
    if (url.protocol === "file:" && globalThis.process?.versions?.node) source = (await import("node:fs")).readFileSync(url);
    else source = fetch(url);
  }
  source = await source;
  if (source instanceof WebAssembly.Module) return { module: source, instance: await WebAssembly.instantiate(source, imports) };
  if (typeof Response !== "undefined" && source instanceof Response) {
    if (!source.ok) throw new Error(`${source.url}: ${source.status}`);
    source = await source.arrayBuffer();
  }
  return WebAssembly.instantiate(source, imports);
}

// The files of a program by the numbers under which it has opened them.
class Files {
  constructor(files) {
    this.files = files;
    this.known = new Map();
    this.open = new Map();
    this.last = 0;
    // Why the last call has failed.
    this.why = "";
  }

  // How: 0 - to read, 1 - a new empty file, 2 - every write goes to the end.
  start(path, how) {
    if (this.files === undefined) this.why = "there are no files in WebAssembly but those that the page gives: `load({ files })`";
    const name = plainPath(path);
    if (this.files === undefined || !this.find(name, how)) return 0;
    this.open.set(++this.last, { name, at: 0, how });
    return this.last;
  }

  find(name, how) {
    const given = Object.hasOwn(this.files, name) ? this.files[name] : undefined;
    this.why = name === "" ? "this is a folder" : "there is no such file";
    if (name === "" || (how === 0 && given === undefined)) return false;
    // The page may have put something else there since.
    if (how === 1 || given !== this.known.get(name)?.given) {
      const bytes = how === 1 || given === undefined ? new Uint8Array() : typeof given === "string" ? encoder.encode(given) : new Uint8Array(given);
      this.known.set(name, { bytes, size: bytes.length, given });
      if (how !== 0) this.show(name);
    }
    return true;
  }

  // The page sees the file as it is now.
  show(name) {
    const one = this.known.get(name);
    one.given = this.files[name] = one.bytes.subarray(0, one.size);
  }

  read(file, to) {
    const one = this.open.get(file);
    const { bytes, size } = this.known.get(one.name);
    const part = bytes.subarray(one.at, Math.min(one.at + to.length, size));
    to.set(part);
    one.at += part.length;
    return part.length;
  }

  write(file, from) {
    const one = this.open.get(file);
    const kept = this.known.get(one.name);
    const at = one.how === 2 ? kept.size : one.at;
    one.at = at + from.length;
    if (one.at > kept.bytes.length) {
      const wider = new Uint8Array(Math.max(one.at, kept.bytes.length * 2));
      wider.set(kept.bytes.subarray(0, kept.size));
      kept.bytes = wider;
    }
    kept.bytes.set(from, at);
    kept.size = Math.max(kept.size, one.at);
    this.show(one.name);
    return from.length;
  }

  // From: 0 - the beginning, 1 - the place now, 2 - the end.
  seek(file, distance, from) {
    const one = this.open.get(file);
    const place = distance + (from === 0 ? 0 : from === 1 ? one.at : this.size(file));
    this.why = "a place before the beginning of the file";
    if (place < 0) return -1;
    one.at = place;
    return place;
  }

  size(file) {
    return this.known.get(this.open.get(file).name).size;
  }

  close(file) {
    this.open.delete(file);
    return 0;
  }
}

function plainPath(path) {
  const parts = [];
  for (const part of path.split(/[\\/]/)) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

class Host {
  constructor(options) {
    this.options = options;
    this.isOver = false;
    this.last = 0;
    this.kept = new Uint8Array();
    this.stdin = typeof options.stdin === "string" ? encoder.encode(options.stdin) : options.stdin;
    this.trap = "";
    this.streams = [new Stream(options.stdout, "stdout"), new Stream(options.stderr, "stderr")];
    this.files = new Files(options.files ?? (program.isPage ? {} : undefined));
    if (program.isPage) this.page = new Page(this, options);
  }

  attach(exports) {
    this.exports = exports;
    exports.$begin();
  }

  bytes(at, size) {
    return new Uint8Array(this.exports.memory.buffer, at >>> 0, size >>> 0);
  }

  text(at, size) {
    return new TextDecoder().decode(this.bytes(at, size));
  }

  imports() {
    return {
      write: (which, at, size) => {
        const bytes = this.bytes(at, size).slice();
        if (which === 2) this.trap = (this.trap + new TextDecoder().decode(bytes)).slice(-4096);
        this.streams[which - 1].write(bytes);
        return size;
      },
      leave: (code) => {
        this.isOver = true;
        const trap = code === 101 ? this.trap.slice(this.trap.lastIndexOf("trap: ")).trimEnd() : "";
        throw new ProgramExit(trap || `exit ${code}`, code);
      },
      refuse: (at, size) => void (this.refused ??= this.text(at, size)),
      entropy: (at, size) => void crypto.getRandomValues(this.bytes(at, size)),
      // Some browsers let the clock go only once in a millisecond, and nobody should get a frame that took no time. The
      // program counts whole nanoseconds, and of one alone the rounding sometimes leaves none.
      now: () => (this.last = Math.max(performance.now(), this.last + 0.000002)),
      clock: () => performance.timeOrigin + performance.now(),
      // A program with a window lets the page live while it sleeps.
      sleep: program.isPage ? new WebAssembly.Suspending((ms) => this.page.sleep(ms)) : sleep,
      read: (at, size) => this.read(at, size),
      ask: (what, at, size) => this.ask(what, this.text(at, size)),
      answer: (at) => void this.bytes(at, this.kept.length).set(this.kept),
      offset: (seconds) => {
        const minutes = new Date(seconds * 1000).getTimezoneOffset();
        return Number.isNaN(minutes) ? 0 : -minutes * 60;
      },
      file_open: (at, size, how) => this.files.start(this.text(at, size), how),
      file_read: (file, at, size) => this.files.read(file, this.bytes(at, size)),
      file_write: (file, at, size) => this.files.write(file, this.bytes(at, size)),
      file_seek: (file, distance, from) => BigInt(this.files.seek(file, Number(distance), from)),
      file_size: (file) => BigInt(this.files.size(file)),
      file_flush: () => 0,
      file_close: (file) => this.files.close(file),
      rest: (a, b) => a % b,
      fma: (a, b, c) => joined(a, b, c, 53, -1074),
      fmaf: (a, b, c) => joined(a, b, c, 24, -149),
    };
  }

  read(at, size) {
    let { stdin } = this;
    if (typeof stdin === "function") {
      const got = stdin(size);
      this.bytes(at, got.length).set(got);
      return got.length;
    }
    if (stdin === undefined) {
      const fs = globalThis.process?.getBuiltinModule?.("node:fs");
      if (fs) return readInput(fs, this.bytes(at, size));
      const line = globalThis.prompt?.("");
      stdin = line === undefined || line === null ? new Uint8Array() : encoder.encode(`${line}\n`);
      if (stdin.length > size) this.stdin = stdin;
    }
    const part = stdin.subarray(0, size);
    this.bytes(at, part.length).set(part);
    if (this.stdin !== undefined) this.stdin = stdin.subarray(part.length);
    return part.length;
  }

  ask(what, name) {
    const { args = [], env = globalThis.process?.env ?? {} } = this.options;
    const locale = () => globalThis.navigator?.language ?? Intl.DateTimeFormat().resolvedOptions().locale;
    const answers = [() => args.map((arg) => `${arg}\0`).join(""), () => (Object.hasOwn(env, name) ? env[name] : undefined), locale, () => this.files.why, () => this.page?.why, () => this.page?.clip];
    const answer = answers[what]?.();
    if (answer === undefined) return -1;
    this.kept = encoder.encode(answer);
    return this.kept.length;
  }

  // Runs what may end the program and gives its end one form.
  run(call) {
    const result = this.guard(call);
    const { refused } = this;
    this.refused = undefined;
    if (refused !== undefined) throw new TypeError(refused);
    return result;
  }

  guard(call) {
    const top = this.stackTop();
    try {
      return call();
    } catch (error) {
      throw this.endOf(error, top);
    } finally {
      for (const stream of this.streams) stream.flush();
    }
  }

  // A program with a window runs until it is closed, and the page lives on: the program sleeps between its pictures.
  async play() {
    const top = this.stackTop();
    const broken = new Promise((_, reject) => void (this.break = reject));
    try {
      return await Promise.race([WebAssembly.promising(this.exports.$main)(), broken]);
    } catch (error) {
      throw this.endOf(error, top);
    } finally {
      this.page.end();
      for (const stream of this.streams) stream.flush();
    }
  }

  // The page asks for the next part of the sound while the program sleeps.
  sound(frames) {
    try {
      return this.exports.$sound(frames);
    } catch (error) {
      this.break(error);
      return 0;
    }
  }

  stackTop() {
    if (this.isOver) throw new ProgramExit("the program has already ended", 101);
    return this.exports.__stack_pointer.value;
  }

  endOf(error, top) {
    // What flies through the functions of the program leaves their places on its stack taken.
    this.exports.__stack_pointer.value = top;
    const isTrap = error instanceof WebAssembly.RuntimeError;
    // An error of any kind may come from a function of the page, so the kind alone says nothing.
    const isStack = isTrap ? error.message.includes("bounds") : /call stack|too much recursion/.test(error?.message);
    if (!isStack && !isTrap) return error;
    this.isOver = true;
    const message = `trap: ${isStack ? "stack overflow" : error.message}`;
    this.streams[1].write(encoder.encode(`${message}\n`));
    return new ProgramExit(message, 101);
  }

  functions() {
    const made = Object.fromEntries(program.functions.map((one) => [one.name, this.wrap(one)]));
    if (program.hasMain) made.main = program.isPage ? () => this.play() : () => this.run(() => this.exports.$main());
    return made;
  }

  wrap({ name, params, ret, isSafe }) {
    const wrapped = (...given) => {
      if (given.length !== params.length) throw new TypeError(`${name}: ${params.length} arguments are needed, got ${given.length}`);
      // First all that may be refused, and only then what takes memory.
      const ready = params.map((param, at) => prepare(param, given[at], `${name}: ${param.name}`));
      const isBytes = isSafe || isBlock(ret);
      const result = this.run(() => {
        const args = ready.flatMap((value) => (value instanceof Uint8Array ? this.give(value) : [value]));
        const made = this.exports[name](...args);
        return isBytes && this.refused === undefined ? this.take(made) : made;
      });
      return isBytes ? this.unpack(ret, result, name) : this.number(ret, result, name);
    };
    return Object.defineProperty(wrapped, "name", { value: name });
  }

  give(bytes) {
    const at = this.exports.$take(bytes.length);
    this.bytes(at, bytes.length).set(bytes);
    return [at, bytes.length];
  }

  // Copies a result out of the memory of the program and gives the block back.
  take(at) {
    const [size, isWrong] = new BigInt64Array(this.exports.memory.buffer.slice(at >>> 0, (at >>> 0) + 16));
    const bytes = this.bytes((at >>> 0) + 16, Number(size)).slice();
    this.exports.$free(at);
    return { bytes, isWrong: isWrong !== 0n };
  }

  unpack(kind, { bytes, isWrong }, name) {
    if (isWrong) throw new Error(new TextDecoder().decode(bytes));
    if (kind === "unit") return undefined;
    if (kind === "str") return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    if (kind === "buf") return bytes;
    if (kind === "json") return parsed(new TextDecoder().decode(bytes), name);
    const item = kind.replace("list:", "");
    const items = isWide[item] ? [...new (item === "i64" ? BigInt64Array : BigUint64Array)(bytes.buffer)] : item === "bool" ? [...bytes] : new arrays[item](bytes.buffer);
    if (kind === item) return this.number(kind, items[0], name);
    return isWide[item] ? items.map((value) => this.number(item, value, name)) : items;
  }

  number(kind, value, name) {
    if (kind === "unit") return undefined;
    if (kind === "bool") return (value & 1) === 1;
    if (kind === "u8") return value & 255;
    if (kind === "u16") return value & 65535;
    if (kind === "u32") return value >>> 0;
    if (kind === "i8") return (value << 24) >> 24;
    if (kind === "i16") return (value << 16) >> 16;
    if (!isWide[kind]) return value;
    const whole = kind === "u64" ? BigInt.asUintN(64, value) : value;
    if (this.options.bigint) return whole;
    const short = Number(whole);
    if (!Number.isSafeInteger(short)) throw new RangeError(`${name}: ${whole} is not exact as a number; load({ bigint: true }) gives it whole`);
    return short;
  }
}

// JavaScript would quietly give another number for a whole one that it cannot hold.
function parsed(text, name) {
  if (!/\d{16}/.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_, value, context) => {
    const source = context?.source ?? "";
    if (typeof value === "number" && /^-?\d+$/.test(source) && BigInt(source) !== BigInt(value)) {
      throw new RangeError(`${name}: ${source} is not exact as a number; let the field be a str`);
    }
    return value;
  });
}

const isBlock = (kind) => ["str", "buf", "json"].includes(kind) || kind.startsWith("list:");

// A number as the program takes it, or bytes.
function prepare({ kind, min, max }, value, place) {
  if (kind === "str") {
    if (typeof value !== "string") throw new TypeError(`${place}: a string is needed`);
    return encoder.encode(value);
  }
  if (kind === "json") return encoder.encode(JSON.stringify(value) ?? "null");
  if (kind === "bool") {
    if (typeof value !== "boolean") throw new TypeError(`${place}: true or false is needed`);
    return Number(value);
  }
  if (kind === "buf") {
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (!ArrayBuffer.isView(value)) throw new TypeError(`${place}: bytes are needed`);
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (kind.startsWith("list:")) {
    const item = kind.slice(5);
    if (value === null || value === undefined || typeof value[Symbol.iterator] !== "function") throw new TypeError(`${place}: a list is needed`);
    const items = Array.from(value, (one) => prepare({ kind: item }, one, place));
    const made = isWide[item] ? new (item === "i64" ? BigInt64Array : BigUint64Array)(items) : new arrays[item](items);
    return new Uint8Array(made.buffer);
  }
  if (typeof value !== "number" && typeof value !== "bigint") throw new TypeError(`${place}: a number is needed`);
  const [least, greatest] = isWhole[kind] ?? isWide[kind] ?? [];
  if (least !== undefined && typeof value === "number" && !Number.isInteger(value)) throw new RangeError(`${place}: ${value} is not a whole number`);
  const isInside = (least === undefined || (value >= least && value <= greatest)) && (min === undefined || value >= min) && (max === undefined || value <= max);
  if (!isInside) throw new RangeError(`${place}: ${value} is out of ${min ?? least ?? ""}..${max ?? greatest ?? ""}`);
  if (kind === "f32" && Number.isFinite(Number(value)) && !Number.isFinite(Math.fround(Number(value)))) throw new RangeError(`${place}: ${value} does not fit in f32`);
  return isWide[kind] ? BigInt(value) : Number(value);
}

// Text comes in pieces that may end in the middle of a character or of a line.
class Stream {
  constructor(put, name) {
    this.decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    this.rest = "";
    const stream = globalThis.process?.[name];
    this.put = put ?? (stream?.write ? (text) => void stream.write(text) : undefined);
    this.log = name === "stdout" ? (line) => console.log(line) : (line) => console.error(line);
  }

  write(bytes) {
    this.rest += this.decoder.decode(bytes, { stream: true });
    if (this.put) {
      this.put(this.rest);
      this.rest = "";
      return;
    }
    const lines = this.rest.split("\n");
    this.rest = lines.pop();
    for (const line of lines) this.log(line);
  }

  // A console shows whole lines only.
  flush() {
    if (this.rest !== "") this.log(this.rest);
    this.rest = "";
  }
}

function sleep(ms) {
  const until = performance.now() + ms;
  for (let left = ms; left > 0; left = until - performance.now()) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(left, 2 ** 31 - 1));
    } catch {
      // The main thread of a browser may not wait, so it goes round until the time is over.
    }
  }
}

function readInput(fs, to) {
  for (;;) {
    try {
      return fs.readSync(0, to);
    } catch (error) {
      if (error.code === "EOF") return 0;
      if (error.code !== "EAGAIN") throw error;
      sleep(10);
    }
  }
}

// a * b + c with one rounding: `digits` binary digits, none below 2 ** least.
function joined(a, b, c, digits, least) {
  const plain = a * b + c;
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || a === 0 || b === 0) return plain;
  const [x, y, z] = [a, b, c].map(split);
  const power = Math.min(x.power + y.power, z.power);
  const sum = ((x.whole * y.whole) << BigInt(x.power + y.power - power)) + (z.whole << BigInt(z.power - power));
  // Two numbers of opposite signs that are equal give a plain zero.
  if (sum === 0n) return 0;
  const size = sum < 0n ? -sum : sum;
  const lost = Math.max(size.toString(2).length - digits, least - power, 0);
  let kept = size >> BigInt(lost);
  const rest = (size - (kept << BigInt(lost))) * 2n;
  const one = 1n << BigInt(lost);
  if (lost > 0 && (rest > one || (rest === one && (kept & 1n) === 1n))) kept++;
  const made = scaled(Number(kept), power + lost);
  const limit = digits === 24 ? 3.4028234663852886e38 : Number.MAX_VALUE;
  const result = made > limit ? Infinity : made;
  return sum < 0n ? -result : result;
}

const cell = new DataView(new ArrayBuffer(8));

// The number as a whole one and a power of two.
function split(value) {
  cell.setFloat64(0, value);
  const bits = cell.getBigUint64(0);
  const power = Number((bits >> 52n) & 2047n);
  const part = bits & (2n ** 52n - 1n);
  const whole = power === 0 ? part : part | (2n ** 52n);
  return { whole: value < 0 ? -whole : whole, power: Math.max(power, 1) - 1075 };
}

function scaled(value, power) {
  let made = value;
  let left = power;
  for (; left > 1000; left -= 1000) made *= 2 ** 1000;
  for (; left < -1000; left += 1000) made *= 2 ** -1000;
  return made * 2 ** left;
}
