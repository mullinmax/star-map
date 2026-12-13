// Close-up view of one star and its planets, built from exact (double
// precision) coordinates fetched from the object API.  Bodies are drawn at
// true scale but never smaller than a few pixels, so they stay findable.

import * as THREE from 'three';
import { blackbodyRGB } from './shaders.js';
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
    scene.add(this.group);
    this.object = null;
    this.bodies = [];
    this.light = new THREE.PointLight(0xffffff, 2, 0, 0);
    this.group.add(this.light);
    this.ambient = new THREE.AmbientLight(0xffffff, 0.04);
    this.group.add(this.ambient);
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
      new THREE.MeshBasicMaterial({ color: new THREE.Color(...rgb) }),
    );
    star.userData = { radius: this.starRadius, minPx: 3 };
    this.group.add(star);
    this.bodies.push({ mesh: star, planet: null });
    // Glow at the exact position; the catalogue sprite (float32, possibly offset) is hidden.
    const glowShared = { ...this.shared, uNearFade: { value: 0 }, uHide: { value: new THREE.Vector4(0, 0, 0, 999) } };
    this.glow = buildStarMesh(
      { positions: new Float64Array([obj.x, obj.y, obj.z]), absmag: new Float32Array([obj.absmag]), teff: new Uint16Array([obj.teff || 5772]) },
      glowShared,
    );
    this.glow.material.uniforms.uFade.value = 1;
    this.scene.add(this.glow);
    this.light.color.setRGB(...rgb);

    for (const p of obj.planets || []) {
      if (!p.a_au) continue;
      const radius = (p.radius_earth || Math.max(0.5, Math.pow(p.mass_earth || 1, 0.28))) * PC_PER_REARTH;
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(1, 32, 16),
        new THREE.MeshStandardMaterial({ color: planetColor(p), roughness: 0.9, metalness: 0 }),
      );
      mesh.userData = { radius, minPx: 2.5, name: p.name };
      this.group.add(mesh);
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
      b.mesh.scale.setScalar(Math.max(b.mesh.userData.radius, minR));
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
