// "Sky from here": stand on Earth at the user's GPS location and look at the
// night sky, with the ground hiding everything below the horizon.

import * as THREE from 'three';
import { keplerPosition } from './system.js';
import { COMMON } from './shaders.js';

const PC_PER_AU = 4.84813681109536e-6;
const J2000_MS = Date.UTC(2000, 0, 1, 12);
const DEG = Math.PI / 180;

// ICRS -> galactic rotation (rows), same as the collector's astro.ICRS_TO_GAL.
const M = [
  [-0.0548755604162154, -0.873437090234885, -0.4838350155487132],
  [0.4941094278755837, -0.4448296299600112, 0.7469822444972189],
  [-0.8676661490190047, -0.1980763734312015, 0.4559837761750669],
];

export function icrsToGal(v) {
  return new THREE.Vector3(
    M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
    M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
    M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
  );
}

function radecUnit(raDeg, decDeg) {
  const ra = raDeg * DEG, dec = decDeg * DEG;
  return [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
}

// Greenwich mean sidereal time in degrees.
export function gmstDeg(ms) {
  const d = (ms - J2000_MS) / 86400000;
  return (((280.46061837 + 360.98564736629 * d) % 360) + 360) % 360;
}

// Observer frame in galactic coordinates: zenith and north (both unit vectors).
export function observerFrame(latDeg, lonDeg, ms) {
  const lst = gmstDeg(ms) + lonDeg;
  const zenith = icrsToGal(radecUnit(lst, latDeg)).normalize();
  const pole = icrsToGal([0, 0, 1]);
  const north = pole.clone().addScaledVector(zenith, -pole.dot(zenith)).normalize();
  return { zenith, north };
}

export function earthPosition(sun, ms) {
  const earth = (sun.planets || []).find((p) => p.name === 'Earth');
  if (!earth) return [sun.x, sun.y, sun.z];
  const v = keplerPosition(earth, ms).multiplyScalar(PC_PER_AU);
  return [sun.x + v.x, sun.y + v.y, sun.z + v.z];
}

const fragmentShader = /* glsl */ `
${COMMON}
uniform vec3 uZenith;
uniform vec3 uNorth;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uAspect;
varying vec2 vNdc;
void main() {
  vec3 rd = normalize(uCamRot * vec3(vNdc.x * uTanHalfFov * uAspect, vNdc.y * uTanHalfFov, -1.0));
  float alt = dot(rd, uZenith);
  // A dark site: distant hills as a silhouette (seamless around the compass), no lights.
  // Azimuth is measured from local north, so the hills stay put on the compass while
  // the sky turns overhead with the date and time.
  vec2 az = normalize(vec2(dot(rd, uNorth), dot(rd, cross(uNorth, uZenith))) + 1e-6);
  float ridge = 0.004 + 0.02 * vnoise(az * 2.6 + 5.0) + 0.008 * vnoise(az * 9.0 + 1.7);
  if (alt >= ridge) {
    // Airglow: a faint green grey band hugging the horizon, with a touch of the
    // extinction that dims (but never hides) stars seen through that much air.
    float glow = exp(-(alt - ridge) * 16.0);
    gl_FragColor = vec4(vec3(0.5, 0.75, 0.55) * glow * 0.045, glow * 0.25);
    return;
  }
  float shade = 0.009 + 0.008 * exp((alt - ridge) * 10.0);
  gl_FragColor = vec4(vec3(0.8, 0.9, 1.0) * shade, 1.0);
}
`;

const vertexShader = /* glsl */ `
varying vec2 vNdc;
void main() { vNdc = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export function createGround() {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uZenith: { value: new THREE.Vector3(0, 0, 1) },
      uNorth: { value: new THREE.Vector3(1, 0, 0) },
      uCamRot: { value: new THREE.Matrix3() },
      uTanHalfFov: { value: 1 },
      uAspect: { value: 1 },
    },
    vertexShader,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    // Premultiplied, so the airglow can add light with almost no veil over the stars.
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 100;
  mesh.visible = false;
  mesh.update = (camera) => {
    mat.uniforms.uCamRot.value.setFromMatrix4(camera.matrixWorld);
    mat.uniforms.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    mat.uniforms.uAspect.value = camera.aspect;
  };
  return mesh;
}
