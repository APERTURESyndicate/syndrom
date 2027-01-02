// The window of std/gpu on a page: what the program calls is std/os/*_page.synd.
const quadSize = 64;
const cornerSize = 36;
const ringSize = 16384;
const paramsSize = 1024;
const units = 10;

const shownVertex = `#version 300 es
out vec2 uv;
void main()
{
	vec2 at = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
	uv = vec2(at.x, 1.0 - at.y);
	gl_Position = vec4(at * 2.0 - 1.0, 0.0, 1.0);
}`;
// The picture holds light, and the page wants colors. Row zero is the top one.
const shownPixel = `#version 300 es
precision highp float;
in vec2 uv;
uniform highp sampler2D syn_picture;
out vec4 shown;
void main()
{
	vec3 c = texture(syn_picture, uv).rgb;
	shown = vec4(mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308))), 1.0);
}`;

// Kinds of events, as std/os/window_page.synd knows them.
const keyDown = 1;
const keyUp = 2;
const mouseMove = 3;
const press = 4;
const release = 5;
const wheel = 6;
const letter = 7;
const sized = 8;
const left = 9;
const shift = 11;
const mouseLost = 12;
const hidden = 13;

// So much sound is made at once, and so much of it waits at least: pictures are drawn on the same thread.
const soundPart = 1024;
const soundLeadMs = 60;
const longestOpeningMs = 2000;

// Firefox has numbers of its own for a few keys.
const otherKeys = { 59: 186, 61: 187, 173: 189, 224: 91 };
// What people press to do something with the browser stays with it.
const isForBrowser = ({ keyCode, ctrlKey, metaKey, altKey }) => [116, 122, 123].includes(keyCode) || metaKey || (ctrlKey && !altKey && [48, 76, 78, 82, 84, 87, 107, 109, 187, 189].includes(keyCode));

class Page {
  constructor(host, { place }) {
    this.host = host;
    this.place = place;
    this.things = new Map();
    this.lastThing = 0;
    // What is wrong with a shader, and what was in the clipboard.
    this.why = "";
    this.clip = "";
    this.events = [];
    this.rested = performance.now();
    this.buttons = 0;
    this.hasMouse = false;
    this.wantsMouse = false;
    this.scale = 1;
    this.size = { isWhole: false, width: 1, height: 1 };
    this.faces = [];
    this.letters = [""];
    this.letterNumbers = new Map();
    this.asked = 0;
    this.opened = 0;
  }

  get memory() {
    return new DataView(this.host.exports.memory.buffer);
  }

  // ---- The card ----

  // A context that is lost does not come back: a new canvas has a new one.
  open() {
    if (!this.gl || this.gl.isContextLost()) {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
      if (!gl) return 0;
      if (this.stage) this.stage.replaceChildren(canvas);
      Object.assign(canvas.style, { display: "block", outline: "none", touchAction: "none" });
      this.canvas = canvas;
      this.gl = gl;
      this.layOut();
    }
    const { gl } = this;
    this.prepare(gl);
    return 1;
  }

  prepare(gl) {
    const buffer = (where, size) => {
      const made = gl.createBuffer();
      gl.bindBuffer(where, made);
      gl.bufferData(where, size, gl.STREAM_DRAW);
      return made;
    };
    this.params = buffer(gl.UNIFORM_BUFFER, paramsSize);
    this.numbers = buffer(gl.UNIFORM_BUFFER, 16);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.params);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, this.numbers);
    this.ring = buffer(gl.ARRAY_BUFFER, ringSize * quadSize);
    this.ringAt = 0;
    this.smooth = this.sampler(gl.LINEAR, gl.CLAMP_TO_EDGE);
    // Exactly the nearest pixel up close, a smooth picture from afar.
    this.sharp = this.sampler(gl.NEAREST, gl.CLAMP_TO_EDGE);
    this.quads = gl.createVertexArray();
    gl.bindVertexArray(this.quads);
    for (let at = 0; at < 6; at++) this.feed(at, 1);
    this.solids = gl.createVertexArray();
    gl.bindVertexArray(this.solids);
    for (let at = 0; at < 9; at++) this.feed(at, at > 3 ? 1 : 0);
    this.nothing = gl.createVertexArray();
    this.solidSmooth = undefined;
    this.shower = undefined;
    this.onTheWay = [];
    // What a shader reads where the program has given nothing.
    this.blank = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4).fill(255));
    gl.enable(gl.BLEND);
    // Colors come multiplied by their opacity.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
  }

  feed(at, step) {
    this.gl.enableVertexAttribArray(at);
    this.gl.vertexAttribDivisor(at, step);
  }

  sampler(near, edge) {
    const { gl } = this;
    const made = gl.createSampler();
    gl.samplerParameteri(made, gl.TEXTURE_MAG_FILTER, near);
    gl.samplerParameteri(made, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(made, gl.TEXTURE_WRAP_S, edge);
    gl.samplerParameteri(made, gl.TEXTURE_WRAP_T, edge);
    return made;
  }

  keep(thing) {
    this.things.set(++this.lastThing, { gl: this.gl, users: 1, ...thing });
    return this.lastThing;
  }

  release(number) {
    const thing = this.things.get(number);
    if (!thing || --thing.users > 0) return;
    this.things.delete(number);
    const { gl } = thing;
    gl.deleteTexture(thing.texture ?? null);
    gl.deleteFramebuffer(thing.target ?? null);
    gl.deleteProgram(thing.program ?? null);
    gl.deleteBuffer(thing.buffer ?? null);
    gl.deleteRenderbuffer(thing.colors ?? null);
    gl.deleteRenderbuffer(thing.far ?? null);
  }

  // Asking the card for its failures makes the browser wait for it, so in the middle of a game that is done now and then.
  code(isNow) {
    const { gl } = this;
    if (gl.isContextLost()) return 0x9242;
    if (!isNow && ++this.asked % 64 !== 0) return 0;
    return gl.getError();
  }

  // Where nothing is drawn with it.
  hold(texture) {
    this.gl.activeTexture(this.gl.TEXTURE15);
    this.gl.bindTexture(this.gl.TEXTURE_2D, texture);
  }

  picture(width, height, isAlpha, hasMips) {
    const { gl } = this;
    this.code(true);
    const texture = gl.createTexture();
    this.hold(texture);
    const levels = hasMips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, isAlpha ? gl.R8 : gl.SRGB8_ALPHA8, width, height);
    const number = this.keep({ texture, width, height, isAlpha });
    const code = this.code(true);
    if (code === 0) return number;
    this.release(number);
    this.failed = code;
    return 0;
  }

  // The failure of what has just given nothing.
  failure() {
    const code = this.failed ?? this.code(true);
    this.failed = undefined;
    return code;
  }

  put(number, x, y, width, height, data, row) {
    const { gl } = this;
    const { texture, isAlpha } = this.things.get(number);
    const depth = isAlpha ? 1 : 4;
    this.hold(texture);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, row / depth);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, isAlpha ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, this.host.bytes(data, row * height));
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  mips(number) {
    this.hold(this.things.get(number).texture);
    this.gl.generateMipmap(this.gl.TEXTURE_2D);
  }

  target(number) {
    const { gl } = this;
    const thing = this.things.get(number);
    if (thing.target) gl.bindFramebuffer(gl.FRAMEBUFFER, thing.target);
    else {
      thing.target = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, thing.target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, thing.texture, 0);
    }
    this.aim = thing.texture;
    return thing;
  }

  read(number, to) {
    const { gl } = this;
    const { width, height } = this.target(number);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, this.host.bytes(to, width * height * 4));
  }

  clear(number, color) {
    const { gl } = this;
    this.target(number);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearBufferfv(gl.COLOR, 0, new Float32Array(this.host.bytes(color, 16).slice().buffer));
  }

  fill(buffer, size, data) {
    const { gl } = this;
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, size, gl.STREAM_DRAW);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data);
  }

  // Everything that stays the same while quads are drawn into one picture.
  begin(number) {
    const { gl } = this;
    const { width, height } = this.target(number);
    this.fill(this.numbers, 16, new Float32Array([2 / width, 2 / height, 0, 0]));
    gl.viewport(0, 0, width, height);
  }

  scissor(x, y, width, height) {
    this.gl.enable(this.gl.SCISSOR_TEST);
    this.gl.scissor(x, y, Math.max(width, 0), Math.max(height, 0));
  }

  look(unit, number, sampler) {
    const { gl } = this;
    const texture = this.things.get(number)?.texture;
    gl.activeTexture(gl.TEXTURE0 + unit);
    // A picture cannot be read while it is drawn into, and WebGL looks at what is bound, not at what is read.
    gl.bindTexture(gl.TEXTURE_2D, texture && texture !== this.aim ? texture : this.blank);
    gl.bindSampler(unit, sampler);
  }

  draw(quads, count, views, isSharp, program, params, size) {
    const { gl } = this;
    gl.useProgram(this.things.get(program).program);
    let flags = 0;
    if (size > 0) {
      this.fill(this.params, paramsSize, this.host.bytes(params, size));
      flags = this.memory.getUint32(params, true);
    }
    const { memory } = this;
    for (let unit = 0; unit < units; unit++) {
      const number = memory.getUint32(views + unit * 8, true);
      // The flags begin with the picture of the sprite, which has no letters behind it.
      const isSmooth = unit === 0 ? !isSharp : unit === 1 || ((flags >> (unit - 1)) & 1) === 1;
      if (number !== 0 || unit < 2) this.look(unit, number, isSmooth ? this.smooth : this.sharp);
    }
    gl.bindVertexArray(this.quads);
    this.pour(quads, count, (from, part) => {
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, quadSize, from);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, quadSize, from + 8);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, quadSize, from + 24);
      gl.vertexAttribPointer(3, 4, gl.FLOAT, false, quadSize, from + 40);
      gl.vertexAttribPointer(4, 4, gl.UNSIGNED_BYTE, true, quadSize, from + 56);
      gl.vertexAttribIPointer(5, 1, gl.UNSIGNED_INT, quadSize, from + 60);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, part);
    });
  }

  // Quads and solids go to the card through a ring; what it may still be drawing is never written over.
  pour(all, count, draw) {
    const { gl } = this;
    for (let done = 0; done < count; ) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ring);
      if (this.ringAt >= ringSize) {
        this.ringAt = 0;
        gl.bufferData(gl.ARRAY_BUFFER, ringSize * quadSize, gl.STREAM_DRAW);
      }
      const part = Math.min(count - done, ringSize - this.ringAt);
      const from = this.ringAt * quadSize;
      gl.bufferSubData(gl.ARRAY_BUFFER, from, this.host.bytes(all + done * quadSize, part * quadSize));
      draw(from, part);
      this.ringAt += part;
      done += part;
    }
  }

  program(vertex, pixel) {
    const { gl } = this;
    const program = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, pixel]].map(([kind, text]) => {
      const shader = gl.createShader(kind);
      // Nothing may stand before the version, an empty line either.
      gl.shaderSource(shader, text.trimStart());
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      return shader;
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.why = [...shaders.map((shader) => gl.getShaderInfoLog(shader)), gl.getProgramInfoLog(program)].filter(Boolean).join("\n").trim();
      gl.deleteProgram(program);
      return undefined;
    }
    for (const shader of shaders) gl.deleteShader(shader);
    for (const [name, at] of [["Params", 0], ["Scene", 0], ["Scale", 1]]) {
      const index = gl.getUniformBlockIndex(program, name);
      if (index !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, index, at);
    }
    gl.useProgram(program);
    for (let unit = 0; unit < units; unit++) gl.uniform1i(gl.getUniformLocation(program, unit === 0 ? "syn_picture" : unit === 1 ? "syn_letters" : `syn_in${unit - 2}`), unit);
    return program;
  }

  newProgram(vertex, pixel) {
    const program = this.program(vertex, pixel);
    return program ? this.keep({ program }) : 0;
  }

  // Four samples for every pixel and how far each of them is; `finish` makes one picture of them.
  layer(width, height, picture) {
    const { gl } = this;
    this.code(true);
    const store = (format) => {
      const made = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, made);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, format, width, height);
      return made;
    };
    const colors = store(gl.SRGB8_ALPHA8);
    const far = store(gl.DEPTH_COMPONENT32F);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colors);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, far);
    const number = this.keep({ colors, far, target, width, height, picture });
    const code = this.code(true);
    if (code === 0) return number;
    this.release(number);
    this.failed = code;
    return 0;
  }

  clearLayer(number, isFresh) {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.things.get(number).target);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    if (isFresh) gl.clearBufferfv(gl.DEPTH, 0, [0]);
  }

  beginSolids(number, rows, x, y, width, height) {
    const { gl } = this;
    this.fill(this.params, paramsSize, this.host.bytes(rows, 96));
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.things.get(number).target);
    this.aim = undefined;
    gl.viewport(x, y, width, height);
  }

  corners(data, size) {
    const { gl } = this;
    this.code(true);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.host.bytes(data, size), gl.STATIC_DRAW);
    const number = this.keep({ buffer });
    const code = this.code(true);
    if (code === 0) return number;
    this.release(number);
    this.failed = code;
    return 0;
  }

  drawSolids(program, corners, first, size, solids, count, view, isSmooth) {
    const { gl } = this;
    gl.useProgram(this.things.get(program).program);
    if (!this.solidSmooth) {
      this.solidSmooth = this.sampler(gl.LINEAR, gl.REPEAT);
      this.solidSharp = this.sampler(gl.NEAREST, gl.REPEAT);
      // The ground goes far away under a small angle.
      const fine = gl.getExtension("EXT_texture_filter_anisotropic");
      if (fine) gl.samplerParameterf(this.solidSmooth, fine.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(fine.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    }
    // Solids of one color read a single white pixel, and there is nothing to smooth in it.
    this.look(0, view, isSmooth && this.things.get(view)?.width > 1 ? this.solidSmooth : this.solidSharp);
    gl.enable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.solids);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.things.get(corners).buffer);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, cornerSize, 0);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, cornerSize, 12);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, cornerSize, 24);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, cornerSize, 32);
    this.pour(solids, count, (from, part) => {
      for (let row = 0; row < 3; row++) gl.vertexAttribPointer(4 + row, 4, gl.FLOAT, false, quadSize, from + row * 16);
      gl.vertexAttribPointer(7, 4, gl.UNSIGNED_BYTE, true, quadSize, from + 48);
      gl.vertexAttribPointer(8, 1, gl.FLOAT, false, quadSize, from + 52);
      gl.drawArraysInstanced(gl.TRIANGLES, first, size, part);
    });
    gl.disable(gl.DEPTH_TEST);
  }

  finish(number) {
    const { gl } = this;
    const { target, width, height, picture } = this.things.get(number);
    this.target(picture);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  }

  show(number) {
    const { gl, canvas } = this;
    if (!this.stage) return;
    const { width, height } = this.things.get(number);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    this.shower ??= this.program(shownVertex, shownPixel);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.aim = undefined;
    gl.viewport(0, 0, width, height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(this.shower);
    this.look(0, number, this.sharp);
    gl.bindVertexArray(this.nothing);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
    this.onTheWay.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0));
  }

  // A slow card would get pictures faster than it draws them, and the program would be seen later and later.
  isBehind() {
    const { gl, onTheWay } = this;
    while (onTheWay.length > 0 && (gl.isContextLost() || gl.getSyncParameter(onTheWay[0], gl.SYNC_STATUS) === gl.SIGNALED)) gl.deleteSync(onTheWay.shift());
    return onTheWay.length > 1;
  }

  // ---- The window ----

  openWindow(title, width, height, isHidden) {
    this.size = { isWhole: false, width, height };
    this.told = `${width} ${height}`;
    this.opened++;
    if (isHidden) return this.opened;
    document.title = title;
    const stage = document.createElement("div");
    stage.tabIndex = 0;
    const room = this.place ? { width: "100%", height: "100%" } : { position: "fixed", inset: "0" };
    Object.assign(stage.style, { ...room, display: "grid", placeContent: "center", overflow: "hidden", background: "#000", outline: "none", userSelect: "none", touchAction: "none" });
    (this.place ?? document.body).append(stage);
    stage.append(this.canvas);
    this.stage = stage;
    this.ending = new AbortController();
    this.listen(stage, this.ending.signal);
    this.watcher = new ResizeObserver(() => this.layOut());
    this.watcher.observe(stage);
    stage.focus({ preventScroll: true });
    this.layOut();
    return this.opened;
  }

  closeWindow() {
    this.ending?.abort();
    this.watcher?.disconnect();
    this.stage?.remove();
    this.stage = undefined;
    this.events = [];
  }

  // All the room there is, in pixels of the screen, or the size of the program made as large as there is room for.
  layOut() {
    const { stage, canvas } = this;
    if (!stage || !canvas) return;
    const { clientWidth, clientHeight } = stage;
    let { isWhole, width, height } = this.size;
    this.scale = isWhole ? devicePixelRatio : 1;
    const larger = isWhole ? 1 / devicePixelRatio : Math.min(clientWidth / width, clientHeight / height);
    if (isWhole) [width, height] = [clientWidth, clientHeight].map((side) => Math.max(1, Math.round(side * devicePixelRatio)));
    Object.assign(canvas.style, { width: `${width * larger}px`, height: `${height * larger}px` });
    if (this.told !== `${width} ${height}`) this.tell(sized, 0, width, height);
    this.told = `${width} ${height}`;
  }

  fit(isWhole, width, height) {
    const { size } = this;
    if (size.isWhole === isWhole && (isWhole || width === 0 || (size.width === width && size.height === height))) return;
    this.size = { isWhole, width: width || size.width, height: height || size.height };
    this.layOut();
  }

  tell(kind, code = 0, x = 0, y = 0) {
    this.events.push([kind, code, x, y]);
    this.wake?.();
  }

  hear(to) {
    const event = this.events.shift();
    if (!event) return 0;
    const { memory } = this;
    event.slice(1).forEach((value, at) => memory.setFloat64(to + at * 8, value, true));
    return event[0];
  }

  listen(stage, signal) {
    const on = (where, names, hear, more = {}) => {
      for (const name of names.split(" ")) where.addEventListener(name, hear, { signal, ...more });
    };
    // A program that has the page for itself hears every key; one that lies among other things only its own.
    const ears = this.place ? stage : window;
    on(ears, "keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      this.tell(keyDown, otherKeys[event.keyCode] ?? event.keyCode);
      const isTyped = [...event.key].length === 1 && !event.metaKey && (!event.ctrlKey || event.altKey);
      if (isTyped) this.tell(letter, event.key.codePointAt(0));
      if (!isForBrowser(event)) event.preventDefault();
      this.goWhole();
    });
    on(ears, "keyup", (event) => this.tell(keyUp, otherKeys[event.keyCode] ?? event.keyCode));
    on(window, "blur", () => this.tell(left));
    on(document, "visibilitychange", () => this.tell(hidden, Number(document.hidden)));
    on(stage, "pointerdown pointermove pointerup pointercancel", (event) => this.point(event));
    on(stage, "pointerenter pointerleave", (event) => {
      this.hasMouse = event.type === "pointerenter";
      this.wake?.();
    });
    // Safari lets sound begin only while it tells of a key or of a finger that has been lifted.
    on(stage, "pointerup", () => this.allowSound());
    on(ears, "keydown", () => this.allowSound());
    on(stage, "contextmenu", (event) => event.preventDefault());
    on(stage, "wheel", (event) => {
      event.preventDefault();
      this.tell(wheel, 0, 0, -event.deltaY / (event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100));
    }, { passive: false });
    on(document, "pointerlockchange", () => {
      const isOurs = document.pointerLockElement === stage;
      if (!isOurs && this.wantsMouse) this.tell(mouseLost);
      if (!isOurs) this.wantsMouse = false;
    });
  }

  point(event) {
    if (!event.isPrimary) return;
    const { stage, canvas } = this;
    const area = canvas.getBoundingClientRect();
    const { width, height } = this.size.isWhole ? { width: area.width * this.scale, height: area.height * this.scale } : this.size;
    const x = ((event.clientX - area.left) / area.width) * width;
    const y = ((event.clientY - area.top) / area.height) * height;
    if (document.pointerLockElement === stage) {
      if (event.movementX !== 0 || event.movementY !== 0) this.tell(shift, 0, event.movementX * devicePixelRatio, event.movementY * devicePixelRatio);
    } else if (event.type !== "pointercancel") this.tell(mouseMove, 0, x, y);
    // A second button that goes down while the first is held comes as a move.
    const buttons = event.type === "pointercancel" ? 0 : event.buttons;
    for (let code = 0; code < 5; code++) {
      const isDown = (buttons >> code) & 1;
      if (isDown !== ((this.buttons >> code) & 1)) this.tell(isDown ? press : release, code, x, y);
    }
    this.buttons = buttons;
    if (event.type !== "pointerdown") return;
    stage.focus({ preventScroll: true });
    if (document.pointerLockElement !== stage) stage.setPointerCapture(event.pointerId);
    this.goWhole();
  }

  // The browser gives the whole screen only to a person who has just pressed something.
  goWhole() {
    if (!this.wantsWhole || document.fullscreenElement) return;
    this.wantsWhole = false;
    this.stage?.requestFullscreen?.().catch(() => {});
  }

  wholeScreen(isOn) {
    this.wantsWhole = isOn;
    if (isOn && navigator.userActivation?.isActive) this.goWhole();
    if (!isOn && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  catchMouse() {
    const { stage } = this;
    if (document.pointerLockElement === stage) return 1;
    if (!this.isCatching && navigator.userActivation?.isActive) {
      this.isCatching = true;
      const over = () => void (this.isCatching = false);
      Promise.resolve(stage.requestPointerLock()).then(() => void (this.wantsMouse = true), () => {}).then(over);
    }
    return 0;
  }

  letMouse() {
    this.wantsMouse = false;
    if (document.pointerLockElement === this.stage) document.exitPointerLock();
  }

  // ---- Sound ----

  openSound(ms) {
    this.lead = Math.max(ms, soundLeadMs) / 1000;
    try {
      this.ears ??= new AudioContext({ latencyHint: "interactive" });
    } catch {
      return 0;
    }
    return this.ears.sampleRate;
  }

  // While the program sleeps, this thread is free to ask it for sound.
  listenSound(isSilent) {
    this.isSilent = isSilent;
    this.soundTo = performance.now();
    this.soundAt = 0;
    this.soundTimer = setInterval(() => this.sound(), 10);
  }

  allowSound() {
    if (this.soundTimer !== undefined && !this.isSilent && this.ears?.state !== "running") this.ears?.resume();
  }

  sound() {
    const { ears } = this;
    const now = performance.now();
    const isHeard = !this.isSilent && ears?.state === "running";
    // Time stands still for a program that nobody sees.
    if (!this.isSilent && document.hidden) {
      this.soundTo = now;
      return;
    }
    if (!isHeard) {
      // A browser is silent until a person presses something. What sounds meanwhile goes by.
      if (!this.isSilent && navigator.userActivation?.hasBeenActive && ears) {
        ears.resume();
        // Now it opens the sound card, and that may take longer than a shot sounds: the sound waits, but not for ever.
        this.soundAsked ??= now;
        if (now - this.soundAsked < longestOpeningMs) {
          this.soundTo = now;
          return;
        }
      }
      const rate = ears?.sampleRate ?? 48000;
      const frames = Math.min(Math.floor(((now - this.soundTo) * rate) / 1000), rate / 10);
      if (frames > 0) this.host.sound(frames);
      this.soundTo = Math.max(this.soundTo + (frames * 1000) / rate, now - 100);
      return;
    }
    this.soundTo = now;
    const { currentTime, sampleRate } = ears;
    if (this.soundAt < currentTime) this.soundAt = currentTime + 0.01;
    while (this.soundAt < currentTime + this.lead) {
      const at = this.host.sound(soundPart);
      if (at === 0) return;
      const from = new Float32Array(this.host.exports.memory.buffer, at, soundPart * 2);
      const part = ears.createBuffer(2, soundPart, sampleRate);
      for (let side = 0; side < 2; side++) {
        const to = part.getChannelData(side);
        for (let frame = 0; frame < soundPart; frame++) to[frame] = from[frame * 2 + side];
      }
      const node = ears.createBufferSource();
      node.buffer = part;
      node.connect(ears.destination);
      node.start(this.soundAt);
      this.soundAt += soundPart / sampleRate;
    }
  }

  // The program is over, whatever it was waiting for.
  end() {
    this.isOver = true;
    clearInterval(this.soundTimer);
    this.ears?.close();
    this.closeWindow();
  }

  // ---- Sleep ----

  sleep(ms) {
    return new Promise((resolve) => setTimeout(() => this.isOver || resolve(), ms));
  }

  // Until something happens, but not longer than this.
  wait(ms) {
    if (this.events.length > 0) return undefined;
    return new Promise((resolve) => {
      const over = () => {
        clearTimeout(timer);
        this.wake = undefined;
        this.rested = performance.now();
        if (!this.isOver) resolve();
      };
      const timer = setTimeout(over, ms);
      this.wake = over;
    });
  }

  // A program that draws without waiting would keep the page from hearing anything.
  turn() {
    if (performance.now() - this.rested < 8) return undefined;
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        this.rested = performance.now();
        if (!this.isOver) resolve();
      };
      port2.postMessage(0);
    });
  }

  // The next picture of the screen; a page that nobody sees has none.
  frame(ms) {
    return new Promise((resolve) => {
      const over = (isShown) => {
        clearTimeout(timer);
        cancelAnimationFrame(asked);
        this.rested = performance.now();
        if (!this.isOver) resolve(isShown);
      };
      const look = () => {
        if (this.isBehind()) asked = requestAnimationFrame(look);
        else over(1);
      };
      let asked = requestAnimationFrame(look);
      const timer = setTimeout(() => over(0), ms);
    });
  }

  async readClipboard() {
    try {
      this.clip = await navigator.clipboard.readText();
      return 1;
    } catch {
      return 0;
    }
  }

  // ---- Letters ----

  face(name, isBold, to) {
    const isHalf = name.endsWith(" semibold");
    const family = isHalf ? name.slice(0, -9) : name;
    const isGeneral = /^(system-ui|serif|sans-serif|monospace|cursive|fantasy)$/.test(family);
    const font = (size) => `${isBold ? 700 : isHalf ? 600 : 400} ${size}px ${isGeneral ? family : `${JSON.stringify(family)}, system-ui`}`;
    this.pen ??= new OffscreenCanvas(64, 64).getContext("2d", { willReadFrequently: true });
    const { pen } = this;
    pen.font = font(2048);
    const { fontBoundingBoxAscent, fontBoundingBoxDescent } = pen.measureText("x");
    const { memory } = this;
    [fontBoundingBoxAscent, fontBoundingBoxDescent, 0].forEach((value, at) => memory.setInt32(to + at * 4, Math.round(value), true));
    return this.faces.push(font) - 1;
  }

  // For a name that it does not know the browser takes the next one of the list.
  hasFace(name) {
    this.pen ??= new OffscreenCanvas(64, 64).getContext("2d", { willReadFrequently: true });
    const { pen } = this;
    const wide = (family) => {
      pen.font = `72px ${family}`;
      return pen.measureText("mmmiiiWWWlll0123").width;
    };
    return ["monospace", "serif"].some((other) => wide(`${JSON.stringify(name)}, ${other}`) !== wide(other));
  }

  letterNumber(code) {
    let number = this.letterNumbers.get(code);
    if (number === undefined) {
      number = this.letters.push(String.fromCodePoint(code)) - 1;
      this.letterNumbers.set(code, number);
    }
    return number;
  }

  letterWidth(face, number) {
    this.pen.font = this.faces[face](2048);
    return Math.round(this.pen.measureText(this.letters[number]).width);
  }

  drawLetter(face, number, size, fine, to) {
    const { pen } = this;
    const text = this.letters[number];
    pen.font = this.faces[face](size);
    const box = pen.measureText(text);
    const [from, top] = [Math.floor(-box.actualBoundingBoxLeft * fine) - 1, Math.ceil(box.actualBoundingBoxAscent) + 1];
    const width = Math.ceil(box.actualBoundingBoxRight * fine) + 1 - from;
    const height = Math.ceil(box.actualBoundingBoxDescent) + 1 + top;
    if (!(box.actualBoundingBoxRight + box.actualBoundingBoxLeft > 0) || width < 1 || height < 1) return 0;
    const { canvas } = pen;
    if (canvas.width < width || canvas.height < height) Object.assign(canvas, { width: Math.max(canvas.width, width), height: Math.max(canvas.height, height) });
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.clearRect(0, 0, width, height);
    pen.setTransform(fine, 0, 0, 1, -from, top);
    pen.font = this.faces[face](size);
    pen.fillStyle = "#fff";
    pen.fillText(text, 0, 0);
    pen.setTransform(1, 0, 0, 1, 0, 0);
    this.drawn = pen.getImageData(0, 0, width, height);
    const { memory } = this;
    [width, height, from, top].forEach((value, at) => memory.setInt32(to + at * 4, value, true));
    return 1;
  }

  takeLetter(to, most, row) {
    const { data, width, height } = this.drawn;
    const bytes = this.host.bytes(to, row * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) bytes[y * row + x] = Math.round((data[(y * width + x) * 4 + 3] * most) / 255);
  }

  // ---- What the program calls ----

  imports() {
    const text = (at, size) => this.host.text(at, size);
    const sleeps = (call) => new WebAssembly.Suspending(call);
    return {
      gpu_open: () => this.open(),
      gpu_hold: (number) => void this.things.get(number).users++,
      gpu_release: (number) => this.release(number),
      gpu_code: () => this.failure(),
      gpu_look: () => this.code(false),
      gpu_side: () => this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE),
      gpu_picture: (width, height, isAlpha, hasMips) => this.picture(width, height, isAlpha === 1, hasMips === 1),
      gpu_put: (...all) => this.put(...all),
      gpu_mips: (number) => this.mips(number),
      gpu_read: (number, to) => this.read(number, to),
      gpu_clear: (number, color) => this.clear(number, color),
      gpu_begin: (number) => this.begin(number),
      gpu_scissor: (...all) => this.scissor(...all),
      gpu_quads: (quads, count, views, isSharp, ...rest) => this.draw(quads, count, views, isSharp === 1, ...rest),
      gpu_program: (vertex, vertexSize, pixel, pixelSize) => this.newProgram(text(vertex, vertexSize), text(pixel, pixelSize)),
      gpu_layer: (...all) => this.layer(...all),
      gpu_clear_layer: (number, isFresh) => this.clearLayer(number, isFresh === 1),
      gpu_begin_solids: (...all) => this.beginSolids(...all),
      gpu_corners: (data, size) => this.corners(data, size),
      gpu_solids: (...all) => this.drawSolids(...all),
      gpu_finish: (number) => this.finish(number),
      gpu_show: (number) => this.show(number),
      page_frame: sleeps((ms) => this.frame(ms)),
      page_open: (title, size, width, height, isHidden) => this.openWindow(text(title, size), width, height, isHidden === 1),
      page_close: () => this.closeWindow(),
      page_title: (title, size) => void (this.stage && (document.title = text(title, size))),
      page_fit: (isWhole, width, height) => this.fit(isWhole === 1, width, height),
      page_whole_screen: (isOn) => this.wholeScreen(isOn === 1),
      page_scale: () => this.scale,
      page_turn: sleeps(() => this.turn()),
      page_wait: sleeps((ms) => this.wait(ms)),
      page_hear: (to) => this.hear(to),
      page_say: (...all) => this.tell(...all),
      page_catch_mouse: () => this.catchMouse(),
      page_let_mouse: () => this.letMouse(),
      page_has_mouse: () => Number(this.hasMouse),
      page_clipboard: sleeps(() => this.readClipboard()),
      page_set_clipboard: (at, size) => {
        navigator.clipboard?.writeText(text(at, size)).catch(() => {});
        return Number(navigator.clipboard !== undefined);
      },
      sound_open: (ms) => this.openSound(ms),
      sound_listen: (isSilent) => this.listenSound(isSilent === 1),
      page_is_dark: () => Number(matchMedia("(prefers-color-scheme: dark)").matches),
      page_cursor: (shape) => void (this.stage && (this.stage.style.cursor = shape === 1 ? "text" : "")),
      letter_face: (name, size, isBold, to) => this.face(text(name, size), isBold === 1, to),
      letter_has_face: (name, size) => Number(this.hasFace(text(name, size))),
      letter_number: (code) => this.letterNumber(code),
      letter_width: (face, number) => this.letterWidth(face, number),
      letter_draw: (...all) => this.drawLetter(...all),
      letter_take: (...all) => this.takeLetter(...all),
    };
  }
}
