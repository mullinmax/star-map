import test from 'node:test';
import assert from 'node:assert/strict';
import { LoadProgress } from '../src/progress.js';

const layer = (shown, remaining, missing, target = 1000) => ({ shown, remaining, missing, target });

test('small catalogue: done as soon as every star is drawn', () => {
  const p = new LoadProgress();
  assert.equal(p.update(0, 9, [layer(0, 400, 1)]), 0);
  assert.equal(p.update(100, 9, [layer(100, 300, 2)]), 0.25);
  assert.equal(p.update(200, 9, [layer(400, 0, 0)]), 1);
});

test('stays unfinished between depth steps, when no tile is on its way', () => {
  const p = new LoadProgress();
  assert.equal(p.update(0, 9, [layer(500, 1e9, 0)]), 0.5);
  assert.equal(p.update(1000, 9.25, [layer(600, 1e9, 0)]), 0.6);
  assert.equal(p.update(2000, 9.5, [layer(700, 1e9, 0)]), 0.7);
});

test('finished once the depth stops growing, but never with tiles missing', () => {
  const p = new LoadProgress();
  p.update(0, 9, [layer(500, 1e9, 0)]);
  assert.equal(p.update(3000, 9, [layer(500, 1e9, 1)]), 0.5);
  assert.equal(p.update(6000, 9, [layer(500, 1e9, 0)]), 1);
  // A slow device that drops back and climbs to the same depth is not loading again.
  assert.equal(p.update(7000, 8.5, [layer(400, 1e9, 0)]), 1);
  assert.equal(p.update(8000, 9, [layer(500, 1e9, 0)]), 1);
});

test('layers add up, and a full budget with a tile to come is not quite finished', () => {
  const p = new LoadProgress();
  assert.equal(p.update(0, 9, [layer(300, 700, 1), layer(200, 1e9, 0)]), 0.25);
  assert.equal(p.update(1, 9, [layer(1200, 1e9, 1)]), 0.99);
});
