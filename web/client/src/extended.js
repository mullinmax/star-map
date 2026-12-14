// Galaxies, nebulae and clusters: two instanced quads per object, painted
// procedurally from the kind code to read like a deep sky photograph.
// Discs are drawn in the plane perpendicular to their stored normal, with a camera
// facing spheroid (bulge) behind them; other kinds face the camera with a fixed up
// direction in space (no spin on roll).  Each object's look is seeded by its position,
// so it is the same on every visit.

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
varying float vPart;  // 0 main body, 1 bulge, 2 unresolved point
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
  // Fade out when the camera is inside the object.
  flux *= smoothstep(0.6, 1.4, d / max(iRadius, 1e-9));
  bool disc = iKind > 0.5 && iKind < 5.5;
  bool bulge = position.z > 0.5;
  bool hasBulge = disc && (iKind < 3.5 || iKind > 4.5) && rpx >= 2.5;
  if (hide || flux < 0.003 || bulge && !hasBulge) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 dir = c / d;
  vec3 n = normalize(iNormal.xyz + vec3(1e-4));
  float q = max(iNormal.w, 0.05);
  float cosi = dot(n, dir);
  vec3 u, v;
  float R = iRadius;
  float area = 3.14159 * rpx * rpx;
  vPart = 0.0;
  if (disc && !bulge) {
    // A real disc has thickness: never let it close to a line when seen edge on.
    float s = cosi < 0.0 ? -1.0 : 1.0;
    if (abs(cosi) < 0.11) n = normalize(n + dir * (s * 0.11 - cosi));
    u = normalize(cross(n, abs(n.z) < 0.9 ? vec3(0, 0, 1) : vec3(1, 0, 0)));
    v = cross(n, u);
    area *= max(abs(cosi), 0.2);
  } else if (bulge) {
    // The spheroid: round, slightly flattened along the disc's axis as projected on the sky.
    vec3 a = n - dir * cosi;
    a = length(a) > 0.05 ? normalize(a) : up;
    u = cross(dir, a);
    v = a * 0.72;
    R *= iKind < 1.5 ? 0.62 : iKind < 2.5 ? 0.34 : iKind < 3.5 ? 0.26 : 0.4;
    vPart = 1.0;
  } else {
    // Face the camera, but keep a fixed "up" in space (the stored axis, else galactic
    // north) so the object does not spin when the camera rolls.
    vec3 a = length(iNormal.xyz) > 0.1 ? normalize(iNormal.xyz) : vec3(0.0, 0.0, 1.0);
    if (abs(dot(a, dir)) > 0.98) a = abs(dir.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
    u = normalize(cross(dir, a));
    v = cross(u, dir) * (iKind < 0.5 ? q : 1.0);
    if (iKind < 0.5) area *= q;
  }
  // Unresolved objects compress like a long exposure, so a field of galaxies is not all one grey.
  float pointI = min(0.15 * pow(flux, 0.3), 1.5);
  if (rpx < 2.5) {
    // Too small to resolve: a soft point carrying the whole flux, stretched like the faint stars.
    vPart = 2.0;
    u = right; v = up;
    R = 3.0 * d / uPixelScale;
    vI = pointI;
  } else {
    // Surface brightness: flux over apparent area.  It does not change with distance,
    // so an object emerges as exposure and field of view allow, as through a telescope.
    // Real surface brightnesses span a factor of thousands, so compress them the way a
    // stretched exposure does; otherwise only the brightest nebulae would ever show.
    float sb = min(0.5 * pow(flux / max(area, 1.0), 0.33), 3.0);
    float k = smoothstep(2.5, 5.0, rpx);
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

// Output is premultiplied: rgb is emitted light, alpha is how much of the light
// behind is absorbed (dust lanes over a bulge, dark lanes in a nebula).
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

const vec3 H_ALPHA = vec3(1.0, 0.14, 0.2);
const vec3 O_III = vec3(0.16, 0.78, 0.72);
const vec3 YOUNG = vec3(0.5, 0.68, 1.0);
const vec3 OLD = vec3(1.0, 0.76, 0.5);

mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

// Sersic profile, index n, effective radius re (1 at re).
float sersic(float r, float re, float n) {
  float b = 2.0 * n - 0.33;
  return exp(-b * (pow(r / re, 1.0 / n) - 1.0));
}

// Resolved stars with their own colours: mostly the population colour, some red giants
// and blue stragglers.
vec3 starField(vec2 p, float density, float sharp) {
  float s = starLayer(p, density, sharp);
  if (s <= 0.0) return vec3(0.0);
  float h = hash12(floor(p) + 9.1);
  vec3 tint = h < 0.18 ? vec3(1.0, 0.55, 0.3) : h > 0.86 ? vec3(0.6, 0.75, 1.0) : vColor;
  return tint * s;
}

vec4 spiral(vec2 p, float r, int k) {
  p = rot(vSeed * 6.283) * p;
  float h1 = fract(vSeed * 7.31), h2 = fract(vSeed * 3.7), h3 = fract(vSeed * 13.9);
  bool barred = k == 3;
  // Mostly two armed grand designs, some with three or four arms.
  float arms = h1 < 0.62 || barred ? 2.0 : h1 < 0.82 ? 3.0 : 4.0;
  float wind = 2.6 + 1.6 * h2;                       // cot(pitch): 13 to 21 degrees
  float contrast = k == 5 ? 0.45 : k == 1 ? 0.0 : 1.0; // unknown types stay vague, S0 has no arms
  float th = atan(p.y, p.x);
  float warp = fbm(p * 2.3 + vSeed * 50.0);
  float fine = fbm(p * 9.0 + vSeed * 31.0);
  float ph = arms * (th - wind * log(r + 0.05)) + (warp - 0.5) * 1.7;
  float inner = barred ? 0.3 : 0.1 + 0.1 * h3;
  float start = smoothstep(inner * 0.6, inner * 1.5, r);
  float arm = pow(0.5 + 0.5 * cos(ph), 3.6);
  // Spurs and feathers branching off the main arms.
  arm += 0.3 * pow(0.5 + 0.5 * cos(2.0 * ph + 1.3 + warp * 5.0), 4.0) * smoothstep(0.25, 0.6, r);
  arm *= start * contrast;
  // Old stars: smooth exponential disc.  Young stars and gas follow the arms.
  float old = exp(-r / 0.22) * 1.0;
  float young = exp(-r / 0.42) * arm * (0.12 + 3.2 * fine * fine) * 3.6;
  float bar = barred ? exp(-pow(p.x / 0.3, 2.0) - pow(p.y / 0.07, 2.0)) * 1.4 : 0.0;
  // Star forming knots strung along the arms: pink HII regions and blue associations.
  float knot = arm * exp(-r / 0.5);
  float hii = starLayer(p * 34.0 + vSeed * 91.0, 0.4, 14.0) * knot * 1.5;
  float ob = starLayer(p * 61.0 + vSeed * 17.0, 0.35, 10.0) * knot;
  // Dust lanes ride the inner edge of each arm and thread the bar.
  float lane = pow(0.5 + 0.5 * cos(ph + 0.85), 6.0) * start * max(contrast, 0.25);
  float dust = lane * (0.2 + 1.8 * smoothstep(0.25, 0.7, fine)) * exp(-r / 0.55) * 4.5;
  if (k == 1) dust = 0.25 * smoothstep(0.55, 0.75, fine) * exp(-r / 0.3);
  vec3 tau = dust * vec3(0.55, 0.8, 1.15);
  vec3 oldCol = mix(vColor, OLD, 0.55);
  vec3 col = oldCol * (old + bar) + YOUNG * young;
  // Unresolved stars give the disc a fine grain when it fills the screen.
  col *= 0.85 + 0.3 * vnoise(p * 140.0 + vSeed * 7.0) * smoothstep(60.0, 240.0, vRpx);
  col = col * exp(-tau) + H_ALPHA * hii * 1.6 + YOUNG * ob * 1.2;
  float edge = smoothstep(1.0, 0.7, r);
  return vec4(col * edge * 0.55, (1.0 - exp(-dust * 0.9)) * edge);
}

vec4 irregular(vec2 p, float r) {
  p = rot(vSeed * 6.283) * p;
  vec2 w = vec2(fbm(p * 1.7 + vSeed * 40.0), fbm(p * 1.7 + vSeed * 23.0 + 5.2)) - 0.5;
  vec2 q = p + w * 0.7;
  float n = fbm(q * 3.0 + vSeed * 12.0);
  // A lopsided bar of old stars with patches of star formation.
  float body = exp(-length(q * vec2(1.0, 1.7)) / 0.28) * (0.5 + n);
  float clumps = pow(n, 3.0) * 5.0 * smoothstep(1.0, 0.2, r);
  float hii = starLayer(p * 22.0 + vSeed * 91.0, 0.3, 12.0) * clumps;
  vec3 col = mix(vColor, YOUNG, 0.5) * (body + clumps * 0.6) + H_ALPHA * hii * 2.0;
  return vec4(col * smoothstep(1.0, 0.6, r) * 0.6, 0.0);
}

// Glowing gas: turbulence warped noise for the cloud, ridged noise for ionisation
// fronts, dark lanes of foreground dust.  ha, oiii, blue weight the three palettes.
vec4 nebula(vec2 p, float r, float ha, float oiii, float blue) {
  p = rot(vSeed * 6.283) * p;
  vec2 s = vec2(vSeed * 37.0, vSeed * 91.0);
  vec2 w = vec2(fbm(p * 1.5 + s), fbm(p * 1.5 + s.yx + 4.7)) - 0.5;
  vec2 q = p + w * 0.9;
  float n = fbm(q * 2.3 + s * 1.3);
  float fil = ridged(q * 3.3 + s.yx * 0.7);
  // Ragged outline: the noise pushes the boundary in and out.
  float shape = smoothstep(0.8, 0.1, r + (n - 0.5) * 1.1 + w.x * 0.5) * smoothstep(1.0, 0.75, r);
  float dens = shape * pow(n, 1.6) * 2.6;
  float lane = smoothstep(0.52, 0.72, fbm(q * 3.7 - s * 0.6)) * shape;
  float core = shape * smoothstep(0.55, 0.0, length(p + w * 0.35)) * (0.4 + n);
  vec3 col = H_ALPHA * ha * dens * (0.45 + 1.1 * fil)
           + O_III * oiii * (core * 0.9 + dens * fil * fil * 0.5)
           + vec3(0.28, 0.45, 1.0) * blue * dens * (0.6 + 0.5 * fil)
           + vec3(1.0, 0.85, 0.8) * ha * core * core * 0.45;
  col *= 1.0 - 0.85 * lane;
  return vec4(col * 0.75, lane * shape * 0.35);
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

vec4 planetary(vec2 p, float r) {
  p = rot(vSeed * 6.283) * p;
  // Slightly elliptical shell, brightest where the line of sight grazes it.
  float e = 0.75 + 0.25 * fract(vSeed * 9.1);
  float rr = length(p * vec2(1.0, 1.0 / e));
  float n = fbm(p * 4.0 + vSeed * 20.0);
  float r0 = 0.5 + 0.08 * (n - 0.5);
  float shell = exp(-pow((rr - r0) / 0.085, 2.0)) * (0.6 + 0.9 * n);
  float fill = smoothstep(r0 + 0.05, r0 - 0.25, rr) * 0.45;
  float outer = exp(-pow((rr - r0 - 0.13) / 0.12, 2.0)) * (0.3 + n);
  float halo = smoothstep(1.0, 0.5, rr) * 0.04;
  vec3 col = O_III * (shell * 1.2 + fill) + vec3(0.2, 0.4, 1.0) * fill * 0.6
           + H_ALPHA * (outer * 1.1 + halo) + vec3(1.0, 0.6, 0.2) * shell * 0.35;
  // The white dwarf that lights it.
  col *= 0.42;
  col += vec3(0.75, 0.85, 1.0) * exp(-r * r * vRpx * vRpx * 0.35) * 5.0;
  return vec4(col, 0.0);
}

vec4 remnant(vec2 p, float r) {
  p = rot(vSeed * 6.283) * p;
  vec2 s = vec2(vSeed * 29.0, vSeed * 71.0);
  vec2 w = vec2(fbm(p * 2.0 + s), fbm(p * 2.0 + s.yx + 3.1)) - 0.5;
  vec2 q = p + w * 0.5;
  float f1 = ridged(q * 4.2 + s), f2 = ridged(q * 6.5 - s.yx);
  // A hollow shell seen in projection, torn into filaments.
  float rr = r + w.x * 0.3;
  float shell = smoothstep(0.95, 0.72, rr) * (0.3 + 0.7 * smoothstep(0.15, 0.7, rr));
  float a = pow(f1, 3.0) * 3.2, b = pow(f2, 3.5) * 2.0;
  // Filaments of hydrogen (red) and oxygen (teal) around a faint bluish synchrotron glow.
  vec3 col = (mix(H_ALPHA, vec3(1.0, 0.5, 0.25), 0.3) * a + O_III * b) * shell
           + vec3(0.45, 0.55, 0.9) * 0.35 * smoothstep(0.85, 0.0, rr) * (0.5 + fbm(q * 3.0 + s));
  return vec4(col * 0.55, 0.0);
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
  if (vPart > 0.5) {
    // Bulge: old, warm, concentrated.
    float prof = min(sersic(r, 0.24, k == 1 ? 3.0 : 2.0), 60.0) * smoothstep(1.0, 0.5, r);
    gl_FragColor = vec4(mix(vColor, OLD, 0.65) * prof * vI * (k == 3 ? 0.35 : 0.5), 0.0);
    return;
  }
  vec4 col;
  if (k == 0) {
    // De Vaucouleurs profile: a blazing core in a huge faint envelope, no structure.
    float prof = min(sersic(r, 0.2, 4.0), 150.0) * smoothstep(1.0, 0.45, r);
    col = vec4(mix(vColor, OLD, 0.5) * prof * 0.5, 0.0);
  } else if (k <= 3 || k == 5) {
    col = spiral(vUV, r, k);
  } else if (k == 4) {
    col = irregular(vUV, r);
  } else if (k == 10) {
    col = vec4(cluster(vUV, r, false), 0.0);
  } else if (k == 11) {
    col = vec4(cluster(vUV, r, true), 0.0);
  } else if (k == 12) {
    col = planetary(vUV, r);
  } else if (k == 13) {
    col = nebula(vUV, r, 1.0, 0.55, 0.0);
  } else if (k == 14) {
    col = nebula(vUV, r, 0.0, 0.0, 1.0);
  } else if (k == 15) {
    col = remnant(vUV, r);
  } else if (k == 16) {
    col = nebula(vUV, r, 1.0, 0.7, 0.12);
    col.rgb += cluster(vUV * 1.3, r * 1.3, false) * 0.6;
  } else {
    discard;
  }
  gl_FragColor = vec4(col.rgb * vI, col.a * min(vI * 4.0, 1.0));
}
`;

let quad = null;
// Two quads per instance: the bulge (z = 1) first so the disc's dust can darken it.
function cornerGeometry() {
  if (!quad) {
    const one = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];
    quad = new Float32Array(36);
    for (let i = 0; i < 12; i++) {
      quad[i * 3] = one[(i % 6) * 2];
      quad[i * 3 + 1] = one[(i % 6) * 2 + 1];
      quad[i * 3 + 2] = i < 6 ? 1 : 0;
    }
  }
  return quad;
}

// Stable per object seed from its position, so an object looks the same whatever tile
// or build it arrives in.
function seedOf(x, y, z) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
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
    seed[i] = seedOf(hi[3 * i], hi[3 * i + 1], hi[3 * i + 2]);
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
    // Premultiplied: adds light, and alpha removes what is behind (see the fragment shader).
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    premultipliedAlpha: true,
  });
  const mesh = new THREE.Mesh(g, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0;
  return mesh;
}
