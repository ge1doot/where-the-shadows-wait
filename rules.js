/**
 * CFDG-inspired design grammar
 * -----------------------------
 *
 * This file defines a set of procedural rules used to generate the scene
 * using a Context-Free Design Grammar (CFDG) approach.
 *
 * A CFDG is a rule-based system where shapes are recursively replaced by
 * other shapes, each carrying a local state (transform, size, color, depth).
 * Complex structures emerge from very simple rules, without explicit geometry.
 *
 * This implementation is inspired by:
 * - Context Free Art (CFDG), created by Chris Coyne
 *   https://www.contextfreeart.org/
 *
 * - Structure Synth / EisenScript by Mikael Hvidtfeldt Christensen
 *   https://structuresynth.sourceforge.net/
 *
 * This is NOT a full CFDG or EisenScript implementation.
 * Only the minimal concepts required for this project are implemented:
 * - weighted rules
 * - recursive rule expansion
 * - local transforms (position, rotation, scale)
 * - depth / size termination criteria
 *
 * The grammar is evaluated on the CPU to generate a list of primitive shapes
 * (cubes, pyramids), which are later converted into GPU-ready geometry.
 *
 * Author: Gerard Ferrandez (ge1doot)
 */

import {
	CUBE,
	PYRAMID,
	rule,
	random,
	randpos,
	randint,
	get,

	X, Y, Z, S, RS,
	RX, RY, RZ,
	HUE, SAT, L, B,
	M1, M2, M3
} from "./lib/CFDG.js";

export const cfdgRules = {
	setup: {
		start: "start",
		transform: [S, 4, 4, 4],
		globalDepth: true, // use global depth instead of rules depth
		maxDepth: 14,
		minSize: 0,
		minComplexity: 0,
		worldSize: 20,
		maxBoxes: 24000,
		seed: -1 // random 8676//
	},

	start(s) {
		rule.R1(s, [RX, 90, M1, random() > 0.5 ? -0.25 : 0.0]);
	},

	R1: [
		1, s => {
			if (get.SIZE(s) < 0.1) return;
			rule.R1(s, [
				X, -0.5,
				Y, 0.5,
				S, 0.5, 0.5, 0.501,
				RZ, 180
			]);
			rule.R1(s, [
				X, 0.5,
				Y, -0.5,
				S, 0.5, 0.5, 0.502,
				RZ, 0
			]);
			rule.R1(s, [
				X, -0.5,
				Y, -0.5,
				S, 0.5, 0.5, 0.503,
				RZ, 90
			]);
			if (get.DEPTH(s) <= 3) {
				s[13] = 0;
				const r = 0.64 * (get.SIZEX(s) / get.SIZEZ(s));
				PYRAMID(s, [
					X, 0.75, 
					Y, 0.75, 
					Z, -0.5 * r, 
					RX, -90, 
					S, 1, 1 * r, 1, 
					HUE, 25,
					SAT, 0.75, 
					L, 1.5
				]);
			}
			},
		1, s => {
			if (get.SIZEZ(s) < 0.05) return;
			rule.R1(s, [
				Z, 0,
				S, 1.5, 1.5, 0.5,
				RZ, 90
			]);
			rule.R1(s, [
				Z, -0.075,
				S, 1, 1, 2.0,
				RZ, 0
			]);
			rule.block(s);
		}
	],
	block: [
		2, s => {
			const off = get.M1(s);
			const sc = random() * 0.01;
			CUBE(s, [
				X, off,
				Y, off,
				S, 0.4 + sc, 0.4 + sc, 0.08
			]);
		},
		1, s => {
			if (get.SIZEZ(s) < get.SIZEX(s)) {
				rule.ring(s, [ 
					X, -0.25, 
					Y, -0.25, 
					Z, -0.051, 
					S, 0.75, 0.75, 0.25789, 
					L, 0.5 
				]);
			} else {
				rule.rad(s, [SAT, 0.75, HUE, 30 ])
			}
		}
	],
	rad(s) {
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, 0,
			S, 0.48, 0.48, 0.006,
		]);
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, -0.01,
			S, 0.48, 0.48, 0.006,
		]);
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, -0.02,
			S, 0.48, 0.48, 0.006,
		]);
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, -0.03,
			S, 0.48, 0.48, 0.006,
		]);
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, -0.04,
			S, 0.48, 0.48, 0.006,
		]);
		CUBE(s, [
			X, -0.25,
			Y, -0.25,
			Z, -0.05,
			S, 0.48, 0.48, 0.006,
		]);
	},
	ring(s) {
		CUBE(s, [ X, -0.5, Z, -0, S, 0.05, 1, 1 ]);
		CUBE(s, [ X, 0.5, Z, -0, S, 0.05, 1, 1 ]);
		CUBE(s, [ Y, -0.475, Z, -0, S, 0.95, 0.05, 1 ]);
		CUBE(s, [ Y, 0.475, Z, -0, S, 0.95, 0.05, 1 ]);
	},

};