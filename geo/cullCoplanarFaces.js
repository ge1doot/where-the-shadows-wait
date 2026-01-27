/**
 * cullCoplanarFaces.js
 * Purpose:
 *   Conservative coplanar face processing for nearly axis-aligned cubes.
 *
 * Features:
 *   1) Opposite-sense coplanar faces:
 *      - Fully contained faces are eliminated (contact faces, hidden surfaces).
 *
 *   2) Same-sense coplanar faces:
 *      - Partially overlapping faces are NOT killed.
 *      - Instead, the smaller face is pushed inward at the geometry level
 *        to eliminate z-fighting while preserving visible structure.
 *
 * Method:
 *   - Faces are grouped by (world axis, side, quantized plane position).
 *   - Tangent-space grids are used to test rectangle containment / overlap.
 *   - Head/next linked lists are used for zero-allocation broad-phase queries.
 *
 * Notes:
 *   - Only cubes that are sufficiently axis-aligned participate.
 *   - Push distances are accumulated per face and applied directly to matrices.
 *   - This pass intentionally modifies box geometry before corner generation.
 *
 * Output:
 *   - killMaskKeep: per-box bitmask of eliminated faces
 *   - eligibleKeep: per-box participation mask
 *   - Geometry is modified in-place (push/shrink)
 */


const POPCOUNT6 = (() => {
	const t = new Uint8Array(64);
	for (let m = 0; m < 64; m++) {
		let x = m, c = 0;
		while (x) { x &= (x - 1); c++; }
		t[m] = c;
	}
	return t;
})();

export function cullCoplanarFaces({
	boxes,
	keepCount,
	aabb,
	cellSize,
	PRIM,
	STATE_PRIM,
	// optional knobs
	epsOrtho = 1e-3,

	// plane bucketing (q = round(plane/epsPlaneAbs))
	// bigger => more faces considered coplanar (more kills, more risk)
	epsPlaneAbs = 1e-2,          // 0 => auto from cellSize

	// rect containment tolerance in tangent space
	// bigger => more "contains" => more kills, more risk
	epsOverlapAbs = 1e-2,        // 0 => auto derived from epsPlaneAbs
} = {}) {

	let pushCandidates = 0;   // faces for which we found at least one same-sense overlap above threshold
	let pushApplied = 0;      // number of (bi,axis,side) slots that ended up with d>0
	let pushHits = 0;         // number of times we updated a slot with a bigger wantPush
	let pushTests = 0;        // number of candidate refs tested in same-sense stage

	let pushMin = 1e30;
	let pushMaxSeen = 0;
	let pushSum = 0;


	// Face order matches F: [+Z, -Z, +X, -X, +Y, -Y]
	const FACE_AXIS = [2, 2, 0, 0, 1, 1];
	const FACE_SIDE = [1, 0, 1, 0, 1, 0];

	const killMaskKeep = new Uint8Array(keepCount);
	const eligibleKeep = new Uint8Array(keepCount);
	// per cube, per world-face (axis*2+side): push distance in world units
	const pushW = new Float32Array(keepCount * 6);


	// eligible cubes: only axis-aligned-ish cubes participate
	for (let bi = 0; bi < keepCount; bi++) {
		const m = boxes[bi];
		eligibleKeep[bi] = (m[STATE_PRIM] === PRIM.CUBE && isAabbCompatibleMat4(m, epsOrtho)) ? 1 : 0;
	}

	// ---- eps defaults ----
	let epsPlane = epsPlaneAbs;
	if (!(epsPlane > 0)) {
		epsPlane = cellSize * 1e-2;
		if (epsPlane < 1e-4) epsPlane = 1e-4;
		if (epsPlane > 1e-3) epsPlane = 1e-3;
	}

	let epsOverlap = epsOverlapAbs;
	if (!(epsOverlap > 0)) {
		epsOverlap = epsPlane * 2.0;
	}

	// Tangent grid
	const invCell = 1.0 / cellSize;

	// faceRef space: (bi<<3)|fi, fi in [0..5]
	const maxRefs = keepCount << 3;

	// cached rect + area per faceRef
	const rU0 = new Float32Array(maxRefs);
	const rU1 = new Float32Array(maxRefs);
	const rV0 = new Float32Array(maxRefs);
	const rV1 = new Float32Array(maxRefs);
	const rA = new Float32Array(maxRefs);

	// Stamp dedup per query
	const stamp = new Uint32Array(maxRefs);
	let curStamp = 1;

	// 6 planes buckets: (axis<<1)|side in [0..5]
	const planeMaps = [
		new Map(), new Map(), new Map(),
		new Map(), new Map(), new Map(),
	];
	function planeId(axis, side) { return (axis << 1) | side; }

	function makeCellKey(iu, iv) {
		return (((iu & 0xffff) << 16) | (iv & 0xffff)) >>> 0;
	}

	function rectContains(a0, a1, b0, b1) {
		return (b0 >= a0 - epsOverlap) && (b1 <= a1 + epsOverlap);
	}

	// compute face rect in tangent coords
	function computeFaceRect(axis, side, minX, minY, minZ, maxX, maxY, maxZ) {
		if (axis === 0) {
			const plane = side ? maxX : minX;
			return [plane, minY, maxY, minZ, maxZ]; // u=Y, v=Z
		} else if (axis === 1) {
			const plane = side ? maxY : minY;
			return [plane, minX, maxX, minZ, maxZ]; // u=X, v=Z
		} else {
			const plane = side ? maxZ : minZ;
			return [plane, minX, maxX, minY, maxY]; // u=X, v=Y
		}
	}

	// ----------------------------
	// 1) Count nodes budget (cheap) + allocate linked list storage
	// ----------------------------
	let eligibleFaces = 0;
	let nodeBudget = 0;

	for (let bi = 0; bi < keepCount; bi++) {
		if (!eligibleKeep[bi]) continue;

		const a = aabb[bi];
		const m = boxes[bi];

		const minX = a[0], minY = a[1], minZ = a[2];
		const maxX = a[3], maxY = a[4], maxZ = a[5];

		for (let fi = 0; fi < 6; fi++) {
			const localAxis = FACE_AXIS[fi];
			const localSide = FACE_SIDE[fi];

			const pack = mapFaceLocalToWorldOutPacked(m, localAxis, localSide);
			const axis = pack & 3;
			const side = (pack >> 2) & 1;

			const t = computeFaceRect(axis, side, minX, minY, minZ, maxX, maxY, maxZ);
			const u0 = t[1], u1 = t[2], v0 = t[3], v1 = t[4];

			const iu0 = Math.floor(u0 * invCell);
			const iu1 = Math.floor((u1 - 1e-12) * invCell);
			const iv0 = Math.floor(v0 * invCell);
			const iv1 = Math.floor((v1 - 1e-12) * invCell);

			nodeBudget += (iu1 - iu0 + 1) * (iv1 - iv0 + 1);
			eligibleFaces++;
		}
	}

	// budget: exact + margin (rare numeric edges)
	const maxNodes = ((nodeBudget * 1.20) + 256) | 0;

	const next = new Int32Array(maxNodes + 1);
	const item = new Int32Array(maxNodes + 1);
	let nodeTop = 0;

	function insertRef(cm, ck, ref) {
		const head = cm.get(ck) | 0;
		const n = ++nodeTop;
		if (n > maxNodes) return;
		item[n] = ref;
		next[n] = head;
		cm.set(ck, n);
	}

	// ----------------------------
	// 2) Index eligible faces (build linked lists)
	// ----------------------------
	for (let bi = 0; bi < keepCount; bi++) {
		if (!eligibleKeep[bi]) continue;

		const a = aabb[bi];
		const m = boxes[bi];

		const minX = a[0], minY = a[1], minZ = a[2];
		const maxX = a[3], maxY = a[4], maxZ = a[5];

		for (let fi = 0; fi < 6; fi++) {
			const localAxis = FACE_AXIS[fi];
			const localSide = FACE_SIDE[fi];

			const pack = mapFaceLocalToWorldOutPacked(m, localAxis, localSide);
			const axis = pack & 3;
			const side = (pack >> 2) & 1;

			const t = computeFaceRect(axis, side, minX, minY, minZ, maxX, maxY, maxZ);
			const plane = t[0];
			const u0 = t[1], u1 = t[2], v0 = t[3], v1 = t[4];

			const q = Math.round(plane / epsPlane);

			const iu0 = Math.floor(u0 * invCell);
			const iu1 = Math.floor(u1 * invCell);
			const iv0 = Math.floor(v0 * invCell);
			const iv1 = Math.floor(v1 * invCell);

			const ref = (bi << 3) | fi;

			rU0[ref] = u0; rU1[ref] = u1;
			rV0[ref] = v0; rV1[ref] = v1;
			rA[ref] = (u1 - u0) * (v1 - v0);

			const pm = planeMaps[planeId(axis, side)];
			let cm = pm.get(q);
			if (!cm) pm.set(q, (cm = new Map()));

			for (let iv = iv0; iv <= iv1; iv++) {
				for (let iu = iu0; iu <= iu1; iu++) {
					const ck = makeCellKey(iu, iv);
					insertRef(cm, ck, ref);
				}
			}
		}
	}

	// ----------------------------
	// 3) Resolve coplanar opposite faces
	// ----------------------------
	let killedFaces = 0;

	for (let bi = 0; bi < keepCount; bi++) {
		if (!eligibleKeep[bi]) continue;

		const a = aabb[bi];
		const m = boxes[bi];

		const minX = a[0], minY = a[1], minZ = a[2];
		const maxX = a[3], maxY = a[4], maxZ = a[5];

		for (let fi = 0; fi < 6; fi++) {
			const bit = 1 << fi;
			if (killMaskKeep[bi] & bit) continue;

			const localAxis = FACE_AXIS[fi];
			const localSide = FACE_SIDE[fi];

			const pack = mapFaceLocalToWorldOutPacked(m, localAxis, localSide);
			const axis = pack & 3;
			const side = (pack >> 2) & 1;
			const oppSide = side ^ 1;

			const t = computeFaceRect(axis, side, minX, minY, minZ, maxX, maxY, maxZ);
			const plane = t[0];
			const u0 = t[1], u1 = t[2], v0 = t[3], v1 = t[4];
			const area = (u1 - u0) * (v1 - v0);

			const q = Math.round(plane / epsPlane);

			const iu0 = Math.floor(u0 * invCell);
			const iu1 = Math.floor((u1 - 1e-12) * invCell);
			const iv0 = Math.floor(v0 * invCell);
			const iv1 = Math.floor((v1 - 1e-12) * invCell);

			curStamp++;
			if (curStamp === 0) { stamp.fill(0); curStamp = 1; }

			const pm = planeMaps[planeId(axis, oppSide)];
			const cm = pm.get(q);
			if (!cm) continue;

			for (let iv = iv0; iv <= iv1; iv++) {
				for (let iu = iu0; iu <= iu1; iu++) {
					const head = cm.get(makeCellKey(iu, iv)) | 0;
					if (!head) continue;

					let n = head;
					while (n) {
						const ref = item[n] | 0;
						n = next[n] | 0;

						if (stamp[ref] === curStamp) continue;
						stamp[ref] = curStamp;

						const kj = ref >> 3;
						const fj = ref & 7;

						if (kj === bi) continue;
						if (!eligibleKeep[kj]) continue;
						if (killMaskKeep[kj] & (1 << fj)) continue;

						// rect from cache
						const ju0 = rU0[ref], ju1 = rU1[ref];
						const jv0 = rV0[ref], jv1 = rV1[ref];
						const jArea = rA[ref];

						const aInB = rectContains(ju0, ju1, u0, u1) && rectContains(jv0, jv1, v0, v1);
						const bInA = rectContains(u0, u1, ju0, ju1) && rectContains(v0, v1, jv0, jv1);
						if (!aInB && !bInA) continue;

						// stable tie-break
						const dA = area - jArea;
						const eq = (dA <= 1e-12 && dA >= -1e-12);

						if (aInB && (dA < -1e-12 || (eq && bi > kj))) {
							killMaskKeep[bi] |= (1 << fi);
							killedFaces++;
							break;
						}
						if (bInA && (dA > 1e-12 || (eq && kj > bi))) {
							killMaskKeep[kj] |= (1 << fj);
							killedFaces++;
						}
					}

					if (killMaskKeep[bi] & bit) break;
				}
				if (killMaskKeep[bi] & bit) break;
			}
		}
	}

	function rectOverlapArea(u0, u1, v0, v1, ju0, ju1, jv0, jv1) {
		const ou = Math.min(u1, ju1) - Math.max(u0, ju0);
		if (ou <= 0) return 0;
		const ov = Math.min(v1, jv1) - Math.max(v0, jv0);
		if (ov <= 0) return 0;
		return ou * ov;
	}

	// ----------------------------
	// 3b) Resolve coplanar same-sense faces (push inward, no kill)
	// ----------------------------

	// Max inward push per face (world units), relative to cell size
	const pushMax = cellSize * 0.05;
	const minOverlapR = 0.1;

	for (let bi = 0; bi < keepCount; bi++) {
		if (!eligibleKeep[bi]) continue;

		const a = aabb[bi];
		const m = boxes[bi];

		const minX = a[0], minY = a[1], minZ = a[2];
		const maxX = a[3], maxY = a[4], maxZ = a[5];

		for (let fi = 0; fi < 6; fi++) {
			const bit = 1 << fi;
			if (killMaskKeep[bi] & bit) continue;

			const localAxis = FACE_AXIS[fi];
			const localSide = FACE_SIDE[fi];

			const pack = mapFaceLocalToWorldOutPacked(m, localAxis, localSide);
			const axis = pack & 3;
			const side = (pack >> 2) & 1;

			const t = computeFaceRect(axis, side, minX, minY, minZ, maxX, maxY, maxZ);
			const plane = t[0];
			const u0 = t[1], u1 = t[2], v0 = t[3], v1 = t[4];
			const area = (u1 - u0) * (v1 - v0);

			const q = Math.round(plane / epsPlane);

			const iu0 = Math.floor(u0 * invCell);
			const iu1 = Math.floor((u1 - 1e-12) * invCell);
			const iv0 = Math.floor(v0 * invCell);
			const iv1 = Math.floor((v1 - 1e-12) * invCell);

			curStamp++;
			if (curStamp === 0) { stamp.fill(0); curStamp = 1; }

			const pm = planeMaps[planeId(axis, side)];
			const cm = pm.get(q);
			if (!cm) continue;

			let wantPush = 0.0;

			for (let iv = iv0; iv <= iv1 && wantPush === 0.0; iv++) {
				for (let iu = iu0; iu <= iu1 && wantPush === 0.0; iu++) {
					const head = cm.get(makeCellKey(iu, iv)) | 0;
					if (!head) continue;

					let n = head;
					while (n) {
						const ref = item[n] | 0;
						n = next[n] | 0;

						if (stamp[ref] === curStamp) continue;
						stamp[ref] = curStamp;

						const kj = ref >> 3;
						const fj = ref & 7;

						if (kj === bi) continue;
						if (!eligibleKeep[kj]) continue;
						if (killMaskKeep[kj] & (1 << fj)) continue;

						const ju0 = rU0[ref], ju1 = rU1[ref];
						const jv0 = rV0[ref], jv1 = rV1[ref];
						const jArea = rA[ref];

						const ovA = rectOverlapArea(u0, u1, v0, v1, ju0, ju1, jv0, jv1);
						if (ovA <= 0) continue;

						pushTests++;
						const minA = Math.min(area, jArea);
						const r = ovA / (minA + 1e-30);
						if (r < minOverlapR) continue;

						// loser = smaller (stable tie-break)
						pushCandidates++;
						const dA = area - jArea;
						const eq = (dA <= 1e-12 && dA >= -1e-12);
						if (!(dA < -1e-12 || (eq && bi > kj))) continue;

						// clamp gain
						let gain = (r - minOverlapR) / (1.0 - minOverlapR);
						wantPush = gain * pushMax;
						break;
					}
				}
			}

			if (wantPush > 0.0) {
				const slot = (axis << 1) | side;
				const idx = bi * 6 + slot;
				const d = pushW[idx];
				if (wantPush > d) {
					pushW[idx] = wantPush;
					pushHits++;
					if (wantPush < pushMin) pushMin = wantPush;
					if (wantPush > pushMaxSeen) pushMaxSeen = wantPush;
					pushSum += wantPush;
				}
			}
		}
	}


	// ----------------------------
	// 3c) Apply same-sense pushes to matrices (geometry), then refresh AABB for next stages
	// ----------------------------
	for (let bi = 0; bi < keepCount; bi++) {
		if (!eligibleKeep[bi]) continue;

		const m = boxes[bi];
		const base = bi * 6;

		// world faces: axis 0/1/2, side 0/1
		for (let axis = 0; axis < 3; axis++) {
			for (let side = 0; side < 2; side++) {
				const slot = (axis << 1) | side;
				const d = pushW[base + slot];
				if (d <= 0) continue;

				pushApplied++;
				const pack = mapWorldFaceToLocalPacked(m, axis, side);
				const localAxis = pack & 3;
				const localSide = (pack >> 2) & 1;

				pushFaceInwardOnMatrix(m, localAxis, localSide, d);
			}
		}
	}

	// ----------------------------
	// 4) Count survivors
	// ----------------------------
	let survivorQuads = 0;
	for (let bi = 0; bi < keepCount; bi++) {
		survivorQuads += 6 - POPCOUNT6[killMaskKeep[bi] & 63];
	}

	return {
		killMaskKeep,
		eligibleKeep,
		survivorQuads,
		stats: {
			eligibleFaces,
			killedFaces,
			keepCount,
			maxFaces: keepCount * 6,
			nodeTop,
			maxNodes,
			push: {
				pushCandidates,
				pushApplied,
				pushHits,
				pushTests,
				pushMin: (pushMin === 1e30) ? 0 : pushMin,
				pushMax: pushMaxSeen,
				pushAvg: (pushHits ? (pushSum / pushHits) : 0),
			}
		}
	};
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

function isAabbCompatibleMat4(m, epsOrtho) {
	const epsLen = 1e-12;
	let used = 0;

	for (let col = 0; col < 3; col++) {
		const o = col * 4;
		const x = m[o + 0], y = m[o + 1], z = m[o + 2];
		const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);

		let idx = 0, aMax = ax;
		if (ay > aMax) { aMax = ay; idx = 1; }
		if (az > aMax) { aMax = az; idx = 2; }

		if (aMax <= epsLen) return false;

		if (idx === 0) { if (ay > epsOrtho * aMax || az > epsOrtho * aMax) return false; }
		else if (idx === 1) { if (ax > epsOrtho * aMax || az > epsOrtho * aMax) return false; }
		else { if (ax > epsOrtho * aMax || ay > epsOrtho * aMax) return false; }

		const bit = 1 << idx;
		if (used & bit) return false;
		used |= bit;
	}
	return used === 0b111;
}

// returns pack = axis | (side<<2)
function mapFaceLocalToWorldOutPacked(m, localAxis, localSide) {
	const o = localAxis * 4;
	const x = m[o + 0], y = m[o + 1], z = m[o + 2];
	const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);

	let idx = 0, aMax = ax, s = x;
	if (ay > aMax) { aMax = ay; idx = 1; s = y; }
	if (az > aMax) { idx = 2; s = z; }

	const sign = (s >= 0) ? 1 : -1;
	const dir = sign * (localSide ? 1 : -1);
	const side = (dir > 0) ? 1 : 0;

	return (idx | (side << 2)) | 0;
}

// returns pack = localAxis | (localSide<<2)
function mapWorldFaceToLocalPacked(m, axisW, sideW) {
	// axisW: 0,1,2 ; sideW: 0(-) / 1(+)
	let bestLA = 0;
	let bestDot = -1;
	let bestSign = 1;

	for (let la = 0; la < 3; la++) {
		const o = la * 4;
		const x = m[o + 0], y = m[o + 1], z = m[o + 2];

		let dot, s;
		if (axisW === 0) { dot = Math.abs(x); s = (x >= 0) ? 1 : -1; }
		else if (axisW === 1) { dot = Math.abs(y); s = (y >= 0) ? 1 : -1; }
		else { dot = Math.abs(z); s = (z >= 0) ? 1 : -1; }

		if (dot > bestDot) { bestDot = dot; bestLA = la; bestSign = s; }
	}

	// localSide meaning: + face along local axis (1) or - face (0)
	// worldSide desired means dirW = (+1 if sideW else -1) along axisW.
	// dirW = bestSign * dirLocal where dirLocal = (+1 if localSide=1 else -1)
	const dirW = sideW ? 1 : -1;

	// if bestSign * dirLocal == dirW  => dirLocal = dirW * bestSign
	const dirLocal = dirW * bestSign;         // +1 or -1
	const localSide = (dirLocal > 0) ? 1 : 0; // + local face?

	return (bestLA | (localSide << 2)) | 0;
}


function pushFaceInwardOnMatrix(m, localAxis, localSide, d) {
	if (d <= 0) return;

	const o = localAxis * 4;
	let ax = m[o + 0], ay = m[o + 1], az = m[o + 2];

	const len = Math.hypot(ax, ay, az);
	if (len <= 1e-12) return;

	// shrink axis length by d
	const newLen = Math.max(1e-6, len - d);
	const r = newLen / len;

	m[o + 0] = ax * r;
	m[o + 1] = ay * r;
	m[o + 2] = az * r;

	// move center so only that face moves inward:
	// localSide 1 = + face, so center shifts toward -axis by d/2
	// localSide 0 = - face, center shifts toward +axis by d/2
	const dir = localSide ? -1 : +1;
	const k = dir * (0.5 * d) / len; // axis unit * (dir*d/2)

	m[12] += ax * k;
	m[13] += ay * k;
	m[14] += az * k;
}
