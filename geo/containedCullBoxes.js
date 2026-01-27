/**
 * containedCullBoxes.js
 * Purpose:
 *   CPU-side elimination of fully contained boxes using a two-stage strategy:
 *   a fast streaming broad-phase cull followed by a safe global post-pass.
 *
 * Responsibilities:
 *   - Streaming containment cull at primitive emission time (AABB + OBB tests).
 *   - Global containment cull after full scene generation (pairwise, unique).
 *   - Spatial acceleration via a 3D grid (head/next linked lists).
 *
 * Strategy:
 *   1) Broad phase: AABB containment using a spatial grid.
 *   2) Narrow phase: exact OBB containment test.
 *   3) Volume-based early rejection to avoid unnecessary OBB tests.
 *
 * Design notes:
 *   - Streaming cull cannot see future primitives; a global post-pass is required.
 *   - Grid keys use a hash-based 32-bit spatial hash (no fixed bounds).
 *   - Degenerate boxes (near-zero volume) are expected to be filtered upstream.
 *
 * Inputs:
 *   - aabbCache, obbCache, volCache (precomputed per box)
 *   - CFDG state array with visibility and ID fields
 *
 * Outputs:
 *   - Updates STATE_VISIBLE flags in-place
 *   - Returns statistics about killed boxes
 *
 * Performance:
 *   - Zero allocations in hot paths
 *   - O(N) average behavior with strong spatial locality
 */

export function makeStreamingContainedCull({ grid, aabbCache, obbCache } = {}) {
	let curId = 0;
	let x0 = 0, y0 = 0, z0 = 0, x1 = 0, y1 = 0, z1 = 0;
	let keep = true;

	function candidate(j) {
		if (j === curId) return;

		const aj = aabbCache[j];
		const jx0 = aj[0], jy0 = aj[1], jz0 = aj[2];
		const jx1 = aj[3], jy1 = aj[4], jz1 = aj[5];

		// i AABB inside j AABB?
		if (x0 < jx0 || x1 > jx1 || y0 < jy0 || y1 > jy1 || z0 < jz0 || z1 > jz1) return;

		if (obbContainsOBB(obbCache[curId], obbCache[j])) {
			keep = false;
			return false; // early break
		}
	}

	function tryAdd(id) {
		curId = id;

		const ai = aabbCache[id];
		x0 = ai[0]; y0 = ai[1]; z0 = ai[2];
		x1 = ai[3]; y1 = ai[4]; z1 = ai[5];

		keep = true;
		grid.forEachCandidateAABBUnique(x0, y0, z0, x1, y1, z1, candidate);

		if (!keep) return false;
		grid.insertAABB(id, x0, y0, z0, x1, y1, z1);
		return true;
	}

	return { tryAdd };
}

export function postCullContainedGlobal({
	grid,
	aabbCache,
	obbCache,
	volCache,
	state,
	boxCount,
	STATE_VISIBLE,
	STATE_ID,
} = {}) {

	// 1) rebuild grid from visible items (streaming grid peut aussi servir, mais rebuild = safe)
	grid.clear();

	for (let i = 0; i < boxCount; i++) {
		const m = state[i];
		if (m[STATE_VISIBLE] === 0) continue;

		const id = m[STATE_ID] | 0;
		const aabb = aabbCache[id];

		const x0 = aabb[0], y0 = aabb[1], z0 = aabb[2];
		const x1 = aabb[3], y1 = aabb[4], z1 = aabb[5];

		grid.insertAABB(i, x0, y0, z0, x1, y1, z1); // NOTE: store state-index i in grid
	}

	let killed = 0;

	// 2) query per visible i, unique candidates
	for (let i = 0; i < boxCount; i++) {
		const mi = state[i];
		if (mi[STATE_VISIBLE] === 0) continue;

		const idI = mi[STATE_ID] | 0;
		const aabb = aabbCache[idI];

		const x0 = aabb[0], y0 = aabb[1], z0 = aabb[2];
		const x1 = aabb[3], y1 = aabb[4], z1 = aabb[5];

		const vI = volCache[idI];

		grid.forEachCandidateAABBUnique(x0, y0, z0, x1, y1, z1, (j) => {
			if (j <= i) return; // pair handled once, also skip self

			const mj = state[j];
			const idJ = mj[STATE_ID] | 0;

			const aabb = aabbCache[idJ];

			const jx0 = aabb[0], jy0 = aabb[1], jz0 = aabb[2];
			const jx1 = aabb[3], jy1 = aabb[4], jz1 = aabb[5];

			// --- i in j ? ---
			if (x0 >= jx0 && x1 <= jx1 &&
				y0 >= jy0 && y1 <= jy1 &&
				z0 >= jz0 && z1 <= jz1) {

				// volume filter:
				if (volCache[idJ] < vI) return;

				if (obbContainsOBB(obbCache[idI], obbCache[idJ])) {
					mi[STATE_VISIBLE] = 0;
					killed++;
					return false; // i is dead, stop scanning candidates
				}
			}

			// --- j in i ? ---
			if (jx0 >= x0 && jx1 <= x1 &&
				jy0 >= y0 && jy1 <= y1 &&
				jz0 >= z0 && jz1 <= z1) {

				// volume filter:
				if (vI < volCache[idJ]) return;

				if (obbContainsOBB(obbCache[idJ], obbCache[idI])) {
					mj[STATE_VISIBLE] = 0;
					killed++;
				}
			}
		});
	}

	return { killed };
}

function obbContainsOBB(iobb, jobb, eps = 1e-6) {
	// --- Container j ---
	const cx = jobb[0], cy = jobb[1], cz = jobb[2];
	const j0x = jobb[3], j0y = jobb[4], j0z = jobb[5];
	const j1x = jobb[6], j1y = jobb[7], j1z = jobb[8];
	const j2x = jobb[9], j2y = jobb[10], j2z = jobb[11];
	const hxj = jobb[12], hyj = jobb[13], hzj = jobb[14];

	// --- Contenu i ---
	const cix = iobb[0], ciy = iobb[1], ciz = iobb[2];
	const i0x = iobb[3], i0y = iobb[4], i0z = iobb[5];
	const i1x = iobb[6], i1y = iobb[7], i1z = iobb[8];
	const i2x = iobb[9], i2y = iobb[10], i2z = iobb[11];
	const hxi = iobb[12], hyi = iobb[13], hzi = iobb[14];

	// --- Vector Ci - Cj ---
	const dx = cix - cx, dy = ciy - cy, dz = ciz - cz;

	// --- Proj centre i dans repère j ---
	const p0 = dx * j0x + dy * j0y + dz * j0z;
	const p1 = dx * j1x + dy * j1y + dz * j1z;
	const p2 = dx * j2x + dy * j2y + dz * j2z;

	// --- Pré-calcul des dot(ax_i, ax_j) ---
	const d00 = i0x * j0x + i0y * j0y + i0z * j0z;
	const d01 = i1x * j0x + i1y * j0y + i1z * j0z;
	const d02 = i2x * j0x + i2y * j0y + i2z * j0z;

	const d10 = i0x * j1x + i0y * j1y + i0z * j1z;
	const d11 = i1x * j1x + i1y * j1y + i1z * j1z;
	const d12 = i2x * j1x + i2y * j1y + i2z * j1z;

	const d20 = i0x * j2x + i0y * j2y + i0z * j2z;
	const d21 = i1x * j2x + i1y * j2y + i1z * j2z;
	const d22 = i2x * j2x + i2y * j2y + i2z * j2z;

	// --- Pour chaque axe j, calculer l'extension projetée de i ---
	const ext0 = Math.abs(hxi * d00) + Math.abs(hyi * d01) + Math.abs(hzi * d02);
	const ext1 = Math.abs(hxi * d10) + Math.abs(hyi * d11) + Math.abs(hzi * d12);
	const ext2 = Math.abs(hxi * d20) + Math.abs(hyi * d21) + Math.abs(hzi * d22);

	// --- Test de contenance ---
	if (p0 + ext0 > hxj + eps || p0 - ext0 < -hxj - eps) return false;
	if (p1 + ext1 > hyj + eps || p1 - ext1 < -hyj - eps) return false;
	if (p2 + ext2 > hzj + eps || p2 - ext2 < -hzj - eps) return false;

	return true;
}

// ------------------------------------------------------------
// AABB/OBB extraction from transform state
// - Writes AABB (6 floats) and OBB (15 floats) into out arrays.
// - Returns OBB volume (Hx*Hy*Hz) for cheap containment filtering.
// ------------------------------------------------------------
export function computeAABB_OBB(aabb, obb, m) {

	// OBB center (world)
	const cx = m[12], cy = m[13], cz = m[14];

	// Basis vectors (world), scaled by box size
	const x0 = m[0], y0 = m[1], z0 = m[2];
	const x1 = m[4], y1 = m[5], z1 = m[6];
	const x2 = m[8], y2 = m[9], z2 = m[10];

	// Axis lengths (box size along each local axis)
	const sx = Math.hypot(x0, y0, z0) || 1.0;
	const sy = Math.hypot(x1, y1, z1) || 1.0;
	const sz = Math.hypot(x2, y2, z2) || 1.0;

	const invSx = 1.0 / sx;
	const invSy = 1.0 / sy;
	const invSz = 1.0 / sz;

	// Orthonormal axes
	const ax0x = x0 * invSx, ax0y = y0 * invSx, ax0z = z0 * invSx;
	const ax1x = x1 * invSy, ax1y = y1 * invSy, ax1z = z1 * invSy;
	const ax2x = x2 * invSz, ax2y = y2 * invSz, ax2z = z2 * invSz;

	const Hx = sx * 0.5, Hy = sy * 0.5, Hz = sz * 0.5;
	const vol = Hx * Hy * Hz;

	// OBB layout: [C, axis0, axis1, axis2, halfExtents]
	obb[0] = cx; obb[1] = cy; obb[2] = cz;
	obb[3] = ax0x; obb[4] = ax0y; obb[5] = ax0z;
	obb[6] = ax1x; obb[7] = ax1y; obb[8] = ax1z;
	obb[9] = ax2x; obb[10] = ax2y; obb[11] = ax2z;
	obb[12] = Hx; obb[13] = Hy; obb[14] = Hz;

	// AABB extents from oriented basis (sum of absolute column contributions)
	const ex = 0.5 * (Math.abs(x0) + Math.abs(x1) + Math.abs(x2));
	const ey = 0.5 * (Math.abs(y0) + Math.abs(y1) + Math.abs(y2));
	const ez = 0.5 * (Math.abs(z0) + Math.abs(z1) + Math.abs(z2));

	aabb[0] = cx - ex;
	aabb[1] = cy - ey;
	aabb[2] = cz - ez;
	aabb[3] = cx + ex;
	aabb[4] = cy + ey;
	aabb[5] = cz + ez;

	return vol;
}


/* 
   3D grid with head/next linked lists, injective keys for bounded worlds.
   - cellMap: Map<uint32, int head> where head is node index (0 = empty).
   - Nodes: item[node] = boxId (or state index), next[node] = next node, node indices start at 1.
   - Dedup: seen[item] stamp array, per-query tag.
*/
export function makeGrid3DHeadNext({
	cellSize,
	maxItems,
	maxNodes,
	throwOnOverflow = false,
} = {}) {

	const cellMap = new Map();

	const next = new Int32Array(maxNodes + 1);
	const item = new Int32Array(maxNodes + 1);
	let nodeTop = 0;

	const seen = new Uint32Array(maxItems);
	let tag = 1;

	function key3(gx, gy, gz) {
		let h = gx * 73856093;
		h ^= gy * 19349663;
		h ^= gz * 83492791;
		return h >>> 0;
	}

	function clear() {
		cellMap.clear();
		nodeTop = 0;
	}

	function beginQuery() {
		tag++;
		if (tag === 0xffffffff) { seen.fill(0); tag = 1; }
	}

	const tiny = 1e-12;

	function insertAABB(itemId, x0, y0, z0, x1, y1, z1) {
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
					if (!k) continue;

					const head = cellMap.get(k) | 0;

					const n = ++nodeTop;
					if (n > maxNodes) {
						if (throwOnOverflow) throw new Error(`Grid overflow: nodeTop=${n} > maxNodes=${maxNodes}`);
						return;
					}

					item[n] = itemId;
					next[n] = head;
					cellMap.set(k, n);
				}
	}

	function forEachCandidateAABB(x0, y0, z0, x1, y1, z1, cb) {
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
					if (!k) continue;

					let n = cellMap.get(k) | 0;
					while (n) {
						const id = item[n] | 0;
						if (seen[id] !== tag) {
							seen[id] = tag;
							if (cb(id) === false) return;
						}
						n = next[n] | 0;
					}
				}
	}

	function forEachCandidateAABBUnique(x0, y0, z0, x1, y1, z1, cb) {
		beginQuery();
		return forEachCandidateAABB(x0, y0, z0, x1, y1, z1, cb);
	}

	function stats() {
		const s = cellMap.size;
		return {
			cellMapSize: s,
			nodeTop,
			avgNodesPerCell: s ? (nodeTop / s) : 0,
		};
	}

	return {
		clear,
		beginQuery,
		insertAABB,
		forEachCandidateAABB,
		forEachCandidateAABBUnique,
		stats
	};
}