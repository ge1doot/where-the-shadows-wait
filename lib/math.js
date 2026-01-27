/**
 * math.js
 *
 * Minimal vector/matrix utilities for this project.
 *
 * Conventions:
 * - Vectors are Float32Array (Vec2/Vec3/Vec4).
 * - Mat4 is compatible with glMatrix / WebGL: column-major storage.
 *   Indices layout (column-major):
 *     [ 0  4  8 12 ]
 *     [ 1  5  9 13 ]
 *     [ 2  6 10 14 ]
 *     [ 3  7 11 15 ]
 *
 * This matches GLSL mat4 uniforms (no transpose needed).
 *
 * Design goals:
 * - No allocations in hot paths (use createScratch() for reusable temporaries).
 * - Small, explicit helpers (only what the renderer needs).
 */


// Vectors are Float32Array for predictable memory layout and fast upload to WebGL.
// Most ops follow the "out" style: functions write into an existing array to avoid allocations.
export const Vec2 = {
	create(x = 0, y = 0) {
		const n = new Float32Array(2);
		n[0] = x;
		n[1] = y;
		return n;
	},
	set(o, x, y) {
		o[0] = x;
		o[1] = y;
		return o;
	},
	copy(o, a) {
		o[0] = a[0];
		o[1] = a[1];
		return o;
	},
	clone(a) {
		return Vec2.create(a[0], a[1]);
	}
};

export const Vec3 = {

	create(x = 0, y = 0, z = 0) {
		const n = new Float32Array(3);
		n[0] = x;
		n[1] = y;
		n[2] = z;
		return n;
	},

	createFrom(v) {
		const n = Float32Array.from(v);
		return n;
	},

	set(o, x, y, z) {
		o[0] = x;
		o[1] = y;
		o[2] = z;
		return o;
	},

	copy(o, a) {
		o[0] = a[0];
		o[1] = a[1];
		o[2] = a[2];
		return o;
	},

	clone(a) {
		return Vec3.create(a[0], a[1], a[2]);
	},

	// Transform point by a column-major mat4 (affine, w=1).
	// out = M * [x y z 1]
	transform(out, m, p) {
		const x = p[0],	y = p[1], z = p[2];
		out[0] = x * m[0] + y * m[4] + z * m[8] + m[12];
		out[1] = x * m[1] + y * m[5] + z * m[9] + m[13];
		out[2] = x * m[2] + y * m[6] + z * m[10] + m[14];
		return out;
	},

	sub(out, a, b) {
		out[0] = a[0] - b[0];
		out[1] = a[1] - b[1];
		out[2] = a[2] - b[2];
		return out;
	},

	cross(out, a, b) {
		const x = a[1] * b[2] - a[2] * b[1];
		const y = a[2] * b[0] - a[0] * b[2];
		const z = a[0] * b[1] - a[1] * b[0];
		out[0] = x;
		out[1] = y;
		out[2] = z;
		return out;
	},

	normalize(out, a) {
		const len = Math.hypot(a[0], a[1], a[2]) || 1.0;
		out[0] = a[0] / len;
		out[1] = a[1] / len;
		out[2] = a[2] / len;
		return out;
	},

	dot(a, b) {
		return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
	},

	negative(out) {
		out[0] = -out[0];
		out[1] = -out[1];
		out[2] = -out[2];
		return out;
	},
	
	// Convert a direction defined in view space (camera space) into world space
	// using the inverse-view rotation part (column-major basis).
	// Translation is ignored; output is normalized.
	// Used to keep an artistic sun direction stable relative to the camera.
	fromViewFixed(out, camV, Lvs) {
		const x = Lvs[0], y = Lvs[1], z = Lvs[2];
		out[0] = camV[0] * x + camV[4] * y + camV[8]  * z;
		out[1] = camV[1] * x + camV[5] * y + camV[9]  * z;
		out[2] = camV[2] * x + camV[6] * y + camV[10] * z;
		this.normalize(out, out);
		return out;
	}
	  
};

export const Vec4 = {
	create(x = 0, y = 0, z = 0, w = 0) {
		const n = new Float32Array(4);
		n[0] = x;
		n[1] = y;
		n[2] = z;
		n[3] = w;
		return n;
	},
	set(o, x, y, z, w) {
		o[0] = x;
		o[1] = y;
		o[2] = z;
		o[3] = w;
		return o;
	},
	copy(o, a) {
		o[0] = a[0];
		o[1] = a[1];
		o[2] = a[2];
		o[3] = a[3];
		return o;
	},
	clone(a) {
		return Vec4.create(a[0], a[1], a[2], a[3]);
	}
};

// Scratch allocator: pre-alloc reusable vectors/matrices by name.
// This avoids per-frame allocations in render / camera / AO code.
export function createScratch() {

	const s = {
		v2: {},
		v3: {},
		m4: {}
	};

	s.addV2 = (name) => {
		if (s.v2[name]) throw new Error(`scratch v2 already exists: ${name}`);
		return (s.v2[name] = new Float32Array(2));
	};

	s.addV3 = (name) => {
		if (s.v3[name]) throw new Error(`scratch v3 already exists: ${name}`);
		return (s.v3[name] = new Float32Array(3));
	};

	s.addM4 = (name) => {
		if (s.m4[name]) throw new Error(`scratch m4 already exists: ${name}`);
		const m = new Float32Array(16);
		m[0] = m[5] = m[10] = m[15] = 1;
		return (s.m4[name] = m);
	};

	// --- batch helpers ---
	// s.addV3s("a","b") returns the dictionary (s.v3) for convenient destructuring.
	s.addV2s = (...names) => {
		for (const n of names) s.v2[n] = s.addV2(n);
		return s.v2;
	}
	s.addV3s = (...names) => {
		for (const n of names) s.v3[n] = s.addV3(n);
		return s.v3;
	}
	s.addM4s = (...names) => {
		for (const n of names) s.m4[n] = s.addM4(n);
		return s.m4;
	}

	return s;
}

// Mat4 implementation derived from glMatrix-style code.
// Column-major, WebGL-friendly.
// IMPORTANT: multiply(out, a, b) computes out = a * b (same convention as glMatrix).
// In this project we typically build VP as: VP = P * V
export const Mat4 = {

	create() {
		const out = new Float32Array(16);
		out[0] = 1;
		out[5] = 1;
		out[10] = 1;
		out[15] = 1;
		return out;
	},

	setIdentity(out) {
		out[0] = 1;
		out[1] = 0;
		out[2] = 0;
		out[3] = 0;
		out[4] = 0;
		out[5] = 1;
		out[6] = 0;
		out[7] = 0;
		out[8] = 0;
		out[9] = 0;
		out[10] = 1;
		out[11] = 0;
		out[12] = 0;
		out[13] = 0;
		out[14] = 0;
		out[15] = 1;
		return out;
	},

	copy(out, a) {
		out.set(a);
		return out;
	},

	// out = a * b (column-major). Safe when out === a or out === b? (not guaranteed here).
	multiply(out, a, b) {
		const o = out;

		const a00 = a[0],
			a01 = a[1],
			a02 = a[2],
			a03 = a[3];
		const a10 = a[4],
			a11 = a[5],
			a12 = a[6],
			a13 = a[7];
		const a20 = a[8],
			a21 = a[9],
			a22 = a[10],
			a23 = a[11];
		const a30 = a[12],
			a31 = a[13],
			a32 = a[14],
			a33 = a[15];

		let b0, b1, b2, b3;

		b0 = b[0];
		b1 = b[1];
		b2 = b[2];
		b3 = b[3];
		o[0] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
		o[1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
		o[2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
		o[3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

		b0 = b[4];
		b1 = b[5];
		b2 = b[6];
		b3 = b[7];
		o[4] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
		o[5] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
		o[6] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
		o[7] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

		b0 = b[8];
		b1 = b[9];
		b2 = b[10];
		b3 = b[11];
		o[8] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
		o[9] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
		o[10] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
		o[11] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

		b0 = b[12];
		b1 = b[13];
		b2 = b[14];
		b3 = b[15];
		o[12] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
		o[13] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
		o[14] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
		o[15] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

		return o;
	},

	invert(out, m) {
		const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
		const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
		const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
		const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

		const b00 = a00 * a11 - a01 * a10;
		const b01 = a00 * a12 - a02 * a10;
		const b02 = a00 * a13 - a03 * a10;
		const b03 = a01 * a12 - a02 * a11;
		const b04 = a01 * a13 - a03 * a11;
		const b05 = a02 * a13 - a03 * a12;
		const b06 = a20 * a31 - a21 * a30;
		const b07 = a20 * a32 - a22 * a30;
		const b08 = a20 * a33 - a23 * a30;
		const b09 = a21 * a32 - a22 * a31;
		const b10 = a21 * a33 - a23 * a31;
		const b11 = a22 * a33 - a23 * a32;

		let det =
			b00 * b11 -
			b01 * b10 +
			b02 * b09 +
			b03 * b08 -
			b04 * b07 +
			b05 * b06;

		if (!det) return null;
		det = 1.0 / det;

		out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
		out[1] = (-a01 * b11 + a02 * b10 - a03 * b09) * det;
		out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
		out[3] = (-a21 * b05 + a22 * b04 - a23 * b03) * det;

		out[4] = (-a10 * b11 + a12 * b08 - a13 * b07) * det;
		out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
		out[6] = (-a30 * b05 + a32 * b02 - a33 * b01) * det;
		out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;

		out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
		out[9] = (-a00 * b10 + a01 * b08 - a03 * b06) * det;
		out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
		out[11] = (-a20 * b04 + a21 * b02 - a23 * b00) * det;

		out[12] = (-a10 * b09 + a11 * b07 - a12 * b06) * det;
		out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
		out[14] = (-a30 * b03 + a31 * b01 - a32 * b00) * det;
		out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;

		return out;
	},

	// Perspective projection matrix (OpenGL/WebGL clip space, z in [-1..1] after divide).
	perspective(out, fovDeg, aspect, near, far) {
		const fov = (fovDeg * Math.PI) / 180;
		const f = 1.0 / Math.tan(fov * 0.5);
		const nf = 1 / (near - far);

		out[0] = f / aspect;
		out[1] = 0;
		out[2] = 0;
		out[3] = 0;
		out[4] = 0;
		out[5] = f;
		out[6] = 0;
		out[7] = 0;
		out[8] = 0;
		out[9] = 0;
		out[10] = (far + near) * nf;
		out[11] = -1;
		out[12] = 0;
		out[13] = 0;
		out[14] = 2 * far * near * nf;
		out[15] = 0;
		return out;
	},

	// Orthographic projection matrix (OpenGL/WebGL clip space).
	ortho(out, left, right, bottom, top, near, far) {
		const lr = 1 / (left - right);
		const bt = 1 / (bottom - top);
		const nf = 1 / (near - far);

		out[0] = -2 * lr;
		out[1] = 0;
		out[2] = 0;
		out[3] = 0;
		out[4] = 0;
		out[5] = -2 * bt;
		out[6] = 0;
		out[7] = 0;
		out[8] = 0;
		out[9] = 0;
		out[10] = 2 * nf;
		out[11] = 0;
		out[12] = (left + right) * lr;
		out[13] = (top + bottom) * bt;
		out[14] = (far + near) * nf;
		out[15] = 1;
		return out;
	},

	// View matrix (right-handed): camera looks from eye to center.
	// Produces a standard OpenGL lookAt in column-major format.
	lookAt(out, eye, center, up) {
		let x0, x1, x2, y0, y1, y2, z0, z1, z2, len;

		const eyex = eye[0],
			eyey = eye[1],
			eyez = eye[2];
		const upx = up[0],
			upy = up[1],
			upz = up[2];
		const centerx = center[0],
			centery = center[1],
			centerz = center[2];

		z0 = eyex - centerx;
		z1 = eyey - centery;
		z2 = eyez - centerz;
		len = 1 / Math.hypot(z0, z1, z2);
		z0 *= len;
		z1 *= len;
		z2 *= len;

		x0 = upy * z2 - upz * z1;
		x1 = upz * z0 - upx * z2;
		x2 = upx * z1 - upy * z0;
		len = Math.hypot(x0, x1, x2);
		if (!len) {
			x0 = 0;
			x1 = 0;
			x2 = 0;
		} else {
			len = 1 / len;
			x0 *= len;
			x1 *= len;
			x2 *= len;
		}

		y0 = z1 * x2 - z2 * x1;
		y1 = z2 * x0 - z0 * x2;
		y2 = z0 * x1 - z1 * x0;
		len = Math.hypot(y0, y1, y2);
		if (!len) {
			y0 = 0;
			y1 = 0;
			y2 = 0;
		} else {
			len = 1 / len;
			y0 *= len;
			y1 *= len;
			y2 *= len;
		}

		out[0] = x0;
		out[1] = y0;
		out[2] = z0;
		out[3] = 0;
		out[4] = x1;
		out[5] = y1;
		out[6] = z1;
		out[7] = 0;
		out[8] = x2;
		out[9] = y2;
		out[10] = z2;
		out[11] = 0;
		out[12] = -(x0 * eyex + x1 * eyey + x2 * eyez);
		out[13] = -(y0 * eyex + y1 * eyey + y2 * eyez);
		out[14] = -(z0 * eyex + z1 * eyey + z2 * eyez);
		out[15] = 1;

		return out;
	}
};

// Deterministic PRNG (Park–Miller / "minimal standard").
// Used for temporal AO accumulation and soft-shadow jitter.
// Determinism makes renders reproducible and avoids Math.random() variability across engines.
let seed = 1;

export function srand(s) {
  seed = s | 0;
}

export function random() {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
}

// Jittered sun direction for soft shadows.
// NOTE: Y component is clamped using a fixed SUN[1] to avoid "sun below ground"
// when the camera goes overhead (artistic constraint, not physically correct).
export function randomDirectionSun(out, sunDirW, amp, SUN) {
	const j = amp * random();
	out[0] = (-amp * 0.5) + sunDirW[0] + j;
	out[1] = (-amp * 0.5) + SUN[1] + j;
	out[2] = (-amp * 0.5) + sunDirW[2] + j;
	
	return out;
}

// Note: this file intentionally does not try to be a full math library.
// It only contains the ops needed by the renderer, keeping code size and mental load low.