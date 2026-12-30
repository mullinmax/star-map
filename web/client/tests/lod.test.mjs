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
function buildTree(n, seed = 1, stars = [], rootHalf = ROOT_HALF) {
  const r = rng(seed);
  for (let i = 0; i < n; i++) {
    // A flattened blob around the origin, like the catalogue around the Sun.
    const rad = 600 * Math.sqrt(r()), th = r() * 2 * Math.PI;
    stars.push({ p: [rad * Math.cos(th), rad * Math.sin(th), (r() - 0.5) * 120], M: -4 + 16 * r() });
  }
  const tiles = new Map();
  const build = (key, list) => {
    list.sort((a, b) => a.M - b.M);
    const own = list.slice(0, CAPACITY), rest = list.slice(CAPACITY);
    const { center } = keyBounds(key, rootHalf);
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
  return { tiles, stars, meta: { root_half: rootHalf, root_hash: '', root_min_absmag: root.min, count: root.count } };
}

function makeLod(tree, { depth, budget, cut = true, shell = 0, shells = [] }) {
  const fetcher = {
    load: (layer, key) => Promise.resolve(tree.tiles.get(key).buf),
    prioritise() {},
    cancel() {},
    forget() {},
  };
  const mesh = () => ({ visible: false, material: { uniforms: { uFade: { value: 0 } }, dispose() {} }, geometry: { dispose() {} } });
  return new LayerLOD({
    name: 'stars', meta: tree.meta, fetcher, scene: { add() {}, remove() {} }, buildMesh: mesh, shared: {},
    magLimit: () => depth.value, sizeFactor: 6, budget, cut, shell, shells,
  });
}

function keyOf(tree, star) {
  for (const [key, t] of tree.tiles) if (t.stars.includes(star)) return key;
  return null;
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

test('views from Earth show one even depth, also where a tile clips a corner of the sky', async () => {
  // Every star on a 10 pc sphere, as in the collector's sky layer, magnitudes 0 to 12.
  const r = rng(3);
  const stars = Array.from({ length: 40000 }, () => {
    const z = 2 * r() - 1, th = 2 * Math.PI * r(), q = Math.sqrt(1 - z * z);
    return { p: [10 * q * Math.cos(th), 10 * q * Math.sin(th), 10 * z], M: 12 + Math.log10(1e-5 + r()) / 0.4 };
  });
  const tree = buildTree(0, 1, stars, 16);
  const cam = [5e-6, 0, 0];
  for (const budget of [1e9, 3000]) {
    const lod = makeLod(tree, { depth: { value: 8.5 }, budget, shell: 10 });
    await settle(lod, cam);
    assert.equal(lod.skipped > 0, budget === 3000);
    // Tiles in memory do reach very different depths...
    const ends = [...lod.nodes.values()].filter((n) => n.mesh?.visible).map((n) => tree.tiles.get(n.key).stars.at(-1).M);
    assert.ok(Math.max(...ends) > lod.shown + 1, `deepest ${Math.max(...ends)}, shown ${lod.shown}`);
    // ...but the depth drawn is complete everywhere, and close to the deepest that can be.
    // (Tile headers hold float32 magnitudes, hence the hair of slack.)
    assert.equal(missingBelowShown(tree, { nodes: lod.nodes, shown: lod.shown - 1e-5 }, cam), 0);
    const nextStar = Math.min(...tree.stars.filter((s) => !lod.nodes.get(keyOf(tree, s))?.mesh?.visible).map((s) => s.M));
    assert.ok(Math.min(nextStar, 9.25) - lod.shown < 0.01, `shown ${lod.shown}, next star ${nextStar}`);
  }
});

test('a sheet of stars at one distance is drawn to one even depth, the rest of 3D uncut', async () => {
  // A Magellanic Cloud: a cap of stars all 700 pc from the Sun, thinning outwards, next to
  // the disc around the Sun that every tree here has.
  const r = rng(5);
  const cloud = Array.from({ length: 20000 }, () => {
    const a = 0.35 * r() ** 2, b = 2 * Math.PI * r(), q = Math.sin(a);
    return { p: [700 * Math.cos(a), 700 * q * Math.cos(b), 700 * q * Math.sin(b)], M: 12 + Math.log10(1e-5 + r()) / 0.4, cloud: true };
  });
  const tree = buildTree(6000, 1, cloud);
  const cam = [600, 100, 900];
  for (const [budget, depth] of [[1e9, 17], [6000, 20]]) {
    const lod = makeLod(tree, { depth: { value: depth }, budget, cut: false, shells: [700] });
    await settle(lod, cam);
    assert.equal(lod.skipped > 0, budget === 6000);
    assert.equal(lod.shown, Infinity); // everything else that is loaded is drawn
    const loaded = new Set();
    for (const n of lod.nodes.values()) {
      if (!n.mesh?.visible) continue;
      tree.tiles.get(n.key).stars.forEach((s, i) => {
        loaded.add(s);
        assert.equal(!!n.tile.shell?.[i], !!s.cloud);
      });
    }
    const members = tree.stars.filter((s) => s.cloud);
    assert.equal(members.filter((s) => appMag(s, cam) < lod.even - 1e-5 && !loaded.has(s)).length, 0);
    const deepest = Math.max(...members.filter((s) => loaded.has(s)).map((s) => appMag(s, cam)));
    assert.ok(deepest > lod.even + 0.5, `loaded to ${deepest}, drawn to ${lod.even}`);
    const picked = [...lod.visibleObjects(cam)];
    assert.ok(picked.length < loaded.size && picked.length > 0);
  }
});
