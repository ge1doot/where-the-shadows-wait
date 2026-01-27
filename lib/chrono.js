// lib/chrono.js

import { DEBUG } from "../setup.js";

export function createChrono({ enabled = false, now = () => performance.now() } = {}) {
	if (!enabled) {
		const nop = () => api;
		const api = {
			enabled: false,
			module: nop,
			start: nop,
			stop: nop,
			mark: nop,
			scope(_name, fn) { return fn(); },
			reset() { },
			timeline() { return []; },
			stats() { return []; },
			gantt() { return ""; }
		};
		return api;
	}

	let currentModule = "";
	let seq = 0;

	const stack = [];          // active spans
	const events = [];         // completed spans + marks
	const agg = Object.create(null); // key -> {module,name,count,ms,min,max}

	function keyOf(module, name) {
		return (module ? module + "|" : "") + name;
	}

	function addAgg(module, name, dt) {
		const k = keyOf(module, name);
		let s = agg[k];
		if (!s) {
			s = agg[k] = { module, name, count: 0, ms: 0, min: Infinity, max: 0 };
		}
		s.count++;
		s.ms += dt;
		if (dt < s.min) s.min = dt;
		if (dt > s.max) s.max = dt;
	}

	function module(name = "") {
		currentModule = name;
		return api;
	}

	function start(name) {
		const t0 = now();
		const parent = stack.length ? stack[stack.length - 1].id : -1;
		const span = {
			id: seq++,
			module: currentModule,
			name,
			t0,
			t1: 0,
			depth: stack.length,
			parent
		};
		stack.push(span);
		return api;
	}

	function stop(name = undefined) {
		const t1 = now();
		const span = stack.pop();
		if (!span) throw new Error("[chrono] stop() with empty stack");

		if (name !== undefined && name !== span.name) {
			throw new Error(`[chrono] stop("${name}") but last span is "${span.name}"`);
		}

		span.t1 = t1;
		const dt = t1 - span.t0;

		events.push(span);
		addAgg(span.module, span.name, dt);
		return dt;
	}

	// point-in-time marker (first pixel, boot done, etc.)
	function mark(name) {
		const t = now();
		events.push({
			id: seq++,
			module: currentModule,
			name,
			t0: t,
			t1: t,
			depth: stack.length,
			parent: stack.length ? stack[stack.length - 1].id : -1,
			mark: true
		});
		return api;
	}

	// safe helper: auto-stop even if fn throws
	function scope(name, fn) {
		start(name);
		try {
			return fn();
		} finally {
			stop(name);
		}
	}

	function reset() {
		currentModule = "";
		seq = 0;
		stack.length = 0;
		events.length = 0;
		for (const k in agg) delete agg[k];
	}

	// raw timeline (useful for console.table or exporting JSON)
	function timeline() {
		// Return a copy with small numbers for readability
		return events.map(e => ({
			module: e.module,
			name: e.name,
			depth: e.depth,
			parent: e.parent,
			t0: +e.t0.toFixed(3),
			t1: +e.t1.toFixed(3),
			ms: +((e.t1 - e.t0)).toFixed(3),
			mark: !!e.mark
		}));
	}

	// aggregated stats (good for "what costs what")
	function stats() {
		const out = [];
		for (const k in agg) {
			const s = agg[k];
			out.push({
				module: s.module,
				name: s.name,
				count: s.count,
				ms: +(s.ms).toFixed(3),
				avg: +(s.ms / s.count).toFixed(3),
				min: +(s.min).toFixed(3),
				max: +(s.max).toFixed(3)
			});
		}
		out.sort((a, b) => b.ms - a.ms);
		return out;
	}

	function ascii(timelineRows, {
		msPerBlock = 2,       // 1 bloc = 2ms
		labelWidth = 28,      // padding label
		showNonLeafBars = false, // si true: barres aussi sur les noeuds parents
		blockChar = "█",
		markChar = "|"
	} = {}) {
		if (!timelineRows || timelineRows.length === 0) return "";

		// ---- build a stable node tree by walking parent indices ----
		// Node key is the full path: module / name / name / ...
		const nodes = new Map(); // key -> node
		const order = [];        // first-seen node order (stable print)

		function getOrCreateNode(key, label, depth) {
			let n = nodes.get(key);
			if (!n) {
				n = { key, label, depth, ms: 0, count: 0, markCount: 0, children: new Set() };
				nodes.set(key, n);
				order.push(key);
			}
			return n;
		}

		// build path for each event row i: ["module", ...ancestorNames, name]
		function buildPath(i) {
			const parts = [];
			let cur = timelineRows[i];
			// module as root group (always)
			const mod = cur.module || "";
			parts.push(mod || "(root)");

			// walk parents from current -> root
			const stack = [];
			let p = cur.parent;
			while (p != null && p >= 0) {
				const pe = timelineRows[p];
				stack.push(pe.name);
				p = pe.parent;
			}
			// parents from root to leaf
			for (let k = stack.length - 1; k >= 0; k--) parts.push(stack[k]);

			// finally this event name
			parts.push(cur.name);

			return parts;
		}

		// create nodes + aggregate ms/count
		for (let i = 0; i < timelineRows.length; i++) {
			const e = timelineRows[i];
			const ms = (e.t1 - e.t0);

			const parts = buildPath(i);

			// build nodes along path and link parent->child
			let key = "";
			for (let d = 0; d < parts.length; d++) {
				const label = parts[d];
				key = (d === 0) ? label : (key + "." + label);

				const n = getOrCreateNode(key, label, d);

				// link parent -> child
				if (d > 0) {
					const pkey = key.slice(0, key.lastIndexOf("."));
					getOrCreateNode(pkey, parts[d - 1], d - 1).children.add(key);
				}
			}

			// aggregate on the *leaf node* (the actual event)
			const leafKey = parts.join(".");
			const leaf = getOrCreateNode(leafKey, parts[parts.length - 1], parts.length - 1);
			leaf.count += 1;
			leaf.ms += ms;
			if (e.mark) leaf.markCount += 1;
		}

		// helper: bar
		const bar = (ms, isMark) => {
			if (isMark) return markChar;
			const units = Math.max(1, Math.round(ms / msPerBlock));
			return blockChar.repeat(units);
		};

		// Build a child list preserving first-seen order
		const firstSeenIndex = new Map(order.map((k, idx) => [k, idx]));
		function sortedChildren(set) {
			return Array.from(set).sort((a, b) => firstSeenIndex.get(a) - firstSeenIndex.get(b));
		}

		// Find roots: depth 0 nodes (modules)
		const roots = order.filter(k => nodes.get(k).depth === 0);

		const lines = [];

		function printNode(key) {
			const n = nodes.get(key);
			const indent = "  ".repeat(n.depth);

			// Module / group header
			// If it's a leaf (has ms), print as bar line; else print as header line.
			const isLeaf = (n.children.size === 0);
			const hasOwn = n.count > 0;

			if (n.depth === 0) {
				lines.push(n.label);
			} else if (isLeaf || (showNonLeafBars && hasOwn)) {
				// bar line
				const label = n.label.padEnd(labelWidth);
				const ms = n.ms;
				const isMark = (n.markCount > 0 && n.count === n.markCount);
				lines.push(`${indent}├─ ${label} ${bar(ms, isMark)} ${ms.toFixed(1)}ms`);
			} else {
				// just a header line (like "cull")
				lines.push(`${indent}${n.label}`);
			}

			// recurse
			for (const ck of sortedChildren(n.children)) {
				printNode(ck);
			}
		}

		for (const rk of roots) {
			printNode(rk);
			lines.push("");
		}

		return lines.join("\n");
	}

	const api = { enabled: true, module, start, stop, mark, scope, reset, timeline, stats, ascii };
	return api;
}

export const chrono = createChrono({
	enabled: DEBUG
});
