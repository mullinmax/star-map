// Star rendering: one THREE.Points per tile, brightness computed per vertex
// from absolute magnitude and the live distance to the camera.

import * as THREE from 'three';
import { COMMON } from './shaders.js';
import { splitHiLo } from './tiles.js';

const vertexShader = /* glsl */ `
${COMMON}
attribute float absmag;
attribute float teff;
attribute vec3 posLo;
uniform vec3 uCamHi;
uniform vec3 uCamLo;
uniform float uMagLimit;
uniform float uLoadLimit;
uniform float uZoomBoost;
uniform float uFloor;
uniform float uExposure;
uniform float uPixelScale;
uniform float uFade;
uniform float uNearFade;
uniform vec4 uHide; // xyz camera relative position, w absmag; hides the star drawn by the system view
varying vec3 vColor;
varying float vI;
varying float vHalo;

void main() {
  vec3 p = (position - uCamHi) + (posLo - uCamLo);
  float d = length(p);
  float m = absmag + 5.0 * log10f(max(d, 1e-12) / 10.0);
  float fade = uFade * smoothstep(uNearFade * 0.3, uNearFade, d);
  float flux = exp2(-1.3287712 * (m - uMagLimit)) * uExposure * fade;
  // Stars fainter than the exposure reference still show as faint dots down to the loaded depth.
  float depth = uLoadLimit + uZoomBoost;
  float vis = max(flux, uFloor * fade * smoothstep(depth + 0.75, depth - 0.75, m));
  if (abs(absmag - uHide.w) < 0.002 && distance(p, uHide.xyz) < 0.02) vis = 0.0;
  if (vis < 0.015) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  float l = log2(1.0 + flux);
  gl_PointSize = clamp(2.2 + 2.4 * l, 2.0, 72.0);
  vI = min(vis, 1.0);
  vHalo = clamp(l / 9.0, 0.0, 1.0);
  vColor = blackbody(teff);
}
`;

const fragmentShader = /* glsl */ `
varying vec3 vColor;
varying float vI;
varying float vHalo;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(c, c);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 14.0);
  float halo = exp(-sqrt(r2) * 4.5) * 0.6 * vHalo;
  float spikes = vHalo * 0.35 * (exp(-abs(c.x) * 40.0) + exp(-abs(c.y) * 40.0)) * (1.0 - sqrt(r2));
  vec3 col = vColor * (core * vI + halo + spikes);
  gl_FragColor = vec4(col, 1.0);
}
`;

export function createStarMaterial(shared) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uCamHi: shared.uCamHi,
      uCamLo: shared.uCamLo,
      uMagLimit: shared.uStarMagLimit,
      uLoadLimit: shared.uLoadLimit,
      uZoomBoost: shared.uZoomBoost,
      uFloor: shared.uFloor,
      uExposure: shared.uExposure,
      uPixelScale: shared.uPixelScale,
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

export function buildStarMesh(tile, shared) {
  const g = new THREE.BufferGeometry();
  const { hi, lo } = splitHiLo(tile.positions);
  g.setAttribute('position', new THREE.BufferAttribute(hi, 3));
  g.setAttribute('posLo', new THREE.BufferAttribute(lo, 3));
  g.setAttribute('absmag', new THREE.BufferAttribute(tile.absmag, 1));
  g.setAttribute('teff', new THREE.BufferAttribute(tile.teff, 1));
  // Bounds are handled by the LOD manager; skip three's frustum test (offsets move every frame).
  const pts = new THREE.Points(g, createStarMaterial(shared));
  pts.frustumCulled = false;
  pts.renderOrder = 1;
  return pts;
}
