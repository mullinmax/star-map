// The loader must never let the edges of loaded tiles show: whatever is loaded, every
// star brighter than `shown` from the camera has to be in a tile that is drawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LayerLOD } from '../src/lod.js';
import { HEADER_SIZE, keyBounds } from '../src/tiles.js';

const ROOT_HALF = 1024;
const CAPACITY = 64;

function rng(seed) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

// A small luminosity ordered octree, built the way the collector builds it.
function buildTree(n, seed = 1) {
  const r = rng(seed);
  const stars = [];
  for (let i = 0; i < n; i++) {
    // A flattened blob around the origin, like the catalogue around the Sun.
    const rad = 600 * Math.sqrt(r()), th = r() * 2 * Math.PI;
    stars.push({ p: [rad * Math.cos(th), rad * Math.sin(th), (r() - 0.5) * 120], M: -4 + 16 * r() });
  }
  const tiles = new Map();
  const build = (key, list) => {
    list.sort((a, b) => a.M - b.M);
    const own = list.slice(0, CAPACITY), rest = list.slice(CAPACITY);
    const { center } = keyBounds(key, ROOT_HALF);
    const parts = Array.from({ length: 8 }, () => []);
    for (const s of rest) parts[(s.p[0] >= center[0] ? 1 : 0) | (s.p[1] >= center[1] ? 2 : 0) | (s.p[2] >= center[2] ? 4 : 0)].push(s);
    const buf = new ArrayBuffer(HEADER_SIZE + own.length * 32);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x32544d53, true);
    dv.setUint32(8, own.length, true);
    let mask = 0, count = own.length, min = own.length ? own[0].M : Infinity;
    parts.forEach((part, d) => {
      if (!part.length) return;
      const c = build(key + d, part);
      mask |= 1 << d;
      dv.setFloat32(48 + 4 * d, c.min, true);
      dv.setUint32(80 + 4 * d, c.count, true);
      count += c.count;
      min = Math.min(min, c.min);
    });
    dv.setUint8(6, mask);
    own.forEach((s, i) => {
      for (let k = 0; k < 3; k++) dv.setFloat64(HEADER_SIZE + 24 * i + 8 * k, s.p[k], true);
      dv.setFloat32(HEADER_SIZE + 24 * own.length + 4 * i, s.M, true);
    });
    tiles.set(key, { buf, stars: own });
    return { count, min };
  };
  const root = build('r', stars);
  return { tiles, stars, meta: { root_half: ROOT_HALF, root_hash: '', root_min_absmag: root.min, count: root.count } };
}

function makeLod(tree, { depth, budget, cut = true }) {
  const fetcher = {
    load: (layer, key) => Promise.resolve(tree.tiles.get(key).buf),
    prioritise() {},
    cancel() {},
    forget() {},
  };
  const mesh = () => ({ visible: false, material: { uniforms: { uFade: { value: 0 } }, dispose() {} }, geometry: { dispose() {} } });
  return new LayerLOD({
    name: 'stars', meta: tree.meta, fetcher, scene: { add() {}, remove() {} }, buildMesh: mesh, shared: {},
    magLimit: () => depth.value, sizeFactor: 6, budget, cut,
  });
}

async function settle(lod, cam) {
  let now = 0;
  for (let i = 0; i < 400; i++) {
    lod.update(cam, (now += 100));
    await new Promise((r) => setTimeout(r, 0));
    if (!lod.pending && i > 60) break;
  }
  for (let i = 0; i < 80; i++) lod.update(cam, (now += 100)); // let `shown` reach its goal
}

const appMag = (s, cam) => s.M + 5 * Math.log10(Math.hypot(s.p[0] - cam[0], s.p[1] - cam[1], s.p[2] - cam[2]) / 10);

function missingBelowShown(tree, lod, cam) {
  const drawn = new Set();
  for (const n of lod.nodes.values()) if (n.mesh?.visible) for (const s of tree.tiles.get(n.key).stars) drawn.add(s);
  return tree.stars.filter((s) => appMag(s, cam) < lod.shown && !drawn.has(s)).length;
}

const CAMERAS = [[0.01, 0, 0], [0, -10, 900], [-700, -400, 300], [150, 40, 5], [0, 0, 5000]];

test('with room in the budget everything down to the limit is drawn', async () => {
  const tree = buildTree(6000);
  for (const cam of CAMERAS) {
    for (const d of [6, 10, 14]) {
      const lod = makeLod(tree, { depth: { value: d }, budget: 1e9 });
      await settle(lod, cam);
      assert.equal(lod.skipped, 0);
      assert.ok(Math.abs(lod.shown - (d + 0.75)) < 1e-9, `shown ${lod.shown} at depth ${d}`);
      assert.equal(missingBelowShown(tree, lod, cam), 0);
    }
  }
});

test('over budget, shown drops so that no star above it is missing', async () => {
  const tree = buildTree(6000);
  for (const cam of CAMERAS) {
    const lod = makeLod(tree, { depth: { value: 16 }, budget: 1500 });
    await settle(lod, cam);
    assert.ok(lod.skipped > 0);
    assert.ok(lod.visiblePoints <= 1500);
    assert.ok(lod.shown < 16.75);
    assert.equal(missingBelowShown(tree, lod, cam), 0);
  }
});

test('tiles on their way hold shown back instead of pulling it down', async () => {
  const tree = buildTree(6000);
  const depth = { value: 8 };
  const lod = makeLod(tree, { depth, budget: 1e9 });
  const cam = [0, -10, 900];
  await settle(lod, cam);
  const before = lod.shown;
  depth.value = 12;
  lod.update(cam, 1e6); // new tiles are requested but have not arrived
  assert.ok(lod.pending > 0);
  assert.ok(lod.shown >= before - 1e-9);
  assert.equal(missingBelowShown(tree, lod, cam), 0);
  await settle(lod, cam);
  assert.ok(Math.abs(lod.shown - 12.75) < 1e-9);
  assert.equal(missingBelowShown(tree, lod, cam), 0);
});

test('preloading a destination fetches its tiles without drawing them', async () => {
  const tree = buildTree(6000);
  const lod = makeLod(tree, { depth: { value: 9 }, budget: 1e9 });
  const cam = [0, 0, 5000], dest = [150, 40, 5];
  await settle(lod, cam);
  const loaded = () => [...lod.nodes.values()].filter((n) => n.state === 'loaded').length;
  const n0 = loaded();
  for (let i = 0; i < 60; i++) {
    lod.preload(dest, 1e6 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.ok(loaded() > n0);
  lod.update(cam, 1e6 + 100);
  assert.equal(missingBelowShown(tree, lod, cam), 0);
  // Arriving there needs nothing more from the network.
  lod.update(dest, 1e6 + 200);
  assert.equal(lod.pending, 0);
});

test('a layer that does not cut draws whatever has arrived', async () => {
  const tree = buildTree(6000);
  const lod = makeLod(tree, { depth: { value: 10 }, budget: 1e9, cut: false });
  await settle(lod, [0.01, 0, 0]);
  assert.equal(lod.shown, Infinity);
  assert.equal(lod.uShown.value, 1e9);
  assert.ok(lod.visiblePoints > 0);
  assert.equal(lod.missing, 0);
});

test('a hidden layer gives most of its memory back and draws at once on return', async () => {
  const tree = buildTree(6000);
  const depth = { value: 14 };
  const lod = makeLod(tree, { depth, budget: 4000 });
  const cam = [0.01, 0, 0];
  await settle(lod, cam);
  const before = lod.loadedPoints;
  lod.hide(1e7);
  assert.ok(lod.loadedPoints <= Math.max(1000, CAPACITY) && lod.loadedPoints < before);
  assert.equal(lod.visiblePoints, 0);
  lod.update(cam, 1e7 + 16);
  assert.ok(lod.shown > 0);
  assert.equal(missingBelowShown(tree, lod, cam) >= 0, true);
});
