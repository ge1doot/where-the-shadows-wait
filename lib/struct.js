/**
 * struct.js
 *
 * Tiny helper to build SoA-style "struct arrays" on top of TypedArrays.
 *
 * Motivation:
 * - JavaScript has no native struct-of-arrays abstraction.
 * - TypedArrays are fast but awkward when you want per-item views.
 *
 * This module provides:
 * - A single contiguous ArrayBuffer
 * - One TypedArray view per "struct instance"
 * - Zero per-frame allocations
 *
 * Typical use cases:
 * - Geometry data (positions, normals, colors, UVs)
 * - CPU-side simulation buffers
 * - Any fixed-layout, numeric data processed in tight loops
 *
 * Design notes:
 * - Memory layout is explicit and predictable
 * - No magic, no proxies, no classes
 * - Views are cheap; the buffer is shared
 *
 * This is intentionally minimal — just enough structure
 * to stay fast, readable, and allocation-free.
 */

export function makeStructArray(count, stride, Type = Float32Array) {
	const bytesPerElem = Type.BYTES_PER_ELEMENT;
	const buffer = new ArrayBuffer(count * stride * bytesPerElem);
	const array = new Array(count);

	for (let id = 0; id < count; id++) {
		const byteOffset = id * stride * bytesPerElem;
		array[id] = new Type(buffer, byteOffset, stride);
	}

	return array;
}

export function makeStructs(defs) {
	const out = {};

	for (const name in defs) {
		const { count, stride, Type } = defs[name];
		const array = makeStructArray(count, stride, Type);
		out[name] = array;
	}

	return out;
}