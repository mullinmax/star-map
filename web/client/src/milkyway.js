// The diffuse light of our own galaxy: a raymarched density model drawn as a
// full screen background.  From inside it produces the Milky Way band, from
// outside a face on or edge on spiral.  Catalogue stars are drawn on top.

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
varying vec2 vNdc;

float armMod(vec3 p, float R) {
  float th = atan(p.y, p.x);
  float phase = th - log(max(R, 0.3)) / tan(0.22);
  return 0.35 + 0.65 * pow(0.5 + 0.5 * cos(4.0 * phase + 1.2), 3.0);
}

void densities(vec3 p, out float emit, out float dust, out float bulge) {
  float R = length(p.xy);
  float az = abs(p.z);
  float arm = armMod(p, R);
  float disc = exp(-R / 2.6) * exp(-az / 0.3) * arm;
  float thick = exp(-R / 2.2) * exp(-az / 0.9) * 0.12;
  // Bar plus bulge.
  vec3 q = vec3(mat2(0.82, -0.57, 0.57, 0.82) * p.xy, p.z);
  bulge = exp(-length(vec3(q.x / 1.6, q.y / 0.6, q.z / 0.45))) * 2.2;
  emit = disc + thick;
  dust = exp(-R / 3.3) * exp(-az / 0.09) * (0.3 + 0.7 * arm) * step(1.0, R);
}

vec2 sphere(vec3 ro, vec3 rd, float r) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - r * r;
  float h = b * b - c;
  if (h < 0.0) return vec2(1.0, 0.0);
  h = sqrt(h);
  return vec2(max(-b - h, 0.0), -b + h);
}

void main() {
  vec3 rd = normalize(uCamRot * vec3(vNdc.x * uTanHalfFov * uAspect, vNdc.y * uTanHalfFov, -1.0));
  vec2 t = sphere(uCam, rd, 22.0);
  if (t.x >= t.y) discard;
  const int STEPS = 72;
  float dt = (t.y - t.x) / float(STEPS);
  float jitter = hash12(gl_FragCoord.xy);
  vec3 light = vec3(0.0);
  float trans = 1.0;
  for (int i = 0; i < STEPS; i++) {
    float s = t.x + (float(i) + jitter) * dt;
    vec3 p = uCam + rd * s;
    float e, du, bu;
    densities(p, e, du, bu);
    vec3 col = vec3(0.75, 0.82, 1.0) * e + vec3(1.0, 0.8, 0.55) * bu;
    light += trans * col * dt;
    trans *= exp(-du * dt * 6.0);
    if (trans < 0.02) break;
  }
  vec3 c = light * uExposure * uStrength;
  c = 1.0 - exp(-c);
  gl_FragColor = vec4(c, 1.0);
}
`;

const vertexShader = /* glsl */ `
varying vec2 vNdc;
void main() {
  vNdc = position.xy;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export function createMilkyWay(shared) {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uCam: { value: new THREE.Vector3() },
      uCamRot: { value: new THREE.Matrix3() },
      uTanHalfFov: { value: 1 },
      uAspect: { value: 1 },
      uExposure: shared.uExposure,
      uStrength: { value: 0.12 },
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
    mat.uniforms.uStrength.value = 0.12 + 2.5 * THREE.MathUtils.smoothstep(outside, 0.5, 8);
  };
  return mesh;
}
