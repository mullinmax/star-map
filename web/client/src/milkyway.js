// The diffuse light of our own galaxy: a raymarched density model drawn as a
// full screen background.  From inside it produces the Milky Way band with its
// dust rifts and star clouds, from outside a barred spiral with dust lanes and
// HII regions.  Catalogue stars are drawn on top.

import * as THREE from 'three';
import { COMMON } from './shaders.js';

// Galactic centre in our coordinates (pc).  The disc normal is +z.
export const GALACTIC_CENTER = [8178, 0, -20];

const fragmentShader = /* glsl */ `
${COMMON}
uniform vec3 uCam;        // camera position relative to the galactic centre, kpc
uniform mat3 uCamRot;     // camera rotation (world from view)
uniform float uTanHalfFov;
uniform float uAspect;
uniform float uExposure;
uniform float uStrength;
uniform float uInside;    // 1 inside the disc, 0 well outside
uniform float uPxPerRad;
uniform sampler2D tNoise; // tiling fractal noise, four independent channels
varying vec2 vNdc;

const float SLAB = 2.4;   // half thickness of the marched volume, kpc
const float RMAX = 19.0;

// Stars, dust and ionised gas at p.  Structure comes from two noise lookups: a
// coarse one that bends the arms and warps the dust midplane, a fine one for clumps.
void densities(vec3 p, out vec3 emit, out float dust) {
  float R = length(p.xy);
  vec4 nA = textureLod(tNoise, p.xy * 0.085 + 0.21, 0.0);
  vec4 nB = textureLod(tNoise, p.xy * 0.43 + 0.57, 0.0);
  // A finer lookup sheared by height, so nearby clouds have structure in latitude too.
  vec4 nC = textureLod(tNoise, p.xy * 1.7 + p.z * vec2(0.9, -0.6) + 0.13, 0.0);
  float az = abs(p.z);
  float th = atan(p.y, p.x);
  float phase = th - log(max(R, 0.3)) / tan(0.22) + (nA.r - 0.5) * 1.6;
  // Four arms, two of them dominant, growing out of the ends of the bar.
  float a4 = 0.5 + 0.5 * cos(4.0 * phase + 1.2);
  float major = 0.5 + 0.5 * cos(2.0 * phase + 0.6);
  float inArm = smoothstep(2.2, 4.5, R);
  float arm = mix(0.55, pow(a4, 2.5) * (0.5 + 0.5 * major), inArm);
  float edge = smoothstep(RMAX, 11.0, R);

  // Old disc (warm white), thick disc, young arm population (blue), HII knots (pink).
  float old = exp(-R / 2.7) * exp(-az / 0.3) * (0.4 + 0.8 * arm) * (0.75 + 0.5 * nB.r);
  float thick = exp(-R / 2.3) * exp(-az / 0.9) * 0.05;
  float young = exp(-R / 4.2) * exp(-az / 0.11) * arm * arm * smoothstep(0.3, 0.75, nB.g) * 2.6 * inArm;
  float hii = exp(-R / 4.5) * exp(-az / 0.07) * arm * smoothstep(0.72, 0.84, nB.b) * 2.4 * inArm;
  // Bar plus a rounder bulge.
  vec3 q = vec3(mat2(0.82, -0.57, 0.57, 0.82) * p.xy, p.z);
  float bulge = exp(-length(vec3(q.x / 1.6, q.y / 0.6, q.z / 0.45))) * 2.0
              + exp(-length(p * vec3(1.0, 1.0, 1.35)) / 0.42) * 2.6;
  emit = (vec3(1.0, 0.93, 0.84) * (old + thick) + vec3(0.55, 0.72, 1.0) * young
        + vec3(1.0, 0.22, 0.3) * hii) * edge + vec3(1.0, 0.84, 0.62) * bulge;

  // Dust: a thin, clumpy layer whose midplane wanders, densest on the inner edge of the arms.
  float dz = abs(p.z - (nA.g - 0.5) * 0.4 - (nB.g - 0.5) * 0.12 - (nC.g - 0.5) * 0.07);
  float armD = pow(0.5 + 0.5 * cos(4.0 * phase + 1.2 + 0.9), 2.0);
  float clump = smoothstep(0.42, 0.78, nB.a) * (0.15 + 1.6 * smoothstep(0.35, 0.7, nA.b))
              * (0.25 + 1.7 * smoothstep(0.3, 0.7, nC.r));
  dust = exp(-R / 4.5) * exp(-dz / (0.05 + 0.1 * nA.a)) * mix(0.8, 0.25 + 1.6 * armD, inArm) * clump * 2.0
       * smoothstep(0.4, 1.6, R) * edge;
}

vec2 sphere(vec3 ro, vec3 rd, float r) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - r * r;
  float h = b * b - c;
  if (h < 0.0) return vec2(1.0, 0.0);
  h = sqrt(h);
  return vec2(max(-b - h, 0.0), -b + h);
}

// Unresolved stars: the band is grainy with millions of them.  A jittered grid on the
// faces of a direction cube, so the grain is locked to the sky and does not swim.
float starGrain(vec3 rd) {
  vec3 a = abs(rd);
  vec2 uv; float face;
  if (a.x > a.y && a.x > a.z) { uv = rd.yz / a.x; face = rd.x > 0.0 ? 0.0 : 1.0; }
  else if (a.y > a.z) { uv = rd.xz / a.y; face = rd.y > 0.0 ? 2.0 : 3.0; }
  else { uv = rd.xy / a.z; face = rd.z > 0.0 ? 4.0 : 5.0; }
  float s = 0.0;
  float n = 150.0;
  for (int i = 0; i < 2; i++) {
    // Keep each star about a pixel wide whatever the field of view.
    float cellPx = uPxPerRad * 2.0 / n;
    float sharp = clamp(cellPx * cellPx * 0.55, 6.0, 4000.0);
    float vis = smoothstep(5.0, 9.0, cellPx);
    // Each layer on its own rotated grid, so no lattice shows through.
    s += starLayer(FBM_ROT * uv * n + face * 37.0 + float(i) * 11.0, 0.38, sharp) * vis;
    uv = FBM_ROT * FBM_ROT * uv;
    n *= 2.7;
  }
  return s;
}

void main() {
  vec3 rd = normalize(uCamRot * vec3(vNdc.x * uTanHalfFov * uAspect, vNdc.y * uTanHalfFov, -1.0));
  vec2 t = sphere(uCam, rd, RMAX + 1.0);
  // The disc is thin: march only the slab that holds it, so no step is wasted on the halo.
  float iz = 1.0 / (abs(rd.z) > 1e-5 ? rd.z : 1e-5);
  float z0 = (-SLAB - uCam.z) * iz, z1 = (SLAB - uCam.z) * iz;
  t.x = max(t.x, min(z0, z1));
  t.y = min(t.y, max(z0, z1));
  if (t.x >= t.y) discard;
  float len = t.y - t.x;
  // From inside, the nearby dust carves the rifts: spend the steps close to the camera.
  float near = t.x <= 0.0 ? 1.0 : 0.0;
  float jitter = hash12(gl_FragCoord.xy);
  vec3 light = vec3(0.0);
  vec3 trans = vec3(1.0);
  for (int i = 0; i < STEPS; i++) {
    float u = (float(i) + jitter) / float(STEPS);
    float s = t.x + len * mix(u, u * u, near);
    float ds = len * mix(1.0, 2.0 * u, near) / float(STEPS);
    vec3 e; float du;
    densities(uCam + rd * s, e, du);
    light += trans * e * ds;
    // Dust dims blue light most, so what shines through turns brown.
    trans *= exp(-du * ds * vec3(3.9, 4.6, 5.5));
    if (trans.g < 0.01) break;
  }
  if (uInside > 0.01) {
    float g = starGrain(rd);
    light *= mix(1.0, 0.72 + 2.2 * g, uInside);
  }
  // Stretch like a long exposure: the faint outer band comes up, the bulge does not burn out.
  light *= uExposure * uStrength;
  float l = max(dot(light, vec3(0.2126, 0.7152, 0.0722)), 1e-7);
  gl_FragColor = vec4(light * pow(l, -0.25) * smoothstep(0.0, 0.004, l), 1.0);
}
`;

const vertexShader = /* glsl */ `
varying vec2 vNdc;
void main() {
  vNdc = position.xy;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Tiling fractal value noise, a different pattern in each channel.  Built once so the
// raymarch pays one texture read where it would otherwise evaluate octaves per step.
function noiseTexture(size = 256) {
  const data = new Uint8Array(size * size * 4);
  const acc = new Float32Array(size * size);
  let seed = 1234567;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let c = 0; c < 4; c++) {
    acc.fill(0);
    let amp = 0.5, norm = 0;
    for (let cells = 4; cells <= 64; cells *= 2) {
      const lattice = new Float32Array(cells * cells);
      for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
      const scale = cells / size;
      for (let y = 0; y < size; y++) {
        const fy = y * scale, y0 = Math.floor(fy), ty = fy - y0;
        const wy = ty * ty * (3 - 2 * ty);
        const r0 = (y0 % cells) * cells, r1 = ((y0 + 1) % cells) * cells;
        for (let x = 0; x < size; x++) {
          const fx = x * scale, x0 = Math.floor(fx), tx = fx - x0;
          const wx = tx * tx * (3 - 2 * tx);
          const c0 = x0 % cells, c1 = (x0 + 1) % cells;
          const top = lattice[r0 + c0] + (lattice[r0 + c1] - lattice[r0 + c0]) * wx;
          const bot = lattice[r1 + c0] + (lattice[r1 + c1] - lattice[r1 + c0]) * wx;
          acc[y * size + x] += amp * (top + (bot - top) * wy);
        }
      }
      norm += amp;
      amp *= 0.55;
    }
    // Stretch to the full range: the shader thresholds assume values spread over 0..1.
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < acc.length; i++) {
      lo = Math.min(lo, acc[i]);
      hi = Math.max(hi, acc[i]);
    }
    for (let i = 0; i < acc.length; i++) data[i * 4 + c] = Math.round(((acc[i] - lo) / (hi - lo)) * 255);
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function createMilkyWay(shared, tier = 'high') {
  const mat = new THREE.ShaderMaterial({
    defines: { STEPS: tier === 'high' ? 64 : 40 },
    uniforms: {
      uCam: { value: new THREE.Vector3() },
      uCamRot: { value: new THREE.Matrix3() },
      uTanHalfFov: { value: 1 },
      uAspect: { value: 1 },
      uExposure: shared.uExposure,
      uStrength: { value: 0.12 },
      uInside: { value: 1 },
      uPxPerRad: shared.uPixelScale,
      tNoise: { value: noiseTexture() },
    },
    vertexShader,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: THREE.AdditiveBlending,
  });
  const g = new THREE.PlaneGeometry(2, 2);
  const mesh = new THREE.Mesh(g, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  mesh.update = (camPos, camera) => {
    mat.uniforms.uCam.value.set(
      (camPos[0] - GALACTIC_CENTER[0]) / 1000,
      (camPos[1] - GALACTIC_CENTER[1]) / 1000,
      (camPos[2] - GALACTIC_CENTER[2]) / 1000,
    );
    mat.uniforms.uCamRot.value.setFromMatrix4(camera.matrixWorld);
    mat.uniforms.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    mat.uniforms.uAspect.value = camera.aspect;
    // Fade out far beyond the galaxy so it becomes a catalogue-like point among others.
    const c = mat.uniforms.uCam.value;
    const d = c.length();
    mesh.visible = d < 3000;
    // Inside the disc the band is a long sightline; from outside, boost the faint face-on light.
    const outside = Math.max(Math.abs(c.z), Math.hypot(c.x, c.y) - 15);
    const k = THREE.MathUtils.smoothstep(outside, 0.5, 8);
    mat.uniforms.uStrength.value = INSIDE_GAIN + (OUTSIDE_GAIN - INSIDE_GAIN) * k;
    mat.uniforms.uInside.value = 1 - THREE.MathUtils.smoothstep(outside, 0.3, 2);
  };
  return mesh;
}

// Scene linear gains, set by eye against wide field photographs.
const INSIDE_GAIN = 0.07;
const OUTSIDE_GAIN = 0.9;
