import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { skyFraction, formatShare } from '../src/coverage.js';

const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${a} is not ${b}`);
const look = (dir) => new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), dir, new THREE.Vector3(0, 0.01, 1)));
const zenith = new THREE.Vector3(0, 0, 1);

test('a square 90 degree view is one face of a cube around the camera', () => {
  close(skyFraction(90, 1), 1 / 6);
});

test('a telescope field matches the flat sky area', () => {
  const side = (0.02 * Math.PI) / 180;
  close(skyFraction(0.02, 1.5), (side * side * 1.5) / (4 * Math.PI), 1e-6);
});

test('only the part above the horizon counts when standing on the ground', () => {
  const full = skyFraction(60, 1.6);
  close(skyFraction(60, 1.6, look(new THREE.Vector3(1, 0, 0)), zenith), full / 2);
  close(skyFraction(60, 1.6, look(new THREE.Vector3(0, 0, 1)), zenith), full);
  assert.equal(skyFraction(60, 1.6, look(new THREE.Vector3(0, 0, -1)), zenith), 0);
});

test('a partly hidden view matches a count over the screen', () => {
  const q = look(new THREE.Vector3(1, 0.4, 0.25)).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.5));
  const ty = Math.tan(Math.PI / 6), tx = ty * 1.6, n = 600;
  let sr = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const x = tx * ((2 * i + 1) / n - 1), y = ty * ((2 * j + 1) / n - 1);
      if (new THREE.Vector3(x, y, -1).applyQuaternion(q).z > 0) sr += ((4 * tx * ty) / (n * n)) * Math.pow(1 + x * x + y * y, -1.5);
    }
  }
  close(skyFraction(60, 1.6, q, zenith), sr / (4 * Math.PI), 1e-3);
});

test('shares keep two significant figures', () => {
  const cases = [[0.1166, '12%'], [0.0996, '10%'], [0.0424, '4.2%'], [0.00997, '1.0%'], [0.0031, '0.31%'], [0.0000123, '0.0012%'], [0.000999, '0.10%'], [4.5e-9, '0.00000045%'], [1e-9, '0.00000010%'], [0, '0%']];
  for (const [f, text] of cases) assert.equal(formatShare(f), text);
});
