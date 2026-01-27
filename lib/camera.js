/**
 * camera.js
 *
 * Two camera models:
 * - OrbitCamera: interactive turntable/orbit camera with pan + dolly, plus optional "ground" constraints.
 * - OrthoLightTight: tight-fit orthographic light camera (for shadow/AO depth), stabilized in texel space.
 *
 * Design goals:
 * - Zero allocations per frame (reused vectors/matrices)
 * - Predictable UX (clamped pitch, bounded pan, optional "never go underground")
 * - Stable light projection (optional texel snapping to reduce shimmering)
 */

import {
	Vec3,
	Mat4
} from "./math.js";

const DEG = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

export function createOrbitCamera(params = {}) {

	// ---- setup ----
	// Orbit camera parameters:
	// - yaw/pitch: degrees (turntable)
	// - radius: orbit distance around pivot
	// - pivot: orbit center in world space
	// - pan: additional translation applied in view basis (screen-space pan)
	// - stopPitch: pitch clamp in degrees (prevents gimbal flips)
	// - stopPan: optional clamp on pan (X and Y limits)
	// - groundY + minEyeY: optional constraint to keep the camera above a ground plane
	//   (prevents the light from going below horizon / avoids "underground" views)

	const fovDeg = params.fovDeg ?? 60;
	const near = params.near ?? 0.01;
	const far = params.far ?? 100;
	const yawDeg = (params.yawDeg ?? params.yaw ?? 0);
	const pitchDeg = (params.pitchDeg ?? params.pitch ?? 20);
	const radius = params.radius ?? 5;
	const minRadius = params.minRadius ?? 0.01;
	const maxRadius = params.maxRadius ?? 40;
	const stopPitch = params.stopPitch ?? [-90, 90];
	const stopPan = params.stopPan ?? [null, null];
	const groundY = params.groundY ?? 0;
	const minEyeY = params.minEyeY ?? 1.2; // above ground, minEyeY=null to "disable"

	// pivot (orbit center)
	const pivot = Vec3.create(0, 0, 0);

	// Camera state (public fields):
	// - V: view matrix
	// - P: projection matrix
	// - VP: combined projection * view
	// - iV / iVP: inverses (computed on demand; used for rays / transforms)
	const cam = {

		fovDeg,
		near,
		far,
		groundY,
		minEyeY,
		stopPitch: [stopPitch[0], stopPitch[1]],
		stopPan: [stopPan[0], stopPan[1]],
		minRadius,
		maxRadius,
		yawDeg,
		pitchDeg,
		radius,
		pivot,
		pan: Vec3.create(0, 0, 0),
		target: Vec3.create(),
		eye: Vec3.create(0, 0, 1),
		up: Vec3.create(0, 1, 0),
		V: Mat4.create(),
		P: Mat4.create(),
		VP: Mat4.create(),
		iVP: Mat4.create(),
		iV: Mat4.create(),
		// api
		frame,
		invVP,
		invV,
		applyRotatePixels,
		applyPanPixels,
		applyDolly,
		updateClipFromBounds,
		// helpers
		resetPan() { cam.pan[0] = cam.pan[1] = cam.pan[2] = 0; },
		setPivot(x, y, z) { cam.pivot[0] = x; cam.pivot[1] = y; cam.pivot[2] = z; },
	};

	function pitchMinRad() { return (cam.stopPitch[0] ?? -89) * DEG; }
	function pitchMaxRad() { return (cam.stopPitch[1] ?? +89) * DEG; }

	function yawRad() { return cam.yawDeg * DEG; }
	function pitchRad() { return cam.pitchDeg * DEG; }

	// Ground constraint helpers:
	// minEyeAbsY() is the absolute minimum allowed camera eye height.
	// (groundY + minEyeY), or disabled when minEyeY == null.
	function minEyeAbsY() {
		if (cam.minEyeY == null) return -Infinity;
		return cam.groundY + cam.minEyeY;
	}

	function updateTarget() {
		cam.target[0] = cam.pivot[0] + cam.pan[0];
		cam.target[1] = cam.pivot[1] + cam.pan[1];
		cam.target[2] = cam.pivot[2] + cam.pan[2];
	}

	function updateEyeFromAngles() {
		const yaw = yawRad();
		const pitch = pitchRad();

		const cp = Math.cos(pitch), sp = Math.sin(pitch);
		const cy = Math.cos(yaw), sy = Math.sin(yaw);

		cam.eye[0] = cam.target[0] + cam.radius * (cp * cy);
		cam.eye[1] = cam.target[1] + cam.radius * (sp);
		cam.eye[2] = cam.target[2] + cam.radius * (cp * sy);
	}

	function violatesGround(eyeY) {
		return eyeY < minEyeAbsY();
	}

	function clampPitchDeg() {
		const p = clamp(pitchRad(), pitchMinRad(), pitchMaxRad());
		cam.pitchDeg = p / DEG;
	}

	function setPerspective(aspect) {
		Mat4.perspective(cam.P, cam.fovDeg, aspect, cam.near, cam.far);
	}

	function invVP() {
		return Mat4.invert(cam.iVP, cam.VP);
	}

	function invV() {
		return Mat4.invert(cam.iV, cam.V);
	}

	function enforceMinEyeY() {

		if (cam.minEyeY == null) return false;
		const targetY = cam.pivot[1] + cam.pan[1];
		const eyeY = targetY + cam.radius * Math.sin(pitchRad());
		const minY = cam.groundY + cam.minEyeY;

		if (eyeY < minY) {
			cam.pan[1] += (minY - eyeY);
			return true;
		}
		return false;
	}

	// --- public: rotate from pixel deltas ---
	function applyRotatePixels(dxPx, dyPx, yawSpeedRadPerPx, pitchSpeedRadPerPx) {

		// Rotate from pointer deltas.
		// Guarantees:
		// - pitch is clamped (stopPitch)
		// - if ground constraint is enabled, rotation cannot move the eye below minEyeAbsY()
		// This prevents "sun below ground" scenarios when the camera crosses overhead.

		const oldYaw = yawRad();
		const oldPitch = pitchRad();

		let nyaw = oldYaw + dxPx * yawSpeedRadPerPx;
		let npitch = oldPitch + dyPx * pitchSpeedRadPerPx;
		npitch = clamp(npitch, pitchMinRad(), pitchMaxRad());

		// Preview the new pitch to check the eye height before committing.
		// If the new pitch would violate the ground constraint, we clamp it to the limit.

		updateTarget();
		const sp = Math.sin(npitch);
		const eyeY = cam.target[1] + cam.radius * sp;

		if (violatesGround(eyeY)) {
			const dy = minEyeAbsY() - cam.target[1];
			const s = dy / cam.radius;
			if (s >= 1.0) {
				npitch = oldPitch;
			} else {
				const need = Math.asin(s);
				npitch = Math.max(need, pitchMinRad());
			}
		}

		// commit
		cam.yawDeg = nyaw / DEG;
		cam.pitchDeg = npitch / DEG;
		enforceMinEyeY();
	}

	// --- public: pan from pixel deltas using view basis (screen right/up) ---
	function applyPanPixels(dxPx, dyPx, worldPerPixel, maxUp = null) {

		// Pan from screen deltas.
		// Uses the current view matrix basis to map screen-space motion to world-space pan:
		// - right vector from V
		// - up vector from V
		// Then applies optional clamps (stopPan) and optional "keep eye above ground".

		const rx = cam.V[0], ry = cam.V[4], rz = cam.V[8];
		const ux = cam.V[1], uy = cam.V[5], uz = cam.V[9];
		const dX = (-dxPx * rx + dyPx * ux) * worldPerPixel;
		const dY = (-dxPx * ry + dyPx * uy) * worldPerPixel;
		const dZ = (-dxPx * rz + dyPx * uz) * worldPerPixel;
		const px = cam.pan[0] + dX;
		const py = cam.pan[1] + dY;
		const pz = cam.pan[2] + dZ;

		// optional vertical pan stop
		let npy = py;
		const upStop = (maxUp ?? cam.stopPan[1]);
		if (upStop != null) {
			npy = clamp(npy, -upStop, +upStop);
		}

		// commit preview
		cam.pan[0] = px;
		cam.pan[1] = npy;
		cam.pan[2] = pz;

		// world X clamp
		const maxRightX = cam.stopPan[0];
		if (maxRightX != null) {
			const tx = cam.pivot[0] + cam.pan[0];
			const clampedTx = clamp(tx, -maxRightX, +maxRightX);
			cam.pan[0] += (clampedTx - tx);
		}

	}

	const _applyPanPixels = applyPanPixels;
	cam.applyPanPixels = function (dxPx, dyPx, worldPerPixel, maxUp = null) {

		const oldPanY = cam.pan[1];

		_applyPanPixels(dxPx, dyPx, worldPerPixel, maxUp);

		if (cam.minEyeY != null) {
			updateTarget();
			const eyeY = cam.target[1] + cam.radius * Math.sin(pitchRad());
			if (violatesGround(eyeY)) {
				cam.pan[1] = oldPanY;
			}
		}
	};

	// --- public: dolly (BLOCK at ground) ---
	function applyDolly(d, speed = 0.1) {

		const r = cam.radius;
		const step = d * speed * (0.5 + 0.5 * clamp(r / 8.0, 0.0, 1.0));

		const yaw = yawRad();
		const pitch = pitchRad();
		const cp = Math.cos(pitch);
		const cy = Math.cos(yaw), sy = Math.sin(yaw);

		const dx = cp * cy;
		const dz = cp * sy;

		let fx = -dx, fz = -dz;
		const fl = Math.hypot(fx, fz) || 1.0;
		fx /= fl; fz /= fl;

		if (step > 0) {
			cam.radius = clamp(cam.radius + step, cam.minRadius, cam.maxRadius);
			enforceMinEyeY();
			return;
		}

		const want = cam.radius + step;
		if (want >= cam.minRadius) {
			cam.radius = want;
			enforceMinEyeY();
			return;
		}

		const stepToMin = cam.minRadius - cam.radius;
		const remaining = step - stepToMin;  
		cam.radius = cam.minRadius;

		const move = -remaining;
		cam.pan[0] += fx * move;
		cam.pan[2] += fz * move;

		enforceMinEyeY();
	}

	// call when camera moved (rotate/pan/dolly) or on resize
	function updateClipFromBounds(bounds, opts = {}) {
		const r = cam.radius;
		const br = bounds.radius;

		const farMargin = opts.farMargin ?? br * 0.5;
		const far = Math.min(opts.farMax ?? 2000, r + br * 2.0 + farMargin);
		const ratioMax = opts.ratioMax ?? 3000;
		const nearMinAbs = opts.nearMinAbs ?? 0.02;
		const near = Math.max(nearMinAbs, far / ratioMax);

		cam.near = near;
		cam.far = far;
	}

	function updateView(aspect) {
		setPerspective(aspect);
		updateTarget();
		updateEyeFromAngles();
		Mat4.lookAt(cam.V, cam.eye, cam.target, cam.up);
		Mat4.multiply(cam.VP, cam.P, cam.V);
	}

	function frame(aspect) {
		clampPitchDeg();
		cam.radius = clamp(cam.radius, cam.minRadius, cam.maxRadius);
		updateView(aspect);
		return cam.VP;
	}

	// init
	clampPitchDeg();
	return cam;
}

export function createOrthoLightTight(shadowRes = 2048) {
  const eye = Vec3.create(0, 0, 0);
  const up = Vec3.create(0, 1, 0);
  const center = Vec3.create(0, 0, 0);

  const V = Mat4.create();
  const P = Mat4.create();
  const VP = Mat4.create();

  let radius = 1;

  // scratch (zéro alloc)
  const corners = new Float32Array(24); // 8*3
  const tmp4 = new Float32Array(4);

  function mulMat4Vec4(out4, M, x, y, z, w) {
    out4[0] = M[0]*x + M[4]*y + M[8]*z  + M[12]*w;
    out4[1] = M[1]*x + M[5]*y + M[9]*z  + M[13]*w;
    out4[2] = M[2]*x + M[6]*y + M[10]*z + M[14]*w;
    out4[3] = M[3]*x + M[7]*y + M[11]*z + M[15]*w;
    return out4;
  }

  function fillCorners(aabb) {
    const x0=aabb.x0, y0=aabb.y0, z0=aabb.z0;
    const x1=aabb.x1, y1=aabb.y1, z1=aabb.z1;
    let i=0;
    corners[i++]=x0; corners[i++]=y0; corners[i++]=z0;
    corners[i++]=x1; corners[i++]=y0; corners[i++]=z0;
    corners[i++]=x0; corners[i++]=y1; corners[i++]=z0;
    corners[i++]=x1; corners[i++]=y1; corners[i++]=z0;
    corners[i++]=x0; corners[i++]=y0; corners[i++]=z1;
    corners[i++]=x1; corners[i++]=y0; corners[i++]=z1;
    corners[i++]=x0; corners[i++]=y1; corners[i++]=z1;
    corners[i++]=x1; corners[i++]=y1; corners[i++]=z1;
  }

  function update(boundsSphere, aabb, sunDirW, opts) {
    const c = boundsSphere.center;
    const rSphere = boundsSphere.radius;
    radius = rSphere;

    // normalize sunDir
    const dl = Math.hypot(sunDirW[0], sunDirW[1], sunDirW[2]) || 1;
    const dx = sunDirW[0]/dl, dy = sunDirW[1]/dl, dz = sunDirW[2]/dl;

    center[0]=c[0]; center[1]=c[1]; center[2]=c[2];

    // distance suffisante (on peut garder rSphere*2)
    const dist = rSphere * 2.0;
    eye[0]=c[0] + dx*dist;
    eye[1]=c[1] + dy*dist;
    eye[2]=c[2] + dz*dist;

    // up stable
    const ay = Math.abs(dy);
    if (ay > 0.99) { up[0]=1; up[1]=0; up[2]=0; }
    else           { up[0]=0; up[1]=1; up[2]=0; }

    Mat4.lookAt(V, eye, center, up);

    // project AABB corners in light-view
    fillCorners(aabb);

    let minX=+1e30, minY=+1e30, minZ=+1e30;
    let maxX=-1e30, maxY=-1e30, maxZ=-1e30;

    for (let i=0; i<24; i+=3) {
      mulMat4Vec4(tmp4, V, corners[i], corners[i+1], corners[i+2], 1.0);
      const x=tmp4[0], y=tmp4[1], z=tmp4[2];
      if (x<minX) minX=x; if (x>maxX) maxX=x;
      if (y<minY) minY=y; if (y>maxY) maxY=y;
      if (z<minZ) minZ=z; if (z>maxZ) maxZ=z;
    }

    const spanX = maxX - minX;
    const spanY = maxY - minY;

    // padding : par défaut 2 texels
    let padTexels = (opts && opts.padTexels != null) ? opts.padTexels : 2;
    if (padTexels < 0) padTexels = 0;

    // world-units per texel en light-view
    const texelX = spanX / shadowRes;
    const texelY = spanY / shadowRes;
    const texel  = Math.max(texelX, texelY, 1e-9);

    let pad = texel * padTexels;
    let padZ = pad;

    // optional snap (stabilise le shimmer)
    const doSnap = !!(opts && opts.snapTexels);
    if (doSnap) {
      const snap = 1 / texel; // texels per unit
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cxS = Math.round(cx * snap) / snap;
      const cyS = Math.round(cy * snap) / snap;
      const dxc = cxS - cx;
      const dyc = cyS - cy;
      minX += dxc; maxX += dxc;
      minY += dyc; maxY += dyc;
    }

    const l = minX - pad, r = maxX + pad;
    const b = minY - pad, t = maxY + pad;

    // view space: forward is -Z. near/far are positive distances.
    const near = Math.max(0.01, -maxZ - padZ);
    const far  = (-minZ + padZ);

    Mat4.ortho(P, l, r, b, t, near, far);
    Mat4.multiply(VP, P, V);
    return VP;
  }

  return { eye, center, up, V, P, VP, get radius(){return radius;}, update };
}
