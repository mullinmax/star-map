// Free flight camera with a double precision position.
//
// Scroll zooms; the zoom level (a distance in parsecs) also sets the W A S D
// speed, so the same keys cross a planetary system or a galaxy cluster in
// a few seconds.

import * as THREE from 'three';

export class FlightControls {
  constructor(camera, dom) {
    this.camera = camera;
    this.dom = dom;
    this.position = [0, 0, 0]; // parsecs, double precision
    this.quat = new THREE.Quaternion();
    this.keys = new Set();
    this.speedFactor = 0.5; // fraction of the zoom distance per second
    this.nearest = 1;
    this.zoomDist = null; // set on the first frame from the nearest object
    this.target = null; // {pos:[x,y,z], radius}
    this.flight = null;
    this.dragging = false;
    this.lastPointer = null;
    this.onUserMove = null;
    // () => distance in pc to what is in the middle of the view, or null.  Asked at the
    // start of each scroll gesture so a zoom moves the camera by a matching amount.
    this.focus = null;
    this.fovZoom = false;
    this.maxFov = 60;
    this.zoomPending = 0; // scroll steps not yet applied (eased in by update)
    this.onFovChange = null;
    this.lastZoom = 0;
    this._bind();
  }

  _bind() {
    const d = this.dom;
    addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      this.keys.add(e.code);
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyR', 'KeyF', 'KeyQ', 'KeyE'].includes(e.code)) this.flight = null;
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
    d.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.moved = 0;
      this.lastPointer = [e.clientX, e.clientY];
      d.setPointerCapture(e.pointerId);
    });
    d.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastPointer[0];
      const dy = e.clientY - this.lastPointer[1];
      this.moved += Math.abs(dx) + Math.abs(dy);
      this.lastPointer = [e.clientX, e.clientY];
      const k = 0.0035 * (this.camera.fov / 60);
      if (this.target && e.buttons & 2) this.orbit(-dx * k, -dy * k);
      else this.look(-dx * k, -dy * k);
      this.flight = null;
    });
    d.addEventListener('pointerup', (e) => {
      this.dragging = false;
      d.releasePointerCapture(e.pointerId);
    });
    d.addEventListener('contextmenu', (e) => e.preventDefault());
    d.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoom(Math.sign(e.deltaY));
      },
      { passive: false },
    );
    // Two finger pinch = zoom.
    let pinch = null;
    d.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 2) return (pinch = null);
      const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      if (pinch) this.zoom((pinch - dist) / 40);
      pinch = dist;
    });
  }

  look(yaw, pitch) {
    const q = new THREE.Quaternion();
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    this.quat.multiply(q);
    q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), pitch);
    this.quat.multiply(q);
    this.quat.normalize();
  }

  orbit(yaw, pitch) {
    const t = this.target.pos;
    const rel = new THREE.Vector3(this.position[0] - t[0], this.position[1] - t[1], this.position[2] - t[2]);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.quat);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.quat);
    const q = new THREE.Quaternion().setFromAxisAngle(up, yaw).multiply(new THREE.Quaternion().setFromAxisAngle(right, pitch));
    rel.applyQuaternion(q);
    this.quat.premultiply(q);
    this.position = [t[0] + rel.x, t[1] + rel.y, t[2] + rel.z];
  }

  // Positive = zoom out.  With a target, distance scales geometrically towards it;
  // otherwise the camera dollies towards a focus point `zoomDist` ahead.
  // Scroll input: queue the zoom and let update() ease into it over a few frames.
  zoom(steps) {
    this.flight = null;
    const now = performance.now();
    if (!this.fovZoom && !this.target && this.focus && (now - this.lastZoom > 600 || this.zoomDist == null)) {
      const f = this.focus();
      if (f) this.zoomDist = f;
    }
    this.lastZoom = now;
    this.zoomPending += steps;
  }

  _applyZoom(steps) {
    if (this.fovZoom) {
      // Standing on Earth: zoom like a telescope by narrowing the field of view.
      const fov = Math.min(Math.max(this.camera.fov * Math.pow(1.15, steps), 0.02), Math.max(this.maxFov, 60));
      if (fov !== this.camera.fov) {
        this.camera.fov = fov;
        this.onFovChange?.();
      }
      return;
    }
    const k = Math.pow(1.2, steps);
    if (this.target) {
      const t = this.target.pos;
      const rel = [this.position[0] - t[0], this.position[1] - t[1], this.position[2] - t[2]];
      const dist = Math.hypot(...rel);
      const minDist = Math.max(this.target.radius * 1.5, 1e-12);
      const nd = Math.max(minDist, dist * k);
      const f = nd / Math.max(dist, 1e-30);
      this.position = [t[0] + rel[0] * f, t[1] + rel[1] * f, t[2] + rel[2] * f];
      this.zoomDist = nd;
    } else {
      const z = this.zoomDist ?? Math.max(this.nearest, 1e-9);
      const nz = Math.min(Math.max(z * k, 1e-12), 1e11);
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quat);
      const step = z - nz;
      this.position = [this.position[0] + fwd.x * step, this.position[1] + fwd.y * step, this.position[2] + fwd.z * step];
      this.zoomDist = nz;
    }
  }

  lookAt(p) {
    const dir = new THREE.Vector3(p[0] - this.position[0], p[1] - this.position[1], p[2] - this.position[2]);
    if (dir.lengthSq() === 0) return;
    // Matrix4.lookAt(eye, target, up) orients -z from eye towards target.
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), dir, new THREE.Vector3(0, 0, 1));
    this.quat.setFromRotationMatrix(m);
  }

  // Animated flight to stop at `stopDist` from p.
  flyTo(p, stopDist, radius = 0) {
    this.zoomPending = 0;
    this.target = { pos: p, radius };
    const start = [...this.position];
    const dir = [p[0] - start[0], p[1] - start[1], p[2] - start[2]];
    const d0 = Math.hypot(...dir);
    const startQuat = this.quat.clone();
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), new THREE.Vector3(...dir), new THREE.Vector3(0, 0, 1));
    const endQuat = new THREE.Quaternion().setFromRotationMatrix(m);
    const dur = 1.5 + Math.min(3, Math.abs(Math.log10(Math.max(d0, 1e-12) / Math.max(stopDist, 1e-12))) * 0.35);
    this.flight = { start, p, d0, stopDist, startQuat, endQuat, t: 0, dur };
  }

  // Animated flight to an exact position, orientation and field of view.
  flyToView({ pos, quat, fov = null, target = null, onDone = null }) {
    const start = [...this.position];
    this.zoomPending = 0;
    const d0 = Math.hypot(pos[0] - start[0], pos[1] - start[1], pos[2] - start[2]);
    const dur = 1.5 + Math.min(2.5, Math.abs(Math.log10(Math.max(d0, 1e-12) / 1e-6)) * 0.12);
    this.target = target;
    this.flight = {
      view: true, start, end: [...pos], d0, startQuat: this.quat.clone(), endQuat: quat.clone(),
      fov0: this.camera.fov, fov1: fov, t: 0, dur, onDone,
    };
  }

  _updateViewFlight(f, dt) {
    f.t = Math.min(1, f.t + dt / f.dur);
    const s = f.t * f.t * (3 - 2 * f.t);
    const turn = Math.min(1, f.t * 1.6);
    this.quat.slerpQuaternions(f.startQuat, f.endQuat, turn * turn * (3 - 2 * turn));
    // Remaining distance shrinks logarithmically, so a jump across the galaxy still lands gently.
    const ld = Math.log(Math.max(f.d0, 1e-15)) * (1 - s) + Math.log(Math.max(f.d0 * 1e-7, 1e-15)) * s;
    const rem = f.t >= 1 ? 0 : Math.exp(ld);
    const k = f.d0 > 0 ? rem / f.d0 : 0;
    this.position = f.end.map((e, i) => e + (f.start[i] - e) * k);
    this.zoomDist = Math.max(rem, 1e-9);
    if (f.fov1 != null && f.fov1 !== f.fov0) {
      this.camera.fov = f.fov0 + (f.fov1 - f.fov0) * s;
      this.onFovChange?.();
    }
    if (f.t >= 1) {
      this.flight = null;
      if (this.target) this.zoomDist = Math.hypot(...this.target.pos.map((t, i) => t - this.position[i]));
      f.onDone?.();
    }
  }

  update(dt) {
    if (this.zoomPending && !this.flight) {
      // Ease: cover most of the remaining zoom in about a quarter second.
      let take = this.zoomPending * (1 - Math.exp(-dt * 12));
      if (Math.abs(this.zoomPending - take) < 0.002) take = this.zoomPending;
      this._applyZoom(take);
      this.zoomPending -= take;
    }
    const f = this.flight;
    if (f?.view) {
      this._updateViewFlight(f, dt);
    } else if (f) {
      f.t = Math.min(1, f.t + dt / f.dur);
      const turn = Math.min(1, f.t * 3);
      this.quat.slerpQuaternions(f.startQuat, f.endQuat, turn * turn * (3 - 2 * turn));
      // Interpolate the remaining distance logarithmically so huge jumps feel smooth.
      const s = f.t * f.t * (3 - 2 * f.t);
      const ld = Math.log(Math.max(f.d0, 1e-15)) * (1 - s) + Math.log(Math.max(f.stopDist, 1e-15)) * s;
      const dist = Math.exp(ld);
      const dir = [f.start[0] - f.p[0], f.start[1] - f.p[1], f.start[2] - f.p[2]];
      const len = Math.hypot(...dir) || 1;
      this.position = [f.p[0] + (dir[0] / len) * dist, f.p[1] + (dir[1] / len) * dist, f.p[2] + (dir[2] / len) * dist];
      this.zoomDist = dist;
      if (f.t >= 1) this.flight = null;
    } else {
      const k = this.keys;
      const mv = new THREE.Vector3(
        (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0),
        (k.has('KeyR') || k.has('Space') ? 1 : 0) - (k.has('KeyF') || k.has('KeyC') ? 1 : 0),
        (k.has('KeyS') ? 1 : 0) - (k.has('KeyW') ? 1 : 0),
      );
      const roll = (k.has('KeyQ') ? 1 : 0) - (k.has('KeyE') ? 1 : 0);
      if (roll) {
        this.quat.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), roll * dt * 1.2));
      }
      if (mv.lengthSq()) {
        const boost = k.has('ShiftLeft') || k.has('ShiftRight') ? 8 : 1;
        const speed = Math.max(this.zoomDist ?? this.nearest, 1e-12) * this.speedFactor * boost;
        mv.normalize().applyQuaternion(this.quat).multiplyScalar(speed * dt);
        this.position = [this.position[0] + mv.x, this.position[1] + mv.y, this.position[2] + mv.z];
        this.target = null;
      }
    }
    this.camera.quaternion.copy(this.quat);
    this.camera.position.set(0, 0, 0);
    this.camera.updateMatrixWorld();
  }
}
