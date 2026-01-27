/**
 * GL2Lib — minimal, low-level WebGL2 helper.
 *
 * Goals:
 * - Remove WebGL boilerplate and footguns (state churn, uniforms, FBOs, VAOs).
 * - Centralize all GL state mutations behind a small, explicit API.
 * - Stay very close to raw WebGL: no scene graph, no render graph, no magic.
 *
 * Design:
 * - `gl` inside this file is the real WebGL2RenderingContext.
 * - The app may access it if needed (`GL.gl`), but is encouraged to go through GL2Lib.
 * - Common enums are exposed via `GL.enums` for convenience and readability.
 *
 * Philosophy:
 * - Thin abstraction, not a framework.
 * - Declarative intent, imperative execution.
 * - Fail fast on incorrect usage (especially uniforms).
 *
 * Think of GL2Lib as:
 * - a strict but lightweight WebGL driver,
 * - optimized for real-time rendering code you can still reason about line by line.
 */

// GL2Lib internal enums.
const X = Object.freeze({
	FS_COPY: 0,
	FS_BG: 1,
	FS_OVERLAY: 2,

	FSF_CLEAR_DEPTH_AFTER: 1 << 0,
	FSF_CLEAR_COLOR: 1 << 1,

	// MESH presets
	MESH_SOLID: 10,   // scene
	MESH_LINES: 11,   // gl.LINES overlay
	MESH_DEPTH: 12,   // depth prepass
	MESH_AO: 13,      // AO accumulate pass

	// flags (optional)
	MF_NONE: 0,
});

let canvas = null;
let elem = null;
let gl = null; // INTERNAL ONLY
let enums = null;

const ext = Object.create(null);

// ------- cached bindings ---------
// Cached GL bindings & state.
// All WebGL state changes go through this cache to:
// - avoid redundant driver calls
// - keep GL state predictable across passes
// - make frame execution order-independent

let currentProgram = null;
let currentFbo = null;
let currentVao = null;
let vpW = 0, vpH = 0;
let cmR = true, cmG = true, cmB = true, cmA = true;
let drawColor0 = true;
let activeUnit = -1;
const boundTex2D = [];

// ------- cached states ----------
// Cached render states (mirrors WebGL state machine).
// This allows idempotent setters like setDepthTest(), setBlend(), etc.
let depthOn = false;
let cullOn = false;
let cullFace = -1;
let blendMode = -1;  // 0 off, 1 add, 2 alpha
let depthFunc = 0;
let frontFace = -1;
let depthMask = true;
let scissorOn = false;
let scX = 0, scY = 0, scW = -1, scH = -1;
let polyOn = false, polyFactor = 0, polyUnits = 0;

// fullscreen
let emptyVao = null;

// program name
const programName = new WeakMap(); // WebGLProgram -> string
let programId = 0;

// ---------- init / enums ---------

function init(canvasObj, options = {
	antialias: false,
	alpha: false,
	premultipliedAlpha: false,
	depth: false,
	stencil: false,
	preserveDrawingBuffer: false
}) {
	canvas = canvasObj;
	elem = canvas.elem;
	canvas.resize();

	gl = elem.getContext("webgl2", options);
	if (!gl) throw new Error("WebGL2 not supported");

	// sane defaults
	resetDefaults();

	if (!enums) enums = buildEnums(gl);

	return enums;
}

// Build an enum-only proxy of the WebGL context.
// This object contains ONLY numeric constants (no functions),
// and is safe to expose to application-level code.
function buildEnums(ctx) {
	const e = Object.create(null);
	// Copy all numeric constants from WebGL2RenderingContext
	// (e.g. FLOAT, TRIANGLES, LINEAR, DEPTH_TEST, etc.)
	for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(ctx))) {
		const v = ctx[k];
		if (typeof v === "number") e[k] = v;
	}
	// Custom extension enums used by GL2Lib (mesh presets, FS passes, flags)
	e.X = X;
	return Object.freeze(e);
}

// -------------- extensions ------------

function getExt(name, required = false) {
	if (!gl) throw new Error("GL not initialized");
	let e = ext[name];
	if (e === undefined) {
		e = gl.getExtension(name) || null;
		ext[name] = e;
	}
	if (required && !e) throw new Error("Missing extension: " + name);
	return e;
}

// ---------- binding helpers ------------

function useProgram(p) {
	if (currentProgram !== p) {
		gl.useProgram(p);
		currentProgram = p;
	}
}

function bindVAO(vao) {
	if (currentVao !== vao) {
		gl.bindVertexArray(vao);
		currentVao = vao;
	}
}

let drawBack = false;

function setDrawBuffersBack() {
	if (drawBack) return;
	gl.drawBuffers([gl.BACK]);
	gl.readBuffer(gl.BACK);
	drawBack = true;
	drawColor0 = false;
}

function setDrawBuffersColor0() {
	if (drawColor0) return;
	gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	gl.readBuffer(gl.COLOR_ATTACHMENT0);
	drawColor0 = true;
	drawBack = false;
}

function bindFBO(fbo, w, h) {
	if (currentFbo !== fbo) {
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		currentFbo = fbo;
		setColorMask(true, true, true, true);
		setScissor(false);
		if (fbo) setDrawBuffersColor0();
		else setDrawBuffersBack();
	}

	w |= 0; h |= 0;
	if (w <= 0 || h <= 0) return;

	if (vpW !== w || vpH !== h) {
		gl.viewport(0, 0, w, h);
		vpW = w; vpH = h;
	}
}

function bindTex2D(unit, tex) {
	if (activeUnit !== unit) {
		gl.activeTexture(gl.TEXTURE0 + unit);
		activeUnit = unit;
	}
	if (boundTex2D[unit] !== tex) {
		gl.bindTexture(gl.TEXTURE_2D, tex);
		boundTex2D[unit] = tex;
	}
}

// ----------- state API (cached) -----------

function setDepthTest(on) {
	on = !!on;
	if (depthOn === on) return;
	depthOn = on;
	on ? gl.enable(gl.DEPTH_TEST) : gl.disable(gl.DEPTH_TEST);
}

function setCull(on) {
	on = !!on;
	if (cullOn === on) return;
	cullOn = on;
	on ? gl.enable(gl.CULL_FACE) : gl.disable(gl.CULL_FACE);
}

function setCullFace(mode) {
	if (cullFace !== mode) {
		gl.cullFace(mode);
		cullFace = mode;
	}
}

function setFrontFace(mode) {
	mode |= 0;
	if (frontFace === mode) return;
	frontFace = mode;
	gl.frontFace(mode);
}

function setScissor(on) {
	on = !!on;
	if (scissorOn === on) return;
	scissorOn = on;
	on ? gl.enable(gl.SCISSOR_TEST) : gl.disable(gl.SCISSOR_TEST);
}

function setScissorRect(x, y, w, h) {
	x |= 0; y |= 0; w |= 0; h |= 0;
	if (scX === x && scY === y && scW === w && scH === h) return;
	scX = x; scY = y; scW = w; scH = h;
	gl.scissor(x, y, w, h);
}

function setDepthFunc(func) {
	func |= 0;
	if (depthFunc === func) return;
	depthFunc = func;
	gl.depthFunc(func);
}

function setDepthMask(on) {
	on = !!on;
	if (depthMask === on) return;
	depthMask = on;
	gl.depthMask(on);
}

function setBlend(mode) {
	// mode: 0/1/2 or "off"/"add"/"alpha"
	if (mode === "off") mode = 0;
	else if (mode === "add") mode = 1;
	else if (mode === "alpha") mode = 2;
	else mode = mode | 0;

	if (blendMode === mode) return;
	blendMode = mode;

	if (mode === 0) {
		gl.disable(gl.BLEND);
		return;
	}

	gl.enable(gl.BLEND);
	if (mode === 1) gl.blendFunc(gl.ONE, gl.ONE);
	else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
}

function resetDefaults() {
	setDepthTest(true);
	setDepthFunc(gl.LEQUAL);
	setDepthMask(true);
	setBlend(0);
	setCull(false);
	setScissor(false);
	setFrontFace(gl.CCW);
	setCullFace(gl.BACK);
}

function setPolygonOffset(on, factor = 1, units = 1) {
	if (polyOn !== on) {
		polyOn = on;
		on ? gl.enable(gl.POLYGON_OFFSET_FILL) : gl.disable(gl.POLYGON_OFFSET_FILL);
	}
	if (on && (polyFactor !== factor || polyUnits !== units)) {
		polyFactor = factor; polyUnits = units;
		gl.polygonOffset(factor, units);
	}
}

function beginDepthPass(clearToFar = true) {
	setBlend(0);
	setCull(true);
	setCullFace(gl.BACK);
	setDepthTest(true);
	setDepthFunc(gl.LESS);
	setDepthMask(true);
	setColorMask(true, true, true, true);

	if (clearToFar) {
		clearColorDepth(1, 0, 0, 1);
	}
}

// ------- mesh draw presets --------
// Apply a predefined render-state configuration for a mesh pass.
// This avoids duplicating fragile GL state setup across the app.
function applyMeshPreset(preset) {
	switch (preset | 0) {
		case X.MESH_SOLID: {
			setScissor(false);
			setColorMask(true, true, true, true);

			setBlend("off");
			setCull(true);
			setCullFace(gl.BACK);
			setFrontFace(gl.CCW);

			setDepthTest(true);
			setDepthFunc(gl.LEQUAL);
			setDepthMask(true);
			return;
		}

		case X.MESH_LINES: {
			setScissor(false);
			setColorMask(true, true, true, true);

			setBlend("alpha");
			setCull(false);
			setFrontFace(gl.CCW);

			setDepthTest(true);
			setDepthFunc(gl.LEQUAL);
			setDepthMask(false);
			return;
		}

		case X.MESH_DEPTH: {
			setScissor(false);
			setColorMask(true, true, true, true);

			setBlend("off");
			setCull(true);
			setCullFace(gl.BACK);
			setFrontFace(gl.CCW);

			setDepthTest(true);
			setDepthFunc(gl.LEQUAL);
			setDepthMask(true);
			return;
		}

		case X.MESH_AO: {
			setScissor(false);
			setColorMask(true, true, true, true);

			setBlend("alpha");
			setCull(false);

			setDepthTest(false);
			setDepthMask(false);
			return;
		}

		default:
			return;
	}
}

// ----------- shader / program -----------

function compile(type, src) {
	const sh = gl.createShader(type);
	gl.shaderSource(sh, src);
	gl.compileShader(sh);
	if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(sh);
		gl.deleteShader(sh);
		throw new Error(log + "\n\n" + src);
	}
	return sh;
}

function link(vsSrc, fsSrc) {
	const vs = compile(gl.VERTEX_SHADER, vsSrc);
	const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
	const pr = gl.createProgram();
	gl.attachShader(pr, vs);
	gl.attachShader(pr, fs);
	gl.linkProgram(pr);
	gl.deleteShader(vs);
	gl.deleteShader(fs);
	if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) {
		const log = gl.getProgramInfoLog(pr);
		gl.deleteProgram(pr);
		throw new Error(log);
	}
	return pr;
}

// Program wrapper with automatic uniform & attribute introspection.
// Uniform setters are generated at link time and cached per program.
// Redundant uniform updates are automatically skipped.
function createProgram(vsSrc, fsSrc, progName = "") {

	vsSrc = vsSrc.replace('\r', '').replace('\n', '');
	fsSrc = fsSrc.replace('\r', '').replace('\n', '');
	const program = link(vsSrc, fsSrc);

	const name = progName ?? `<program#${programId++}>`;
	programName.set(program, name);

	const u = Object.create(null);
	const a = Object.create(null);
	const vaoCache = new WeakMap(); // mesh > VAO

	// uMeta tracks uniform usage for debug purposes.
	// It allows detecting missing uniform sets at draw time.
	let uMeta = Object.create(null);
	let uniformsCheckEnabled = true;

	function markUniform(name) {
		const m = uMeta && uMeta[name];
		if (m) m.set = true;
	}

	function checkUniforms(program, meta, where) {
		let missing = null;
		for (const k in meta) {
			if (meta[k].set !== true) {
				(missing || (missing = [])).push(k);
			}
		}
		if (!missing) {
			uniformsCheckEnabled = false;
			uMeta = null;
			return;
		}
		const pname = programName.get(program) ?? "unnamed";
		const msg =
			`[GL2Lib] Missing uniforms (${missing.length}) @${where} in <${pname}>:\n` +
			missing.map(n => "  - " + n).join("\n");
		throw new Error(msg);
	};

	// ---- uniforms introspection ----
	const numU = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) | 0;

	function baseName(n) {
		const k = n.indexOf("[0]");
		return k >= 0 ? n.slice(0, k) : n;
	}

	function makeVecUniform(program, loc, n, isInt, isUnsigned, name) {
		let setScalar;
		if (!isInt) {
			if (n === 2) setScalar = (a, b) => gl.uniform2f(loc, a, b);
			else if (n === 3) setScalar = (a, b, c) => gl.uniform3f(loc, a, b, c);
			else setScalar = (a, b, c, d) => gl.uniform4f(loc, a, b, c, d);
		} else if (isUnsigned) {
			if (n === 2) setScalar = (a, b) => gl.uniform2ui(loc, a, b);
			else if (n === 3) setScalar = (a, b, c) => gl.uniform3ui(loc, a, b, c);
			else setScalar = (a, b, c, d) => gl.uniform4ui(loc, a, b, c, d);
		} else {
			if (n === 2) setScalar = (a, b) => gl.uniform2i(loc, a, b);
			else if (n === 3) setScalar = (a, b, c) => gl.uniform3i(loc, a, b, c);
			else setScalar = (a, b, c, d) => gl.uniform4i(loc, a, b, c, d);
		}

		let setVec;
		if (!isInt) {
			if (n === 2) setVec = (v) => gl.uniform2fv(loc, v);
			else if (n === 3) setVec = (v) => gl.uniform3fv(loc, v);
			else setVec = (v) => gl.uniform4fv(loc, v);
		} else if (isUnsigned) {
			if (n === 2) setVec = (v) => gl.uniform2uiv(loc, v);
			else if (n === 3) setVec = (v) => gl.uniform3uiv(loc, v);
			else setVec = (v) => gl.uniform4uiv(loc, v);
		} else {
			if (n === 2) setVec = (v) => gl.uniform2iv(loc, v);
			else if (n === 3) setVec = (v) => gl.uniform3iv(loc, v);
			else setVec = (v) => gl.uniform4iv(loc, v);
		}

		// lazy cache per uniform
		let l0 = -99.99, l1 = -99.99, l2 = -99.99, l3 = -99.99;

		return {
			set(a, b, c, d) {
				if (
					a === l0 &&
					b === l1 &&
					(n < 3 || c === l2) &&
					(n < 4 || d === l3)
				) return;

				l0 = a; l1 = b; l2 = c; l3 = d;
				useProgram(program);

				if (n === 2) setScalar(a, b);
				else if (n === 3) setScalar(a, b, c);
				else setScalar(a, b, c, d);
			},

			setv(v) {
				const a = v[0], b = v[1], c = v[2], d = v[3];
				if (
					a === l0 &&
					b === l1 &&
					(n < 3 || c === l2) &&
					(n < 4 || d === l3)
				) return;

				l0 = a; l1 = b; l2 = c; l3 = d;
				useProgram(program);
				setVec(v);
			}
		};
	}

	function defineVecN(uObj, name, program, loc, n, isInt) {
		const uni = makeVecUniform(program, loc, n, isInt, false, name);

		Object.defineProperty(uObj, name, {
			enumerable: true,
			get() { return uni; },
			set(v) {
				api.use();
				if (uniformsCheckEnabled) markUniform(name, uMeta);
				uni.setv(v);
			}
		});
	}

	function makeSetter(uObj, name, program, loc, type, size) {
		// arrays (simple support)
		if (size > 1) {
			if (type === gl.FLOAT) return (v) => gl.uniform1fv(loc, v);
			if (type === gl.INT || type === gl.BOOL) return (v) => gl.uniform1iv(loc, v);
			if (type === gl.UNSIGNED_INT) return (v) => gl.uniform1uiv(loc, v);
		}

		switch (type) {
			case gl.FLOAT: {
				let lF = -99.99;
				return (v) => {
					if (v === lF) return;
					lF = v;
					gl.uniform1f(loc, v);
				};
			}

			case gl.INT:
			case gl.BOOL: {
				let lI = -999999;
				return (v) => {
					const iv = v | 0;
					if (iv === lI) return;
					lI = iv;
					gl.uniform1i(loc, iv);
				};
			}

			case gl.UNSIGNED_INT: {
				let lU = 0xFFFFFFFF;
				return (v) => {
					const uv = (v >>> 0);
					if (uv === lU) return;
					lU = uv;
					gl.uniform1ui(loc, uv);
				};
			}

			// vec float
			case gl.FLOAT_VEC2: defineVecN(uObj, name, program, loc, 2, false); return null;
			case gl.FLOAT_VEC3: defineVecN(uObj, name, program, loc, 3, false); return null;
			case gl.FLOAT_VEC4: defineVecN(uObj, name, program, loc, 4, false); return null;

			// vec int/bool
			case gl.INT_VEC2:
			case gl.BOOL_VEC2: defineVecN(uObj, name, program, loc, 2, true); return null;

			case gl.INT_VEC3:
			case gl.BOOL_VEC3: defineVecN(uObj, name, program, loc, 3, true); return null;

			case gl.INT_VEC4:
			case gl.BOOL_VEC4: defineVecN(uObj, name, program, loc, 4, true); return null;

			case gl.UNSIGNED_INT_VEC2: defineVecN(uObj, name, program, loc, 2, true, true); return null;
			case gl.UNSIGNED_INT_VEC3: defineVecN(uObj, name, program, loc, 3, true, true); return null;
			case gl.UNSIGNED_INT_VEC4: defineVecN(uObj, name, program, loc, 4, true, true); return null;

			// mats
			case gl.FLOAT_MAT2: {
				const last = new Float32Array(4); last.fill(-1);
				return (v) => {
					for (let i = 0; i < 4; i++) {
						if (v[i] !== last[i]) {
							gl.uniformMatrix2fv(loc, false, v);
							last.set(v);
							return;
						}
					}
				};
			}

			case gl.FLOAT_MAT3: {
				const last = new Float32Array(9); last.fill(-1);
				return (v) => {
					for (let i = 0; i < 9; i++) {
						if (v[i] !== last[i]) {
							gl.uniformMatrix3fv(loc, false, v);
							last.set(v);
							return;
						}
					}
				};
			}

			case gl.FLOAT_MAT4: {
				const last = new Float32Array(16); last.fill(-1);
				return (v) => {
					for (let i = 0; i < 16; i++) {
						if (v[i] !== last[i]) {
							gl.uniformMatrix4fv(loc, false, v);
							last.set(v);
							return;
						}
					}
				};
			}

			// samplers uniform1i
			case gl.SAMPLER_2D:
			case gl.SAMPLER_CUBE:
			case gl.SAMPLER_3D:
			case gl.SAMPLER_2D_ARRAY:
			case gl.INT_SAMPLER_2D:
			case gl.UNSIGNED_INT_SAMPLER_2D:
			case gl.INT_SAMPLER_CUBE:
			case gl.UNSIGNED_INT_SAMPLER_CUBE: {
				let lS = -999999;
				return (v) => {
					const iv = v | 0;
					if (iv === lS) return;
					lS = iv;
					gl.uniform1i(loc, iv);
				};
			}
		}

		// fallback
		return (v) => gl.uniform1f(loc, v);
	}

	for (let i = 0; i < numU; i++) {
		const info = gl.getActiveUniform(program, i);
		if (!info) continue;
		const name = baseName(info.name);
		uMeta[name] = { set: false, type: info.type, size: info.size };
		const loc = gl.getUniformLocation(program, info.name);
		if (loc == null) continue;

		const set = makeSetter(u, name, program, loc, info.type, info.size);
		if (set === null) continue;
		if (!set) continue;

		Object.defineProperty(u, name, {
			enumerable: true,
			set(value) {
				api.use();
				if (uniformsCheckEnabled) markUniform(name, uMeta);
				set(value);
			}
		});
	}

	// ---- attributes introspection ----
	const nA = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES) | 0;
	for (let i = 0; i < nA; i++) {
		const info = gl.getActiveAttrib(program, i);
		if (!info) continue;
		const name = baseName(info.name);
		const loc = gl.getAttribLocation(program, name);
		if (loc >= 0) a[name] = loc;
	}

	// ---- fullscreen pass (gl_VertexID) ----
	function bindEmptyVao() {
		if (!emptyVao) emptyVao = gl.createVertexArray();
		bindVAO(emptyVao);
	}

	function sanitizeFS() {
		// FS must write color
		setColorMask(true, true, true, true);
		// avoid "invisible" FS from leftover scissor
		setScissor(false);
		// stabilize winding/culling for subsequent passes
		setFrontFace(gl.CCW);
		setCullFace(gl.BACK);
		// kill leftover polygonOffset from depth passes
		setPolygonOffset(false, 0, 0);
	}

	function drawFS(modeOrPreset = gl.TRIANGLES, firstOrFlags = 0, count = 3) {
		api.use();
		bindEmptyVao();
		sanitizeFS();

		// Preset path
		if (
			modeOrPreset === X.FS_COPY ||
			modeOrPreset === X.FS_BG ||
			modeOrPreset === X.FS_OVERLAY
		) {
			const preset = modeOrPreset | 0;
			const flags = firstOrFlags | 0;

			switch (preset) {
				case X.FS_BG: {
					setDepthTest(false);
					setDepthMask(false);
					setCull(true);
					setBlend("off");
					setDepthTest(true);
					setDepthFunc(gl.LEQUAL);
					setDepthMask(true);
					gl.drawArrays(gl.TRIANGLES, 0, 3);
					if (flags & X.FSF_CLEAR_DEPTH_AFTER) clearDepth(1);
					return api;
				}

				case X.FS_OVERLAY: {
					setDepthTest(false);
					setDepthMask(false);
					setCull(false);
					setBlend("alpha");
					gl.drawArrays(gl.TRIANGLES, 0, 3);
					return api;
				}

				case X.FS_COPY:
				default: {
					setDepthTest(false);
					setDepthMask(false);
					setCull(false);
					setBlend("off");
					gl.drawArrays(gl.TRIANGLES, 0, 3);
					return api;
				}
			}
		}

		gl.drawArrays(modeOrPreset, firstOrFlags | 0, count | 0);
		return api;
	}

	// ---- mesh binding / drawing ----

	function bindMesh(mesh) {
		api.use();

		let vao = vaoCache.get(mesh);
		if (!vao) {
			if (!mesh) throw new Error("bindMesh: mesh is null/undefined");

			vao = gl.createVertexArray();
			vaoCache.set(mesh, vao);

			gl.bindVertexArray(vao);

			const list = mesh.attribs;
			for (let i = 0; i < list.length; i++) {
				const d = list[i];

				const loc = a[d.name];
				if (loc == null || loc < 0) continue;

				const b = mesh.buffers[d.buffer];
				if (!b) continue;

				gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
				gl.enableVertexAttribArray(loc);
				gl.vertexAttribPointer(
					loc,
					d.size | 0,
					d.type,
					!!d.normalized,
					d.stride | 0,
					d.offset | 0
				);
				if (d.divisor) gl.vertexAttribDivisor(loc, d.divisor | 0);
			}

			const idx = mesh.index;
			if (idx) {
				const ib = mesh.buffers[idx.buffer];
				if (ib) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib.buf);
			}

			gl.bindVertexArray(null);
		}

		bindVAO(vao);
		return api;
	}

	function draw(mesh, mode = gl.TRIANGLES, first = 0, count = null, preset = 0) {
		if (uniformsCheckEnabled) checkUniforms(program, uMeta, "draw");
		if (preset) applyMeshPreset(preset);
		bindMesh(mesh);
		let n;
		if (count === null || count === undefined) n = mesh.vertexCount;
		else n = Math.max(0, Math.min(count | 0, mesh.vertexCount));
		gl.drawArrays(mode, first | 0, n);
		return api;
	}

	function drawIndexed(mesh, mode = gl.TRIANGLES, count = 0, offsetBytes = 0) {
		if (uniformsCheckEnabled) checkUniforms(program, uMeta, "drawIndexed");
		bindMesh(mesh);
		const idx = mesh.index;
		if (!idx) throw new Error("drawIndexed: mesh has no index buffer");
		const n = count ? count | 0 : mesh.indexCount;
		gl.drawElements(mode, n | 0, idx.type, offsetBytes | 0);
		return api;
	}

	const api = {
		program,
		name,
		u,
		a,

		use() {
			useProgram(program);
			return api;
		},

		uniforms(obj) {
			api.use();
			for (const k in obj) {
				if (Object.hasOwn(u, k)) {
					u[k] = obj[k];
				}
			}
			return api;
		},

		tex(samplerName, texture, unit) {
			api.use();
			texture.bind(unit);
			u[samplerName] = unit;
			return api;
		},

		bindMesh,
		draw,
		drawIndexed,
		drawFS
	};

	return api;
}

// ---------- textures ----------

function createTex2D(w, h, internalFormat, format, type, filter = gl.LINEAR) {
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);
	gl.bindTexture(gl.TEXTURE_2D, null);

	return {
		tex,
		w: w | 0,
		h: h | 0,
		bind(unit) { bindTex2D(unit, tex); return this; },
		dispose() { gl.deleteTexture(tex); return null; }
	};
}

// depth texture helper for post-proc (optional usage)
function createDepthTex2D(w, h, internalFormat, type) {
	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, gl.DEPTH_COMPONENT, type, null);
	gl.bindTexture(gl.TEXTURE_2D, null);

	return {
		tex,
		w: w | 0,
		h: h | 0,
		bind(unit) { bindTex2D(unit, tex); return this; },
		dispose() { gl.deleteTexture(tex); return null; }
	};
}

// ------------ targets / FBO -------------

function attachColorTex(fbo, tex) {
	gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
	gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	gl.readBuffer(gl.COLOR_ATTACHMENT0);
}

function checkFBOComplete(fbo) {
	const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
	if (status !== gl.FRAMEBUFFER_COMPLETE) return status;
	return gl.FRAMEBUFFER_COMPLETE;
}

function createTarget2D(w, h, candidates, filter = gl.LINEAR) {

	candidates = candidates ?? [{ internalFormat: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE }];

	// color-only target
	let lastStatus = 0;

	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];

		const colorTex = createTex2D(w, h, c.internalFormat, c.format, c.type, filter);
		const fbo = gl.createFramebuffer();

		attachColorTex(fbo, colorTex.tex);
		const status = checkFBOComplete(fbo);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);

		lastStatus = status;

		if (status === gl.FRAMEBUFFER_COMPLETE) {
			const api = {
				fbo,
				w: w | 0,
				h: h | 0,
				fmt: c,

				colorTex,
				depthRB: null,
				depthTex: null,

				bind() { bindFBO(fbo, api.w, api.h); return api; },
				unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

				bindColor(unit = 0) { colorTex.bind(unit); return api; },

				dispose() {
					if (currentFbo === fbo) currentFbo = null;
					gl.deleteFramebuffer(fbo);
					colorTex.dispose();
					return null;
				}
			};
			return api;
		}

		// failed
		gl.deleteFramebuffer(fbo);
		colorTex.dispose();
	}

	throw new Error("FBO incomplete: " + lastStatus);
}

function createTarget2DDepthRB(w, h, candidates, filter = gl.LINEAR, depthFormat = gl.DEPTH_COMPONENT16) {
	// color + depth renderbuffer (NOT sampleable)
	let lastStatus = 0;

	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];

		const colorTex = createTex2D(w, h, c.internalFormat, c.format, c.type, filter);
		const fbo = gl.createFramebuffer();

		attachColorTex(fbo, colorTex.tex);

		const depthRB = gl.createRenderbuffer();
		gl.bindRenderbuffer(gl.RENDERBUFFER, depthRB);
		gl.renderbufferStorage(gl.RENDERBUFFER, depthFormat, w, h);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRB);

		const status = checkFBOComplete(fbo);

		// cleanup binds
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.bindRenderbuffer(gl.RENDERBUFFER, null);

		lastStatus = status;

		if (status === gl.FRAMEBUFFER_COMPLETE) {
			const api = {
				fbo,
				w: w | 0,
				h: h | 0,
				fmt: c,

				colorTex,
				depthRB,
				depthTex: null,

				bind() { bindFBO(fbo, api.w, api.h); return api; },
				unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

				bindColor(unit = 0) { colorTex.bind(unit); return api; },

				dispose() {
					if (currentFbo === fbo) currentFbo = null;
					gl.deleteFramebuffer(fbo);
					gl.deleteRenderbuffer(depthRB);
					colorTex.dispose();
					return null;
				}
			};
			return api;
		}

		// failed
		gl.deleteFramebuffer(fbo);
		gl.deleteRenderbuffer(depthRB);
		colorTex.dispose();
	}

	throw new Error("FBO+DEPTH(RB) incomplete: " + lastStatus);
}

function createTarget2DDepthTex(w, h, candidates, filter = gl.LINEAR, depthIF = null, depthType = null) {
	// color + depth texture (sampleable for fog/DOF/etc.)
	// defaults:
	// - depthIF: gl.DEPTH_COMPONENT24 (often supported), fallback gl.DEPTH_COMPONENT16
	// - depthType: gl.UNSIGNED_INT for D24, gl.UNSIGNED_SHORT for D16

	let lastStatus = 0;

	const if0 = depthIF != null ? depthIF : gl.DEPTH_COMPONENT24;
	const ty0 = depthType != null ? depthType : gl.UNSIGNED_INT;

	const if1 = gl.DEPTH_COMPONENT16;
	const ty1 = gl.UNSIGNED_SHORT;

	const tries = [
		{ internalFormat: if0, type: ty0 },
		{ internalFormat: if1, type: ty1 }
	];

	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];

		for (let t = 0; t < tries.length; t++) {
			const dt = tries[t];

			const colorTex = createTex2D(w, h, c.internalFormat, c.format, c.type, filter);
			const depthTex = createDepthTex2D(w, h, dt.internalFormat, dt.type);
			const fbo = gl.createFramebuffer();

			attachColorTex(fbo, colorTex.tex);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex.tex, 0);

			const status = checkFBOComplete(fbo);

			gl.bindFramebuffer(gl.FRAMEBUFFER, null);

			lastStatus = status;

			if (status === gl.FRAMEBUFFER_COMPLETE) {
				const api = {
					fbo,
					w: w | 0,
					h: h | 0,
					fmt: c,

					colorTex,
					depthRB: null,
					depthTex,

					bind() { bindFBO(fbo, api.w, api.h); return api; },
					unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

					bindColor(unit = 0) { colorTex.bind(unit); return api; },
					bindDepth(unit = 1) { depthTex.bind(unit); return api; },

					dispose() {
						if (currentFbo === fbo) currentFbo = null;
						gl.deleteFramebuffer(fbo);
						colorTex.dispose();
						depthTex.dispose();
						return null;
					}
				};
				return api;
			}

			// failed
			gl.deleteFramebuffer(fbo);
			colorTex.dispose();
			depthTex.dispose();
		}
	}

	throw new Error("FBO+DEPTH(TEX) incomplete: " + lastStatus);
}

// ------------- density target (R16F) ---------------

function createDensityTarget(w, h, filter = gl.LINEAR) {
	// requires EXT_color_buffer_float for renderable R16F
	getExt("EXT_color_buffer_float", true);
	// linear sampling of float textures often needs OES_texture_float_linear
	// optional - can render to it without linear sampling

	const tex = createTex2D(w, h, gl.R16F, gl.RED, gl.HALF_FLOAT, filter);

	const fbo = gl.createFramebuffer();
	attachColorTex(fbo, tex.tex);

	const status = checkFBOComplete(fbo);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);

	if (status !== gl.FRAMEBUFFER_COMPLETE) {
		gl.deleteFramebuffer(fbo);
		tex.dispose();
		throw new Error("Density FBO incomplete: " + status);
	}

	const api = {
		fbo,
		w: w | 0,
		h: h | 0,
		fmt: { internalFormat: gl.R16F, format: gl.RED, type: gl.HALF_FLOAT },

		colorTex: tex,
		depthRB: null,
		depthTex: null,

		bind() { bindFBO(fbo, api.w, api.h); return api; },
		unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

		bindColor(unit = 0) { tex.bind(unit); return api; },

		dispose() {
			if (currentFbo === fbo) currentFbo = null;
			gl.deleteFramebuffer(fbo);
			tex.dispose();
			return null;
		}
	};

	return api;
}

function createDepthTarget2D(w, h, depthIF = null, depthType = null) {
	// Depth-only FBO (sampleable depth texture)
	// defaults: try D24 then fallback D16
	const if0 = depthIF != null ? depthIF : gl.DEPTH_COMPONENT24;
	const ty0 = depthType != null ? depthType : gl.UNSIGNED_INT;

	const if1 = gl.DEPTH_COMPONENT16;
	const ty1 = gl.UNSIGNED_SHORT;

	const tries = [
		{ internalFormat: if0, type: ty0 },
		{ internalFormat: if1, type: ty1 }
	];

	let lastStatus = 0;

	for (let t = 0; t < tries.length; t++) {
		const dt = tries[t];

		const depthTex = createDepthTex2D(w, h, dt.internalFormat, dt.type);
		const fbo = gl.createFramebuffer();

		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex.tex, 0);

		// depth-only
		gl.drawBuffers([gl.NONE]);
		gl.readBuffer(gl.NONE);

		const status = checkFBOComplete(fbo);

		gl.bindFramebuffer(gl.FRAMEBUFFER, null);

		lastStatus = status;

		if (status === gl.FRAMEBUFFER_COMPLETE) {
			const api = {
				fbo,
				w: w | 0,
				h: h | 0,
				depthTex,

				bind() { bindFBO(fbo, api.w, api.h); return api; },
				unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

				bindDepth(unit = 0) { depthTex.bind(unit); return api; },

				dispose() {
					if (currentFbo === fbo) currentFbo = null;
					gl.deleteFramebuffer(fbo);
					depthTex.dispose();
					return null;
				}
			};
			return api;
		}

		gl.deleteFramebuffer(fbo);
		depthTex.dispose();
	}

	throw new Error("DEPTH-ONLY FBO incomplete: " + lastStatus);
}

// ------------ misc ------------

function clearColorDepth(r, g, b, a = 1, d = 1) {
	gl.clearColor(r, g, b, a);
	gl.clearDepth(d);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
}

function clearColor(r, g, b, a = 1) {
	gl.clearColor(r, g, b, a);
	gl.clear(gl.COLOR_BUFFER_BIT);
}

function clearDepth(d = 1) {
	gl.clearDepth(d);
	gl.clear(gl.DEPTH_BUFFER_BIT);
}

function drawPoints(count) {
	gl.drawArrays(gl.POINTS, 0, count | 0);
}

function drawFullscreenTriangle() {
	if (!emptyVao) emptyVao = gl.createVertexArray();
	bindVAO(emptyVao);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ----------- buffers / meshes ------------

function createBuffer(target = gl.ARRAY_BUFFER, usage = gl.STATIC_DRAW) {
	const buf = gl.createBuffer();
	let byteCapacity = 0;

	const api = {
		buf,
		target,
		usage,

		bind() {
			gl.bindBuffer(target, buf);
			return api;
		},

		ensureBytes(bytes) {
			bytes |= 0;
			if (bytes <= byteCapacity) return api;
			gl.bindBuffer(target, buf);
			gl.bufferData(target, bytes, usage);
			byteCapacity = bytes;
			return api;
		},

		data(src, delsrc = true) {
			gl.bindBuffer(target, buf);
			gl.bufferData(target, src, usage);
			byteCapacity = src.byteLength | 0;
			if (delsrc === true) src = null;
			return api;
		},

		sub(src, countElems = 0, dstByteOffset = 0) {
			gl.bindBuffer(target, buf);
			gl.bufferSubData(target, dstByteOffset | 0, countElems ? src.subarray(0, countElems | 0) : src);
			return api;
		},

		get byteCapacity() { return byteCapacity; },

		dispose() {
			gl.deleteBuffer(buf);
			return null;
		}
	};

	return api;
}

function createMesh() {
	const buffers = Object.create(null);
	const attribs = [];
	let index = null;
	let vertexCount = 0;
	let indexCount = 0;

	const api = {
		buffers,
		attribs,

		addBuffer(name, target = gl.ARRAY_BUFFER, usage = gl.STATIC_DRAW) {
			const b = createBuffer(target, usage);
			b.name = name;
			buffers[name] = b;
			return b;
		},

		addAttrib(d) {
			attribs.push({
				name: d.name,
				buffer: d.buffer,
				size: d.size | 0,
				type: d.type == null ? gl.FLOAT : d.type,
				normalized: !!d.normalized,
				stride: d.stride | 0,
				offset: d.offset | 0,
				divisor: d.divisor | 0
			});
			return api;
		},

		setIndex({ buffer, type = gl.UNSIGNED_SHORT, count = 0 }) {
			index = { buffer, type };
			indexCount = count | 0;
			return api;
		},

		setVertexCount(n) { vertexCount = n | 0; return api; },
		setIndexCount(n) { indexCount = n | 0; return api; },

		get vertexCount() { return vertexCount; },
		get index() { return index; },
		get indexCount() { return indexCount; },

		dispose() {
			for (const k in buffers) buffers[k].dispose();
			attribs.length = 0;
			index = null;
			vertexCount = 0;
			indexCount = 0;
			return null;
		}
	};

	return api;
}

function getMaxSamples() {
	return gl ? (gl.getParameter(gl.MAX_SAMPLES) | 0) : 0;
}

function createTarget2DMSAA(w, h, samples = 4) {
	const maxS = gl.getParameter(gl.MAX_SAMPLES) | 0;
	const s = Math.min(samples | 0, Math.max(1, maxS));

	const fbo = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

	const colorRB = gl.createRenderbuffer();
	gl.bindRenderbuffer(gl.RENDERBUFFER, colorRB);
	gl.renderbufferStorageMultisample(gl.RENDERBUFFER, s, gl.RGBA8, w, h);
	gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRB);

	const depthRB = gl.createRenderbuffer();
	gl.bindRenderbuffer(gl.RENDERBUFFER, depthRB);
	gl.renderbufferStorageMultisample(gl.RENDERBUFFER, s, gl.DEPTH_COMPONENT16, w, h);
	gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRB);

	gl.bindRenderbuffer(gl.RENDERBUFFER, null);

	const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);

	if (status !== gl.FRAMEBUFFER_COMPLETE) {
		gl.deleteRenderbuffer(colorRB);
		gl.deleteRenderbuffer(depthRB);
		gl.deleteFramebuffer(fbo);
		throw new Error("MSAA FBO incomplete: " + status);
	}

	const api = {
		fbo,
		w: w | 0,
		h: h | 0,
		samples: s,
		colorRB,
		depthRB,

		bind() { bindFBO(fbo, api.w, api.h); return api; },
		unbind() { bindFBO(null, canvas.width, canvas.height); return api; },

		dispose() {
			if (currentFbo === fbo) currentFbo = null;
			gl.deleteRenderbuffer(colorRB);
			gl.deleteRenderbuffer(depthRB);
			gl.deleteFramebuffer(fbo);
			return null;
		}
	};
	return api;
}

function resolveMSAA(srcMSAA, dstTarget) {
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcMSAA.fbo);
	gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstTarget.fbo);
	gl.blitFramebuffer(
		0, 0, srcMSAA.w, srcMSAA.h,
		0, 0, dstTarget.w, dstTarget.h,
		gl.COLOR_BUFFER_BIT,
		gl.NEAREST
	);
	gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
	gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
}

function createTargetColor2D(w, h, filter = gl.LINEAR) {

	if (!gl) throw new Error("createTargetColor2D: gl not initialized");
	if (!gl.createTexture) throw new Error("createTargetColor2D: invalid gl context");

	const tex = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, tex);

	// Force "no mipmaps" completeness
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);

	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

	// Allocate level 0
	gl.texImage2D(
		gl.TEXTURE_2D,
		0,
		gl.RGBA8,
		w,
		h,
		0,
		gl.RGBA,
		gl.UNSIGNED_BYTE,
		null
	);

	let err = gl.getError();
	if (err) throw new Error("createTargetColor2D: texImage2D error " + err);

	const fbo = gl.createFramebuffer();
	gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

	err = gl.getError();
	if (err) throw new Error("createTargetColor2D: framebufferTexture2D error " + err);

	const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

	// Debug: print some state if incomplete
	if (status !== gl.FRAMEBUFFER_COMPLETE) {
		const minF = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER);
		const maxL = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL);
		const baseL = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.bindTexture(gl.TEXTURE_2D, null);
		throw new Error(
			"Color FBO incomplete: " + status +
			" (minFilter=" + minF + " baseLevel=" + baseL + " maxLevel=" + maxL + ")"
		);
	}

	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	gl.bindTexture(gl.TEXTURE_2D, null);

	return {
		w, h,
		fbo,
		colorTex: tex,
		bind() { bindFBO(fbo, w, h); },
		unbind() { gl.bindFramebuffer(gl.FRAMEBUFFER, null); },
		dispose() {
			gl.deleteTexture(tex);
			gl.deleteFramebuffer(fbo);
			return null;
		}
	};
}

function setColorMask(r, g, b, a) {
	r = !!r; g = !!g; b = !!b; a = !!a;
	if (r === cmR && g === cmG && b === cmB && a === cmA) return;
	cmR = r; cmG = g; cmB = b; cmA = a;
	gl.colorMask(r, g, b, a);
}

function fboStatusToString(status) {
	switch (status) {
		case 0: return "0";
		case 36053: return "FRAMEBUFFER_COMPLETE"; // gl.FRAMEBUFFER_COMPLETE
		case 36054: return "FRAMEBUFFER_INCOMPLETE_ATTACHMENT";
		case 36055: return "FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT";
		case 36057: return "FRAMEBUFFER_INCOMPLETE_DIMENSIONS";
		case 36061: return "FRAMEBUFFER_UNSUPPORTED";
		case 36059: return "FRAMEBUFFER_INCOMPLETE_MULTISAMPLE";
		default: return "STATUS_" + status;
	}
}

function assertFBOComplete(target = null, label = "") {
	if (!gl) throw new Error("GL.debug.assertFBOComplete: gl not initialized");

	// target can be:
	// - null => current bound framebuffer (your cached currentFbo)
	// - api returned by createTarget* (has .fbo)
	// - raw WebGLFramebuffer (internal usage)
	let fbo = null;

	if (target === null) {
		fbo = currentFbo; // might be null => default framebuffer
	} else if (target && target.fbo) {
		fbo = target.fbo;
	} else {
		fbo = target;
	}

	// bind the framebuffer we want to validate, then restore
	const prev = currentFbo;
	gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
	const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

	// restore previous binding using your cached helper (keeps viewport stable)
	if (prev !== fbo) {
		// restore with cached bindFBO to keep cache coherent
		// (we don't know w/h here; safest: just raw bind + cache fix)
		gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
		currentFbo = prev;
	}

	if (status !== gl.FRAMEBUFFER_COMPLETE) {
		throw new Error(
			"FBO incomplete"
			+ (label ? " [" + label + "]" : "")
			+ ": " + fboStatusToString(status)
			+ " (" + status + ")"
		);
	}

	const err = gl.getError();
	if (err) {
		throw new Error(
			"GL error after FBO check"
			+ (label ? " [" + label + "]" : "")
			+ ": " + err
		);
	}

	return true;
}

// =============== PUBLIC API ================

export const GL = {
	// init / gl context / enums
	init,
	get gl() { return gl; },
	get enums() { return enums; },

	// ext
	ext: { get: getExt },

	// state
	state: {
		setBlend,
		setDepthTest,
		setDepthFunc,
		setDepthMask,
		setColorMask,
		setCull,
		setCullFace,
		setFrontFace,
		setPolygonOffset,
		setScissor,
		setScissorRect,
		resetDefaults,

		// optional helper for line overlay pass
		overlayLines(depthFuncEnum) {
			setDepthTest(true);
			setDepthFunc(depthFuncEnum == null ? gl.LEQUAL : (depthFuncEnum | 0));
			setDepthMask(false);
			setBlend("alpha");
		}
	},

	// programs
	link,
	createProgram,
	useProgram,

	// textures / targets
	createTex2D,
	createDepthTex2D,
	createTarget2D,
	createTargetColor2D,
	createTarget2DDepthRB,
	createTarget2DDepthTex,
	createTarget2DMSAA,
	createDensityTarget,
	createDepthTarget2D,
	resolveMSAA,
	getMaxSamples,
	beginDepthPass,

	// draws
	clearColorDepth,
	clearColor,
	clearDepth,
	drawPoints,
	drawFullscreenTriangle,

	// buffers / meshes
	createBuffer,
	createMesh,

	// low-level bind
	bindVAO,
	bindFBO,

	debug: {
		assertFBOComplete,
	}

};