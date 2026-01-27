/**
 * pointer.js
 *
 * Input abstraction for mouse / touch / wheel.
 *
 * Exposes per-frame "signals" consumed by controls.js:
 * - dx/dy    : rotation delta in pixels
 * - panX/panY: panning delta in pixels
 * - dolly    : zoom delta (wheel or pinch distance)
 *
 * Design goals:
 * - Keep app-level code independent from DOM event details
 * - Provide stable per-frame deltas (update() called once per RAF)
 * - Support touch pinch-zoom without accidental pan/rotate confusion
 */

let canvas;
let el;
let px = 0;
let py = 0;
let panMoved = 0;
let onDown;
let onMove;
let onUp;
let onWheel;
let touchCount = 0;
let resetAnchor = false;

// two-finger pinch state
let p0Id = -1, p1Id = -1;
let p0x = 0, p0y = 0, p1x = 0, p1y = 0;
let pinchActive = false;
let pinchDist = 0;
let pinchScale = 1.0;

// 3-finger pan state
let p2Id = -1;
let p2x = 0, p2y = 0;
let triActive = false;
let triCx = 0, triCy = 0; // last centroid (screen space)

// pointer = public API returned by createPointer()
// It stores absolute position (x/y) and per-frame deltas (dx/dy/pan/dolly).
const pointer = {
	// live state from events
	x: 0,
	y: 0,
	isDown: false,
	isTouch: false,
	buttons: 0,
	wheel: 0,

	// per-frame signals (pixels / wheel units)
	dx: 0,
	dy: 0,
	panX: 0,
	panY: 0,
	dolly: 0,

	update,
	dispose,
	isActive() {
		return this.isDown || touchCount > 0 || this.wheel !== 0;
	}
};

let onActivity = null;

// Attach DOM listeners (pointer events + wheel).
// wheel must be passive:false to prevent page scroll on trackpads / mice.
export function createPointer(canvasObj, options = {}) {

	canvas = canvasObj;
	el = canvasObj.elem;
	wheelScale = options.wheelScale ?? 0.5;
	pinchScale = options.pinchScale ?? 1.0;
	onActivity = options.onActivity ?? null;

	onDown = (e) => down(e);
	onMove = (e) => move(e);
	onUp = (e) => up(e);
	onWheel = (e) => wheel(e);

	el.addEventListener("pointerdown", onDown, { passive: false });
	el.addEventListener("pointermove", onMove, { passive: false });
	el.addEventListener("pointerup", onUp, { passive: false });
	el.addEventListener("pointercancel", onUp, { passive: false });
	el.addEventListener("pointerleave", onUp, { passive: false });

	// wheel must be passive:false to prevent page scroll
	el.addEventListener("wheel", onWheel, { passive: false });

	return pointer;
}

let wheelScale = 1.0;

function down(e) {
	pointer.isTouch = (e.pointerType === "touch");
	onActivity?.();
	move(e);
	px = pointer.x;
	py = pointer.y;

	pointer.isDown = true;
	pointer.buttons = e.buttons;

	panMoved = 0;
	el.setPointerCapture?.(e.pointerId);

	if (e.pointerType === "touch") {
		e.preventDefault();
		el.setPointerCapture?.(e.pointerId);

		// reset per-frame signals on new touch
		pointer.dx = pointer.dy = 0;
		pointer.panX = pointer.panY = 0;

		if (p0Id < 0) {
			p0Id = e.pointerId;
			p0x = pointer.x; p0y = pointer.y;
			touchCount = 1;

			// anchor for 1-finger delta
			pointer.x = p0x;
			pointer.y = p0y;
			px = p0x;
			py = p0y;
			resetAnchor = true;
		} else if (p1Id < 0 && e.pointerId !== p0Id) {
			p1Id = e.pointerId;
			p1x = pointer.x; p1y = pointer.y;
			touchCount = 2;

			// init pinch
			const dx = p1x - p0x;
			const dy = p1y - p0y;
			pinchDist = Math.hypot(dx, dy) || 1.0;
			pinchActive = true;
			resetAnchor = true;
		} else if (p2Id < 0 && e.pointerId !== p0Id && e.pointerId !== p1Id) {
			p2Id = e.pointerId;
			p2x = pointer.x; p2y = pointer.y;
			touchCount = 3;

			// switch to 3-finger pan mode (avoid pinch ambiguity)
			pinchActive = false;
			triActive = true;

			triCx = (p0x + p1x + p2x) / 3;
			triCy = (p0y + p1y + p2y) / 3;

			// NEW: force pointer position to centroid immediately
			pointer.x = triCx;
			pointer.y = triCy;

			// anchor deltas on centroid
			px = triCx;
			py = triCy;
			resetAnchor = true;
		}
		return;
	}

	if (pointer.buttons & 4) e.preventDefault();
}

function move(e) {
	if (!canvas.rect) return;
	const r = canvas.rect;
	const dpr = canvas.dpr;

	const x = (e.clientX - r.left) * dpr;
	const y = (e.clientY - r.top) * dpr;

	pointer.x = x;
	pointer.y = y;

	// Touch pinch tracking
	if (e.pointerType === "touch") {
		e.preventDefault();

		if (e.pointerId === p0Id) { p0x = x; p0y = y; }
		else if (e.pointerId === p1Id) { p1x = x; p1y = y; }
		else if (e.pointerId === p2Id) { p2x = x; p2y = y; }
		else return;

		// keep pointer.x/y synced to primary finger ONLY when 1 finger
		if (touchCount === 1) {
			pointer.x = p0x;
			pointer.y = p0y;
		}

		// when 3 fingers: track centroid as pointer position
		if (touchCount === 3 && triActive) {
			const cx = (p0x + p1x + p2x) / 3;
			const cy = (p0y + p1y + p2y) / 3;
			pointer.x = cx;
			pointer.y = cy;
		}

	}
	if (pointer.isDown || touchCount > 0) onActivity?.();
}

function up(e) {
	onActivity?.();
	pointer.isDown = false;
	pointer.buttons = 0;
	panMoved = 0;

	if (e.pointerType === "touch") {
		e.preventDefault();
		el.releasePointerCapture?.(e.pointerId);

		let modeChanged = false;

		if (e.pointerId === p1Id) {
			p1Id = -1;
			touchCount = 1;
			pinchActive = false;
			modeChanged = true;
		}
		else if (e.pointerId === p0Id) {
			if (p1Id >= 0) {
				p0Id = p1Id; p0x = p1x; p0y = p1y;
				p1Id = -1;
				touchCount = 1;
				modeChanged = true;
			} else {
				p0Id = -1;
				touchCount = 0;
				modeChanged = true;
			}
			pinchActive = false;
		}
		else if (e.pointerId === p2Id) {
			p2Id = -1;
			triActive = false;
			modeChanged = true;

			if (p0Id >= 0 && p1Id >= 0) {
				touchCount = 2;
				const dx = p1x - p0x;
				const dy = p1y - p0y;
				pinchDist = Math.hypot(dx, dy) || 1.0;
				pinchActive = true;
			} else if (p0Id >= 0) {
				touchCount = 1;
				pinchActive = false;
			} else {
				touchCount = 0;
			}
		}

		if (touchCount === 0) pointer.isTouch = false;

		// Re-anchor
		if (touchCount >= 1) {
			pointer.x = p0x;
			pointer.y = p0y;
		}
		px = pointer.x;
		py = pointer.y;

		if (modeChanged) resetAnchor = true;
		return;
	}

	el.releasePointerCapture?.(e.pointerId);
}


function wheel(e) {
	pointer.wheel += e.deltaY * wheelScale;
	e.preventDefault();
	onActivity?.();
}

// update() must be called once per frame (RAF).
// It converts absolute positions into per-frame deltas and maps gestures:
// - mouse: LMB rotate, RMB pan, wheel zoom
// - touch: 1 finger rotate, 2 fingers pinch zoom (optional: 3 fingers pan)
function update() {

	this.dx = this.dy = 0;
	this.panX = this.panY = 0;
	this.dolly = 0;

	// fresh deltas this frame
	const ddx = this.x - px;
	const ddy = this.y - py;

	if (resetAnchor) {
		// drop the first delta after a gesture mode change
		px = this.x;
		py = this.y;
		resetAnchor = false;
		return;
	}

	px = this.x;
	py = this.y;

	// Touch gesture mapping:
	// - 1 finger: rotate
	// - 2 fingers: pinch-to-zoom (dolly)
	// - 3 fingers: pan (centroid delta) to avoid conflicts with pinch

	if (touchCount > 0) {
		// reset signals each frame
		this.dx = this.dy = 0;
		this.panX = this.panY = 0;

		if (touchCount === 1) {
			// rotate from primary finger delta
			this.dx = ddx;
			this.dy = ddy;
		} else if (touchCount === 2 && pinchActive) {
			// pinch-only: convert distance delta to dolly
			const dx = p1x - p0x;
			const dy = p1y - p0y;
			const d = Math.hypot(dx, dy) || 1.0;
			const dd = d - pinchDist;
			pinchDist = d;
			this.dolly += (-dd) * pinchScale;
		} else if (touchCount === 3 && triActive) {
			// 3-finger pan: use centroid delta (no pinch)
			this.panX = ddx;
			this.panY = ddy;
		}

		// apply wheel too (trackpad etc.)
		if (this.wheel !== 0) {
			this.dolly += this.wheel;
			this.wheel = 0;
		}

		return;
	}


	if (this.isDown) {
		const b = this.buttons;

		// left only -> rotate
		if (b === 1) {
			this.dx = ddx;
			this.dy = ddy;
		}
		// right pan buttons
		else if (b === 2) {
			this.panX = ddx;
			this.panY = ddy;

			// Track movement to decide context menu suppression (RMB only)
			if (b & 2) {
				panMoved += Math.abs(ddx) + Math.abs(ddy);
				if (panMoved > 6) {
					document.addEventListener('contextmenu', e => e.preventDefault(), {
						once: true
					});
				}
			}
		}
	}

	if (this.wheel !== 0) {
		this.dolly += this.wheel;
		this.wheel = 0;
	}

}

function dispose() {
	el.removeEventListener("pointerdown", onDown);
	el.removeEventListener("pointermove", onMove);
	el.removeEventListener("pointerup", onUp);
	el.removeEventListener("pointercancel", onUp);
	el.removeEventListener("pointerleave", onUp);
	el.removeEventListener("wheel", onWheel);
}