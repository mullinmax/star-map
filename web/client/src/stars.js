// Star rendering: one THREE.Points per tile, brightness computed per vertex
// from absolute magnitude and the live distance to the camera.

import * as THREE from 'three';
import { COMMON } from './shaders.js';
import { splitHiLo } from './tiles.js';
import { SHELL_WIDTH } from './lod.js';

// The image of a star is the instrument's point spread function scaled by its flux:
// a tight core, a wide power law halo (Moffat wings) and, for the very brightest,
// diffraction spikes from the secondary mirror struts.  Values are scene linear HDR;
// the core clips to white in the tone mapper while the halo keeps the star's colour.
const HALO_A = '0.02'; // halo peak relative to the core
const HALO_R0 = '1.6'; // halo scale radius, CSS px
const SPIKE_B = '0.0035'; // spike peak relative to the core
const SPIKE_R1 = '2.5'; // spike falloff scale, CSS px
const VISIBLE = '0.004'; // dimmest halo worth rasterising
// Every loaded star within the shown depth is drawn, however faint: thousands of dots too
// dim to see one by one still add up to the glow of the Milky Way.  Below MIN_VIS a star
// could not change even a black pixel on an 8 bit screen, so there it is left out.
const MIN_VIS = '2.0e-6';
const SMALL_VIS = '0.012'; // fainter than this a star is a single small dot
const CUT_BAND = '0.5'; // magnitudes over which stars fade out at the loaded depth
const FLOOR_BAND = '1.5'; // the same for the faint "findable" dots

const vertexShader = /* glsl */ `
${COMMON}
attribute float absmag;
attribute float teff;
attribute vec3 posLo;
uniform vec3 uCamHi;
uniform vec3 uCamLo;
uniform float uMagLimit;
uniform float uShown;
uniform float uEven;
uniform vec2 uShells;
uniform float uFloor;
uniform float uExposure;
uniform float uDpr;
uniform float uMaxPoint;
uniform float uFade;
uniform float uNearFade;
uniform vec4 uHide; // xyz camera relative position, w absmag; hides the star drawn by the system view
varying vec3 vColor;
varying float vCore;
varying float vFlux;
varying float vSpike;
varying float vR;

void main() {
  vec3 p = (position - uCamHi) + (posLo - uCamLo);
  float d = length(p);
  float m = absmag + 5.0 * log10f(max(d, 1e-12) / 10.0);
  // Stars that share one distance from the Sun (the Magellanic Clouds) are drawn to the
  // depth loaded everywhere on them; see lod.js.
  float shown = any(lessThan(abs(uShells - length(position)), vec2(${SHELL_WIDTH.toFixed(3)}))) ? min(uEven, uShown) : uShown;
  // (smoothstep with equal edges is undefined, and the system view's own star passes 0.)
  float fade = uFade * (uNearFade > 0.0 ? smoothstep(uNearFade * 0.3, uNearFade, d) : 1.0);
  // The exposure reference lands in the upper midtones; only brighter stars clip to white.
  float flux = 0.22 * exp2(-1.3287712 * (m - uMagLimit)) * uExposure * fade;
  // Below the exposure reference: stretched like a photograph while the field is sparse,
  // true linear flux when it is crowded (uFloor drops) so dense fields do not wash out.
  float crowd = clamp(uFloor / 0.3, 0.0, 1.0);
  float vis = flux < 1.0 ? mix(flux, stretch(flux), crowd) : flux;
  // Nothing fainter than what is loaded all around the camera is drawn (shown, from the
  // LOD manager), so a tile that happens to be in memory never shows up as a block of
  // extra stars next to one that is not.
  vis *= 1.0 - smoothstep(shown - ${CUT_BAND}, shown, m);
  // Everything within that depth stays findable, dimmer the fainter it is.
  float inDepth = fade * (1.0 - smoothstep(shown - ${FLOOR_BAND}, shown, m));
  vis = max(vis, uFloor * inDepth * mix(0.08, 0.3, smoothstep(7.0, 1.0, m - uMagLimit)));
  if (abs(absmag - uHide.w) < 0.002 && distance(p, uHide.xyz) < 0.02) vis = 0.0;
  if (vis < ${MIN_VIS}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  // Half float targets top out near 65000, and a nearby sun would be 1e9.
  float f = min(flux, 3.0e4);
  float rHalo = ${HALO_R0} * pow(max(f * ${HALO_A} / ${VISIBLE}, 1e-3), 1.0 / 3.0);
  vSpike = smoothstep(40.0, 400.0, f);
  float rSpike = vSpike * ${SPIKE_R1} * sqrt(f * ${SPIKE_B} / ${VISIBLE});
  float r = min(max(2.5, max(rHalo, rSpike)), 190.0) * uDpr;
  r = min(r, uMaxPoint * 0.5);
  if (vis < ${SMALL_VIS}) r = 1.25 * uDpr;
  gl_PointSize = 2.0 * r;
  vR = r / uDpr;
  vCore = min(vis, 2000.0);
  vFlux = flux < 1.0 ? vis : f;
  vColor = blackbody(teff);
}
`;

const fragmentShader = /* glsl */ `
varying vec3 vColor;
varying float vCore;
varying float vFlux;
varying float vSpike;
varying float vR;
// Spikes sit at a fixed angle on the detector, so they turn with the camera roll.
const mat2 SPIKE_ROT = mat2(0.9336, -0.3584, 0.3584, 0.9336);
void main() {
  vec2 c = (gl_PointCoord * 2.0 - 1.0) * vR;
  float r2 = dot(c, c);
  float rn = r2 / (vR * vR);
  if (rn > 1.0) discard;
  // Faint stars get a slightly tighter core so they stay pinpoints.
  float core = exp(-r2 * mix(2.0, 1.25, clamp(vCore, 0.0, 1.0)));
  float h = 1.0 + r2 / (${HALO_R0} * ${HALO_R0});
  float halo = ${HALO_A} / (h * sqrt(h));
  float win = 1.0 - smoothstep(0.55, 1.0, rn);
  float lum = vCore * core + vFlux * halo * win;
  if (vSpike > 0.0) {
    vec2 q = abs(SPIKE_ROT * c);
    float along = max(q.x, q.y), across = min(q.x, q.y);
    float a = 1.0 + along / ${SPIKE_R1};
    lum += vSpike * vFlux * ${SPIKE_B} * exp(-across * across * 1.6) / (a * a) * win;
  }
  // The wings pick up a little more colour than the core, as on film.
  vec3 tint = mix(vColor, vColor * vColor, clamp(sqrt(rn) * 1.5, 0.0, 0.5));
  gl_FragColor = vec4(tint * lum, 1.0);
}
`;

export function createStarMaterial(shared, lod) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uCamHi: shared.uCamHi,
      uCamLo: shared.uCamLo,
      uMagLimit: shared.uStarMagLimit,
      uShown: lod.uShown,
      uEven: lod.uEven,
      uShells: { value: new THREE.Vector2(lod.shells[0] ?? -1, lod.shells[1] ?? -1) },
      uFloor: shared.uFloor,
      uExposure: shared.uExposure,
      uDpr: shared.uDpr,
      uMaxPoint: shared.uMaxPoint,
      uNearFade: shared.uNearFade,
      uHide: shared.uHide,
      uFade: { value: 0 },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

export function buildStarMesh(tile, shared, lod) {
  const g = new THREE.BufferGeometry();
  const { hi, lo } = splitHiLo(tile.positions);
  g.setAttribute('position', new THREE.BufferAttribute(hi, 3));
  g.setAttribute('posLo', new THREE.BufferAttribute(lo, 3));
  g.setAttribute('absmag', new THREE.BufferAttribute(tile.absmag, 1));
  g.setAttribute('teff', new THREE.BufferAttribute(tile.teff, 1));
  // Bounds are handled by the LOD manager; skip three's frustum test (offsets move every frame).
  const pts = new THREE.Points(g, createStarMaterial(shared, lod));
  pts.frustumCulled = false;
  pts.renderOrder = 1;
  return pts;
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// The vertex shader's brightness of a star of apparent magnitude m, for counting on the
// CPU exactly what the GPU draws.  Keep in step with the shader above.
function visibility(m, { magLimit, exposure, floor, shown }) {
  shown = Math.min(shown, 1e9); // a layer that draws everything it has
  const flux = 0.22 * Math.pow(2, -1.3287712 * (m - magLimit)) * exposure;
  const crowd = Math.min(1, Math.max(0, floor / 0.3));
  let vis = flux < 1 ? flux + (Math.pow(flux, 0.8) - flux) * crowd : flux;
  vis *= 1 - smooth(shown - Number(CUT_BAND), shown, m);
  const k = 0.08 + (0.3 - 0.08) * (1 - smooth(1, 7, m - magLimit));
  return Math.max(vis, floor * (1 - smooth(shown - Number(FLOOR_BAND), shown, m)) * k);
}

// Faintest apparent magnitude the star shader draws with these uniform values
// (brightness only falls with magnitude, so one threshold describes it).
export function faintestDrawn(u) {
  if (!(u.shown > -30)) return -Infinity;
  let lo = -30, hi = Math.min(u.shown, 60);
  if (!(visibility(lo, u) >= Number(MIN_VIS))) return -Infinity;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (visibility(mid, u) >= Number(MIN_VIS)) lo = mid;
    else hi = mid;
  }
  return lo;
}
