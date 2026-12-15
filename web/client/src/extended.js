// Galaxies, nebulae and clusters, painted procedurally from the kind code to read like
// a deep sky photograph.  Each tile builds two instanced meshes over the same data:
//
// - Volumes: galaxies and nebulae are raymarched through a 3D model in the object's
//   own frame (volume.js), so flying around one shows it from the side: a disc thins
//   to a dust lane, a nebula changes shape, a shell brightens at its rim.
// - Sprites: camera facing quads for objects too small to resolve (a soft point that
//   hands over to the volume as it grows) and for star clusters, whose stars look the
//   same from every side.
//
// Each object's look is seeded by its position, so it is the same on every visit.

import * as THREE from 'three';
import { COMMON } from './shaders.js';
import { splitHiLo } from './tiles.js';
import { buildVolumeMesh } from './volume.js';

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
varying float vPart;  // 0 resolved cluster, 2 unresolved point
varying float vRpx;
varying float vProc;  // weight of invented cluster stars
varying vec3 vColor;

void main() {
  vKind = iKind;
  vSeed = iSeed;
  vec3 c = (iPos - uCamHi) + (iPosLo - uCamLo);
  float d = length(c);
  float flux = fluxAt(iAbsmag, d, uMagLimit) * uExposure * uFade;
  float rpx = iRadius / max(d, 1e-9) * uPixelScale;
  bool hide = iKind > 5.5 && iKind < 6.5 || iKind > 16.5 || flux < 0.01 && rpx < 2.0;
  bool cluster = iKind > 9.5 && iKind < 11.5 || iKind > 15.5;
  // Resolved galaxies and nebulae are volumes (volume.js); here they are only the
  // point they start as, fading out as the volume takes over.
  float k = smoothstep(2.5, 5.0, rpx);
  if (!cluster) hide = hide || k >= 1.0;
  else flux *= smoothstep(0.6, 1.4, d / max(iRadius, 1e-9));  // fade when inside a cluster
  if (hide || flux < 0.003) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 dir = c / d;
  vec3 u, v;
  float R = iRadius;
  float area = 3.14159 * rpx * rpx;
  // Unresolved objects compress like a long exposure, so a field of galaxies is not all one grey.
  float pointI = min(0.15 * pow(flux, 0.3), 1.5);
  if (rpx < 2.5 || !cluster) {
    // Too small to resolve: a soft point carrying the whole flux, stretched like the faint stars.
    vPart = 2.0;
    u = right; v = up;
    R = 3.0 * d / uPixelScale;
    vI = pointI * (cluster ? 1.0 : 1.0 - k);
  } else {
    // Face the camera, but keep a fixed "up" in space (the stored axis, else galactic
    // north) so the cluster does not spin when the camera rolls.
    vPart = 0.0;
    vec3 a = length(iNormal.xyz) > 0.1 ? normalize(iNormal.xyz) : vec3(0.0, 0.0, 1.0);
    if (abs(dot(a, dir)) > 0.98) a = abs(dir.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
    u = normalize(cross(dir, a));
    v = cross(u, dir);
    // Surface brightness, compressed like a stretched exposure (see volume.js).
    float sb = min(0.5 * pow(flux / max(area, 1.0), 0.33), 3.0);
    vI = sb * k + pointI * (1.0 - k);
  }
  vRpx = rpx;
  vUV = position.xy;
  vColor = blackbody(iTeff);
  // Close to the Sun the catalogue holds the cluster's real stars; invent them only beyond.
  vProc = smoothstep(150.0, 600.0, length(iPos));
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
varying float vPart;
varying float vRpx;
varying float vProc;
varying vec3 vColor;

const vec3 OLD = vec3(1.0, 0.76, 0.5);

mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

// Resolved stars with their own colours: mostly the population colour, some red giants
// and blue stragglers.
vec3 starField(vec2 p, float density, float sharp) {
  float s = starLayer(p, density, sharp);
  if (s <= 0.0) return vec3(0.0);
  float h = hash12(floor(p) + 9.1);
  vec3 tint = h < 0.18 ? vec3(1.0, 0.55, 0.3) : h > 0.86 ? vec3(0.6, 0.75, 1.0) : vColor;
  return tint * s;
}

vec3 cluster(vec2 p, float r, bool globular) {
  p = rot(vSeed * 6.283) * p;
  vec2 s = vec2(vSeed * 91.0, vSeed * 53.0);
  vec3 col = vec3(0.0);
  if (globular) {
    // King like profile: a dense core thinning into a halo of single stars.
    float rc = 0.1 + 0.08 * fract(vSeed * 5.3);
    float rho = pow(1.0 + r * r / (rc * rc), -1.3) * smoothstep(1.0, 0.75, r);
    // Finer layers only once there are pixels to resolve them.
    float res = smoothstep(18.0, 90.0, vRpx);
    col += starField(p * 26.0 + s, clamp(rho * 3.0, 0.0, 0.9), 16.0) * 1.2;
    col += starField(rot(1.1) * p * 58.0 + s.yx, clamp(rho * 4.0, 0.0, 0.95), 14.0) * mix(0.3, 0.9, res);
    col += starField(rot(2.3) * p * 121.0 + s * 0.37, clamp(rho * 5.0, 0.0, 0.95), 12.0) * 0.7 * res;
    // Light of the stars too faint and crowded to separate.
    col += mix(vColor, OLD, 0.3) * (pow(rho, 1.25) * 1.5 + 0.25 * rho);
    return col;
  }
  float rho = exp(-r * r * 3.5) * smoothstep(1.0, 0.7, r);
  col += starField(p * 7.0 + s, rho * 0.55, 60.0 * clamp(vRpx / 60.0, 0.3, 6.0)) * 2.0;
  col += starField(rot(0.9) * p * 17.0 + s.yx, rho * 0.4, 30.0 * clamp(vRpx / 60.0, 0.3, 6.0)) * 0.9;
  return mix(col, col * vec3(0.8, 0.9, 1.15), 0.5) * vProc;
}

void main() {
  float r = length(vUV);
  if (r > 1.0) discard;
  int k = int(vKind + 0.5);
  if (vPart > 1.5) {
    // Unresolved: galaxies are a fuzzier, warmer dot than a star.
    float soft = k <= 5 ? 4.0 : 6.5;
    gl_FragColor = vec4(vColor * exp(-r * r * soft) * (1.0 - r) * vI, 0.0);
    return;
  }
  vec3 col;
  if (k == 11) col = cluster(vUV, r, true);
  else if (k == 16) col = cluster(vUV * 1.3, r * 1.3, false) * 0.6;  // its nebula is a volume
  else col = cluster(vUV, r, false);
  gl_FragColor = vec4(col * vI, 0.0);
}
`;

let quad = null;
function quadGeometry() {
  if (!quad) quad = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]);
  return quad;
}

// Stable per object seed from its position, so an object looks the same whatever tile
// or build it arrives in.
function seedOf(x, y, z) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

// Premultiplied output: rgb adds light, alpha removes what is behind (dust).
const BLEND = {
  transparent: true,
  depthTest: false,
  depthWrite: false,
  blending: THREE.CustomBlending,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneMinusSrcAlphaFactor,
  premultipliedAlpha: true,
};

export function buildExtendedMesh(tile, shared) {
  const n = tile.count;
  const { hi, lo } = splitHiLo(tile.positions);
  const kind = new Float32Array(n);
  const seed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    kind[i] = tile.kind[2 * i];
    seed[i] = seedOf(hi[3 * i], hi[3 * i + 1], hi[3 * i + 2]);
  }
  // One set of per object buffers, shared by the sprite and volume geometries.
  const attrs = {
    iPos: new THREE.InstancedBufferAttribute(hi, 3),
    iPosLo: new THREE.InstancedBufferAttribute(lo, 3),
    iAbsmag: new THREE.InstancedBufferAttribute(tile.absmag, 1),
    iRadius: new THREE.InstancedBufferAttribute(tile.radius, 1),
    iNormal: new THREE.InstancedBufferAttribute(tile.normal, 4, true),
    iTeff: new THREE.InstancedBufferAttribute(tile.teff, 1),
    iKind: new THREE.InstancedBufferAttribute(kind, 1),
    iSeed: new THREE.InstancedBufferAttribute(seed, 1),
  };
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(quadGeometry(), 3));
  for (const [name, a] of Object.entries(attrs)) g.setAttribute(name, a);
  g.instanceCount = n;
  const uniforms = {
    uCamHi: shared.uCamHi,
    uCamLo: shared.uCamLo,
    uMagLimit: shared.uExtMagLimit,
    uExposure: shared.uExposure,
    uPixelScale: shared.uPixelScale,
    uFade: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader, side: THREE.DoubleSide, ...BLEND });
  const mesh = new THREE.Mesh(g, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0;

  // The volumes ride along as a child: same visibility, same fade uniform, and they
  // are freed with the sprites (the LOD only knows about this mesh).
  const volume = buildVolumeMesh(attrs, n, uniforms, shared, BLEND);
  mesh.add(volume);
  const disposeGeometry = g.dispose.bind(g);
  g.dispose = () => { volume.geometry.dispose(); disposeGeometry(); };
  const disposeMaterial = mat.dispose.bind(mat);
  mat.dispose = () => { volume.material.dispose(); disposeMaterial(); };
  return mesh;
}
