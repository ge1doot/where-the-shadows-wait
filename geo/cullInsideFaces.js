/**
 * cullInsideFaces.js
 * Purpose:
 *   Cull faces that are fully occluded by other boxes (axis-aligned occluders only).
 *
 * Method:
 *   - Spatial grid broad phase on AABBs (hashed cell keys, head/next lists)
 *   - Conservative slab test around the face plane
 *   - Updates killMaskKeep in-place
 *
 * Notes:
 *   - Only works for faces that map to a dominant world axis (AABB-orthogonal).
 *   - Designed as a fast coarse pass after coplanar culling.
 */


// popcount for 6-bit masks [0..63]
const POPCOUNT6 = (() => {
	const t = new Uint8Array(64);
	for (let m = 0; m < 64; m++) {
		let x = m, c = 0;
		while (x) { x &= (x - 1); c++; }
		t[m] = c;
	}
	return t;
})();

export function cullInsideFaces({
	boxes,
	keepCount,
	aabb,
	cellSize,
	eligibleKeep,
	killMaskKeep,
	epsMul = 1e-4,
	slabMul = 4.0,
	// heuristic: max grid nodes per eligible cube
	nodesPerCube = 24,
} = {}) {

	// For inclusive upper bound with no extra cell
	const tiny = 1e-12;

	// local face definition in cube space (same semantics as your pipeline)
	const FACE_AXIS = [2, 2, 0, 0, 1, 1];
	const FACE_SIDE = [1, 0, 1, 0, 1, 0];

	// --- 1) Build cube grid: Map<cellKey, headNode> + head/next typed lists ---
	const cellMap = new Map();

	let nodeBudget = 0;
	let eligibleCount = 0;

	for (let i = 0; i < keepCount; i++) {
		if (!eligibleKeep[i]) continue;
		eligibleCount++;

		const a = aabb[i];
		const x0 = a[0], y0 = a[1], z0 = a[2];
		const x1 = a[3], y1 = a[4], z1 = a[5];

		const gx0 = Math.floor(x0 / cellSize);
		const gy0 = Math.floor(y0 / cellSize);
		const gz0 = Math.floor(z0 / cellSize);
		const gx1 = Math.floor((x1 - tiny) / cellSize);
		const gy1 = Math.floor((y1 - tiny) / cellSize);
		const gz1 = Math.floor((z1 - tiny) / cellSize);

		nodeBudget += (gx1 - gx0 + 1) * (gy1 - gy0 + 1) * (gz1 - gz0 + 1);
	}

	// Cap node budget to avoid pathological allocations.
	// This is a broad-phase structure: over-approximation is acceptable.
	const cap = Math.max(eligibleCount * nodesPerCube, 0);
	nodeBudget = Math.min(nodeBudget + 64, cap) | 0;

	const maxNodes = nodeBudget;
	const next = new Int32Array(maxNodes + 1);
	const item = new Int32Array(maxNodes + 1);
	let nodeTop = 0;

	function key3(gx, gy, gz) {
		// 32-bit spatial hash (collisions are acceptable for broad phase)
		let h = gx * 73856093;
		h ^= gy * 19349663;
		h ^= gz * 83492791;
		return h >>> 0;
	}

	function insertCell(k, i) {
		const head = cellMap.get(k) | 0;
		const n = ++nodeTop;
		if (n > maxNodes) return;
		item[n] = i;
		next[n] = head;
		cellMap.set(k, n);
	}

	for (let i = 0; i < keepCount; i++) {
		if (!eligibleKeep[i]) continue;

		const a = aabb[i];
		const x0 = a[0], y0 = a[1], z0 = a[2];
		const x1 = a[3], y1 = a[4], z1 = a[5];

		const gx0 = Math.floor(x0 / cellSize);
		const gy0 = Math.floor(y0 / cellSize);
		const gz0 = Math.floor(z0 / cellSize);
		const gx1 = Math.floor((x1 - tiny) / cellSize);
		const gy1 = Math.floor((y1 - tiny) / cellSize);
		const gz1 = Math.floor((z1 - tiny) / cellSize);

		for (let gx = gx0; gx <= gx1; gx++)
			for (let gy = gy0; gy <= gy1; gy++)
				for (let gz = gz0; gz <= gz1; gz++) {
					const k = key3(gx, gy, gz);
					insertCell(k, i);
				}
	}

	// --- 2) Face queries + occlusion tests ---
	const eps = Math.max(1e-6, cellSize * epsMul);
	const slab = eps * slabMul;

	const epsTouch = eps;
	const epsDepth = slab;

	// face "AABB" (actually 2 points defining the rectangle extents on 2 axes + constant plane axis)
	const f = new Float32Array(6);

	// seen/tag dedup per face query
	const seen = new Uint32Array(keepCount);
	let tag = 1;

	let killedFaces = 0;
	let testedPairs = 0;

	for (let i = 0; i < keepCount; i++) {
		if (!eligibleKeep[i]) continue;

		const m = boxes[i];
		const a = aabb[i];

		for (let fi = 0; fi < 6; fi++) {
			const bit = 1 << fi;
			if (killMaskKeep[i] & bit) continue;

			// map local face -> world (packed: axis<<1|side)
			const localAxis = FACE_AXIS[fi];
			const localSide = FACE_SIDE[fi];
			const as = mapFaceLocalToWorldPacked(m, localAxis, localSide);
			const axis = as >> 1;
			const side = as & 1;

			faceAABB_fromCube(a, axis, side, f);

			// query AABB around face (expanded only along normal axis)
			let qx0 = Math.min(f[0], f[3]), qx1 = Math.max(f[0], f[3]);
			let qy0 = Math.min(f[1], f[4]), qy1 = Math.max(f[1], f[4]);
			let qz0 = Math.min(f[2], f[5]), qz1 = Math.max(f[2], f[5]);

			if (axis === 0) { qx0 -= slab; qx1 += slab; }
			else if (axis === 1) { qy0 -= slab; qy1 += slab; }
			else { qz0 -= slab; qz1 += slab; }

			const gx0 = Math.floor(qx0 / cellSize);
			const gy0 = Math.floor(qy0 / cellSize);
			const gz0 = Math.floor(qz0 / cellSize);
			const gx1 = Math.floor((qx1 - tiny) / cellSize);
			const gy1 = Math.floor((qy1 - tiny) / cellSize);
			const gz1 = Math.floor((qz1 - tiny) / cellSize);

			tag++;
			if (tag === 0xffffffff) { seen.fill(0); tag = 1; }

			let killed = false;

			for (let gx = gx0; gx <= gx1 && !killed; gx++)
				for (let gy = gy0; gy <= gy1 && !killed; gy++)
					for (let gz = gz0; gz <= gz1 && !killed; gz++) {

						const k = key3(gx, gy, gz);
						let n = cellMap.get(k) | 0;
						while (n) {
							const j = item[n] | 0;

							if (j !== i && eligibleKeep[j]) {
								if (seen[j] !== tag) {
									seen[j] = tag;
									testedPairs++;

									if (occludesFaceByCube(aabb[j], f, axis, side, epsTouch, epsDepth)) {
										killMaskKeep[i] |= bit;
										killedFaces++;
										killed = true;
										break;
									}
								}
							}
							n = next[n] | 0;
						}
					}
		}
	}

	// --- 3) Count survivors (fast popcount) ---
	let survivorQuads = 0;
	for (let i = 0; i < keepCount; i++) {
		survivorQuads += 6 - POPCOUNT6[killMaskKeep[i] & 63];
	}

	return {
		survivorQuads,
		killedFaces,
		testedPairs,
		eligibleCount,
		nodeTop,
		avgCellsPerCube: nodeTop / eligibleCount
	};
}

function occludesFaceByCube(a, f, axis, side, epsTouch, epsDepth) {
	const cx0 = a[0], cy0 = a[1], cz0 = a[2];
	const cx1 = a[3], cy1 = a[4], cz1 = a[5];

	// tangential containment (conservative)
	if (axis === 0) {
		const x = f[0];
		if (f[1] < cy0 - epsTouch || f[4] > cy1 + epsTouch) return false;
		if (f[2] < cz0 - epsTouch || f[5] > cz1 + epsTouch) return false;

		if (side) { // +X face, cube must cross plane from - to +
			if (cx0 > x + epsTouch) return false;
			if (cx1 < x + epsDepth) return false;
		} else {    // -X face
			if (cx1 < x - epsTouch) return false;
			if (cx0 > x - epsDepth) return false;
		}
		return true;
	}

	if (axis === 1) {
		const y = f[1];
		if (f[0] < cx0 - epsTouch || f[3] > cx1 + epsTouch) return false;
		if (f[2] < cz0 - epsTouch || f[5] > cz1 + epsTouch) return false;

		if (side) {
			if (cy0 > y + epsTouch) return false;
			if (cy1 < y + epsDepth) return false;
		} else {
			if (cy1 < y - epsTouch) return false;
			if (cy0 > y - epsDepth) return false;
		}
		return true;
	}

	// axis === 2
	const z = f[2];
	if (f[0] < cx0 - epsTouch || f[3] > cx1 + epsTouch) return false;
	if (f[1] < cy0 - epsTouch || f[4] > cy1 + epsTouch) return false;

	if (side) {
		if (cz0 > z + epsTouch) return false;
		if (cz1 < z + epsDepth) return false;
	} else {
		if (cz1 < z - epsTouch) return false;
		if (cz0 > z - epsDepth) return false;
	}
	return true;
}

function faceAABB_fromCube(a, axis, side, out) {
	const minX = a[0], minY = a[1], minZ = a[2];
	const maxX = a[3], maxY = a[4], maxZ = a[5];

	if (axis === 0) {
		const x = side ? maxX : minX;
		out[0] = x; out[3] = x;
		out[1] = minY; out[4] = maxY;
		out[2] = minZ; out[5] = maxZ;
	} else if (axis === 1) {
		const y = side ? maxY : minY;
		out[0] = minX; out[3] = maxX;
		out[1] = y; out[4] = y;
		out[2] = minZ; out[5] = maxZ;
	} else {
		const z = side ? maxZ : minZ;
		out[0] = minX; out[3] = maxX;
		out[1] = minY; out[4] = maxY;
		out[2] = z; out[5] = z;
	}
}

// Return packed (axis<<1)|side where side is 0/1 in world space.
// localAxis = 0/1/2, localSide = 0/1.
function mapFaceLocalToWorldPacked(m, localAxis, localSide) {
	const o = localAxis * 4;
	const x = m[o + 0], y = m[o + 1], z = m[o + 2];
	const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);

	let idx = 0, aMax = ax, s = x;
	if (ay > aMax) { aMax = ay; idx = 1; s = y; }
	if (az > aMax) { idx = 2; s = z; }

	const sign = (s >= 0) ? 1 : -1;
	const dir = sign * (localSide ? 1 : -1);
	const side = (dir > 0) ? 1 : 0;

	return (idx << 1) | side;
}