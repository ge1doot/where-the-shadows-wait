/**
 * geometry.js
 * Purpose:
 *   CPU-side geometry processing and GPU-ready mesh construction.
 *
 * Responsibilities:
 *   - Face culling (coplanar + inside faces)
 *   - World-space corner and color computation
 *   - Quad enumeration and LOD bucket assignment
 *   - Direct packing into GPU vertex buffers
 *
 * Inputs:
 *   - CFDG output: boxes, AABB/OBB, bounds
 *
 * Outputs:
 *   - GPU-ready buckets (vertex arrays)
 *   - Scene bounds and geometry stats
 *
 * Notes:
 *   - Corner positions are computed AFTER coplanar push/shrink.
 *   - Face cull masks are strictly respected through packing.
 */

import {
	STATE_PRIM,
	STATE_HUE,
	STATE_SAT,
	STATE_BRIGHT,
	PRIM
} from "../lib/CFDG.js";

import { cullCoplanarFaces } from "./cullCoplanarFaces.js";
import { cullInsideFaces } from "./cullInsideFaces.js";
import { BUCKET_SPEC } from "../setup.js";
import { 
	makeStructs 
} from "../lib/struct.js";

import { chrono } from "../lib/chrono.js";

	// unit cube corners (local)
	const C = [
		[-0.5, -0.5, -0.5],
		[0.5, -0.5, -0.5],
		[0.5, 0.5, -0.5],
		[-0.5, 0.5, -0.5],
		[-0.5, -0.5, 0.5],
		[0.5, -0.5, 0.5],
		[0.5, 0.5, 0.5],
		[-0.5, 0.5, 0.5]
	];

	// unit Pyramid corners
	const CP = [
		[-0.5, -0.5, -0.5],
		[0.5, -0.5, -0.5],
		[0, 0.5, 0],
		[0, 0.5, 0],
		[-0.5, -0.5, 0.5],
		[0.5, -0.5, 0.5],
		[0, 0.5, 0],
		[0, 0.5, 0],
	];

	// faces: a,b,c,d (quad) in CCW as seen from outside
	const F = [
		[4, 5, 7, 6], // +Z
		[1, 0, 2, 3], // -Z
		[5, 1, 6, 2], // +X
		[0, 4, 3, 7], // -X
		[7, 6, 3, 2], // +Y
		[0, 1, 4, 5]  // -Y
	];


export function computeGeo(cfdg) {

	const {
		aabb,
		obb,
		boxes,
		keepCount,
		cellSize,
		boundsAABB,
		boundsSphere,
		stats
	} = cfdg;

	const { corners, rgb } = makeStructs({
		corners: { count: keepCount, stride: 24, Type: Float32Array }, // 8*3
		rgb: { count: keepCount, stride: 3, Type: Float32Array },
	});

	// Cull: coplanar face

	chrono.module("geometry.js").start("coplanarFaces");
	let res3 = cullCoplanarFaces({
		boxes,
		keepCount,
		aabb,
		cellSize,
		PRIM,
		STATE_PRIM,
	});

	chrono.stop();
	const { killMaskKeep, eligibleKeep } = res3;

	stats.CoplanarFacesCull = {
		killedFaces: res3.stats.killedFaces,
		survivorQuads: res3.survivorQuads,
		maxFaces: res3.stats.maxFaces
	};

	// Cull: inside-faces 
	chrono.start("insideFaces");
	let res4 = cullInsideFaces({
		boxes,
		keepCount,
		aabb,
		cellSize,
		eligibleKeep,
		killMaskKeep,
	});
	chrono.stop();

	stats.InsideFacesCull = {
		killedFaces: res4.killedFaces,
		testedPairs: res4.testedPairs,
		survivorQuads: res4.survivorQuads,
	};

	const numQuads = res4.survivorQuads;

	buildCornersAndRgb({ 
		boxes, 
		keepCount, 
		corners, 
		rgb, 
		PRIM, 
		STATE_PRIM, 
		STATE_HUE, 
		STATE_SAT, 
		STATE_BRIGHT,
		C, CP, F
	});

	// ------------------------------------------------------------
	// Bucketize surviving faces 
	// ------------------------------------------------------------

	chrono.start("bucketize");
	const quadRefs = buildQuadRefs(corners, keepCount, killMaskKeep, numQuads);
	const { quadKeep, quadFace } = quadRefs;
	const bucketCount = BUCKET_SPEC.length;

	// 0) Exact targets (matches your current behavior)
	let pctSum = 0;
	for (const s of BUCKET_SPEC) if (s.name !== "XS") pctSum += s.pct | 0;
	if (pctSum > 100) throw new Error(`BUCKET_SPEC invalid: pct sum = ${pctSum} > 100`);

	const target = new Uint32Array(bucketCount);
	let assigned = 0;
	let xsIndex = -1;

	for (let b = 0; b < bucketCount; b++) {
		const spec = BUCKET_SPEC[b];
		if (spec.name === "XS") { xsIndex = b; continue; }
		const want = Math.floor((numQuads * (spec.pct | 0)) / 100);
		target[b] = want;
		assigned += want;
	}
	if (xsIndex < 0) throw new Error("BUCKET_SPEC must contain XS bucket");
	target[xsIndex] = numQuads - assigned;

	// 1) Calibrate log2(area) range in 1 pass
	let minL = 1e30, maxL = -1e30;

	for (let qi = 0; qi < numQuads; qi++) {
		const kii = quadKeep[qi];
		const fi = quadFace[qi];
		let a2 = quadArea2FromCorners(corners[kii], fi, F);
		const L = Math.log2(a2 + 1e-30);
		if (L < minL) minL = L;
		if (L > maxL) maxL = L;
	}

	// Avoid degenerate range
	const span = (maxL - minL) || 1.0;

	// 2) Bin quads (O(N))
	const NBINS = 96; // 64..128 works; 96 is a sweet spot
	const binOfQuad = new Uint8Array(numQuads);
	const countBin = new Uint32Array(NBINS);

	const invSpan = 1.0 / span;

	for (let qi = 0; qi < numQuads; qi++) {
		const kii = quadKeep[qi];
		const fi = quadFace[qi];

		let a2 = quadArea2FromCorners(corners[kii], fi, F);

		const L = Math.log2(a2 + 1e-30);
		let b = ((L - minL) * invSpan * (NBINS - 1)) | 0;
		if (b < 0) b = 0;
		else if (b >= NBINS) b = NBINS - 1;

		binOfQuad[qi] = b;
		countBin[b]++;
	}

	// 3) Prefix sums -> listByBin (stable packing, no allocations)
	const startBin = new Uint32Array(NBINS);
	let sum = 0;
	for (let b = 0; b < NBINS; b++) {
		startBin[b] = sum;
		sum += countBin[b];
	}

	const cursorBin = startBin.slice();
	const listByBin = new Uint32Array(numQuads);

	for (let qi = 0; qi < numQuads; qi++) {
		const b = binOfQuad[qi];
		listByBin[cursorBin[b]++] = qi;
	}

	// 4) Assign buckets by consuming bins from large -> small (exact quotas)
	const bucketOfQuad = new Uint8Array(numQuads);

	let curBucket = 0;
	let curNeed = target[curBucket];

	function advanceBucket() {
		while (curBucket < bucketCount && curNeed === 0) {
			curBucket++;
			curNeed = (curBucket < bucketCount) ? target[curBucket] : 0;
		}
	}

	advanceBucket();

	for (let b = NBINS - 1; b >= 0; b--) {
		const begin = startBin[b];
		const end = begin + countBin[b];

		for (let idx = begin; idx < end; idx++) {
			const qi = listByBin[idx];

			if (curBucket >= bucketCount) {
				bucketOfQuad[qi] = xsIndex;
				continue;
			}

			bucketOfQuad[qi] = curBucket;

			curNeed--;
			if (curNeed === 0) advanceBucket();
		}
	}
	chrono.stop();

	// Build GPU buckets:
	const buckets = computeBucketsFromCorners(
		corners,
		rgb,
		quadRefs,
		bucketOfQuad,
		numQuads,
		F,
	);

	return {
		bounds: boundsSphere,
		AABB: boundsAABB,
		quadCount: numQuads,
		buckets,
		stats
	};
}

// ------------------------------------------------------------
// 2) Build quad references (keep-local)
// ------------------------------------------------------------
// Build a flat list of quads to render: for each kept box, enumerate the 6 faces
// and skip killed faces via killMaskKeep (bitmask 0..5).
export function buildQuadRefs(corners, keepCount, killMaskKeep, numQuads) {
	const quadKeep = new Uint32Array(numQuads);
	const quadFace = new Uint8Array(numQuads);

	let qi = 0;
	const MIN_FACE_AREA2 = 1e-20;
	for (let kii = 0; kii < keepCount; kii++) {
		const km = killMaskKeep[kii] & 63;
		for (let fi = 0; fi < 6; fi++) {
			if (km & (1 << fi)) continue;
			const area2 = quadArea2FromCorners(corners[kii], fi, F);
			if (area2 < MIN_FACE_AREA2) continue;
			if (qi >= numQuads) break;
			quadKeep[qi] = kii;
			quadFace[qi] = fi;
			qi++;
		}
	}

	return { quadKeep, quadFace };
}

// ------------------------------------------------------------
// Quad area = |(B-A) x (D-A)| (parallelogram area, i.e. 2x triangle area)
// Quad "area^2" from cached corners: |(B-A)x(D-A)|^2
export function quadArea2FromCorners(base, fi, F) {
	const face = F[fi];

	const a3 = face[0] * 3;
	const b3 = face[1] * 3;
	const d3 = face[3] * 3;

	const ax = base[a3], ay = base[a3 + 1], az = base[a3 + 2];
	const bx = base[b3], by = base[b3 + 1], bz = base[b3 + 2];
	const dx = base[d3], dy = base[d3 + 1], dz = base[d3 + 2];

	const abx = bx - ax, aby = by - ay, abz = bz - az;
	const adx = dx - ax, ady = dy - ay, adz = dz - az;

	const cx = aby * adz - abz * ady;
	const cy = abz * adx - abx * adz;
	const cz = abx * ady - aby * adx;

	return cx * cx + cy * cy + cz * cz;
}

// ------------------------------------------------------------
// Build GPU buckets directly from cached corners
// ------------------------------------------------------------

export function computeBucketsFromCorners(corners, rgb, quadRefs, bucketOfQuad, numQuads, F) {
	const { quadKeep, quadFace } = quadRefs;

	const buckets = [];
	const bucketCount = BUCKET_SPEC.length;

	const US = [0, 1, 1, 0, 1, 0];
	const VT = [0, 0, 1, 0, 1, 1];
	// quad split into 2 triangles: A B D, A D C
	const VERT = [0, 1, 3, 0, 3, 2]; // indices in face[]
	const U = [0, 1, 1, 0, 1, 0];
	const V = [0, 0, 1, 0, 1, 1];

	// counts
	const counts = new Uint32Array(bucketCount);
	for (let qi = 0; qi < numQuads; qi++) counts[bucketOfQuad[qi]]++;

	// per-bucket state
	const quadLocal = new Uint32Array(bucketCount); // how many quads already written in bucket
	const sizeB = new Uint16Array(bucketCount);
	const tpsB = new Uint16Array(bucketCount);
	const halfB = new Float32Array(bucketCount);

	// allocate buckets
	for (let b = 0; b < bucketCount; b++) {
		const quadCount = counts[b];
		if (!quadCount) { buckets[b] = null; continue; }

		const spec = BUCKET_SPEC[b];
		const size = Math.ceil(Math.sqrt(quadCount));
		const texelsPerSide = spec.forceTexelsPerSide ?? Math.max(1, (spec.atlasRes / size) | 0);
		const half = 0.5 / texelsPerSide;

		sizeB[b] = size;
		tpsB[b] = texelsPerSide;
		halfB[b] = half;

		const vCount = quadCount * 6;
		const vertexArrays = {
			bPos: new Float32Array(vCount * 3),
			bNor: new Float32Array(vCount * 3),
			bUv: new Float32Array(vCount * 2),
			bUvo: new Float32Array(vCount * 2),
			bUvr: new Float32Array(vCount * 4),
			bCol: new Float32Array(vCount * 3),
		};

		buckets[b] = {
			name: spec.name,
			vertexArrays,
			quadCount,
			size,
			texelsPerSide,
			atlasRes: spec.atlasRes,
			vCount,
			loadGPU: null,
		};

		buckets[b].loadGPU = function (mesh, attribs = []) {
			for (const attrib of attribs) {
				const buffer = mesh.addBuffer(attrib.buffer);
				const srcArr = vertexArrays[attrib.buffer];
				if (!srcArr) throw new Error(`${attrib.buffer} missing`);
				buffer.data(srcArr);
				vertexArrays[attrib.buffer] = null;
				mesh.addAttrib(attrib);
			}
		};
	}

	// write pass: direct
	for (let qi = 0; qi < numQuads; qi++) {

		const b = bucketOfQuad[qi];
		const bucket = buckets[b];
		if (!bucket) continue;

		const { bPos, bNor, bUv, bUvo, bUvr, bCol } = bucket.vertexArrays;

		// ---- quad slot in bucket ----
		const local = quadLocal[b]++;
		const vp0 = local * 6;

		const size = sizeB[b];
		const half = halfB[b];

		const s = local % size;
		const t = (local / size) | 0;

		const s0 = (s + half) / size;
		const t0 = (t + half) / size;
		const s1 = (s + 1 - half) / size;
		const t1 = (t + 1 - half) / size;

		const rs0 = s / size;
		const rt0 = t / size;
		const rs1 = (s + 1) / size;
		const rt1 = (t + 1) / size;

		// ---- geometry fetch ----
		const kii = quadKeep[qi];
		const fi = quadFace[qi];

		const base = corners[kii];
		const face = F[fi];

		const a3 = face[0] * 3;
		const b3 = face[1] * 3;
		const c3 = face[2] * 3;
		const d3 = face[3] * 3;

		const ax = base[a3], ay = base[a3 + 1], az = base[a3 + 2];
		const bx = base[b3], by = base[b3 + 1], bz = base[b3 + 2];
		const cx = base[c3], cy = base[c3 + 1], cz = base[c3 + 2];

		// ---- normal (once per quad) ----
		const abx = bx - ax, aby = by - ay, abz = bz - az;
		const acx = cx - ax, acy = cy - ay, acz = cz - az;

		const nx = aby * acz - abz * acy;
		const ny = abz * acx - abx * acz;
		const nz = abx * acy - aby * acx;

		const col = rgb[kii];

		// ---- emit 6 vertices ----
		for (let k = 0; k < 6; k++) {

			const vp = vp0 + k;

			const dst3 = vp * 3;
			const dst2 = vp * 2;
			const dst4 = vp * 4;

			const src = face[VERT[k]] * 3;

			bPos[dst3] = base[src];
			bPos[dst3 + 1] = base[src + 1];
			bPos[dst3 + 2] = base[src + 2];

			bNor[dst3] = nx;
			bNor[dst3 + 1] = ny;
			bNor[dst3 + 2] = nz;

			bCol[dst3] = col[0];
			bCol[dst3 + 1] = col[1];
			bCol[dst3 + 2] = col[2];

			const us = U[k];
			const vt = V[k];

			bUv[dst2] = us ? s1 : s0;
			bUv[dst2 + 1] = vt ? t1 : t0;

			bUvo[dst2] = us ? rs1 : rs0;
			bUvo[dst2 + 1] = vt ? rt1 : rt0;

			bUvr[dst4] = rs0;
			bUvr[dst4 + 1] = rt0;
			bUvr[dst4 + 2] = rs1;
			bUvr[dst4 + 3] = rt1;
		}
	}

	// compact output (skip null buckets)
	const out = [];
	for (let b = 0; b < bucketCount; b++) if (buckets[b]) out.push(buckets[b]);
	return out;
}

function buildCornersAndRgb({ boxes, keepCount, corners, rgb, PRIM, STATE_PRIM, STATE_HUE, STATE_SAT, STATE_BRIGHT, C, CP, F }) {

	const f = (h, s, v, n, k = (n + h / 60) % 6) => {
		return v - v * s * Math.max(Math.min(k, 4 - k, 1), 0);
	};

	function hsv2rgb(out, h, s, v) {
		out[0] = f(h, s, v, 5);
		out[1] = f(h, s, v, 3);
		out[2] = f(h, s, v, 1);
		return out;
	}

	const col = new Float32Array(3);

	for (let id = 0; id < keepCount; id++) {
		const m = boxes[id];

		// corners
		const base = corners[id];
		const Cl = (m[STATE_PRIM] === PRIM.PYRAMID) ? CP : C;

		// local->world: column-major mat4 * [lx ly lz 1]
		const m0 = m[0], m1 = m[1], m2 = m[2];
		const m4 = m[4], m5 = m[5], m6 = m[6];
		const m8 = m[8], m9 = m[9], m10 = m[10];
		const m12 = m[12], m13 = m[13], m14 = m[14];

		for (let i = 0; i < 8; i++) {
			const p = Cl[i];
			const lx = p[0], ly = p[1], lz = p[2];

			const oi = i * 3;
			base[oi + 0] = m0 * lx + m4 * ly + m8 * lz + m12;
			base[oi + 1] = m1 * lx + m5 * ly + m9 * lz + m13;
			base[oi + 2] = m2 * lx + m6 * ly + m10 * lz + m14;
		}

		// rgb
		hsv2rgb(col, m[STATE_HUE], m[STATE_SAT], m[STATE_BRIGHT]);
		const c = rgb[id];
		c[0] = col[0]; c[1] = col[1]; c[2] = col[2];
	}
}