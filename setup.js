// DEBUG
export const DEBUG = true;

// AO sampling
export const AO_TEX_FILTER_DEBUG = 0;  // 1=NEAREST, 0=LINEAR
export const SUN_DIR = [-1, 2, -1];
export const SUN_JITTER = 0.35; // soft shadow
export const AO_MAX_SAMPLES = 1000;

export const BUCKET_SPEC = [
	{ name: "XL", atlasRes: 4096, pct: 1 },  // 1%
	{ name: "L", atlasRes: 4096, pct: 5 },   // 5%
	{ name: "M", atlasRes: 2048, pct: 10 },  // 10%
	{ name: "S", atlasRes: 1024, pct: 20 },   // 20%
	{ name: "XS", atlasRes: 512, pct: 0, forceTexelsPerSide: 1 } // remainder
];

// Orbit Camera (geometry / constraints)
export const CAMERA = {
	fovDeg: 90,
	yawDeg: 45,
	pitchDeg: 20,
	stopPitch: [5, 83],
	maxRadius: 5,
	groundY: -0.2,
	minEyeY: 0.6, // set null to disable ground constraint
	stopPan: [5, 5],
};

// Pointer (device -> raw signals)
export const POINTER = {
	wheelScale: 0.5,
	pinchScale: 0.25,
};

// Controls (camera motion "feel")
export const CONTROLS = {
	damp: 0.90,
	eps: 1e-3,

	panScale: 0.15,
	dollySpeed: 0.0005,

	// touch profile
	sense: {
		rotTouchGain: 0.60,
		panTouchGain: 0.55,
		dolTouchGain: 2.50,

		rotMouseGain: 0.5,
		panMouseGain: 0.25,
		dolMouseGain: 1.00,
	}
};

// scene parameters.
// Applied in the final scene pass (color grading, fog, grain, vignette).

export const postproc = {

	// ------- 3D lines -------

	// Screen-space line thickness for object borders (anti-aliased)
	uLinePx: 0.75, // px

	// Opacity of the edge/border overlay
	// 0 = disabled, 1 = fully opaque
	uLineAlpha: 0.25,

	// ------ fog -------
	// Exponential fog density
	// Higher values reduce scene depth visibility
	uFogDensity: 0.09,

	// Fog falloff power
	// >1 increases fog compression near the camera
	uFogPower: 4.0,

	// Background / fog color (linear RGB, 0..1)
	// Tuned for warm, backlit atmosphere
	uBkgColor: [1, 0.625, 0.25],

	// ----- sky grain -----
	// Film grain intensity applied to background / screen space
	uFilmGrain: 0.2,

	// ------ 3D cubes texture ------

	// World-space grain frequency
	// Higher = finer grain in the 3D scene
	uGrainScale: 30000,

	// Amplitude of world-space grain modulation
	// Controls how much AO and color are perturbed
	uGrainAmp: 0.35,

	// ------- vignette ------- 
	// Higher values increase central light concentration
	// (brighter center, relatively darker periphery)
	uVignetteIntensity: 100,

	// Vignette curve exponent
	// Higher values extend darkening further toward the image center
	uVignetteExtend: 0.2,

};

