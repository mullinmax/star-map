// Run with: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { deviceQuat, skyQuat, absoluteAlpha, angleDiff, azAlt, quatFromAzAlt } from '../src/gyro.js';
import { observerFrame } from '../src/sky.js';

const fwd = (q) => new THREE.Vector3(0, 0, -1).applyQuaternion(q);
const up = (q) => new THREE.Vector3(0, 1, 0).applyQuaternion(q);
const right = (q) => new THREE.Vector3(1, 0, 0).applyQuaternion(q);
const near = (v, x, y, z, msg) => assert.ok(v.distanceTo(new THREE.Vector3(x, y, z)) < 1e-9, `${msg}: got ${v.toArray().map((n) => n.toFixed(3))}`);

// East/north/up frame: x east, y north, z up.
test('phone flat on its back looks at the ground, top edge north', () => {
  const q = deviceQuat(0, 0, 0);
  near(fwd(q), 0, 0, -1, 'forward');
  near(up(q), 0, 1, 0, 'up');
});

test('upright portrait, user facing north, looks at the northern horizon', () => {
  const q = deviceQuat(0, 90, 0);
  near(fwd(q), 0, 1, 0, 'forward');
  near(up(q), 0, 0, 1, 'up');
  near(right(q), 1, 0, 0, 'right is east');
});

test('held overhead with the screen down looks at the zenith', () => {
  near(fwd(deviceQuat(0, 180, 0)), 0, 0, 1, 'forward');
});

test('alpha turns counter clockwise: upright facing west, east, south', () => {
  near(fwd(deviceQuat(90, 90, 0)), -1, 0, 0, 'alpha 90 = west');
  near(fwd(deviceQuat(270, 90, 0)), 1, 0, 0, 'alpha 270 = east');
  near(fwd(deviceQuat(180, 90, 0)), 0, -1, 0, 'alpha 180 = south');
});

test('upright and tipped 45 degrees looks 45 degrees up or down', () => {
  const f = fwd(deviceQuat(0, 135, 0));
  near(f, 0, Math.SQRT1_2, Math.SQRT1_2, 'beta 135 = 45 up, north');
  near(fwd(deviceQuat(0, 45, 0)), 0, Math.SQRT1_2, -Math.SQRT1_2, 'beta 45 = 45 down, north');
});

test('landscape: top edge to the left, back of the phone to the north', () => {
  // Build the angles from the pose: device x (right edge) points up, device y (top
  // edge) points west, device z (screen) points south.
  const m = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, -1, 0));
  const e = new THREE.Euler().setFromRotationMatrix(m, 'ZXY');
  const deg = (r) => (r * 180) / Math.PI;
  const q = deviceQuat(deg(e.z), deg(e.x), deg(e.y), 90);
  near(fwd(q), 0, 1, 0, 'forward');
  near(up(q), 0, 0, 1, 'screen up is world up');
  near(right(q), 1, 0, 0, 'screen right is east');
  // And the other landscape (top edge to the right, angle 270).
  const m2 = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, -1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, -1, 0));
  const e2 = new THREE.Euler().setFromRotationMatrix(m2, 'ZXY');
  const q2 = deviceQuat(deg(e2.z), deg(e2.x), deg(e2.y), 270);
  near(fwd(q2), 0, 1, 0, 'forward 270');
  near(up(q2), 0, 0, 1, 'up 270');
});

test('skyQuat maps into the observer frame of sky.js', () => {
  const frame = observerFrame(40.7, -74, Date.UTC(2026, 11, 14, 3));
  assert.ok(Math.abs(frame.zenith.dot(frame.north)) < 1e-12);
  const east = new THREE.Vector3().crossVectors(frame.north, frame.zenith);
  assert.ok(fwd(skyQuat(frame, 0, 90, 0)).distanceTo(frame.north) < 1e-9, 'north horizon');
  assert.ok(up(skyQuat(frame, 0, 90, 0)).distanceTo(frame.zenith) < 1e-9, 'level');
  assert.ok(fwd(skyQuat(frame, 0, 180, 0)).distanceTo(frame.zenith) < 1e-9, 'zenith');
  assert.ok(fwd(skyQuat(frame, 0, 0, 0)).distanceTo(frame.zenith.clone().negate()) < 1e-9, 'ground');
  assert.ok(fwd(skyQuat(frame, 270, 90, 0)).distanceTo(east) < 1e-9, 'east');
  // Polaris sits about one latitude above the northern horizon.
  const polaris = fwd(skyQuat(frame, 0, 90 + 40.7, 0));
  const a = azAlt(skyQuat(frame, 0, 90 + 40.7, 0), frame);
  assert.ok(Math.abs(a.alt - 40.7) < 1e-6 && Math.abs(angleDiff(a.az, 0)) < 1e-6);
  // The celestial pole in galactic coordinates (ICRS z axis, see sky.js).
  const pole = new THREE.Vector3(-0.4838350155487132, 0.7469822444972189, 0.4559837761750669);
  assert.ok(polaris.angleTo(pole) < 1e-6, 'points at the celestial pole');
});

test('yaw offset turns the view clockwise seen from above', () => {
  const frame = { zenith: new THREE.Vector3(0, 0, 1), north: new THREE.Vector3(0, 1, 0) };
  const a = azAlt(skyQuat(frame, 0, 90, 0, 0, 30), frame);
  assert.ok(Math.abs(a.az - 30) < 1e-9 && Math.abs(a.alt) < 1e-9);
});

test('azAlt and quatFromAzAlt round trip and stay level', () => {
  const frame = observerFrame(-33.9, 151.2, Date.UTC(2026, 5, 1));
  for (const [az, alt] of [[0, 0], [90, 10], [181, 45], [359, -30], [270, 80]]) {
    const q = quatFromAzAlt(az, alt, frame);
    const r = azAlt(q, frame);
    assert.ok(Math.abs(angleDiff(r.az, az)) < 1e-6 && Math.abs(r.alt - alt) < 1e-6, `${az}/${alt}`);
    assert.ok(Math.abs(right(q).dot(frame.zenith)) < 1e-9, 'no roll');
  }
  const east = azAlt(quatFromAzAlt(90, 0, frame), frame);
  assert.ok(Math.abs(east.az - 90) < 1e-6);
});

test('absoluteAlpha prefers the compass and rejects relative readings', () => {
  assert.equal(absoluteAlpha({ webkitCompassHeading: 90, alpha: 12 }), 270);
  assert.equal(absoluteAlpha({ webkitCompassHeading: 0, alpha: 12 }), 0);
  assert.equal(absoluteAlpha({ absolute: true, alpha: 33 }), 33);
  assert.equal(absoluteAlpha({ absolute: false, alpha: 33 }), null);
  assert.equal(absoluteAlpha({ alpha: 33 }), null);
});

test('angleDiff wraps to the short way round', () => {
  assert.equal(angleDiff(350, 10), -20);
  assert.equal(angleDiff(10, 350), 20);
  assert.equal(angleDiff(180, 0), -180);
  assert.equal(angleDiff(725, 0), 5);
});

// The ground shader measures azimuth from local north (uNorth) and east (north x zenith).
// Keeping the compass view across a date change must give the hills the same screen
// coordinates, while the stars behind them move with sidereal time.
test('changing the date keeps the view and the horizon fixed for a place', () => {
  const lat = 40.7, lon = -74;
  const t1 = Date.UTC(2026, 11, 16, 3), t2 = Date.UTC(2027, 5, 2, 9, 30);
  const f1 = observerFrame(lat, lon, t1), f2 = observerFrame(lat, lon, t2);
  const q1 = quatFromAzAlt(123, 17, f1);
  const kept = azAlt(q1, f1);
  const q2 = quatFromAzAlt(kept.az, kept.alt, f2);
  const v2 = azAlt(q2, f2);
  assert.ok(Math.abs(angleDiff(v2.az, 123)) < 1e-6 && Math.abs(v2.alt - 17) < 1e-6);
  const hillCoord = (q, f) => {
    const rd = fwd(q);
    return [rd.dot(f.north), rd.dot(new THREE.Vector3().crossVectors(f.north, f.zenith)), rd.dot(f.zenith)];
  };
  hillCoord(q1, f1).forEach((c, i) => assert.ok(Math.abs(c - hillCoord(q2, f2)[i]) < 1e-9));
  // ...and the sky really did turn: the same view points elsewhere among the stars.
  assert.ok(fwd(q1).distanceTo(fwd(q2)) > 0.1);
});
