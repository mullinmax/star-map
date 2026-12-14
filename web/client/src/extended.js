// Galaxies, nebulae and clusters: one instanced quad per object.
// Discs are drawn in the plane perpendicular to their stored normal; other
// kinds face the camera with a fixed up direction in space (no spin on roll).  Appearance is procedural from the kind code.

import * as THREE from 'three';
import { COMMON } from './shaders.js';
import { splitHiLo } from './tiles.js';

export const KIND = {
  ELLIPTICAL: 0, LENTICULAR: 1, SPIRAL: 2, BARRED: 3, IRREGULAR: 4, GALAXY: 5, MILKY_WAY: 6,
  OPEN_CLUSTER: 10, GLOBULAR: 11, PLANETARY: 12, EMISSION: 13, REFLECTION: 14, SNR: 15, CLUSTER_NEB: 16, DARK: 17,
};

export const KIND_LABEL = {
  0: 'Elliptical galaxy', 1: 'Lenticular galaxy', 2: 'Spiral galaxy', 3: 'Barred spiral galaxy',
  4: 'Irregular galaxy', 5: 'Galaxy', 6: 'Our galaxy', 10: 'Open cluster', 11: 'Globular cluster',
  12: 'Planetary nebula', 13: 'Emission nebula', 14: 'Reflection nebula', 15: 'Supernova remnant',
  16: 'Cluster with nebula', 17: 'Dark nebula',
};

const vertexShader = /* glsl */ `
${COMMON}
attribute vec3 iPos;
attribute vec3 iPosLo;
attribute float iAbsmag;
attribute float iRadius;
attribute vec4 iNormal;
attribute float iTeff;
attribute float iKind;
attribute float iSeed;
uniform vec3 uCamHi;
uniform vec3 uCamLo;
uniform float uMagLimit;
uniform float uExposure;
uniform float uPixelScale;
uniform float uFade;
varying vec2 vUV;
varying float vI;
varying float vKind;
varying float vSeed;
varying float vPoint;
varying vec3 vColor;

void main() {
  vKind = iKind;
  vSeed = iSeed;
  vec3 c = (iPos - uCamHi) + (iPosLo - uCamLo);
  float d = length(c);
  float flux = fluxAt(iAbsmag, d, uMagLimit) * uExposure * uFade;
  float rpx = iRadius / max(d, 1e-9) * uPixelScale;
  bool hide = iKind > 5.5 && iKind < 6.5 || iKind > 16.5 || flux < 0.01 && rpx < 2.0;
  // Fade out when the camera is inside the object.
  flux *= smoothstep(0.6, 1.4, d / max(iRadius, 1e-9));
  if (hide || flux < 0.003) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 n = normalize(iNormal.xyz + vec3(1e-4));
  float q = max(iNormal.w, 0.05);
  bool disc = iKind > 0.5 && iKind < 5.5;
  vec3 u, v;
  if (disc) {
    u = normalize(cross(n, abs(n.z) < 0.9 ? vec3(0, 0, 1) : vec3(1, 0, 0)));
    v = cross(n, u);
  } else {
    // Face the camera, but keep a fixed "up" in space (the stored axis, else galactic
    // north) so the object does not spin when the camera rolls.
    vec3 dir = normalize(c);
    vec3 a = length(iNormal.xyz) > 0.1 ? normalize(iNormal.xyz) : vec3(0.0, 0.0, 1.0);
    if (abs(dot(a, dir)) > 0.98) a = abs(dir.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
    u = normalize(cross(dir, a));
    v = cross(u, dir) * (iKind < 0.5 ? q : 1.0);
  }
  float R = iRadius;
  vPoint = 0.0;
  if (rpx < 2.5) {
    // Too small to resolve: draw a soft point carrying the whole flux.
    vPoint = 1.0;
    u = right; v = up;
    R = 3.0 * d / uPixelScale;
    vI = min(flux, 1.5);
  } else {
    float area = 3.14159 * rpx * rpx * (disc ? max(abs(dot(n, normalize(c))), 0.15) : 1.0);
    vI = clamp(flux * 14.0 / max(area, 1.0), 0.0, 2.5) * smoothstep(2.5, 5.0, rpx)
       + min(flux, 1.0) * (1.0 - smoothstep(2.5, 5.0, rpx));
  }
  vUV = position.xy;
  vColor = blackbody(iTeff);
  vec3 world = c + (u * position.x + v * position.y) * R;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const fragmentShader = /* glsl */ `
${COMMON}
varying vec2 vUV;
varying float vI;
varying float vKind;
varying float vSeed;
varying float vPoint;
varying vec3 vColor;

vec3 spiral(vec2 p, float r, bool barred) {
  float ang = vSeed * 6.283;
  p = mat2(cos(ang), -sin(ang), sin(ang), cos(ang)) * p;
  float th = atan(p.y, p.x);
  float arms = 2.0 + floor(fract(vSeed * 7.31) * 2.0);
  float pitch = 3.0 + fract(vSeed * 3.7) * 2.5;
  float s = 0.5 + 0.5 * cos(arms * (th + log(r + 0.03) * pitch));
  float n = fbm(p * 6.0 + vSeed * 50.0);
  float arm = pow(s, 2.5) * (0.6 + 0.8 * n);
  float disc = exp(-r * 4.2) * (0.25 + 0.9 * arm);
  float bulge = exp(-r * r * 90.0) * 2.2;
  if (barred) bulge += exp(-pow(p.x / 0.3, 2.0) - pow(p.y / 0.06, 2.0)) * 0.9;
  float dust = smoothstep(0.55, 0.9, n) * pow(1.0 - s, 2.0) * 0.6 * exp(-r * 2.0);
  vec3 armCol = mix(vColor, vec3(0.62, 0.75, 1.0), 0.55);
  vec3 bulgeCol = mix(vColor, vec3(1.0, 0.85, 0.6), 0.6);
  return (armCol * disc * (1.0 - dust) + bulgeCol * bulge) * smoothstep(1.0, 0.75, r);
}

void main() {
  float r = length(vUV);
  if (r > 1.0) discard;
  vec3 col;
  if (vPoint > 0.5) {
    col = vColor * exp(-r * r * 9.0) * vI;
    gl_FragColor = vec4(col, 1.0);
    return;
  }
  int k = int(vKind + 0.5);
  if (k == 0) {
    col = vColor * (exp(-r * 6.0) * 1.6 + 0.15 * exp(-r * 2.0)) * smoothstep(1.0, 0.6, r);
  } else if (k == 1) {
    col = vColor * (exp(-r * r * 60.0) * 2.0 + exp(-r * 5.0) * 0.8) * smoothstep(1.0, 0.7, r);
  } else if (k == 2 || k == 5) {
    col = spiral(vUV, r, false);
  } else if (k == 3) {
    col = spiral(vUV, r, true);
  } else if (k == 4) {
    float n = fbm(vUV * 3.0 + vSeed * 40.0);
    col = mix(vColor, vec3(0.7, 0.8, 1.0), 0.4) * pow(n, 2.0) * 2.0 * exp(-r * 2.5);
  } else if (k == 10 || k == 11 || k == 16) {
    vec2 g = vUV * (k == 11 ? 40.0 : 14.0) + vSeed * 91.0;
    vec2 cell = floor(g);
    vec2 f = fract(g) - 0.5 - (vec2(hash12(cell), hash12(cell + 7.1)) - 0.5) * 0.6;
    float sparkle = exp(-dot(f, f) * 60.0) * step(k == 11 ? 0.2 : 0.75, hash12(cell + 3.3));
    float density = k == 11 ? exp(-r * 5.0) * 1.5 : exp(-r * 2.0) * 0.8;
    col = vColor * (sparkle * density * 3.0 + (k == 11 ? exp(-r * 7.0) : 0.0));
    if (k == 16) col += vec3(1.0, 0.35, 0.45) * pow(fbm(vUV * 3.0 + vSeed * 9.0), 2.5) * 1.5 * exp(-r * 2.0);
  } else if (k == 12) {
    float ring = exp(-pow((r - 0.55) / 0.14, 2.0));
    col = vec3(0.35, 0.95, 0.85) * ring * (0.6 + 0.6 * fbm(vUV * 5.0 + vSeed)) + vec3(0.7, 0.8, 1.0) * exp(-r * r * 300.0);
  } else if (k == 13) {
    float n = fbm(vUV * 2.5 + vSeed * 13.0);
    col = mix(vec3(1.0, 0.3, 0.4), vec3(1.0, 0.6, 0.7), n) * pow(n, 2.2) * 2.2 * smoothstep(1.0, 0.3, r);
  } else if (k == 14) {
    float n = fbm(vUV * 2.0 + vSeed * 7.0);
    col = vec3(0.45, 0.6, 1.0) * pow(n, 2.0) * 1.8 * smoothstep(1.0, 0.2, r);
  } else if (k == 15) {
    float n = fbm(vUV * 8.0 + vSeed * 5.0);
    float shell = exp(-pow((r - 0.75) / 0.2, 2.0));
    col = mix(vec3(1.0, 0.4, 0.3), vec3(0.4, 0.7, 1.0), n) * shell * smoothstep(0.4, 0.8, n) * 2.5;
  } else {
    discard;
  }
  gl_FragColor = vec4(col * vI, 1.0);
}
`;

let quad = null;
function cornerGeometry() {
  if (!quad) quad = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]);
  return quad;
}

export function buildExtendedMesh(tile, shared) {
  const n = tile.count;
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(cornerGeometry(), 3));
  const { hi, lo } = splitHiLo(tile.positions);
  g.setAttribute('iPos', new THREE.InstancedBufferAttribute(hi, 3));
  g.setAttribute('iPosLo', new THREE.InstancedBufferAttribute(lo, 3));
  g.setAttribute('iAbsmag', new THREE.InstancedBufferAttribute(tile.absmag, 1));
  g.setAttribute('iRadius', new THREE.InstancedBufferAttribute(tile.radius, 1));
  g.setAttribute('iNormal', new THREE.InstancedBufferAttribute(tile.normal, 4, true));
  g.setAttribute('iTeff', new THREE.InstancedBufferAttribute(tile.teff, 1));
  const kind = new Float32Array(n);
  const seed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    kind[i] = tile.kind[2 * i];
    seed[i] = ((Math.sin((i + 1) * 12.9898 + tile.level * 78.233) * 43758.5453) % 1 + 1) % 1;
  }
  g.setAttribute('iKind', new THREE.InstancedBufferAttribute(kind, 1));
  g.setAttribute('iSeed', new THREE.InstancedBufferAttribute(seed, 1));
  g.instanceCount = n;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uCamHi: shared.uCamHi,
      uCamLo: shared.uCamLo,
      uMagLimit: shared.uExtMagLimit,
      uExposure: shared.uExposure,
      uPixelScale: shared.uPixelScale,
      uFade: { value: 0 },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const mesh = new THREE.Mesh(g, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0;
  return mesh;
}
