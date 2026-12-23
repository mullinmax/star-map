// Close-up view of one star and its planets, built from exact (double
// precision) coordinates fetched from the object API.  Bodies are drawn at
// true scale but never smaller than a few pixels, so they stay findable.

import * as THREE from 'three';
import { blackbodyRGB, COMMON } from './shaders.js';
import { OVERLAY_LAYER } from './post.js';
import { buildStarMesh } from './stars.js';

const PC_PER_AU = 4.84813681109536e-6;
const PC_PER_RSUN = 2.25461e-8;
const PC_PER_REARTH = 2.06706e-10;
const J2000_MS = Date.UTC(2000, 0, 1, 12);
const DEG = Math.PI / 180;

export function estimateRadiusRsun(absmag, teff) {
  const lum = Math.pow(10, -0.4 * (absmag - 4.83));
  return Math.sqrt(lum) * Math.pow(5772 / Math.max(teff || 5772, 1500), 2);
}

function planetColor(p) {
  if (p.color) return new THREE.Color(p.color);
  const r = p.radius_earth ?? 1;
  const t = p.eq_temp ?? 300;
  if (r > 6) return new THREE.Color(t > 1000 ? '#e0a070' : '#d8c8a0');
  if (r > 2.5) return new THREE.Color(t > 600 ? '#b0d8e8' : '#7fa8e8');
  return new THREE.Color(t > 900 ? '#d0704a' : t > 350 ? '#c8a080' : '#90a0b0');
}

// Saturn's north pole in galactic coordinates (IAU: RA 40.589, Dec 83.537).
const SATURN_POLE = new THREE.Vector3(-0.54942, 0.75189, 0.36441);

// Bodies share the scene's logarithmic depth, so they hide each other correctly.
const bodyVertex = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vNormal;   // world
varying vec3 vObj;      // object space, for surface detail
varying vec3 vView;     // world, surface to camera
void main() {
  vObj = position;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vec4 world = modelMatrix * vec4(position, 1.0);
  vView = normalize(cameraPosition - world.xyz);
  gl_Position = projectionMatrix * viewMatrix * world;
  #include <logdepthbuf_vertex>
}
`;

// A star's disc: limb darkened (the edge shows cooler, higher layers), mottled by
// granulation, and far brighter than white so the bloom turns it into glare.
const starFragment = /* glsl */ `
#include <logdepthbuf_pars_fragment>
${COMMON}
uniform vec3 uColor;
varying vec3 vNormal;
varying vec3 vObj;
varying vec3 vView;
void main() {
  #include <logdepthbuf_fragment>
  float mu = clamp(dot(normalize(vNormal), normalize(vView)), 0.0, 1.0);
  vec3 limb = 1.0 - vec3(0.5, 0.65, 0.8) * (1.0 - mu) - vec3(0.12, 0.16, 0.2) * (1.0 - mu) * (1.0 - mu);
  vec3 a = abs(vObj);
  vec2 uv = a.x > a.y && a.x > a.z ? vObj.yz : a.y > a.z ? vObj.xz : vObj.xy;
  float gran = 0.9 + 0.2 * fbm(uv * 26.0 + a.zx * 3.0);
  gl_FragColor = vec4(uColor * limb * gran * 9.0, 1.0);
}
`;

// A planet lit by its star: soft terminator, darker limb, cloud bands on the giants
// and a thin rim of scattered light where there is an atmosphere.
const planetFragment = /* glsl */ `
#include <logdepthbuf_pars_fragment>
${COMMON}
uniform vec3 uColor;
uniform vec3 uLight;    // star colour times brightness
uniform vec3 uSunDir;   // world, planet to star
uniform vec3 uPole;     // world spin axis
uniform float uBands;
uniform float uAir;
uniform float uSeed;
varying vec3 vNormal;
varying vec3 vObj;
varying vec3 vView;
void main() {
  #include <logdepthbuf_fragment>
  vec3 n = normalize(vNormal);
  float ndl = dot(n, uSunDir);
  float mu = clamp(dot(n, normalize(vView)), 0.0, 1.0);
  float lat = dot(n, uPole);
  float lon = atan(dot(n, normalize(cross(uPole, vec3(0.3, 0.5, 0.8)))), dot(n, normalize(cross(uPole, cross(uPole, vec3(0.3, 0.5, 0.8))))));
  float turb = fbm(vec2(lon * 2.0, lat * 9.0) + uSeed);
  float band = sin(lat * (9.0 + 8.0 * fract(uSeed * 0.37)) + turb * 2.5 + uSeed);
  float mottle = fbm(vec2(lon * 3.0, lat * 4.0) * 2.0 + uSeed * 3.0);
  vec3 albedo = uColor * mix(0.6 + 0.8 * mottle, 0.8 + 0.3 * band + 0.25 * (turb - 0.5), uBands);
  // Cloud decks on rocky worlds that hold an atmosphere.
  float cloud = smoothstep(0.5, 0.72, fbm(vec2(lon * 2.5, lat * 5.0) * 1.7 + uSeed * 5.0)) * uAir * (1.0 - uBands);
  albedo = mix(albedo, vec3(0.85), cloud * 0.7);
  float day = smoothstep(-0.06, 0.12, ndl) * max(ndl, 0.0);
  vec3 col = albedo * uLight * day * (0.55 + 0.45 * pow(mu, 0.4));
  col += uAir * vec3(0.35, 0.55, 1.0) * uLight * pow(1.0 - mu, 3.0) * smoothstep(-0.25, 0.3, ndl) * 0.5;
  col += albedo * 0.003;
  gl_FragColor = vec4(col, 1.0);
}
`;

const ringVertex = /* glsl */ `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec3 vObj;
varying vec3 vWorld;
void main() {
  vObj = position;
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
  #include <logdepthbuf_vertex>
}
`;

// Saturn's rings: radial bands with the Cassini division, dark in the planet's shadow.
const ringFragment = /* glsl */ `
#include <logdepthbuf_pars_fragment>
${COMMON}
uniform vec3 uLight;
uniform vec3 uSunDir;
uniform vec3 uCenter;   // world, planet centre
uniform float uRadius;  // world, planet radius
varying vec3 vObj;
varying vec3 vWorld;
void main() {
  #include <logdepthbuf_fragment>
  float r = length(vObj.xy);   // in planet radii
  if (r < 1.24 || r > 2.27) discard;
  float fine = vnoise(vec2(r * 90.0, 0.5)) * 0.5 + vnoise(vec2(r * 23.0, 3.5)) * 0.5;
  float dens = r < 1.53 ? 0.25 : r < 1.95 ? 1.0 : r < 2.02 ? 0.05 : 0.7;   // C, B, Cassini, A
  dens *= 0.6 + 0.6 * fine;
  // Shadow of the globe: is the planet between this point and the star?
  vec3 rel = vWorld - uCenter;
  float along = dot(rel, uSunDir);
  float miss = length(rel - uSunDir * along);
  float lit = along > 0.0 ? 1.0 : smoothstep(0.96, 1.02, miss / uRadius);
  vec3 col = vec3(0.86, 0.78, 0.62) * uLight * dens * lit * 0.55;
  gl_FragColor = vec4(col, clamp(dens, 0.0, 1.0) * 0.85);
}
`;

// Solve Kepler's equation and return the position in the reference frame (AU).
export function keplerPosition(p, tMs) {
  const days = (tMs - J2000_MS) / 86400000;
  const n = 360 / (p.period_days || 365.25);
  const M = ((p.mean_anom_deg || 0) + n * days) * DEG;
  const e = Math.min(p.ecc || 0, 0.97);
  let E = M;
  for (let k = 0; k < 8; k++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
  const a = p.a_au;
  const xp = a * (Math.cos(E) - e);
  const yp = a * Math.sqrt(1 - e * e) * Math.sin(E);
  return orbitToRef(p, xp, yp);
}

function orbitToRef(p, xp, yp) {
  const w = (p.peri_deg || 0) * DEG, O = (p.node_deg || 0) * DEG, i = (p.incl_deg || 0) * DEG;
  const cw = Math.cos(w), sw = Math.sin(w), cO = Math.cos(O), sO = Math.sin(O), ci = Math.cos(i), si = Math.sin(i);
  const x = (cO * cw - sO * sw * ci) * xp + (-cO * sw - sO * cw * ci) * yp;
  const y = (sO * cw + cO * sw * ci) * xp + (-sO * sw + cO * cw * ci) * yp;
  const z = sw * si * xp + cw * si * yp;
  // Reference frame -> galactic.
  const Z = new THREE.Vector3(p.ref_pole_x, p.ref_pole_y, p.ref_pole_z).normalize();
  const X = new THREE.Vector3(p.ref_x_x, p.ref_x_y, p.ref_x_z);
  X.addScaledVector(Z, -X.dot(Z)).normalize();
  const Y = new THREE.Vector3().crossVectors(Z, X);
  return new THREE.Vector3().addScaledVector(X, x).addScaledVector(Y, y).addScaledVector(Z, z);
}

export class SystemView {
  constructor(scene, shared) {
    this.scene = scene;
    this.shared = shared;
    this.group = new THREE.Group();
    this.group.visible = false;
    // Stars and galaxies ignore depth, so bodies are drawn after them to cover what is behind.
    this.group.renderOrder = 5;
    scene.add(this.group);
    this.object = null;
    this.bodies = [];
  }

  get active() {
    return !!this.object;
  }

  show(obj) {
    if (this.object && this.object.node === obj.node && this.object.i === obj.i) return;
    this.clear();
    this.object = obj;
    const rgb = blackbodyRGB(obj.teff || 5772);
    const rsun = obj.radius || estimateRadiusRsun(obj.absmag, obj.teff);
    this.starRadius = rsun * PC_PER_RSUN;
    const star = new THREE.Mesh(
      new THREE.SphereGeometry(1, 48, 24),
      new THREE.ShaderMaterial({ uniforms: { uColor: { value: new THREE.Color(...rgb) } }, vertexShader: bodyVertex, fragmentShader: starFragment, transparent: true, blending: THREE.NoBlending }),
    );
    star.userData = { radius: this.starRadius, minPx: 3 };
    this.group.add(star);
    this.bodies.push({ mesh: star, planet: null });
    // Glow at the exact position; the catalogue sprite (float32, possibly offset) is hidden.
    const glowShared = { ...this.shared, uNearFade: { value: 0 }, uHide: { value: new THREE.Vector4(0, 0, 0, 999) } };
    this.glow = buildStarMesh(
      { positions: new Float64Array([obj.x, obj.y, obj.z]), absmag: new Float32Array([obj.absmag]), teff: new Uint16Array([obj.teff || 5772]) },
      glowShared,
      { uShown: { value: 1e9 } }, // never cut by the loaded depth
    );
    this.glow.material.uniforms.uFade.value = 1;
    this.scene.add(this.glow);

    for (const p of obj.planets || []) {
      if (!p.a_au) continue;
      const radius = (p.radius_earth || Math.max(0.5, Math.pow(p.mass_earth || 1, 0.28))) * PC_PER_REARTH;
      const re = p.radius_earth ?? 1;
      const pole = p.name === 'Saturn' ? SATURN_POLE : new THREE.Vector3(p.ref_pole_x ?? 0, p.ref_pole_y ?? 0, p.ref_pole_z ?? 1).normalize();
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(1, 48, 24),
        new THREE.ShaderMaterial({
          uniforms: {
            uColor: { value: planetColor(p) },
            uLight: { value: new THREE.Color(...rgb).multiplyScalar(1.15) },
            uSunDir: { value: new THREE.Vector3(1, 0, 0) },
            uPole: { value: pole },
            uBands: { value: re > 2.5 ? 1 : 0 },
            // Small hot rocks keep no air; everything else gets a thin blue limb.
            uAir: { value: re < 0.45 || (re < 2.5 && (p.eq_temp ?? 300) > 900) ? 0 : 1 },
            uSeed: { value: (p.a_au * 7.13 + re * 3.7) % 17 },
          },
          vertexShader: bodyVertex,
          fragmentShader: planetFragment,
          transparent: true,
          blending: THREE.NoBlending,
        }),
      );
      mesh.userData = { radius, minPx: 2.5, name: p.name };
      this.group.add(mesh);
      if (p.name === 'Saturn') {
        // Ring plane in units of the planet's radius, as a child so it follows and scales with it.
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(1.2, 2.3, 96, 1),
          new THREE.ShaderMaterial({
            uniforms: {
              uLight: mesh.material.uniforms.uLight,
              uSunDir: mesh.material.uniforms.uSunDir,
              uCenter: { value: new THREE.Vector3() },
              uRadius: { value: 1 },
            },
            vertexShader: ringVertex,
            fragmentShader: ringFragment,
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        );
        ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), SATURN_POLE);
        mesh.add(ring);
        mesh.userData.ring = ring;
      }
      // Orbit path, in parsecs relative to the star.
      const pts = [];
      for (let k = 0; k <= 256; k++) {
        const E = (k / 256) * 2 * Math.PI;
        const e = Math.min(p.ecc || 0, 0.97);
        const v = orbitToRef(p, p.a_au * (Math.cos(E) - e), p.a_au * Math.sqrt(1 - e * e) * Math.sin(E));
        pts.push(v.multiplyScalar(PC_PER_AU));
      }
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: 0x5577aa, transparent: true, opacity: 0.45 }),
      );
      // Orbit paths are a diagram, not light: drawn after tone mapping.
      line.layers.set(OVERLAY_LAYER);
      this.group.add(line);
      this.bodies.push({ mesh, planet: p, line });
    }
    this.group.visible = true;
  }

  clear() {
    for (const b of this.bodies) {
      this.group.remove(b.mesh);
      b.mesh.geometry.dispose();
      b.mesh.material.dispose();
      if (b.mesh.userData.ring) {
        b.mesh.userData.ring.geometry.dispose();
        b.mesh.userData.ring.material.dispose();
      }
      if (b.line) {
        this.group.remove(b.line);
        b.line.geometry.dispose();
        b.line.material.dispose();
      }
    }
    this.bodies = [];
    this.object = null;
    this.group.visible = false;
    if (this.glow) {
      this.scene.remove(this.glow);
      this.glow.geometry.dispose();
      this.glow.material.dispose();
      this.glow = null;
    }
    this.shared.uHide.value.set(0, 0, 0, 999);
  }

  // Camera relative placement each frame.
  update(cam, simTimeMs, pixelScale, showOrbits = true) {
    if (!this.object) return;
    for (const b of this.bodies) if (b.line) b.line.visible = showOrbits;
    const o = this.object;
    this.group.position.set(o.x - cam[0], o.y - cam[1], o.z - cam[2]);
    this.shared.uHide.value.set(o.x - cam[0], o.y - cam[1], o.z - cam[2], o.absmag);
    for (const b of this.bodies) {
      if (b.planet) b.mesh.position.copy(keplerPosition(b.planet, simTimeMs).multiplyScalar(PC_PER_AU));
      const world = new THREE.Vector3().copy(b.mesh.position).add(this.group.position);
      const d = world.length();
      const minR = (b.mesh.userData.minPx * d) / pixelScale;
      const scale = Math.max(b.mesh.userData.radius, minR);
      b.mesh.scale.setScalar(scale);
      if (b.planet) {
        const u = b.mesh.material.uniforms;
        u.uSunDir.value.copy(b.mesh.position).normalize().negate();
        const ring = b.mesh.userData.ring;
        if (ring) {
          ring.material.uniforms.uCenter.value.copy(world);
          ring.material.uniforms.uRadius.value = scale;
        }
      }
    }
  }

  // Planet positions (camera relative) for labels.
  labels(cam, simTimeMs) {
    if (!this.object) return [];
    const o = this.object;
    return this.bodies
      .filter((b) => b.planet)
      .map((b) => {
        const v = keplerPosition(b.planet, simTimeMs).multiplyScalar(PC_PER_AU);
        return { name: b.planet.name, pos: [o.x - cam[0] + v.x, o.y - cam[1] + v.y, o.z - cam[2] + v.z] };
      });
  }
}
