// FlightControls driven with synthetic pointer events and a fake DOM element.
// Run with: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

globalThis.addEventListener = () => {};
const { FlightControls, widestFov } = await import('../src/controls.js');

function mk({ type = 'touch' } = {}) {
  const h = {};
  const dom = {
    clientHeight: 800,
    addEventListener: (n, f) => (h[n] = f),
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
  };
  const cam = new THREE.PerspectiveCamera(60, 0.5, 0.1, 10);
  const c = new FlightControls(cam, dom);
  const t = { c, cam, now: 1000 };
  c._now = () => t.now;
  // Each event advances the clock by `step` ms unless told otherwise.
  t.ev = (n, id, x, y, extra = {}) => {
    t.now += extra.step ?? 8;
    h[n]({ type: n, pointerId: id, clientX: x, clientY: y, pointerType: type, buttons: 1, button: 0, ...extra });
  };
  t.wheel = (e) => h.wheel({ preventDefault() {}, deltaMode: 0, ...e });
  t.tapAt = (x, y, gap = 120) => {
    t.now += gap;
    t.ev('pointerdown', 1, x, y);
    t.ev('pointerup', 1, x + 1, y + 1, { step: 60 });
    return c.tap;
  };
  return t;
}
const deg = (r) => (r * 180) / Math.PI;
const up = new THREE.Vector3(0, 0, 1);
const fwd = (c) => new THREE.Vector3(0, 0, -1).applyQuaternion(c.quat);
const roll = (c) => new THREE.Vector3(1, 0, 0).applyQuaternion(c.quat).dot(up);
function sky(opts) {
  const t = mk(opts);
  t.c.fovZoom = true;
  t.c.upAxis = up.clone();
  t.c.lookAt([1, 0, 0.4]);
  return t;
}
// Drag horizontally at a steady speed (px per 8 ms event) and let go.
function flick(t, pxPerEvent, n = 12) {
  t.ev('pointerdown', 1, 100, 400);
  for (let i = 1; i <= n; i++) t.ev('pointermove', 1, 100 + i * pxPerEvent, 400);
  t.ev('pointerup', 1, 100 + n * pxPerEvent, 400);
}
function coast(c, fps, seconds = 3) {
  const q0 = c.quat.clone();
  for (let i = 0; i < seconds * fps; i++) c.update(1 / fps);
  return deg(q0.angleTo(c.quat));
}

// ------------------------------------------------ two finger gestures (kept behaviour)
test('pinch in sky view zooms the field of view and does not turn or roll', () => {
  const { c, cam, ev } = sky();
  const q0 = c.quat.clone();
  ev('pointerdown', 1, 180, 400);
  ev('pointerdown', 2, 220, 400);
  for (let i = 1; i <= 40; i++) {
    ev('pointermove', 1, 180 - i * 2 + (i % 3), 400 + (i % 2));
    ev('pointermove', 2, 220 + i * 2, 400 - (i % 2));
  }
  ev('pointerup', 1, 0, 0);
  ev('pointermove', 2, 350, 500); // the finger left behind must not spin the view
  ev('pointerup', 2, 0, 0);
  assert.ok(cam.fov < 20, `fov ${cam.fov}`);
  assert.ok(deg(q0.angleTo(c.quat)) < 1, 'view stayed put');
  assert.ok(Math.abs(roll(c)) < 1e-9, 'level');
  assert.equal(c.tap, null, 'a pinch is never a tap');
  assert.equal(c.spin, null, 'a pinch never flicks');
});

test('off centre pinch keeps the sky under the fingers', () => {
  const { c, cam, ev } = sky();
  const w0 = c._ray(100, 200, cam.fov).applyQuaternion(c.quat);
  ev('pointerdown', 1, 80, 200);
  ev('pointerdown', 2, 120, 200);
  for (let i = 1; i <= 30; i++) {
    ev('pointermove', 1, 80 - i * 2, 200);
    ev('pointermove', 2, 120 + i * 2, 200);
  }
  const w1 = c._ray(100, 200, cam.fov).applyQuaternion(c.quat);
  assert.ok(cam.fov < 30);
  assert.ok(deg(w0.angleTo(w1)) < 0.05, `anchor drift ${deg(w0.angleTo(w1))}`);
  assert.ok(Math.abs(roll(c)) < 1e-9);
});

test('two finger pan turns the view without zooming', () => {
  const { c, cam, ev } = sky();
  const q0 = c.quat.clone();
  ev('pointerdown', 1, 180, 400);
  ev('pointerdown', 2, 220, 400);
  for (let i = 1; i <= 40; i++) {
    ev('pointermove', 1, 180 + i * 3, 400);
    ev('pointermove', 2, 220 + i * 3, 400 + (i % 2));
  }
  assert.equal(cam.fov, 60);
  assert.ok(deg(q0.angleTo(c.quat)) > 5);
  assert.ok(Math.abs(roll(c)) < 1e-9);
});

test('free flight pinch moves the camera and does not rotate', () => {
  const { c, ev } = mk();
  c.zoomDist = 10;
  const q0 = c.quat.clone();
  ev('pointerdown', 1, 150, 400);
  ev('pointerdown', 2, 250, 400);
  for (let i = 1; i <= 25; i++) {
    ev('pointermove', 1, 150 + i, 400 + 1);
    ev('pointermove', 2, 250 - i, 400);
  }
  assert.ok(c.zoomDist > 10, 'fingers closing zooms out');
  assert.ok(Math.hypot(...c.position) > 1);
  assert.ok(deg(q0.angleTo(c.quat)) < 1e-6);
});

// ------------------------------------------------ one finger
test('one finger drag grabs the sky: a full screen height is one field of view', () => {
  const { c, ev } = sky();
  const e0 = deg(Math.asin(fwd(c).z));
  ev('pointerdown', 1, 200, 200);
  for (let i = 1; i <= 40; i++) ev('pointermove', 1, 200, 200 + i * 10, { step: 30 });
  const e1 = deg(Math.asin(fwd(c).z));
  // 400 px of 800 = half of 60 degrees, less the slop the finger travels first.
  assert.ok(Math.abs(e1 - e0 - 30) < 1, `${e0} -> ${e1}`);
  assert.ok(Math.abs(roll(c)) < 1e-9);
});

test('a tap does not nudge the view, and reports itself', () => {
  const { c, ev } = sky();
  const q0 = c.quat.clone();
  ev('pointerdown', 1, 200, 300);
  ev('pointermove', 1, 203, 304);
  ev('pointermove', 1, 198, 297);
  ev('pointerup', 1, 201, 301);
  assert.ok(c.quat.equals(q0), "view did not move");
  assert.deepEqual({ ...c.tap }, { x: 201, y: 301, count: 1, touch: true });
  assert.equal(c.spin, null);
});

test('double tap counts to two only when quick and close', () => {
  let t = mk();
  assert.equal(t.tapAt(200, 300).count, 1);
  assert.equal(t.tapAt(210, 310).count, 2, 'second tap nearby');
  assert.equal(t.tapAt(205, 305, 900).count, 1, 'too slow');
  t = mk();
  t.tapAt(200, 300);
  assert.equal(t.tapAt(300, 300).count, 1, 'too far away');
  // A mouse double click wants a tighter spot.
  t = mk({ type: 'mouse' });
  t.tapAt(200, 300);
  assert.equal(t.tapAt(202, 301).count, 2);
  assert.equal(t.tapAt(240, 301).count, 1);
});

test('drag, long press, right click and pointercancel are not taps', () => {
  let t = mk();
  t.ev('pointerdown', 1, 200, 300);
  t.ev('pointermove', 1, 230, 300);
  t.ev('pointerup', 1, 230, 300);
  assert.equal(t.c.tap, null, 'drag');
  t.ev('pointerdown', 1, 200, 300);
  t.ev('pointerup', 1, 200, 300, { step: 900 });
  assert.equal(t.c.tap, null, 'long press');
  t.ev('pointerdown', 1, 200, 300);
  t.ev('pointercancel', 1, 200, 300);
  assert.equal(t.c.tap, null, 'cancel');
  t = mk({ type: 'mouse' });
  t.ev('pointerdown', 1, 200, 300, { button: 2 });
  t.ev('pointerup', 1, 200, 300, { button: 2 });
  assert.equal(t.c.tap, null, 'right click');
  // A slow, still mouse click still selects.
  t.ev('pointerdown', 1, 200, 300);
  t.ev('pointerup', 1, 200, 300, { step: 900 });
  assert.equal(t.c.tap.count, 1);
});

// ------------------------------------------------ inertia
test('a flick keeps turning, then stops', () => {
  const t = sky();
  flick(t, 12);
  assert.ok(t.c.spin, 'spinning after release');
  const extra = coast(t.c, 60);
  assert.ok(extra > 2 && extra < 25, `coasted ${extra} deg`);
  assert.equal(t.c.spin, null, 'came to rest');
  assert.ok(Math.abs(roll(t.c)) < 1e-9, 'still level');
});

test('the flick travels the same angle at any frame rate', () => {
  const run = (fps) => {
    const t = sky();
    flick(t, 12);
    return coast(t.c, fps);
  };
  const a = run(144), b = run(60), c = run(20);
  assert.ok(Math.abs(a - b) < 0.05 * b && Math.abs(c - b) < 0.05 * b, `${a} ${b} ${c}`);
});

test('a slow drag, or a pause before letting go, does not flick', () => {
  let t = sky();
  flick(t, 1.5);
  assert.equal(t.c.spin, null, 'slow');
  t = sky();
  t.ev('pointerdown', 1, 100, 400);
  for (let i = 1; i <= 12; i++) t.ev('pointermove', 1, 100 + i * 12, 400);
  t.ev('pointerup', 1, 244, 400, { step: 200 });
  assert.equal(t.c.spin, null, 'paused');
});

test('new input cancels the flick: touch, wheel, keys, flights', () => {
  let t = sky();
  flick(t, 12);
  t.ev('pointerdown', 1, 50, 50);
  assert.equal(t.c.spin, null, 'touch');
  t.ev('pointerup', 1, 50, 50);
  flick(t, 12);
  t.wheel({ deltaY: 100 });
  assert.equal(t.c.spin, null, 'wheel');
  flick(t, 12);
  t.c.flyTo([5, 5, 5], 1);
  assert.equal(t.c.spin, null, 'flyTo');
  t = mk();
  flick(t, 12);
  assert.ok(t.c.spin);
  t.c.keys.add('KeyW');
  t.c.update(0.016);
  assert.equal(t.c.spin, null, 'moving');
});

test('flick speed is capped and scales with the field of view', () => {
  const wide = sky();
  flick(wide, 80);
  const tele = sky();
  tele.cam.fov = 6;
  flick(tele, 80);
  const a = coast(wide.c, 60), b = coast(tele.c, 60);
  assert.ok(a < 40, `wide coast ${a}`);
  assert.ok(Math.abs(b / a - 0.1) < 0.02, `zoomed in it coasts a tenth as far: ${b / a}`);
});

test('mouse drag flicks too, and a right drag flick keeps orbiting', () => {
  const t = mk({ type: 'mouse' });
  t.c.position = [0, 0, 10];
  t.c.target = { pos: [0, 0, 0], radius: 0 };
  t.ev('pointerdown', 1, 100, 400, { button: 2, buttons: 2 });
  for (let i = 1; i <= 12; i++) t.ev('pointermove', 1, 100 + i * 12, 400, { buttons: 2 });
  t.ev('pointerup', 1, 244, 400, { button: 2, buttons: 0 });
  assert.ok(t.c.spin?.orbit);
  const p0 = [...t.c.position];
  coast(t.c, 60);
  assert.ok(Math.hypot(p0[0] - t.c.position[0], p0[1] - t.c.position[1], p0[2] - t.c.position[2]) > 0.05, 'kept orbiting');
  assert.ok(Math.abs(Math.hypot(...t.c.position) - 10) < 1e-9, 'at the same distance');
});

// ------------------------------------------------ thumbstick, wheel, gyro, keys
test('thumbstick flies like W A S D, analog, at the zoom speed', () => {
  const t = mk();
  t.c.zoomDist = 100;
  t.c.stick.y = 1;
  t.c.update(0.5);
  // Forward is -z for the identity orientation; speed = zoomDist * 0.5 per second.
  assert.ok(Math.abs(t.c.position[2] + 25) < 1e-9, `full push ${t.c.position}`);
  const k = mk();
  k.c.zoomDist = 100;
  k.c.keys.add('KeyW');
  k.c.update(0.5);
  assert.deepEqual(k.c.position, t.c.position, 'same as W');
  const h = mk();
  h.c.zoomDist = 100;
  h.c.stick.x = 0.3;
  h.c.update(0.5);
  assert.ok(Math.abs(h.c.position[0] - 7.5) < 1e-9, 'a third of a push strafes at a third of the speed');
  const b = mk();
  b.c.zoomDist = 100;
  b.c.stick.y = 1;
  b.c.stick.boost = 8;
  b.c.update(0.5);
  assert.ok(Math.abs(b.c.position[2] + 200) < 1e-9, 'boost');
  // Stick plus a key never exceeds full speed.
  const m = mk();
  m.c.zoomDist = 100;
  m.c.stick.y = 1;
  m.c.keys.add('KeyW');
  m.c.update(0.5);
  assert.ok(Math.abs(m.c.position[2] + 25) < 1e-9);
});

test('diagonal keys still move at the normal speed, shift boosts', () => {
  const t = mk();
  t.c.zoomDist = 100;
  t.c.keys.add('KeyW').add('KeyD');
  t.c.update(0.5);
  assert.ok(Math.abs(Math.hypot(...t.c.position) - 25) < 1e-9);
  t.c.position = [0, 0, 0];
  t.c.keys.add('ShiftLeft');
  t.c.update(0.5);
  assert.ok(Math.abs(Math.hypot(...t.c.position) - 200) < 1e-9);
});

test('wheel: a notch is a step, trackpad deltas are proportional', () => {
  const t = mk({ type: 'mouse' });
  t.wheel({ deltaY: 100 });
  assert.equal(t.c.zoomPending, 1);
  t.wheel({ deltaY: -120 });
  assert.equal(t.c.zoomPending, 0);
  t.wheel({ deltaY: 3, deltaMode: 1 });
  assert.equal(t.c.zoomPending, 1);
  t.c.zoomPending = 0;
  for (let i = 0; i < 10; i++) t.wheel({ deltaY: 4 });
  assert.ok(Math.abs(t.c.zoomPending - 0.4) < 1e-9, 'two finger scroll');
  t.c.zoomPending = 0;
  t.wheel({ deltaY: -3, ctrlKey: true });
  assert.ok(Math.abs(t.c.zoomPending + 0.25) < 1e-9, 'trackpad pinch');
  t.wheel({ deltaY: 0, deltaX: 30 });
  assert.ok(Math.abs(t.c.zoomPending + 0.25) < 1e-9, 'sideways scroll does nothing');
});

test('gyro mode: pinch zooms about the centre, onFrame runs every update', () => {
  const { c, cam, ev } = sky();
  c.gyro = true;
  let frames = 0;
  c.onFrame = () => frames++;
  const q0 = c.quat.clone();
  ev('pointerdown', 1, 80, 200);
  ev('pointerdown', 2, 120, 200);
  for (let i = 1; i <= 30; i++) {
    ev('pointermove', 1, 80 - i * 2, 200);
    ev('pointermove', 2, 120 + i * 2, 200);
  }
  c.update(0.016);
  assert.ok(cam.fov < 30);
  assert.ok(c.quat.equals(q0), "view did not move");
  assert.equal(frames, 1);
});

test('a left mouse drag grabs the sky like a map, the same way a finger does', () => {
  const turn = (type) => {
    const t = mk({ type });
    const f0 = fwd(t.c);
    t.ev('pointerdown', 1, 200, 400, { button: 0, buttons: 1 });
    for (let i = 1; i <= 10; i++) t.ev('pointermove', 1, 200 + i * 10, 400, { buttons: 1 });
    // Sideways component of the new view direction, in the starting camera frame.
    return { x: fwd(t.c).x - f0.x, angle: deg(f0.angleTo(fwd(t.c))) };
  };
  const mouse = turn('mouse'), touch = turn('touch');
  assert.ok(mouse.x < 0, 'dragging right pulls the sky right, so the view turns left');
  assert.ok(Math.sign(mouse.x) === Math.sign(touch.x), 'same direction as touch');
  assert.ok(Math.abs(mouse.angle - touch.angle) < 1.5, `same speed as touch: ${mouse.angle} vs ${touch.angle}`);
});

test('the sky view zooms out as wide as modern games go', () => {
  const across = (aspect) => deg(2 * Math.atan(Math.tan((widestFov(aspect) * Math.PI) / 360) * aspect));
  assert.ok(Math.abs(widestFov(16 / 9) - 90) < 1e-9); // 90 tall, about 121 wide
  assert.ok(Math.abs(across(16 / 9) - 121.3) < 0.1);
  assert.ok(Math.abs(across(4 / 3) - 120) < 1e-9);
  assert.ok(Math.abs(widestFov(0.5) - 120) < 1e-9); // phone held upright: 120 tall
  assert.ok(Math.abs(widestFov(21 / 9) - 90) < 1e-9); // ultrawide keeps its height

  const { c, cam } = sky();
  c.zoom(100);
  for (let i = 0; i < 200; i++) c.update(0.016);
  assert.ok(Math.abs(cam.fov - 120) < 1e-9, `fov ${cam.fov}`);
});
