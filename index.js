/*
Inspired by Evan Wallace’s pioneering GPU lightmap accumulation demo (2013):
https://github.com/evanw/lightgl.js/blob/master/tests/gpulightmap.html

This project re-architects and extends the idea with:
- bucketed AO atlases (LOD by face area)
- conservative AABB culling + coplanar/inside face culls
- CFDG-driven geometry generation
- modern WebGL2 pipeline (ESM, no build step)
*/

import * as SH from "./shaders.js";
import * as setup from "./setup.js";
import { CFDG } from "./lib/CFDG.js";
import { cfdgRules } from "./rules.js";
import { computeGeo } from "./geo/geometry.js";
import { startRender } from "./render.js";

/**
 * CPU-side scene build:
 * - run CFDG grammar
 * - generate mat4 state (aka boxes)
 * - build GPU-ready geometry
 */

requestAnimationFrame(() => {

	const cfdg = CFDG.start(cfdgRules);
	const built = computeGeo(cfdg);
	startRender({ setup, cfdg, built, SH });

});

