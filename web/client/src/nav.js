// On canvas navigation: thumbstick, sky compass, "point at the sky" gyro mode,
// field of view readout and the gesture coach.  Everything lives in #nav-layer and
// talks to FlightControls only through its public fields.

import './nav.css';
import * as THREE from 'three';
import { skyQuat, absoluteAlpha, angleDiff, azAlt, quatFromAzAlt } from './gyro.js';

const COACH_KEY = 'starmap.coach';

const icon = (inner) =>
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICONS = {
  gyro: '<rect x="4.6" y="8.6" width="8" height="13" rx="1.7" transform="rotate(-24 8.6 15.1)"/><path d="M17.6 2.6l1.1 2.9 2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9-2.9-1.1 2.9-1.1z"/><path d="M16.2 17.8a8.5 8.5 0 0 0 3.4-4.4"/>',
  alt: '<path d="M4 19h16M4 19 15.5 7.5"/><path d="M11.5 19a7.5 7.5 0 0 0-2.2-5.3"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  touch: '<path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V11m0-1.5a1.5 1.5 0 0 1 3 0V11m0-.5a1.5 1.5 0 0 1 3 0v4a6 6 0 0 1-6 6h-.6a5 5 0 0 1-4-2L5 15.2a1.6 1.6 0 0 1 2.5-2L9 14.5"/>',
  mouse: '<rect x="7" y="3" width="10" height="18" rx="5"/><path d="M12 7v3"/>',
  fov: '<path d="M4 12 20 5v14z"/><path d="M11 9a6 6 0 0 1 0 6"/>',
};

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

// Field of view as a short angle: degrees, then arc minutes, then arc seconds.
export function formatFov(deg) {
  if (deg >= 10) return `${deg.toFixed(0)}°`;
  if (deg >= 1) return `${deg.toFixed(1)}°`;
  if (deg * 60 >= 1) return `${(deg * 60).toFixed(deg * 60 >= 10 ? 0 : 1)}′`;
  return `${(deg * 3600).toFixed(0)}″`;
}

export function setupNav({ controls, camera, ui, getFrame }) {
  let layer = document.getElementById('nav-layer');
  if (!layer) {
    layer = el('div');
    layer.id = 'nav-layer';
    document.body.appendChild(layer);
  }
  const coarse = matchMedia('(pointer: coarse)');
  let touchSeen = coarse.matches;
  const setTouch = () => layer.classList.toggle('touch', touchSeen);
  setTouch();
  // Hybrid laptops: the touch widgets appear the first time a finger is used.
  addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch' || touchSeen) return;
      touchSeen = true;
      setTouch();
    },
    true,
  );

  // ------------------------------------------------------------- thumbstick
  const stick = el(
    'div',
    'nav-stick',
    `<svg class="nav-stick-marks" viewBox="0 0 120 120" aria-hidden="true"><path d="M54 16l6-6 6 6M54 104l6 6 6-6M16 54l-6 6 6 6M104 54l6 6-6 6"/></svg><div class="nav-stick-knob"></div>`,
  );
  stick.setAttribute('role', 'application');
  stick.setAttribute('aria-label', 'Move: push to fly');
  stick.title = 'Move';
  layer.appendChild(stick);
  const knob = stick.querySelector('.nav-stick-knob');
  const STICK_R = 38; // px of knob travel
  const DEAD = 0.12;
  let stickId = null;
  let fullSince = 0; // s the stick has been held at the rim
  function setStick(e) {
    const r = stick.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / STICK_R;
    let dy = (e.clientY - (r.top + r.height / 2)) / STICK_R;
    const m = Math.hypot(dx, dy);
    if (m > 1) {
      dx /= m;
      dy /= m;
    }
    knob.style.transform = `translate(${dx * STICK_R}px, ${dy * STICK_R}px)`;
    // Dead zone in the middle, then a soft curve so small pushes give fine control.
    const mag = Math.min(m, 1);
    const out = mag <= DEAD ? 0 : Math.pow((mag - DEAD) / (1 - DEAD), 1.6);
    const k = mag > 0 ? out / mag : 0;
    controls.stick.x = dx * k;
    controls.stick.y = -dy * k;
    if (out > 0) controls.flight = null;
  }
  function releaseStick() {
    stickId = null;
    fullSince = 0;
    controls.stick.x = controls.stick.y = 0;
    controls.stick.boost = 1;
    knob.style.transform = '';
    stick.classList.remove('held', 'boost');
  }
  stick.addEventListener('pointerdown', (e) => {
    if (stickId != null) return;
    e.preventDefault();
    stickId = e.pointerId;
    stick.setPointerCapture(e.pointerId);
    stick.classList.add('held');
    setStick(e);
  });
  stick.addEventListener('pointermove', (e) => {
    if (e.pointerId === stickId) setStick(e);
  });
  const stickUp = (e) => {
    if (e.pointerId === stickId) releaseStick();
  };
  stick.addEventListener('pointerup', stickUp);
  stick.addEventListener('pointercancel', stickUp);
  stick.addEventListener('lostpointercapture', stickUp);
  stick.addEventListener('contextmenu', (e) => e.preventDefault());
  addEventListener('blur', releaseStick);

  // ------------------------------------------------------------- sky bar
  const sky = el('div', 'nav-sky');
  const compass = el(
    'button',
    'nav-compass',
    `<canvas></canvas><span class="nav-alt">${icon(ICONS.alt)}<b></b></span>`,
  );
  compass.type = 'button';
  compass.title = 'Face north';
  const gyroBtn = el('button', 'nav-gyro', icon(ICONS.gyro));
  gyroBtn.type = 'button';
  gyroBtn.title = 'Point at the sky';
  gyroBtn.setAttribute('aria-label', 'Point the phone at the sky');
  gyroBtn.setAttribute('aria-pressed', 'false');
  sky.append(compass, gyroBtn);
  layer.appendChild(sky);
  const tape = compass.querySelector('canvas');
  const altText = compass.querySelector('b');
  const NAMES = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const css = getComputedStyle(document.documentElement);
  const token = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  const COL = { text: token('--text', '#e6ecf7'), dim: token('--text-dim', '#8e9bb3'), accent: token('--accent', '#7aa7ff'), warm: token('--warm', '#ffd08a') };
  let drawn = { az: NaN, alt: NaN, w: 0 };
  function drawCompass(az, alt) {
    const w = tape.clientWidth, h = tape.clientHeight;
    if (!w) return;
    if (Math.abs(angleDiff(az, drawn.az)) < 0.05 && Math.abs(alt - drawn.alt) < 0.05 && w === drawn.w) return;
    drawn = { az, alt, w };
    const dpr = Math.min(devicePixelRatio || 1, 2);
    // Check both: a new canvas is 300x150, which is exactly this tape's width at 125%
    // display scaling, and a width only test then left the height at 150 (squashed tape).
    if (tape.width !== Math.round(w * dpr) || tape.height !== Math.round(h * dpr)) {
      tape.width = Math.round(w * dpr);
      tape.height = Math.round(h * dpr);
    }
    const g = tape.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const span = 120; // degrees across the tape
    const ppd = w / span;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineCap = 'round';
    for (let d = Math.ceil((az - span / 2) / 5) * 5; d <= az + span / 2; d += 5) {
      const x = w / 2 + (d - az) * ppd;
      const m = ((d % 360) + 360) % 360;
      g.globalAlpha = 1 - Math.pow(Math.abs(d - az) / (span / 2), 3);
      if (m % 45 === 0) {
        const cardinal = m % 90 === 0;
        g.font = `${cardinal ? 700 : 500} ${cardinal ? 13 : 10}px system-ui, sans-serif`;
        g.fillStyle = m === 0 ? COL.warm : cardinal ? COL.text : COL.dim;
        g.fillText(NAMES[m / 45], x, h / 2 + 1);
      } else {
        const len = m % 15 === 0 ? 7 : 3;
        g.strokeStyle = COL.dim;
        g.lineWidth = 1.25;
        g.beginPath();
        g.moveTo(x, h / 2 + 1 - len / 2);
        g.lineTo(x, h / 2 + 1 + len / 2);
        g.stroke();
      }
    }
    g.globalAlpha = 1;
    // Lubber line: where the middle of the view points.
    g.fillStyle = COL.accent;
    g.beginPath();
    g.moveTo(w / 2 - 4.5, 0);
    g.lineTo(w / 2 + 4.5, 0);
    g.lineTo(w / 2, 6);
    g.fill();
    altText.textContent = `${alt < -0.5 ? '−' : ''}${Math.abs(alt).toFixed(0)}°`;
    compass.setAttribute('aria-label', `Looking ${NAMES[Math.round(az / 45) % 8]} (${Math.round(az) % 360} degrees), ${alt.toFixed(0)} degrees up. Face north`);
  }

  // Observer frame, recomputed only when the observer is placed again.
  let frameFor = null, frame = null;
  function skyFrame() {
    if (!controls.upAxis) return (frameFor = frame = null);
    if (frameFor !== controls.upAxis) {
      frameFor = controls.upAxis;
      frame = getFrame?.() || null;
    }
    return frame;
  }

  // Short eased turn to a compass direction (tap on the compass).
  let turn = null;
  compass.addEventListener('click', () => {
    const f = skyFrame();
    if (!f) return;
    controls.spin = null;
    if (gyro.on) {
      gyro.yawOffset = 0; // trust the compass again
      return;
    }
    const from = azAlt(controls.quat, f);
    turn = { from, to: { az: 0, alt: from.alt >= 5 && from.alt <= 60 ? from.alt : 25 }, t: 0 };
  });
  function stepTurn(dt, f) {
    if (!turn) return;
    if (controls.dragging || controls.flight || controls.spin || controls.gesture) return (turn = null);
    turn.t = Math.min(1, turn.t + dt / 0.7);
    const s = turn.t * turn.t * (3 - 2 * turn.t);
    const az = turn.from.az + angleDiff(turn.to.az, turn.from.az) * s;
    const alt = turn.from.alt + (turn.to.alt - turn.from.alt) * s;
    quatFromAzAlt(az, alt, f, controls.quat);
    if (turn.t >= 1) turn = null;
  }

  // ------------------------------------------------------------- gyro mode
  // The phone becomes a window on the real sky.  Dragging sideways slides the sky
  // along the horizon, which doubles as a correction for a compass that is off.
  const gyro = { on: false, sample: null, absAt: -1e9, relOffset: null, yawOffset: 0, last: new THREE.Quaternion(), timer: 0, align: false };
  const hasOrientation = typeof DeviceOrientationEvent !== 'undefined';
  if (!hasOrientation) gyroBtn.hidden = true;
  function onOrient(e) {
    if (e.alpha == null || e.beta == null || e.gamma == null) return;
    const now = performance.now();
    let alpha = e.alpha;
    let absolute = false;
    const abs = absoluteAlpha(e);
    if (Number.isFinite(e.webkitCompassHeading)) {
      // iOS: alpha is smooth but starts at an arbitrary heading, the compass is true
      // but noisy.  Learn the offset between them while the phone is held flat
      // enough for both to describe the same thing, and follow it slowly after.
      const off = angleDiff(abs, e.alpha);
      const flat = Math.abs(e.beta) < 60 && Math.abs(e.gamma) < 60;
      if (gyro.relOffset == null) gyro.relOffset = off;
      else if (flat) gyro.relOffset += angleDiff(off, gyro.relOffset) * 0.02;
      alpha = e.alpha + gyro.relOffset;
      absolute = true;
    } else if (abs != null) {
      absolute = true;
      gyro.absAt = now;
    } else if (now - gyro.absAt < 1500) {
      return; // Android sends both kinds, keep to the absolute one
    }
    if (!gyro.sample && !absolute) gyro.align = true;
    gyro.sample = { alpha, beta: e.beta, gamma: e.gamma, absolute };
    gyroBtn.classList.toggle('uncal', !absolute);
  }
  function stopGyro() {
    if (!gyro.on) return;
    gyro.on = false;
    controls.gyro = false;
    clearTimeout(gyro.timer);
    removeEventListener('deviceorientation', onOrient);
    removeEventListener('deviceorientationabsolute', onOrient);
    gyroBtn.classList.remove('on', 'uncal');
    gyroBtn.setAttribute('aria-pressed', 'false');
    if (controls.upAxis) controls.look(0, 0); // level the horizon again
  }
  function startGyro() {
    gyro.on = true;
    gyro.sample = null;
    gyro.relOffset = null;
    gyro.yawOffset = 0;
    gyro.align = false;
    gyro.absAt = -1e9;
    gyro.last.copy(controls.quat);
    controls.gyro = true;
    controls.spin = null;
    turn = null;
    addEventListener('deviceorientation', onOrient);
    addEventListener('deviceorientationabsolute', onOrient);
    gyroBtn.classList.add('on');
    gyroBtn.setAttribute('aria-pressed', 'true');
    // No readings means no sensor (a desktop, or motion access switched off).
    gyro.timer = setTimeout(() => {
      if (gyro.sample) return;
      stopGyro();
      gyroBtn.classList.add('fail');
      setTimeout(() => (gyroBtn.hidden = true), 900);
    }, 2500);
  }
  gyroBtn.addEventListener('click', async () => {
    if (gyro.on) return stopGyro();
    if (!controls.upAxis) return;
    // iOS only hands out motion data after a prompt, and only from a tap.
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      const ok = await DeviceOrientationEvent.requestPermission().catch(() => 'denied');
      if (ok !== 'granted') {
        gyroBtn.classList.add('fail');
        setTimeout(() => gyroBtn.classList.remove('fail'), 900);
        return;
      }
    }
    startGyro();
  });
  const screenAngle = () => screen.orientation?.angle ?? window.orientation ?? 0;
  const qTarget = new THREE.Quaternion();
  function stepGyro(dt, f) {
    const s = gyro.sample;
    if (!s) return;
    // Whatever the drag (or a flick) turned since last frame becomes heading offset.
    if (!controls.quat.equals(gyro.last)) {
      const a = azAlt(controls.quat, f), b = azAlt(gyro.last, f);
      if (Math.abs(a.alt) < 88 && Math.abs(b.alt) < 88) gyro.yawOffset += angleDiff(a.az, b.az);
    }
    if (gyro.align) {
      // Without a compass keep facing the way the view already faced.
      gyro.align = false;
      const want = azAlt(gyro.last, f).az;
      const got = azAlt(skyQuat(f, s.alpha, s.beta, s.gamma, screenAngle(), 0, qTarget), f).az;
      gyro.yawOffset = angleDiff(want, got);
    }
    skyQuat(f, s.alpha, s.beta, s.gamma, screenAngle(), gyro.yawOffset, qTarget);
    gyro.last.slerp(qTarget, 1 - Math.exp(-dt / 0.07)); // takes the sensor jitter out
    controls.quat.copy(gyro.last);
  }

  // ------------------------------------------------------------- zoom readout
  const fov = el(
    'div',
    'nav-fov',
    `<svg class="nav-reticle" viewBox="0 0 96 96" aria-hidden="true"><path d="M30 6H14a8 8 0 0 0-8 8v16M66 6h16a8 8 0 0 1 8 8v16M30 90H14a8 8 0 0 1-8-8V66M66 90h16a8 8 0 0 0 8-8V66"/></svg><div class="nav-fov-chip">${icon(ICONS.fov)}<b></b><i></i></div>`,
  );
  layer.appendChild(fov);
  const fovText = fov.querySelector('b');
  const fovMag = fov.querySelector('i');
  let fovShown = 0;
  let lastFov = camera.fov;
  function stepFov(now) {
    const zooming = controls.lastZoom > 0 && now - controls.lastZoom < 220 && !controls.flight;
    const changed = Math.abs(camera.fov - lastFov) > 1e-6;
    lastFov = camera.fov;
    if (zooming || (changed && controls.fovZoom && !controls.flight)) {
      fovShown = now;
      fov.classList.add('show');
      fov.classList.toggle('tele', !!controls.fovZoom);
      if (controls.fovZoom) {
        fovText.textContent = formatFov(camera.fov);
        const mag = 60 / camera.fov;
        fovMag.textContent = mag >= 1.05 ? `×${mag >= 100 ? mag.toFixed(0) : mag.toPrecision(2)}` : '';
      }
    } else if (fovShown && now - fovShown > 900) {
      fovShown = 0;
      fov.classList.remove('show');
    }
  }

  // ------------------------------------------------------------- coach
  const coach = buildCoach({
    layer,
    isTouch: () => touchSeen,
    context: () => ({ sky: controls.fovZoom, horizon: !!controls.upAxis, target: !!controls.target, gyro: !gyroBtn.hidden }),
  });
  ui.onHelp = () => coach.toggle();
  addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === '?') coach.toggle();
    else if (e.key === 'Escape') coach.close();
  });
  let seen = false;
  try {
    seen = !!localStorage.getItem(COACH_KEY);
    localStorage.setItem(COACH_KEY, '1');
  } catch {
    // Private mode without storage: show it, it is one tap to dismiss.
  }
  if (!seen) coach.open();

  // ------------------------------------------------------------- per frame
  controls.onFrame = (dt) => {
    const now = performance.now();
    const f = skyFrame();
    const inSky = !!f;
    if (gyro.on && !inSky) stopGyro();
    if (inSky) {
      if (gyro.on) stepGyro(dt, f);
      else stepTurn(dt, f);
      const v = azAlt(controls.quat, f);
      drawCompass(v.az, v.alt);
    } else {
      turn = null;
    }
    layer.classList.toggle('sky', inSky);
    // Standing still (sky view, From Earth) there is nowhere to fly.
    const canFly = !controls.fovZoom;
    if (!canFly && stickId != null) releaseStick();
    layer.classList.toggle('fly', canFly);
    if (stickId != null) {
      const m = Math.hypot(controls.stick.x, controls.stick.y);
      fullSince = m > 0.9 ? fullSince + dt : 0;
      // Held at the rim, the stick winds up to the same boost Shift gives the keys.
      const boost = fullSince > 0.8 ? Math.min(8, Math.exp((fullSince - 0.8) * 0.9)) : 1;
      controls.stick.boost = boost;
      stick.classList.toggle('boost', boost > 1.5);
    }
    stepFov(now);
  };

  return { coach, gyro, stopGyro, startGyro };
}

// ------------------------------------------------------------------ coach
// Small looping diagrams instead of a page of text.  Each is drawn on a 120x80
// grid; the motion is CSS (nav.css), so reduced motion settings switch it off.

const STAR = '<path class="c-star" d="M60 28l2.6 9.4L72 40l-9.4 2.6L60 52l-2.6-9.4L48 40l9.4-2.6z"/>';
const finger = (x, y, cls) => `<g transform="translate(${x} ${y})"><g class="c-finger ${cls}"><circle class="c-ring" r="13"/><circle class="c-pad" r="8"/></g></g>`;
const key = (x, y, label, cls = '', w = 22) =>
  `<g class="c-key ${cls}" transform="translate(${x} ${y})"><rect x="${-w / 2}" y="-11" width="${w}" height="22" rx="5"/><text y="4.5">${label}</text></g>`;
// Mouse with one part lit: l(eft), r(ight) or w(heel).
const mouse = (x, y, lit, cls) =>
  `<g transform="translate(${x} ${y})"><g class="c-mouse ${cls}">` +
  `<path class="c-lit${lit === 'l' ? ' on' : ''}" d="M-13-3v-4a13 13 0 0 1 13-13v17z"/>` +
  `<path class="c-lit${lit === 'r' ? ' on' : ''}" d="M13-3v-4a13 13 0 0 0-13-13v17z"/>` +
  `<rect x="-13" y="-20" width="26" height="40" rx="13"/><path d="M-13-3h26M0-20v17"/>` +
  `<rect class="c-wheel${lit === 'w' ? ' on' : ''}" x="-2.5" y="-15" width="5" height="9" rx="2.5"/></g></g>`;
const ORBIT = '<ellipse class="c-dash" cx="60" cy="40" rx="34" ry="12"/>';

const DIAGRAMS = {
  touch: {
    look: ['Look', `<path class="c-hint" d="M30 58h60M36 52l-6 6 6 6M84 52l6 6-6 6"/>${finger(60, 36, 'a-drag')}`],
    zoom: ['Zoom', `<path class="c-hint" d="M38 62l-8 6M30 61v7h7M82 18l8-6M90 19v-7h-7"/>${finger(50, 48, 'a-pinch-a')}${finger(70, 32, 'a-pinch-b')}`],
    move: ['Move', `<circle class="c-base" cx="60" cy="42" r="26"/><path class="c-hint" d="M55 10l5-5 5 5"/><g class="a-stick"><circle class="c-knob" cx="60" cy="42" r="11"/></g>`],
    select: ['Select', `${STAR}<circle class="c-sel a-sel" cx="60" cy="40" r="17"/>${finger(60, 40, 'a-tap')}`],
    fly: ['Fly to', `<g class="a-grow">${STAR}</g>${finger(60, 40, 'a-tap2')}<text class="c-count" x="88" y="26">×2</text>`],
    orbit: ['Orbit', `${ORBIT}${STAR}${finger(52, 60, 'a-drag')}${finger(70, 60, 'a-drag')}`],
    gyro: ['Real sky', `<path class="c-star" d="M26 14l1.3 4.7L32 20l-4.7 1.3L26 26l-1.3-4.7L20 20l4.7-1.3zM94 10l1 3.5 3.5 1-3.5 1-1 3.5-1-3.5-3.5-1 3.5-1z"/><g class="a-tilt"><rect class="c-phone" x="47" y="24" width="26" height="46" rx="5"/><path class="c-hint" d="M56 64h8"/></g>`],
    north: ['North', `<rect class="c-base" x="22" y="22" width="76" height="24" rx="12"/><text class="c-n" x="60" y="39">N</text><path class="c-hint" d="M36 30v8M46 32v4M74 32v4M84 30v8"/>${finger(60, 52, 'a-tap')}`],
  },
  mouse: {
    look: ['Look', `<path class="c-hint" d="M26 68h68M32 62l-6 6 6 6M88 62l6 6-6 6"/>${mouse(60, 34, 'l', 'a-drag')}`],
    zoom: ['Zoom', `<path class="c-hint" d="M88 30l5-5 5 5M88 50l5 5 5-5"/>${mouse(60, 40, 'w', 'a-wheel')}`],
    move: ['Move', key(60, 26, 'W', 'k1') + key(36, 52, 'A', 'k2') + key(60, 52, 'S', 'k3') + key(84, 52, 'D', 'k4')],
    updown: ['Up / down', `${key(46, 40, 'R', 'k1')}${key(74, 40, 'F', 'k3')}<path class="c-hint" d="M41 20l5-5 5 5M69 60l5 5 5-5"/>`],
    roll: ['Roll', `${key(46, 40, 'Q', 'k1')}${key(74, 40, 'E', 'k3')}<path class="c-hint" d="M38 66a26 26 0 0 0 44 0M38 60v6h6M82 60v6h-6"/>`],
    boost: ['Boost', `${key(50, 40, '⇧ Shift', 'k1', 64)}<path class="c-hint" d="M100 32l8 8-8 8M91 32l8 8-8 8"/>`],
    select: ['Select', `<g transform="translate(-22 0)">${STAR}<circle class="c-sel a-sel" cx="60" cy="40" r="17"/></g>${mouse(86, 42, 'l', 'a-click')}`],
    fly: ['Fly to', `<g transform="translate(-22 0)"><g class="a-grow">${STAR}</g></g>${mouse(86, 42, 'l', 'a-click2')}<text class="c-count" x="108" y="18">×2</text>`],
    orbit: ['Orbit', `<g transform="translate(-18 -12)">${ORBIT}${STAR}</g>${mouse(84, 52, 'r', 'a-drag')}`],
    home: ['Home', key(60, 40, 'H', 'k1')],
    north: ['North', `<rect class="c-base" x="14" y="20" width="64" height="22" rx="11"/><text class="c-n" x="46" y="36">N</text><path class="c-hint" d="M26 27v8M34 29v4M58 29v4M66 27v8"/>${mouse(96, 46, 'l', 'a-click')}`],
  },
};
const SETS = {
  touch: { fly: ['look', 'zoom', 'move', 'select', 'fly', 'orbit'], sky: ['look', 'zoom', 'select', 'fly', 'gyro', 'north'] },
  mouse: { fly: ['look', 'zoom', 'move', 'select', 'fly', 'orbit', 'updown', 'roll', 'boost', 'home'], sky: ['look', 'zoom', 'select', 'fly', 'north', 'home'] },
};

function buildCoach({ layer, isTouch, context }) {
  const root = el('div', 'nav-coach');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Controls');
  root.innerHTML =
    `<div class="coach-body"><div class="coach-bar"><div class="coach-modes" role="tablist">` +
    `<button type="button" data-mode="touch" role="tab" title="Touch" aria-label="Touch controls">${icon(ICONS.touch)}</button>` +
    `<button type="button" data-mode="mouse" role="tab" title="Mouse and keys" aria-label="Mouse and keyboard controls">${icon(ICONS.mouse)}</button>` +
    `</div><button type="button" class="coach-close" title="Close" aria-label="Close">${icon(ICONS.close)}</button></div><div class="coach-grid"></div></div>`;
  layer.appendChild(root);
  const grid = root.querySelector('.coach-grid');
  let mode = 'mouse';
  function render() {
    const ctx = context();
    let ids = SETS[mode][ctx.sky ? 'sky' : 'fly'];
    if (!ctx.gyro || !ctx.horizon) ids = ids.filter((id) => id !== 'gyro');
    // The compass is only there when standing on the ground.
    if (!ctx.horizon) ids = ids.filter((id) => id !== 'north');
    root.dataset.n = ids.length;
    grid.innerHTML = ids
      .map((id) => {
        const [label, art] = DIAGRAMS[mode][id];
        // With something selected, orbit is the gesture worth pointing at.
        const hot = id === 'orbit' && ctx.target ? ' hot' : '';
        return `<figure class="coach-card${hot}"><svg viewBox="0 0 120 80" aria-hidden="true">${art}</svg><figcaption>${label}</figcaption></figure>`;
      })
      .join('');
    for (const b of root.querySelectorAll('[data-mode]')) b.setAttribute('aria-selected', String(b.dataset.mode === mode));
  }
  const api = {
    get isOpen() {
      return root.classList.contains('open');
    },
    open() {
      mode = isTouch() ? 'touch' : 'mouse';
      render();
      root.classList.add('open');
      layer.classList.add('coach-open');
    },
    close() {
      root.classList.remove('open');
      layer.classList.remove('coach-open');
    },
    toggle() {
      if (api.isOpen) api.close();
      else api.open();
    },
  };
  root.addEventListener('click', (e) => {
    const m = e.target.closest('[data-mode]');
    if (m) {
      mode = m.dataset.mode;
      return render();
    }
    api.close();
  });
  return api;
}
