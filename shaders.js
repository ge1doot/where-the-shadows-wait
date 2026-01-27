const fog = /*glsl*/`
// Exponential fog curve helper (returns 0..1).
float fogFactorExp(float dist, float density, float power) {
  float d = max(dist * density, 0.0);
  float f = 1.0 - exp(-pow(d, power));
  return clamp(f, 0.0, 1.0);
}
`;

const noise = /*glsl*/`
// Small integer hashes + utility noise used for grain.
uint hash1(uint x){
  x ^= x >> 16;
  x *= 0x7feb352du;
  x ^= x >> 15;
  x *= 0x846ca68bu;
  x ^= x >> 16;
  return x;
}

uint hash2(uvec2 v){
  return hash1(v.x ^ hash1(v.y));
}

// 1->3 hash for cheap "cell noise" in world space
float hash13(vec3 p){
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

// World-space grain (cell-based): stable across frames, for 3D surface grain.
float grainWS(vec3 wp, float s){
  vec3 cell = floor(wp * s);
  float g0 = hash13(cell);
  float g1 = hash13(cell * 2.0 + 17.0);
  return (g0 * 0.7 + g1 * 0.3) - 0.5;
}

float rnd(uvec2 p){
  return float(hash1(hash2(p))) / 4294967295.0;
}

float rndFrame(uvec2 p, uint frame){
  // Frame-dependent xor to animate noise without storing RNG state
  p ^= uvec2(frame * 1664525u, frame * 1013904223u);
  return rnd(p);
}

// Screen-space RGB grain (animated by frame).
vec3 filmGrainRGB(vec2 fragCoord, uint frame){
  uvec2 p = uvec2(fragCoord);
  float r = rndFrame(p ^ uvec2( 1u,  7u), frame);
  float g = rndFrame(p ^ uvec2(17u, 23u), frame);
  float b = rndFrame(p ^ uvec2(59u, 61u), frame);
  return vec3(r,g,b) - 0.5;
}
`;

const vignette = /*glsl*/`
// Simple vignette: returns multiplicative factor (roughly 0..1).
float vignette(vec2 res, float intensity, float extend) {
  vec2 uv = gl_FragCoord.xy / res.xy;
  uv *= 1.0 - uv.yx;
  float vig = uv.x * uv.y * intensity;
  return pow(vig, extend);
}
`;


// --------------------------------------------------------------------

export const sceneVS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Scene pass (main render)
 *
 * Inputs are already in WORLD space:
 * - aPos / aNor are baked on CPU (vertexArrays.js)
 * - aUv is the AO atlas UV (inset) used for sampling AO safely
 * - aUvOff / aUvRect are optional helpers (debug / rect reconstruction)
 *
 * uVP = Projection * View (camera)
 */

uniform mat4 uVP;

in vec3 aPos;
in vec2 aUv;
in vec2 aUvOff;
in vec4 aUvRect;
in vec3 aCol;

out vec2 vUv;
out vec2 vUvOff;
flat out vec4 vUvRect;
out vec3 vCol;
out vec3 vWP;

void main(){
  vWP = aPos;
  vUv = aUv;
  vUvOff = aUvOff;
  vUvRect = aUvRect;
  vCol = aCol;

  gl_Position = uVP * vec4(aPos, 1.0);
}
`;

// --------------------------------------------------------------------

export const sceneFS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Scene shading pass
 * - vUv     : inset-safe AO atlas UVs (center sampling)
 * - vUvOff  : raw per-vertex UVs inside the cell (used to draw edge "liseré")
 * - vUvRect : raw cell rect [s0,t0,s1,t1] (no inset), flat because constant per quad
 *
 * Notes:
 * - uLinePx is in *screen pixels* (because we normalize by fwidth()).
 * - AO is sampled with an extra inset (uAOInset) to avoid bleeding across atlas cells.
 */

uniform sampler2D uAO;

uniform vec3  uBkgColor;
uniform vec3  uCamEye;
uniform float uFogDensity;
uniform float uFogPower;
uniform vec2  uResolution;

uniform float uVignetteIntensity;
uniform float uVignetteExtend;

uniform float uGrainScale;
uniform float uGrainAmp;

uniform float uAOInset;      // inset in UV rect fraction (0..)
uniform float uLinePx;       // edge thickness in screen pixels
uniform float uLineAlpha;    // edge strength

in vec2 vUv;
in vec2 vUvOff;
flat in vec4 vUvRect;
in vec3 vCol;
in vec3 vWP;

out vec4 o;

${noise}
${fog}
${vignette}

void main() {

  // --- rect + local UV in [0..1] (safe against degenerate rect) ---
  vec2 rectSize = max(vUvRect.zw - vUvRect.xy, vec2(1e-6));
  vec2 uvLocal  = clamp((vUvOff - vUvRect.xy) / rectSize, 0.0, 1.0);

  // --- edge mask in pixel space (anti-aliased) ---
  float dx = min(uvLocal.x, 1.0 - uvLocal.x);
  float dy = min(uvLocal.y, 1.0 - uvLocal.y);

  float pxX = max(fwidth(uvLocal.x), 1e-6);
  float pxY = max(fwidth(uvLocal.y), 1e-6);

  float edgePx = min(dx / pxX, dy / pxY);     // distance to edge in *pixels*
  float line = 1.0 - smoothstep(uLinePx, uLinePx + 1.0, edgePx);

  // --- AO sample (safe inset to avoid atlas bleeding) ---
  vec2 inset = uAOInset * rectSize;
  inset = min(inset, rectSize * 0.49); // never cross the rect center
  vec2 uvSafe = clamp(vUv, vUvRect.xy + inset, vUvRect.zw - inset);

  float ao = texture(uAO, uvSafe).r;

  // --- world-space grain modulation (stable "material" feel) ---
  float g = grainWS(vWP, uGrainScale);
  ao *= (1.0 + g * uGrainAmp);
  ao = clamp(ao, 0.0, 1.0);

  // --- vignette + fog ---
  float vig = vignette(uResolution, uVignetteIntensity, uVignetteExtend);

  vec3 colObj = vCol * ao;

  float dist = length(vWP - uCamEye);
  float fFog = fogFactorExp(dist, uFogDensity, uFogPower);

  vec3 col = vig * mix(colObj, uBkgColor, fFog);

  // --- apply edge borders (fade with fog, boosted by vignette center) ---
  float a = line * uLineAlpha;
  a *= (1.0 - fFog);
  a *= sqrt(vig);

  col *= (1.0 - a);
  o = vec4(col, 1.0);
}
`;

// --------------------------------------------------------------------

export const bgVS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Fullscreen background triangle (no VBO).
 * Uses gl_VertexID trick to cover the screen with 3 vertices.
 */

out vec2 vUv;

void main(){
  vec2 p = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vUv = 0.5 * (p + 1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// --------------------------------------------------------------------

export const bgFS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Background pass
 * Flat color + film grain + vignette (no scene depth here).
 */

in vec2 vUv;
out vec4 o;

uniform vec3  uBkgColor;
uniform float uFogDensity;
uniform float uFogPower;
uniform float uFilmGrain;
uniform uint  uFrame;
uniform vec2  uResolution;
uniform float uVignetteIntensity;
uniform float uVignetteExtend;
uniform mat4  uInvVP;
uniform vec3  uCamEye;

${noise}
${fog}
${vignette}

vec3 rayDirFromUV(vec2 uv){
	vec2 ndc = uv * 2.0 - 1.0;
	vec4 pN = vec4(ndc, -1.0, 1.0);
	vec4 pF = vec4(ndc,  1.0, 1.0);
	vec4 wN = uInvVP * pN; wN /= wN.w;
	vec4 wF = uInvVP * pF; wF /= wF.w;
	return normalize(wF.xyz - wN.xyz);
}

float bgDistance(vec3 ro, vec3 rd, float groundY) {
  // distance to ground plane if looking downward and it intersects
  if (rd.y < -1e-6) {
    float t = (groundY - ro.y) / rd.y;
    if (t > 0.0) return t;
  }
  return 1e6;
}

void main(){

  vec2 uv = vUv;

  vec3 ro = uCamEye;
  vec3 rd = rayDirFromUV(uv);

  // --- base bg colors (no fog yet) ---
  vec3 sky    = uBkgColor;
  vec3 ground = vec3(0.0);

  // horizon width: FIXED in angle space (stable under pitch)
  float w = 0.015;              // adjust once, then forget
  float t = smoothstep(-w, w, rd.y);
  vec3 col = mix(ground, sky, t);

  // --- apply SAME fog as scene ---
  float distBg = bgDistance(ro, rd, /*groundY=*/0.0);
  float fFog = fogFactorExp(distBg, uFogDensity, uFogPower);

  // match scene: mix to uBkgColor
  col = mix(col, uBkgColor, fFog);

  // Per-pixel RGB grain in screen space (stable-ish, animated by frame).
  vec3 n = filmGrainRGB(gl_FragCoord.xy, uFrame);
  col *= 1.0 + n * uFilmGrain;

  // Multiplicative vignette.
  col *= vignette(uResolution, uVignetteIntensity, uVignetteExtend);
  o = vec4(col, 1.0);
}
`;

// --------------------------------------------------------------------

export const aoVS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * AO pass (per-quad, atlas space)
 *
 * This pass writes an occlusion "visibility" term into the AO atlas cell of each quad.
 * We render in 2D (gl_Position from aUvOff), while ALSO computing the quad position
 * in light clip-space (vLightClip) for a shadow-map style depth compare.
 *
 * Conventions:
 * - aPos/aNor are in world space (already transformed on CPU).
 * - uLightMVP maps world -> light clip.
 * - aUvOff is the quad's atlas UV (already inset / in [0..1]).
 */

uniform mat4  uLightMVP;
uniform vec3  uLightDirWS;    // hemisphere/sun direction in WORLD space (normalized or not)
uniform float uNormalOffset;

in vec3 aPos;
in vec3 aNor;
in vec2 aUvOff;

out vec4 vLightClip;          // world position projected into light clip space
out vec3 vN;                  // normalized world normal (used for facing term)

void main(){
  // Normalize inputs defensively (cheap + stable)
  vec3 N = normalize(aNor);
  vec3 L = normalize(uLightDirWS);

  // Build a tangent direction inside the plane orthogonal to N, oriented w.r.t L.
  // T = component of L projected onto tangent plane (but written via triple product).
  // If L ~ parallel to N, T becomes near zero and we skip the offset.
  vec3 T = cross(N, cross(N, L));
  float tLen = length(T);
  if (tLen > 1e-6) T /= tLen;

  // Offset the sample point slightly to reduce depth compare self-occlusion.
  vec4 wp = vec4(aPos + T * uNormalOffset, 1.0);

  // Light-space position used in the fragment shader for depth compare.
  vLightClip = uLightMVP * wp;
  vN = N;

  // Render the quad directly into its atlas cell (2D pass).
  gl_Position = vec4(aUvOff * 2.0 - 1.0, 0.0, 1.0);
}
`;

// --------------------------------------------------------------------

export const aoFS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * AO pass (fragment)
 *
 * We compute a per-fragment visibility term:
 * - project current fragment into light NDC -> shadow map UV + depth
 * - compare with depth texture uDepth
 * - modulate by facing(N, L)
 * - output in R, with alpha = "temporal averaging weight" used by blending
 *
 * Important:
 * - uDepth stores gl_FragCoord.z from the depth pass (already in [0..1]).
 * - This is not a full PCF shadow; it's a single tap + artistic shaping (contrast/brightness).
 */

uniform sampler2D uDepth;
uniform vec3  uLightDirWS;
uniform float uAOAlpha; // temporal accumulation weight

in vec3 vN;
in vec4 vLightClip;
out vec4 o;

const float BIAS = 0.002; // depth bias to fight self-shadow acne

void main(){
  // Light clip -> NDC -> shadow UV/depth
  vec3 ndc = vLightClip.xyz / vLightClip.w;
  vec2 suv = ndc.xy * 0.5 + 0.5;    // [-1..1] -> [0..1]
  float d  = ndc.z  * 0.5 + 0.5;    // [-1..1] -> [0..1]

  // Outside the shadow map: treat as "no contribution" (alpha 0 avoids corrupting blending)
  if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) {
    o = vec4(0.0, 0.0, 0.0, 0.0);
    return;
  }

  // Single-tap depth compare (shadow-map style)
  float mapD = texture(uDepth, suv).r;

  // If fragment is behind stored depth, it's "occluded" => subtract contrast.
  float shadow = (d - BIAS > mapD) ? 0.0 : 1.0;

  // Facing term: only apply along the lit hemisphere
  float facing = max(dot(vN, uLightDirWS), 0.0);

  // Visibility written into R.
  float vis = 0.1 + shadow * facing;

  // Output:
  // - R = visibility sample
  // - A = small constant alpha for temporal accumulation via blending
  o = vec4(vis, 0.0, 0.0, uAOAlpha);
}
`;

// --------------------------------------------------------------------

export const depthVS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Depth pass (shadow map)
 * Renders world-space geometry into light clip space.
 */

uniform mat4 uLightMVP;
in vec3 aPos;

void main(){
  gl_Position = uLightMVP * vec4(aPos, 1.0);
}
`;

// --------------------------------------------------------------------

export const depthFS = /*glsl*/`
#version 300 es
precision highp float;

/*
 * Depth pass output
 * We store post-projection depth in R (gl_FragCoord.z in [0..1]).
 * This is later sampled by the AO pass for a depth compare.
 */

out vec4 o;

void main(){
  o = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0);
}
`;