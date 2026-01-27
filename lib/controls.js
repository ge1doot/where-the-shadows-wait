/**
 * controls.js
 *
 * High-level camera controls with temporal easing.
 *
 * Motivation:
 * - Pointer / touch events are often sparse and irregular, especially on mobile.
 * - Applying raw deltas directly to the camera produces jitter and discontinuities.
 *
 * This module introduces simple 1D / 2D easing accumulators that:
 * - Integrate input deltas over time
 * - Apply exponential damping
 * - Clamp velocities for stability
 *
 * The result is smooth, inertial camera motion that feels consistent
 * across mouse, trackpad and touch devices.
 */


// Simple 1D easing accumulator.
// - `in` collects raw input deltas
// - `v` stores the current smoothed velocity
// - `update()` integrates input and applies exponential damping
function createEase1D() {
	return {
		v: 0,
		in: 0,
		add(x) { this.in += x; },
		clear() { this.v = 0; this.in = 0; },
		update(damp = 0.95, eps = 1e-3) {
			// Integrate input impulse, then decay velocity.
			// Returns false when motion is below epsilon (considered settled).
			const x = this.in;
			this.in = 0;
			this.v = (this.v + x) * damp;
			if (Math.abs(this.v) < eps) { this.v = 0; return false; }
			return true;
		}
	};
}

// 2D variant of the easing accumulator (X/Y axes).
// Used for rotation and panning.
function createEase2D() {
	return {
		x: { v: 0, in: 0 },
		y: { v: 0, in: 0 },
		add(dx, dy) { this.x.in += dx; this.y.in += dy; },
		clear() { this.x.v = this.x.in = 0; this.y.v = this.y.in = 0; },
		update(damp = 0.95, eps = 1e-3) {
			// Each axis is eased independently.
			// Motion is considered active as long as at least one axis is non-zero.
			const xi = this.x.in, yi = this.y.in;
			this.x.in = 0; this.y.in = 0;

			this.x.v = (this.x.v + xi) * damp;
			this.y.v = (this.y.v + yi) * damp;

			if (Math.abs(this.x.v) < eps) this.x.v = 0;
			if (Math.abs(this.y.v) < eps) this.y.v = 0;

			return (this.x.v !== 0) || (this.y.v !== 0);
		}
	};
}


/**
 * Create camera controls bound to a pointer abstraction and an orbit camera.
 *
 * Inputs:
 * - pointer: normalized pointer abstraction (mouse / touch / wheel)
 * - cam: orbit camera instance
 * - canvas: used for resolution-dependent scaling
 *
 * Outputs:
 * - update(): integrates inputs and applies eased camera motion
 * - reset(): clears all easing state
 */
export function createControls(pointer, cam, canvas, options = {}) {

	// Global easing parameters.
	// `damp` controls how fast motion decays (lower = more inertia).
	// `eps` defines when motion is considered settled.
	const damp = options.damp ?? 0.90;
	const eps  = options.eps  ?? 1e-3;

	const panScale   = options.panScale ?? 0.1;
	const dollySpeed = options.dollySpeed ?? 0.00025;

	// Velocity clamps (pixels per frame).
	// These prevent extreme impulses from producing unstable camera motion.
	const maxRotVx = options.maxRotVx ?? 80;
	const maxRotVy = options.maxRotVy ?? 60;
	const maxPanV  = options.maxPanV  ?? 200;
	const maxDolV  = options.maxDolV  ?? 500;

	const sense = options.sense ?? {};

	// device-aware gains
	const ROT_TOUCH_GAIN = sense.rotTouchGain ?? 0.65;
	const PAN_TOUCH_GAIN = sense.panTouchGain ?? 0.60;
	const DOL_TOUCH_GAIN = sense.dolTouchGain ?? 2.20;

	const ROT_MOUSE_GAIN = sense.rotMouseGain ?? 1.00;
	const PAN_MOUSE_GAIN = sense.panMouseGain ?? 1.00;
	const DOL_MOUSE_GAIN = sense.dolMouseGain ?? 1.00;


	const rot = createEase2D();
	const pan = createEase2D();
	const dol = createEase1D();

	let rotSpeed = 0;

	// Clamp all eased velocities to safe limits.
	// This is a safety net against large input spikes (touch glitches, wheel bursts).
	function clampV() {
		if (rot.x.v >  maxRotVx) rot.x.v =  maxRotVx;
		if (rot.x.v < -maxRotVx) rot.x.v = -maxRotVx;
		if (rot.y.v >  maxRotVy) rot.y.v =  maxRotVy;
		if (rot.y.v < -maxRotVy) rot.y.v = -maxRotVy;

		if (pan.x.v >  maxPanV) pan.x.v =  maxPanV;
		if (pan.x.v < -maxPanV) pan.x.v = -maxPanV;
		if (pan.y.v >  maxPanV) pan.y.v =  maxPanV;
		if (pan.y.v < -maxPanV) pan.y.v = -maxPanV;

		if (dol.v >  maxDolV) dol.v =  maxDolV;
		if (dol.v < -maxDolV) dol.v = -maxDolV;
	}

	/**
	 * Update controls for the current frame.
	 *
	 * Steps:
	 * 1) Accumulate raw pointer input into easing buffers
	 * 2) Update easing state (integrate + damp)
	 * 3) Clamp velocities
	 * 4) Convert eased velocities into camera operations
	 *
	 * Returns true while motion is active (used to keep RAF alive).
	 */
	function update(stepDamp = damp) {

		// Accumulate raw pointer deltas.
		// Input is impulse-based (events may be sparse or bursty).
		if (pointer.dx || pointer.dy) rot.add(pointer.dx, pointer.dy);
		if (pointer.panX || pointer.panY) pan.add(pointer.panX, pointer.panY);
		if (pointer.dolly) dol.add(pointer.dolly);

		const aRot = rot.update(stepDamp, eps);
		const aPan = pan.update(stepDamp, eps);
		const aDol = dol.update(stepDamp, eps);

		clampV();

		const rotMag = Math.hypot(rot.x.v, rot.y.v);
		const rotNorm = rotMag / Math.hypot(maxRotVx, maxRotVy);
		rotSpeed += (rotNorm - rotSpeed) * 0.25;
		if (rotSpeed < 1e-4) rotSpeed = 0;

		const w = canvas.width  || 1024;
		const h = canvas.height || 1024;
		const isTouch = pointer.isTouch === true;
		const rotGain = isTouch ? ROT_TOUCH_GAIN : ROT_MOUSE_GAIN;
		const panGain = isTouch ? PAN_TOUCH_GAIN : PAN_MOUSE_GAIN;
		const dolGain = isTouch ? DOL_TOUCH_GAIN : DOL_MOUSE_GAIN;
		const yawSpeed   = options.yawSpeed   ?? (Math.PI / (w * 2.5));
		const pitchSpeed = options.pitchSpeed ?? (Math.PI / (h * 2.5));

		// Rotation: screen-space deltas mapped to yaw/pitch.
		// Speeds are resolution-dependent for consistent feel across devices.
		if (aRot) {
			cam.applyRotatePixels(rot.x.v * rotGain, rot.y.v * rotGain, yawSpeed, pitchSpeed);
		  }

		if (aPan) {

			const fov = (cam.fovDeg * Math.PI) / 180;
			const panRefRadius = options.panRefRadius ?? 2.5;
			const rEff = Math.max(cam.radius, panRefRadius);

			// Pan speed depends on camera distance and FOV.
			// This keeps panning perceptually consistent when zooming in/out.
			const worldPerPixel = (2 * rEff * Math.tan(fov * 0.5)) / (canvas.height || 1);

			// Apply pan in view-space using eased screen deltas.
			cam.applyPanPixels(pan.x.v * panGain, pan.y.v * panGain, worldPerPixel * panScale);
		}

		// Dolly: eased zoom / walk motion.
		if (aDol) {
			cam.applyDolly(dol.v * dolGain, dollySpeed);
		}

		// Continue updating while easing is active or the pointer is still engaged.
		// This keeps motion smooth even after input events stop.
		return (
			aRot || aPan || aDol ||
			(pointer.isActive?.() ?? pointer.isDown)
		);
	}

	// Clear all easing state (immediate stop).
	function reset() { rot.clear(); pan.clear(); dol.clear(); rotSpeed = 0; }

	return { update, reset, rotSpeed: () => Math.min(Math.max(rotSpeed, 0), 1) };
}
