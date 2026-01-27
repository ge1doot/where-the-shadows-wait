/**
 * canvas.js — Canvas + DPR resize helper
 * ------------------------------------
 *
 * Small utility to manage a single HTMLCanvasElement with:
 * - devicePixelRatio handling (clamped)
 * - resize / scroll tracking
 * - optional resize callback
 *
 * The canvas size is kept in sync with its CSS size and DPR,
 * and exposes width / height in device pixels.
 *
 * This module is intentionally minimal and framework-free.
 *
 * Usage:
 *   import { createCanvas } from "./lib/canvas.js";
 *   const canvas = createCanvas("#canvas", {
 *     dprMax: 2,
 *     onResize: (w, h) => { ... }
 *   });
 *
 * Author: Gerard Ferrandez (ge1doot)
 */

const canvas = {
	elem: null,
	width: 0,
	height: 0,
	dpr: 0,
	rect: null,
	// API
	resize,
	requestResize,
	setOnResize,
	dispose,
	get onResize() { return onResize; }
};

let onResize = null;
let dprMax = 2;

function updateRect() {
	canvas.rect = canvas.elem.getBoundingClientRect();
}

function resize() {
	canvas.dpr = Math.max(1, Math.min(dprMax, window.devicePixelRatio || 1));
	const w = ((canvas.elem.clientWidth || window.innerWidth) * canvas.dpr) | 0;
	const h = ((canvas.elem.clientHeight || window.innerHeight) * canvas.dpr) | 0;
	if (w === canvas.width && h === canvas.height && canvas.rect) return;
	canvas.width = canvas.elem.width = w;
	canvas.height = canvas.elem.height = h;

	updateRect();
	if (onResize) onResize(w, h);
}

function requestResize() {
	canvas.width = -1;
	canvas.height = -1;
	resize();
}

function setOnResize(fn, fire = false) {
	onResize = (typeof fn === "function") ? fn : null;
	if (fire === true) requestResize();
	return canvas;
}

const onResizeEvt = () => resize();
const onScrollEvt = () => updateRect();

function dispose() {
	window.removeEventListener("resize", onResizeEvt, false);
	window.removeEventListener("scroll", onScrollEvt, true);
}

export function createCanvas(selector, options = {}) {
	canvas.elem = document.querySelector(selector);
	dprMax = options.dprMax ?? 2;
	onResize = (typeof options.onResize === "function") ? options.onResize : null;
	canvas.elem.style.touchAction = "none";
	window.addEventListener("resize", onResizeEvt, false);
	window.addEventListener("scroll", onScrollEvt, true);
	requestResize();
	return canvas;
}
