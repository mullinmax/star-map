// Galaxies and nebulae as volumes.  Each object is a box in its own frame, drawn from
// the inside faces (so it still renders with the camera inside it); the fragment
// shader follows the view ray through a 3D model of the object:
//
// - Disc galaxies: an exponential disc with spiral arms, a thinner young population
//   and a thinner still dust layer, each with a sech^2 vertical profile.  Only the
//   slab around the midplane is marched.  Seen face on it is the familiar spiral,
//   tilted it foreshortens, edge on it becomes a bright line split by its dust lane.
// - Bulges and ellipticals: smooth spheroids, integrated analytically (the light of a
//   homoeoidal spheroid along a ray is its projected profile at the ray's closest
//   approach), split at the disc midplane so dust in front dims the half behind it.
// - Nebulae, planetary nebulae, supernova remnants: warped 3D noise inside an
//   ellipsoid that matches the catalogued shape as seen from Earth: major axis along
//   the position angle, minor axis across it, and as deep as it is wide across.
//   Shells brighten at the limb on their own because the ray grazes more of them.
//
// Orientation comes from the tile's normal: for discs the measured or estimated
// spin axis (collector: dso_orientation.py, astro.galaxy_normal_icrs); for the rest
// the normal only fixes the major axis on the sky (normal x line of sight).

import * as THREE from 'three';
import { COMMON } from './shaders.js';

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
varying vec3 vRo;     // camera in the object's frame, units of its radius
varying vec3 vP;      // this corner of the box, same frame
varying vec3 vBox;    // box half extents
varying float vI;
varying float vKind;
varying float vSeed;
varying float vRpx;
varying float vQ;
varying float vSteps;
varying vec3 vColor;

void main() {
  vKind = iKind;
  vSeed = iSeed;
  vec3 c = (iPos - uCamHi) + (iPosLo - uCamLo);
  float d = length(c);
  float flux = fluxAt(iAbsmag, d, uMagLimit) * uExposure * uFade;
  float rpx = iRadius / max(d, 1e-9) * uPixelScale;
  bool vol = iKind < 5.5 || iKind > 11.5 && iKind < 16.5;
  // Below a few pixels the sprite's point stands in (extended.js); cross fade between.
  float k = smoothstep(2.5, 5.0, rpx);
  if (!vol || k <= 0.0 || flux < 0.003) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  // Surface brightness: flux over apparent area.  It does not change with distance,
  // so an object emerges as exposure and field of view allow, as through a telescope.
  // Real surface brightnesses span a factor of thousands, so compress them the way a
  // stretched exposure does; otherwise only the brightest nebulae would ever show.
  float area = 3.14159 * rpx * rpx;
  vI = min(0.5 * pow(flux / max(area, 1.0), 0.33), 3.0) * k;

  vec3 n = normalize(iNormal.xyz + vec3(1e-4));
  float q = clamp(iNormal.w, 0.05, 1.0);
  vec3 ex, ey, ez, box;
  if (iKind > 0.5 && iKind < 5.5) {
    // Disc: z along the spin axis.  Tall enough for the bulge.
    ez = n;
    ex = normalize(cross(n, abs(n.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0)));
    ey = cross(ez, ex);
    box = vec3(1.0, 1.0, iKind > 3.5 && iKind < 4.5 ? 0.5 : 0.45);
  } else {
    // Major axis on the sky across the stored normal, minor axis across that, depth
    // along our line of sight.  Ellipticals are oblate (as deep as long), the rest as
    // deep as they are wide across.
    vec3 los = normalize(iPos + iPosLo);
    vec3 a = cross(n, los);
    if (length(a) < 1e-3) a = cross(los, abs(los.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0));
    ex = normalize(a);
    ez = los;
    ey = cross(ez, ex);
    box = iKind < 0.5 ? vec3(1.0, q, 1.0) : vec3(1.0, q, q);
  }
  vQ = q;
  vBox = box;
  vRpx = rpx;
  vSteps = clamp(8.0 + rpx / 8.0, 8.0, float(MAX_STEPS));
  vColor = blackbody(iTeff);
  vec3 l = position * box;
  vP = l;
  vRo = vec3(dot(-c, ex), dot(-c, ey), dot(-c, ez)) / iRadius;
  vec3 world = c + (ex * l.x + ey * l.y + ez * l.z) * iRadius;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const fragmentShader = /* glsl */ `
${COMMON}
uniform sampler3D tNoise;
varying vec3 vRo;
varying vec3 vP;
varying vec3 vBox;
varying float vI;
varying float vKind;
varying float vSeed;
varying float vRpx;
varying float vQ;
varying float vSteps;
varying vec3 vColor;

const vec3 H_ALPHA = vec3(1.0, 0.14, 0.2);
const vec3 O_III = vec3(0.16, 0.78, 0.72);
const vec3 YOUNG = vec3(0.5, 0.68, 1.0);
const vec3 OLD = vec3(1.0, 0.76, 0.5);

mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

// Tiling fractal noise, four independent channels; one unit is four of its coarsest cells.
vec4 N(vec3 p) { return texture(tNoise, p); }

// Sersic profile, index n, effective radius re (1 at re).
float sersic(float r, float re, float n) {
  float b = 2.0 * n - 0.33;
  return exp(-b * (pow(r / re, 1.0 / n) - 1.0));
}

// sech^2(x), the vertical profile of a self gravitating disc.  Integrates to 2.
float sech2(float x) {
  float e = exp(-2.0 * abs(x));
  return 4.0 * e / ((1.0 + e) * (1.0 + e));
}

// A spheroid with semi axes S along the ray: (closest ellipsoidal radius, ray length
// scale |rd / S|, ray parameter of the closest approach).
vec3 spheroid(vec3 ro, vec3 rd, vec3 S) {
  vec3 a = ro / S, b = rd / S;
  float kk = length(b);
  float ts = -dot(a, b) / (kk * kk);
  return vec3(length(a + b * ts), kk, ts);
}

// Fraction of a centrally concentrated spheroid's light along a ray that lies before
// offset s from the closest approach (both in spheroid units), m the closest radius.
float before(float s, float m) { return 0.5 + 0.5 * s / sqrt(s * s + (m + 0.05) * (m + 0.05)); }

vec4 elliptical(vec3 ro, vec3 rd) {
  // De Vaucouleurs profile: a blazing core in a huge faint envelope, no structure.
  vec3 h = spheroid(ro, rd, vec3(1.0, vQ, 1.0));
  float prof = min(sersic(h.x, 0.2, 4.0), 150.0) * smoothstep(1.0, 0.45, h.x);
  float seen = 1.0 - before(-h.z * h.y, h.x);  // the part in front of the camera
  return vec4(mix(vColor, OLD, 0.5) * prof * 0.5 * seen / h.y, 0.0);
}

// Spiral structure at q in the disc plane: x old stars, y young stars, z bar, w dust.
// arm and knot come back for the star forming knots.
vec4 spiralAt(vec2 q, int k, vec3 off, out float knot) {
  float r = length(q);
  float h1 = fract(vSeed * 7.31), h2 = fract(vSeed * 3.7), h3 = fract(vSeed * 13.9);
  bool barred = k == 3;
  // Mostly two armed grand designs, some with three or four arms.
  float arms = h1 < 0.62 || barred ? 2.0 : h1 < 0.82 ? 3.0 : 4.0;
  float wind = 2.6 + 1.6 * h2;                       // cot(pitch): 13 to 21 degrees
  float contrast = k == 5 ? 0.45 : k == 1 ? 0.0 : 1.0; // unknown types stay vague, S0 has no arms
  float th = atan(q.y, q.x);
  float warp = N(vec3(q * 0.58, 0.37) + off).r;
  float fine = N(vec3(q * 2.25, 0.71) + off.yzx).g;
  float ph = arms * (th - wind * log(r + 0.05)) + (warp - 0.5) * 1.7;
  float inner = barred ? 0.3 : 0.1 + 0.1 * h3;
  float start = smoothstep(inner * 0.6, inner * 1.5, r);
  float arm = pow(0.5 + 0.5 * cos(ph), 3.6);
  // Spurs and feathers branching off the main arms.
  arm += 0.3 * pow(0.5 + 0.5 * cos(2.0 * ph + 1.3 + warp * 5.0), 4.0) * smoothstep(0.25, 0.6, r);
  arm *= start * contrast;
  // Old stars: smooth exponential disc.  Young stars and gas follow the arms.
  float old = exp(-r / 0.22);
  float young = exp(-r / 0.42) * arm * (0.12 + 3.2 * fine * fine) * 3.6;
  float bar = barred ? exp(-pow(q.x / 0.3, 2.0) - pow(q.y / 0.07, 2.0)) * 1.4 : 0.0;
  // Dust lanes ride the inner edge of each arm and thread the bar.
  float lane = pow(0.5 + 0.5 * cos(ph + 0.85), 6.0) * start * max(contrast, 0.25);
  float dust = lane * (0.2 + 1.8 * smoothstep(0.25, 0.7, fine)) * exp(-r / 0.55) * 4.5;
  // A smooth dusty layer under the lanes: edge on it is the dark band through the disc.
  dust += 0.8 * exp(-r / 0.5) * max(contrast, 0.3) * start;
  if (k == 1) dust = 0.25 * smoothstep(0.55, 0.75, fine) * exp(-r / 0.3);
  knot = arm * exp(-r / 0.5);
  return vec4(old, young, bar, dust);
}

// A lopsided bar of old stars with patches of star formation, thick and clumpy in 3D.
vec4 irregularAt(vec3 p, vec3 off, out float knot) {
  vec2 w = N(p * 0.42 + off).rg - 0.5;
  vec2 q = p.xy + w * 0.7;
  float n = N(vec3(q * 0.75, p.z * 0.75) + off.zxy).r;
  float r = length(p.xy);
  float body = exp(-length(q * vec2(1.0, 1.7)) / 0.28) * (0.5 + n);
  float clumps = pow(n, 3.0) * 5.0 * smoothstep(1.0, 0.2, r);
  knot = clumps;
  return vec4(body, clumps, 0.0, 0.3 * smoothstep(0.62, 0.8, n) * smoothstep(1.0, 0.3, r));
}

vec4 disc(vec3 ro, vec3 rd, float tA, float tB, float jit, int k) {
  bool irr = k == 4;
  // Scale heights in units of the radius: thin enough to read as a disc edge on, thick
  // enough that the dust lane is more than a pixel wide when the disc fills the view.
  float hz = irr ? 0.09 : 0.035;  // stars
  float hy = irr ? 0.07 : 0.022;  // young stars and gas
  float hd = irr ? 0.05 : 0.018;  // dust
  float H = hz * 5.0;
  vec3 off = fract(vec3(vSeed * 37.0, vSeed * 91.0, vSeed * 53.0));
  mat2 spin = rot(vSeed * 6.283);
  ro.xy = spin * ro.xy;
  rd.xy = spin * rd.xy;

  // March only where the disc is: the slab around the midplane, inside the box.
  float sa = tA, sb = tB;
  bool grazing = abs(rd.z) < 1e-4;
  if (!grazing) {
    float t1 = (-H - ro.z) / rd.z, t2 = (H - ro.z) / rd.z;
    sa = max(sa, min(t1, t2));
    sb = min(sb, max(t1, t2));
  } else if (abs(ro.z) > H) sb = sa;
  float tc = grazing ? 1e9 : -ro.z / rd.z;  // where the ray crosses the midplane

  bool bulged = k != 4 && k != 0;
  float rb = k == 1 ? 0.62 : k == 2 ? 0.38 : k == 3 ? 0.28 : 0.4;
  vec3 S = vec3(rb, rb, rb * 0.7);
  vec3 hb = spheroid(ro, rd, S);

  vec3 oldCol = mix(vColor, OLD, 0.55);
  vec3 L = vec3(0.0), T = vec3(1.0), Tc = vec3(1.0), Tb = vec3(1.0);
  float Tg = 1.0;
  bool atC = false, atB = false;
  int n = int(vSteps);
  float dt = (sb - sa) / float(n);
  if (sb > sa) {
    for (int i = 0; i < MAX_STEPS; i++) {
      if (i >= n) break;
      float t = sa + (float(i) + jit) * dt;
      // Remember how much dust lies in front of the midplane and of the bulge centre.
      if (!atC && t > tc) { atC = true; Tc = T; }
      if (!atB && t > hb.z) { atB = true; Tb = T; }
      vec3 p = ro + rd * t;
      float r = length(p.xy);
      if (r > 1.0) continue;
      float knot;
      vec4 s = irr ? irregularAt(p, off, knot) : spiralAt(p.xy, k, off, knot);
      float edge = smoothstep(1.0, irr ? 0.6 : 0.7, r);
      float zs = sech2(p.z / hz) / (2.0 * hz);
      float zy = sech2(p.z / hy) / (2.0 * hy);
      float zd = sech2(p.z / hd) / (2.0 * hd);
      vec3 j = irr ? mix(vColor, YOUNG, 0.5) * (s.x * zs + s.y * 0.6 * zy) * 1.1
                   : oldCol * (s.x + s.z) * zs + YOUNG * s.y * zy;
      L += T * j * edge * 0.55 * dt;
      float tau = s.w * zd * edge * dt;
      T *= exp(-tau * vec3(0.55, 0.8, 1.15));
      Tg *= exp(-tau * 0.9);
    }
  }
  // Edge on, the sightline through the disc is many times longer than face on and real
  // photographs do not show it that many times brighter (dust and the exposure stretch
  // hold it back).  Compress that gain so the lane and bulge are not lost in glare.
  L *= inversesqrt(max((sb - sa) / (2.0 * H), 1.0));
  if (!atC) Tc = T;
  if (!atB) Tb = T;

  // Star forming knots lie in the midplane: pink HII regions and blue associations,
  // brighter per area the more obliquely we see the thin layer.
  if (tc > sa && tc < sb) {
    vec3 pc = ro + rd * tc;
    float r = length(pc.xy);
    float knot;
    if (irr) irregularAt(pc, off, knot); else spiralAt(pc.xy, k, off, knot);
    vec2 q = pc.xy;
    float hii = starLayer(q * (irr ? 22.0 : 34.0) + vSeed * 91.0, irr ? 0.3 : 0.4, irr ? 12.0 : 14.0) * knot * 1.5;
    float ob = irr ? 0.0 : starLayer(q * 61.0 + vSeed * 17.0, 0.35, 10.0) * knot;
    float oblique = min(1.0 / max(abs(rd.z), 1e-3), 4.0);
    L += Tc * (H_ALPHA * hii * (irr ? 2.0 : 1.6) + YOUNG * ob * 1.2) * smoothstep(1.0, 0.7, r) * 0.55 * oblique;
  }

  if (bulged) {
    // Bulge: old, warm, concentrated.  The half beyond the midplane shines through the
    // dust in front of it; seen along the plane the dust is spread along the whole ray.
    float prof = min(sersic(hb.x, 0.24, k == 1 ? 3.0 : 2.0), 60.0) * smoothstep(1.0, 0.5, hb.x);
    float Ib = prof * (k == 3 ? 0.35 : 0.5) / (hb.y * S.z);
    float sCam = -hb.z * hb.y;
    float sC = (tc - hb.z) * hb.y;
    float front = max(before(sC, hb.x) - before(sCam, hb.x), 0.0);
    float back = 1.0 - before(max(sC, sCam), hb.x);
    vec3 crossing = front + back * Tc;
    vec3 along = (1.0 - before(sCam, hb.x)) * Tb;
    vec3 seen = mix(along, crossing, smoothstep(0.03, 0.15, abs(rd.z)));
    L += mix(vColor, OLD, 0.65) * Ib * seen;
  }
  return vec4(L, 1.0 - Tg);
}

// Glowing gas, shells and filaments inside the catalogued ellipsoid.
vec4 gas(vec3 ro, vec3 rd, float tA, float tB, float jit, int k) {
  vec3 S = vec3(1.0, vQ, vQ);
  vec3 off = fract(vec3(vSeed * 37.0, vSeed * 91.0, vSeed * 53.0));
  vec3 L = vec3(0.0);
  float T = 1.0;
  int n = int(vSteps);
  float dt = (tB - tA) / float(n);
  float ha = k == 14 ? 0.0 : 1.0;
  float oiii = k == 13 ? 0.55 : k == 16 ? 0.7 : 0.0;
  float blue = k == 14 ? 1.0 : k == 16 ? 0.12 : 0.0;
  for (int i = 0; i < MAX_STEPS; i++) {
    if (i >= n || T < 0.02) break;
    float t = tA + (float(i) + jit) * dt;
    vec3 e = (ro + rd * t) / S;
    float m = length(e);
    if (m > 1.0) continue;
    vec4 a = N(e * 0.4 + off);
    vec3 w = a.xyz - 0.5;
    vec3 q = e + w * 0.9;
    vec4 b = N(q * 0.6 + off.yzx);
    vec4 f = N(q * 1.9 + off.zxy);  // fine detail: filaments and fronts
    vec3 j;
    float kap = 0.0;
    if (k == 12) {
      // Planetary nebula: a slightly lumpy shell around a bright oxygen interior,
      // in a fainter hydrogen halo.
      float nn = b.r;
      float r0 = 0.5 + 0.08 * (nn - 0.5);
      float shell = exp(-pow((m - r0) / 0.085, 2.0)) * (0.6 + 0.9 * nn);
      float fill = smoothstep(r0 + 0.05, r0 - 0.25, m) * 0.45;
      float outer = exp(-pow((m - r0 - 0.13) / 0.12, 2.0)) * (0.3 + nn);
      float halo = smoothstep(1.0, 0.5, m) * 0.04;
      j = (O_III * (shell * 1.2 + fill) + vec3(0.2, 0.4, 1.0) * fill * 0.6
          + H_ALPHA * (outer * 0.8 + halo) + vec3(1.0, 0.6, 0.2) * shell * 0.35) * 0.42 / 2.0;
    } else if (k == 15) {
      // Supernova remnant: a hollow shell torn into hydrogen (red) and oxygen (teal)
      // filaments around a faint bluish synchrotron glow.
      float rr = m + w.x * 0.3;
      float f1 = 1.0 - abs(2.0 * mix(b.g, f.g, 0.5) - 1.0), f2 = 1.0 - abs(2.0 * mix(b.a, f.a, 0.5) - 1.0);
      float fa = pow(f1, 6.0) * 3.2, fb = pow(f2, 7.0) * 2.0;
      float shell = exp(-pow((rr - 0.8) / 0.1, 2.0));
      j = ((mix(H_ALPHA, vec3(1.0, 0.5, 0.25), 0.3) * fa + O_III * fb) * shell
          + vec3(0.45, 0.55, 0.9) * 0.12 * smoothstep(0.85, 0.0, rr) * (0.5 + b.r)) * 0.55 / 0.45;
    } else {
      // Nebula: turbulence warped cloud, ridged ionisation fronts, dark dust lanes.
      float nn = b.r;
      float fil = 1.0 - abs(2.0 * mix(b.g, f.g, 0.45) - 1.0);
      fil *= fil;
      float shape = smoothstep(0.8, 0.1, m + (nn - 0.5) * 1.1 + w.x * 0.5) * smoothstep(1.0, 0.75, m);
      float dens = shape * pow(nn, 1.6) * 2.6;
      float lane = smoothstep(0.52, 0.72, b.b) * shape;
      float core = shape * smoothstep(0.55, 0.0, length(e + w * 0.35)) * (0.4 + nn);
      j = H_ALPHA * ha * dens * (0.45 + 1.1 * fil)
        + O_III * oiii * (core * 0.9 + dens * fil * fil * 0.5)
        + vec3(0.28, 0.45, 1.0) * blue * dens * (0.6 + 0.5 * fil)
        + vec3(1.0, 0.85, 0.8) * ha * core * core * 0.45;
      j *= (1.0 - 0.6 * lane) * 0.75 / 1.2;
      kap = lane * 1.4;
    }
    L += T * j * dt;
    T *= exp(-kap * dt);
  }
  if (k == 12) {
    // The white dwarf that lights it, a few pixels wide.
    float tcl = -dot(ro, rd);
    if (tcl > 0.0) {
      float px = length(ro + rd * tcl) * vRpx;
      L += vec3(0.75, 0.85, 1.0) * exp(-px * px * 0.35) * 5.0;
    }
  }
  return vec4(L, 1.0 - T);
}

void main() {
  vec3 ro = vRo;
  vec3 rd = normalize(vP - vRo);
  // Where the ray is inside the box (the back face we are drawing is its exit).
  vec3 inv = 1.0 / (sign(rd) * max(abs(rd), vec3(1e-8)));
  vec3 t0 = (-vBox - ro) * inv, t1 = (vBox - ro) * inv;
  vec3 tn = min(t0, t1), tf = max(t0, t1);
  float tA = max(max(max(tn.x, tn.y), tn.z), 0.0);
  float tB = min(min(tf.x, tf.y), tf.z);
  if (tB <= tA) discard;
  float jit = hash12(gl_FragCoord.xy);
  int k = int(vKind + 0.5);
  vec4 col = k == 0 ? elliptical(ro, rd) : k <= 5 ? disc(ro, rd, tA, tB, jit, k) : gas(ro, rd, tA, tB, jit, k);
  gl_FragColor = vec4(col.rgb * vI, col.a * min(vI * 4.0, 1.0));
}
`;

// Tiling 3D fractal value noise, a different pattern in each channel.  Built once and
// shared by every tile, so a raymarch step costs a texture read, not octaves of hashing.
let noise3D = null;
function noiseTexture(size = 64) {
  if (noise3D) return noise3D;
  const n3 = size * size * size;
  const data = new Uint8Array(n3 * 4);
  const acc = new Float32Array(n3);
  let seed = 7654321;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const smooth = (t) => t * t * (3 - 2 * t);
  for (let c = 0; c < 4; c++) {
    acc.fill(0);
    let amp = 0.5;
    for (let cells = 4; cells <= 32; cells *= 2) {
      const lat = new Float32Array(cells * cells * cells);
      for (let i = 0; i < lat.length; i++) lat[i] = rand();
      const scale = cells / size;
      const at = (x, y, z) => lat[((z % cells) * cells + (y % cells)) * cells + (x % cells)];
      for (let z = 0; z < size; z++) {
        const fz = z * scale, z0 = Math.floor(fz), wz = smooth(fz - z0);
        for (let y = 0; y < size; y++) {
          const fy = y * scale, y0 = Math.floor(fy), wy = smooth(fy - y0);
          for (let x = 0; x < size; x++) {
            const fx = x * scale, x0 = Math.floor(fx), wx = smooth(fx - x0);
            const lerp = (a, b, t) => a + (b - a) * t;
            const v = lerp(
              lerp(lerp(at(x0, y0, z0), at(x0 + 1, y0, z0), wx), lerp(at(x0, y0 + 1, z0), at(x0 + 1, y0 + 1, z0), wx), wy),
              lerp(lerp(at(x0, y0, z0 + 1), at(x0 + 1, y0, z0 + 1), wx), lerp(at(x0, y0 + 1, z0 + 1), at(x0 + 1, y0 + 1, z0 + 1), wx), wy),
              wz,
            );
            acc[(z * size + y) * size + x] += amp * v;
          }
        }
      }
      amp *= 0.55;
    }
    // Stretch to the full range: the shader thresholds assume values spread over 0..1.
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n3; i++) {
      lo = Math.min(lo, acc[i]);
      hi = Math.max(hi, acc[i]);
    }
    for (let i = 0; i < n3; i++) data[i * 4 + c] = Math.round(((acc[i] - lo) / (hi - lo)) * 255);
  }
  const tex = new THREE.Data3DTexture(data, size, size, size);
  tex.format = THREE.RGBAFormat;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  noise3D = tex;
  return tex;
}

let box = null;
function boxGeometry() {
  if (!box) box = new THREE.BoxGeometry(2, 2, 2);
  return box;
}

// attrs: the per object InstancedBufferAttributes from extended.js, shared with its sprites.
export function buildVolumeMesh(attrs, count, uniforms, shared, blend) {
  const g = new THREE.InstancedBufferGeometry();
  const b = boxGeometry();
  // Own copies of the box buffers: disposing one tile must not free another's.
  g.setIndex(new THREE.BufferAttribute(b.index.array, 1));
  g.setAttribute('position', new THREE.BufferAttribute(b.attributes.position.array, 3));
  for (const [name, a] of Object.entries(attrs)) g.setAttribute(name, a);
  g.instanceCount = count;
  const mat = new THREE.ShaderMaterial({
    defines: { MAX_STEPS: shared.volumeSteps ?? 40 },
    uniforms: { ...uniforms, tNoise: { value: noiseTexture() } },
    vertexShader,
    fragmentShader,
    // Inside faces: still drawn with the camera inside the object.
    side: THREE.BackSide,
    ...blend,
  });
  const mesh = new THREE.Mesh(g, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0;
  return mesh;
}
