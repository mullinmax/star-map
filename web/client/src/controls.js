// Free flight camera with a double precision position.
//
// Scroll or pinch zooms; the zoom level (a distance in parsecs) also sets the W A S D
// speed, so the same keys cross a planetary system or a galaxy cluster in
// a few seconds.

import * as THREE from 'three';

const TOUCH_SLOP = 8; // px a finger may wander and still count as a tap
const SPIN_TAU = 0.22; // s, how quickly a flick dies away (it coasts speed * tau in total)

// Widest vertical field of view in degrees for a screen aspect, as wide as current first
// person games go: 120 degrees along the longer side of the screen, and never less than 90
// from top to bottom (so ultrawide screens see more at the sides instead of losing height).
export function widestFov(aspect) {
  const long = Math.tan(Math.PI / 3); // half of 120 degrees
  return (Math.atan(Math.max(long / Math.max(aspect, 1), 1)) * 360) / Math.PI;
}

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
    this.maxFov = 0; // set when a view needs to be wider than widestFov (a large star group)
    this.zoomPending = 0; // scroll steps not yet applied (eased in by update)
    this.onFovChange = null;
    this.lastZoom = 0;
    this.upAxis = null; // world up when standing on a planet (keeps the horizon level)
    // Analog move input from the on screen thumbstick: x strafes, y flies forward,
    // boost multiplies the speed like Shift does.
    this.stick = { x: 0, y: 0, boost: 1 };
    this.spin = null; // {yaw, pitch, orbit} rad/s left over from a flick, decays in update
    this.tap = null; // {x, y, count, touch} when the last pointerup ended a tap, else null
    this.gyro = false; // orientation is driven from outside (device sensors)
    this.onFrame = null; // (dt) => called in update before the camera is written
    this._now = () => performance.now();
    this._vel = { yaw: 0, pitch: 0, t: 0, orbit: false };
    this._lastTap = null;
    this._bind();
  }

  _bind() {
    const d = this.dom;
    addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      this.keys.add(e.code);
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyR', 'KeyF', 'KeyQ', 'KeyE'].includes(e.code)) {
        this.flight = null;
        this.spin = null;
      }
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
    // Pointers currently down, by id: {x, y, touch}.  Mouse and a single finger drag
    // to look (right mouse button orbits a target).  Two fingers are one gesture that
    // locks to either pinch zoom or two finger pan once it is clear which one the
    // user means, so a pinch no longer drifts into turning the view.
    this.pointers = new Map();
    this.gesture = null; // two finger state
    d.addEventListener('pointerdown', (e) => {
      const touch = e.pointerType === 'touch';
      // A finger has to travel a little before it turns the view, so a tap never nudges it.
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, touch, live: !touch });
      d.setPointerCapture(e.pointerId);
      this.spin = null; // any new touch stops a flick
      this.tap = null;
      if (this.pointers.size === 1) {
        this.dragging = true;
        this.moved = 0;
        this.gesture = null;
        this._press = { t: this._time(e), far: 0, multi: false, button: e.button ?? 0 };
        this._vel = { yaw: 0, pitch: 0, t: 0, orbit: false };
      } else if (this.pointers.size === 2) {
        if (this._press) this._press.multi = true;
        this.moved = Infinity; // never treat the end of a pinch as a tap
        this._startGesture();
      }
    });
    d.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (this.pointers.size === 2 && this.gesture) return this._moveGesture();
      // After a two finger gesture, ignore the finger left behind until all lift,
      // otherwise lifting one finger of a pinch spins the view.
      if (this.pointers.size !== 1 || !this.dragging) return;
      this.moved += Math.abs(dx) + Math.abs(dy);
      const far = Math.hypot(p.x - p.x0, p.y - p.y0);
      if (this._press) this._press.far = Math.max(this._press.far, far);
      if (!dx && !dy) return;
      if (!p.live) {
        if (far < TOUCH_SLOP) return;
        p.live = true;
      }
      let yaw, pitch;
      const orbit = !p.touch && !!this.target && !!(e.buttons & 2);
      if (orbit) {
        // Right drag swings the camera around the selection, so it too follows the hand.
        const k = 0.0035 * (this.camera.fov / 60);
        yaw = -dx * k;
        pitch = -dy * k;
      } else {
        // Finger or mouse grabs the sky like a map: what is under it stays under it.
        const k = this._radPerPixel();
        yaw = dx * k;
        pitch = dy * k;
      }
      if (orbit) this.orbit(yaw, pitch);
      else this.look(yaw, pitch);
      this._track(yaw, pitch, orbit, this._time(e));
      this._vel.touch = p.touch;
      this.flight = null;
    });
    const up = (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      this.pointers.delete(e.pointerId);
      if (d.hasPointerCapture?.(e.pointerId)) d.releasePointerCapture(e.pointerId);
      if (this.pointers.size < 2) this.gesture = null;
      const wasDrag = this.dragging && this.pointers.size === 0;
      if (this.pointers.size === 1) this.dragging = false; // wait for the last finger
      if (this.pointers.size === 0) this.dragging = false;
      this.tap = null;
      if (!wasDrag || !this._press || e.type === 'pointercancel') return;
      const press = this._press;
      this._press = null;
      if (press.multi) return;
      const now = this._time(e);
      if (press.far <= (p.touch ? TOUCH_SLOP : 4)) {
        // A tap.  Pointer events carry no click count, so count double taps here.
        // Holding a finger still for a while is not a tap (long press does nothing).
        if (press.button !== 0 || (p.touch && now - press.t > 600)) return;
        const l = this._lastTap;
        const x = e.clientX ?? p.x, y = e.clientY ?? p.y;
        const near = l && now - l.t < 400 && Math.hypot(l.x - x, l.y - y) < (p.touch ? 36 : 8);
        this.tap = { x, y, count: near ? l.count + 1 : 1, touch: p.touch };
        this._lastTap = { ...this.tap, t: now };
      } else {
        this._flick(now);
      }
    };
    d.addEventListener('pointerup', up);
    d.addEventListener('pointercancel', up);
    d.addEventListener('contextmenu', (e) => e.preventDefault());
    d.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        // One wheel notch is one step.  Trackpads and smooth wheels send many small
        // deltas (and pinch arrives as ctrl + wheel), so those scale with the delta.
        if (!e.deltaY) return;
        const unit = e.deltaMode ? 1 : e.ctrlKey ? 1 / 12 : 1 / 100;
        this.zoom(Math.max(-1, Math.min(1, (e.deltaY || 0) * unit)));
      },
      { passive: false },
    );
  }

  // When an input event happened.  The event's own time stamp is used when there is
  // one, so a busy frame that delivers events late does not distort flicks and taps.
  _time(e) {
    return e.timeStamp > 0 ? e.timeStamp : this._now();
  }

  // Running estimate of how fast a drag turns the view, for the flick on release.
  _track(yaw, pitch, orbit, now) {
    const v = this._vel;
    const dt = Math.max((now - v.t) / 1000, 0.004);
    const a = v.t ? 1 - Math.exp(-dt / 0.04) : 1;
    if (v.t) {
      v.yaw += (yaw / dt - v.yaw) * a;
      v.pitch += (pitch / dt - v.pitch) * a;
    }
    v.t = now;
    v.orbit = orbit;
  }

  // Let go while still moving: keep turning for a moment.  Speeds are measured in
  // fields of view, so the flick feels the same at any zoom.
  _flick(now) {
    const v = this._vel;
    if (!v.t || now - v.t > 60) return;
    const f = (this.camera.fov * Math.PI) / 180;
    const s = Math.hypot(v.yaw, v.pitch);
    if (s < f * (v.touch ? 0.35 : 0.6)) return;
    // Capped, and gentler for the mouse, where letting go mid move is often not meant.
    const k = Math.min(1, (f * 1.6) / s) * (v.touch ? 1 : 0.6);
    this.spin = { yaw: v.yaw * k, pitch: v.pitch * k, orbit: v.orbit };
  }

  _radPerPixel() {
    return (this.camera.fov * Math.PI) / 180 / Math.max(this.dom.clientHeight, 1);
  }

  _twoPoints() {
    const [a, b] = [...this.pointers.values()];
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, dist: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1) };
  }

  _startGesture() {
    const t = this._twoPoints();
    this.zoomPending = 0;
    this.flight = null;
    this.spin = null;
    if (!this.fovZoom && !this.target && this.focus) {
      const f = this.focus();
      if (f) this.zoomDist = f;
    }
    this.gesture = { start: t, last: t, mode: null };
  }

  _moveGesture() {
    const g = this.gesture;
    const t = this._twoPoints();
    if (!g.mode) {
      // Decide what the user is doing: pinch if the finger spacing changed by more
      // than the centre moved (with some slack), pan otherwise.
      const spread = Math.abs(t.dist - g.start.dist);
      const travel = Math.hypot(t.cx - g.start.cx, t.cy - g.start.cy);
      if (Math.max(spread, travel) < 12) return;
      g.mode = spread >= travel * 0.6 ? 'pinch' : 'pan';
      g.last = t;
      return;
    }
    if (g.mode === 'pinch') {
      const ratio = g.last.dist / t.dist; // > 1 when fingers close = zoom out
      if (this.fovZoom) this._pinchFov(ratio, t.cx, t.cy);
      else this._applyZoom(Math.log(ratio) / Math.log(1.2));
      this.lastZoom = performance.now();
    } else {
      const k = this._radPerPixel();
      const dx = t.cx - g.last.cx;
      const dy = t.cy - g.last.cy;
      // Two finger pan orbits a selected object, otherwise it turns the view.
      if (this.target && !this.fovZoom) this.orbit(-dx * k, -dy * k);
      else this.look(dx * k, dy * k);
    }
    g.last = t;
  }

  // The widest vertical field of view the telescope zoom goes out to right now.
  fovLimit() {
    return Math.max(this.maxFov, widestFov(this.camera.aspect));
  }

  // Camera space direction through a screen point for a given vertical fov.
  _ray(x, y, fov) {
    const r = this.dom.getBoundingClientRect();
    const th = Math.tan((fov * Math.PI) / 360);
    const nx = ((x - r.left) / r.width) * 2 - 1;
    const ny = 1 - ((y - r.top) / r.height) * 2;
    return new THREE.Vector3(nx * th * (r.width / r.height), ny * th, -1).normalize();
  }

  // Telescope zoom that keeps the sky under the fingers in place.
  _pinchFov(ratio, cx, cy) {
    const old = this.camera.fov;
    const fov = Math.min(Math.max(old * ratio, 0.02), this.fovLimit());
    if (fov === old) return;
    const before = this._ray(cx, cy, old);
    this.camera.fov = fov;
    this.onFovChange?.();
    if (this.gyro) return; // the phone aims the view, so zoom about the centre
    const world = before.applyQuaternion(this.quat);
    // Turn so the direction that was under the fingers is under them again, keeping
    // the horizon level when standing on a planet (a few passes, as that is not exact).
    for (let i = 0; i < 3; i++) this._turnTowards(this._ray(cx, cy, fov).applyQuaternion(this.quat), world);
  }

  _turnTowards(from, to) {
    if (this.upAxis) {
      const u = this.upAxis;
      const az = (v) => {
        const h = v.clone().addScaledVector(u, -v.dot(u));
        return h;
      };
      const hf = az(from), ht = az(to);
      if (hf.lengthSq() > 1e-12 && ht.lengthSq() > 1e-12) {
        const yaw = Math.atan2(hf.clone().cross(ht).dot(u), hf.dot(ht));
        this.quat.premultiply(new THREE.Quaternion().setFromAxisAngle(u, yaw));
      }
      const el = (v) => Math.asin(Math.max(-1, Math.min(1, v.dot(u))));
      this.look(0, el(to) - el(from));
    } else {
      this.quat.premultiply(new THREE.Quaternion().setFromUnitVectors(from, to));
    }
  }

  // Yaw and pitch.  When standing on a planet (upAxis set) yaw turns around the
  // local zenith and pitch stops short of straight up or down, so the horizon stays
  // level however the user drags.
  look(yaw, pitch) {
    const q = new THREE.Quaternion();
    if (this.upAxis) {
      const u = this.upAxis;
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quat);
      const el = Math.asin(Math.max(-1, Math.min(1, fwd.dot(u))));
      const lim = (89 * Math.PI) / 180;
      const p = Math.max(-lim - el, Math.min(lim - el, pitch));
      this.quat.premultiply(q.setFromAxisAngle(u, yaw));
      this.quat.multiply(q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), p));
      this._levelHorizon();
      this.quat.normalize();
      return;
    }
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    this.quat.multiply(q);
    q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), pitch);
    this.quat.multiply(q);
    this.quat.normalize();
  }

  // Remove roll relative to upAxis.
  _levelHorizon() {
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quat);
    if (Math.abs(fwd.dot(this.upAxis)) > 0.9999) return;
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), fwd, this.upAxis);
    this.quat.setFromRotationMatrix(m);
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
    this.spin = null;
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
      const fov = Math.min(Math.max(this.camera.fov * Math.pow(1.15, steps), 0.02), this.fovLimit());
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

  // Where the current flight will end, or null when not flying.
  flightEnd() {
    const f = this.flight;
    if (!f) return null;
    if (f.view) return f.end;
    const k = f.d0 > 0 ? f.stopDist / f.d0 : 0;
    return [f.p[0] + (f.start[0] - f.p[0]) * k, f.p[1] + (f.start[1] - f.p[1]) * k, f.p[2] + (f.start[2] - f.p[2]) * k];
  }

  // Animated flight to stop at `stopDist` from p.
  flyTo(p, stopDist, radius = 0) {
    this.zoomPending = 0;
    this.spin = null;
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
    this.spin = null;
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

  // Flick inertia.  The speed decays exponentially and the turn is the exact integral
  // over dt, so it travels the same total angle at any frame rate.
  _coast(dt) {
    const s = this.spin;
    if (!s) return;
    if (this.flight || this.dragging) {
      this.spin = null;
      return;
    }
    const decay = Math.exp(-dt / SPIN_TAU);
    const k = SPIN_TAU * (1 - decay);
    if (s.orbit && this.target) this.orbit(s.yaw * k, s.pitch * k);
    else this.look(s.yaw * k, s.pitch * k);
    s.yaw *= decay;
    s.pitch *= decay;
    if (Math.hypot(s.yaw, s.pitch) < (this.camera.fov * Math.PI) / 180 * 0.01) this.spin = null;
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
      let boost = k.has('ShiftLeft') || k.has('ShiftRight') ? 8 : 1;
      if (mv.lengthSq()) mv.normalize();
      // The thumbstick is analog: a small push creeps, a full push matches the keys.
      const st = this.stick;
      if (st.x || st.y) {
        mv.x += st.x;
        mv.z -= st.y;
        boost = Math.max(boost, st.boost || 1);
        if (mv.lengthSq() > 1) mv.normalize();
      }
      if (mv.lengthSq()) {
        const speed = Math.max(this.zoomDist ?? this.nearest, 1e-12) * this.speedFactor * boost;
        mv.applyQuaternion(this.quat).multiplyScalar(speed * dt);
        this.position = [this.position[0] + mv.x, this.position[1] + mv.y, this.position[2] + mv.z];
        this.target = null;
        this.spin = null;
      }
    }
    this._coast(dt);
    this.onFrame?.(dt);
    this.camera.quaternion.copy(this.quat);
    this.camera.position.set(0, 0, 0);
    this.camera.updateMatrixWorld();
  }
}
