// Level of detail manager for one octree layer.
//
// Every frame we walk the loaded part of the tree.  A child is wanted when
// the brightest object it contains (known from the parent's header) would be
// visible from the camera at the nearest point of its cube, or when the cube
// is large on screen.  Wanted nodes are loaded best-first under a point
// budget; nodes that stay unwanted are evicted least recently used first.
//
// A tile holds far more stars than the ones that made it wanted, and its
// neighbour may not be loaded at all, so drawing everything that is loaded
// can outline the tile cubes.  A layer made with `cut` therefore keeps
// `shown`: the faintest apparent magnitude for which every star around the
// camera is loaded.  Shaders draw nothing fainter, which makes the picture
// depend on the stars alone and never on which tiles happen to be in memory.
// Without `cut` (the viewer's choice for 3D) everything loaded is drawn.
//
// The sky layer has every star on one sphere around the Sun, and needs the cut most: a
// cube that clips only a corner of that sphere packs a full tile of stars into a sliver
// of sky, so it reaches magnitudes deeper than its neighbours and would show as a bright
// triangle or wedge.  `shell` is the radius of that sphere.
//
// The Magellanic Clouds are the same case inside the 3D layer: all stars of a Cloud share
// its one measured distance, so they too lie on a sphere around the Sun.  `shells` lists
// such distances.  Their stars alone are drawn down to `even`, the magnitude loaded
// everywhere on them, while the rest of an uncut layer still draws all it has.

import { decodeTile, distToBox, keyBounds } from './tiles.js';
import { Fetcher } from './fetcher.js';

const MAG_MARGIN = 0.75;
// Tiles outside the view are fetched after the ones in it (in magnitudes of priority).
const OUT_OF_VIEW = 2.5;
// How far from its shell a star may sit, pc (rounding in the shader is about 0.02).
export const SHELL_WIDTH = 0.5;
// How fast `shown` follows its goal, in magnitudes per second.
const SHOWN_RISE = 6;
const SHOWN_FALL = 10;

export class LayerLOD {
  constructor({ name, meta, fetcher, scene, buildMesh, shared, magLimit, maxMag = magLimit, sizeFactor, budget, cut = true, shell = 0, shells = [] }) {
    this.name = name;
    this.meta = meta;
    this.fetcher = fetcher;
    this.scene = scene;
    this.buildMesh = buildMesh;
    this.shared = shared;
    this.magLimit = magLimit; // () => number
    this.maxMag = maxMag; // () => the limit once everything has loaded
    this.sizeFactor = sizeFactor;
    this.budget = budget;
    this.nodes = new Map();
    this.loadedPoints = 0;
    this.visiblePoints = 0;
    this.visibleNodes = 0;
    this.nearest = Infinity;
    this.pending = 0;
    this.skipped = 0; // wanted tiles left out because the point budget is spent
    this.missing = 0; // wanted tiles not loaded yet (on their way, or failed and to be retried)
    this.remaining = 0; // objects in view that are not drawn but would be at maxMag
    this.frame = 0;
    this.lastUpdate = 0;
    // Distance of every star from the camera, when they all share one (0 = they do not).
    // The nearest point of a cube is closer than its stars, which would overrate it.
    this.shell = shell;
    this.cut = cut; // false draws whatever is loaded, tile edges included
    this.shells = shells; // distances from the Sun shared by many stars, pc
    this.even = cut || shells.length ? magLimit() + MAG_MARGIN : Infinity; // loaded everywhere down to here
    this.shown = cut ? this.even : Infinity; // faintest magnitude drawn
    this.uShown = { value: cut ? this.shown : 1e9 };
    this.uEven = { value: Math.min(this.even, 1e9) }; // the same for stars on `shells`
    this.fresh = true; // not on screen last frame
    const root = this._node('r', meta.root_hash, meta.root_min_absmag ?? -30, meta.count);
    root.pinned = true;
  }

  _node(key, hash, minAbsmag, subtreeCount) {
    let n = this.nodes.get(key);
    if (n) return n;
    const { center, half } = keyBounds(key, this.meta.root_half);
    n = {
      key, hash, minAbsmag, subtreeCount, center, half,
      onShell: this._touchesShell(center, half), state: 'new', tile: null, mesh: null, children: [], lastWanted: 0, fade: 0, priority: 0,
    };
    this.nodes.set(key, n);
    return n;
  }

  _touchesShell(center, half) {
    if (!this.shells.length) return false;
    const near = distToBox([0, 0, 0], center, half) - SHELL_WIDTH;
    const far = Math.hypot(...center.map((c) => Math.abs(c) + half)) + SHELL_WIDTH;
    return this.shells.some((r) => r > near && r < far);
  }

  _score(node, cam) {
    const d = this.shell || distToBox(cam, node.center, node.half);
    const m = node.minAbsmag + 5 * Math.log10(Math.max(d, 1e-9) / 10);
    const size = node.half / Math.max(d, 1e-9);
    return { d, m, size, pri: m - 3 * Math.log2(1 + size) };
  }

  // cull(center, half) -> false skips a cube that is outside the view (telescope mode).
  // inView(center, half) -> false only lowers the fetch priority of a cube outside the view.
  update(cam, now, cull = null, inView = null) {
    this.frame++;
    const limit = this.magLimit() + MAG_MARGIN;
    const maxLimit = this.maxMag() + MAG_MARGIN;
    let missing = 0, remaining = 0;
    const root = this.nodes.get('r');
    const wanted = [];
    let points = 0;
    // Best-first expansion, strictly by the apparent magnitude of a cube's brightest star:
    // under a tight budget that spends the points where they deepen the whole view evenly.
    const open = [{ node: root, pri: -Infinity, m: -Infinity, mFar: -Infinity, seen: true }];
    let full = false;
    let nearest = Infinity;
    let pending = 0;
    let skipped = 0;
    // Completeness: the faintest magnitude with nothing missing, at rest (complete) and
    // counting what is still on its way (arriving).
    let complete = limit;
    let arriving = Infinity;
    // Which cubes matter for that: all of them, or those with stars on a shell.
    const counts = (node) => this.cut || node.onShell;
    while (open.length) {
      let bi = 0;
      for (let i = 1; i < open.length; i++) {
        if (open[i].m < open[bi].m || (open[i].m === open[bi].m && open[i].pri < open[bi].pri)) bi = i;
      }
      const { node, pri, m, mFar, seen } = open[bi];
      open[bi] = open[open.length - 1];
      open.pop();
      node.lastWanted = now;
      if (full && node.state === 'new') {
        // Not worth fetching while the budget is spent, but it is a gap all the same.
        skipped++;
        remaining += node.subtreeCount;
        if (mFar < complete && counts(node)) complete = mFar;
        continue;
      }
      if (node.state !== 'loaded') {
        const fetchPri = seen ? pri : pri + OUT_OF_VIEW;
        if (node.state === 'new') this._load(node, fetchPri);
        if (node.state === 'loading') {
          pending++;
          this.fetcher.prioritise(this.name, node.key, fetchPri);
          if (seen && m < arriving && counts(node)) arriving = m;
        }
        missing++;
        remaining += node.subtreeCount;
        continue;
      }
      if (node !== root && (full || points + node.tile.count > this.budget)) {
        // Over budget: this cube's stars stay hidden, so nothing as faint may be drawn
        // anywhere, and every cube after it (all fainter) would be wasted.
        full = true;
        skipped++;
        remaining += node.subtreeCount;
        if (mFar < complete && counts(node)) complete = mFar;
        continue;
      }
      points += node.tile.count;
      wanted.push(node);
      if (node.tile.count && this.frame % 10 === 0) {
        const dc = distToBox(cam, node.center, node.half);
        if (dc < nearest) nearest = this._nearestIn(node, cam, nearest);
      }
      for (const child of node.children) {
        if (cull && !cull(child.center, child.half)) continue;
        const s = this._score(child, cam);
        if (s.m < limit || s.size > this.sizeFactor) {
          child.priority = s.pri;
          // A skipped cube around the camera could hold anything; judge it from a little way off.
          const mFar = this.shell ? s.m : child.minAbsmag + 5 * Math.log10(Math.max(s.d, child.half / 4, 1e-9) / 10);
          open.push({ node: child, pri: s.pri, m: s.m, mFar, seen: !inView || inView(child.center, child.half) });
        } else if (s.m < maxLimit) remaining += child.subtreeCount;
      }
    }
    if (this.frame % 10 === 0) this.nearest = nearest;
    this.pending = pending;
    this.skipped = skipped;

    // Tiles still loading never pull `shown` down (that would blink the whole sky while
    // flying); they only stop it rising past them, so new depth appears everywhere at once.
    if (this.cut || this.shells.length) {
      // Coming (back) on screen, draw what is there at once and let the rest catch up.
      if (this.fresh) this.even = limit;
      const goal = Math.min(complete, Math.max(arriving, this.even));
      const dt = Math.min(0.1, Math.max(0, (now - this.lastUpdate) / 1000));
      if (goal > this.even) this.even = Math.min(goal, this.even + SHOWN_RISE * dt);
      else this.even = Math.max(goal, this.even - SHOWN_FALL * dt);
      this.uEven.value = this.even;
      if (this.cut) this.uShown.value = this.shown = this.even;
      // Loaded but not yet shown counts as still loading (for the loading bar).
      if (!missing && !skipped && this.even < limit - 0.01) missing = 1;
    }
    this.fresh = false;
    this.lastUpdate = now;
    this.missing = missing;
    this.remaining = remaining;

    // Show wanted, hide the rest, evict stale nodes over budget.
    const wantedSet = new Set(wanted);
    let visible = 0;
    for (const n of this.nodes.values()) {
      if (!n.mesh) continue;
      const on = wantedSet.has(n);
      n.mesh.visible = on;
      if (on) {
        n.fade = Math.min(1, n.fade + 0.05);
        visible += n.tile.count;
        n.mesh.material.uniforms.uFade.value = n.fade;
      } else {
        n.fade = 0;
      }
    }
    this.visiblePoints = visible;
    this.visibleNodes = wanted.length;
    if (this.loadedPoints > this.budget * 1.25) this._evict(wantedSet, now);
    this.fetcher.cancel((layer, key) => {
      if (layer !== this.name) return false;
      const n = this.nodes.get(key);
      return n && now - n.lastWanted > 2000;
    });
  }

  // Hide every tile without loading anything (the layer is off for now).  Most of its
  // memory is given back.
  hide(now) {
    for (const n of this.nodes.values()) {
      if (n.mesh) n.mesh.visible = false;
      n.fade = 0;
    }
    this.fresh = true;
    if (this.loadedPoints > this.budget / 4) this._evict(new Set(), now, this.budget / 4);
    this.visiblePoints = 0;
    this.visibleNodes = 0;
    this.pending = this.skipped = this.missing = this.remaining = 0;
  }

  // Fetch what a view from `cam` will need without showing it: called with the end point
  // of a flight, so the destination is already loading while the camera is on its way.
  // `after` puts these downloads behind everything else that is waiting.
  preload(cam, now, budget = this.budget / 2, after = 0) {
    const limit = this.magLimit() + MAG_MARGIN;
    // Behind everything else means behind it all, the cube around the camera included.
    const place = (p) => (after ? after + Math.min(40, Math.max(p, -40)) : p);
    const open = [{ node: this.nodes.get('r'), pri: place(-Infinity) }];
    let points = 0;
    while (open.length && points < budget) {
      let bi = 0;
      for (let i = 1; i < open.length; i++) if (open[i].pri < open[bi].pri) bi = i;
      const { node, pri } = open[bi];
      open[bi] = open[open.length - 1];
      open.pop();
      node.lastWanted = now; // keeps it from being cancelled or evicted before arrival
      if (node.state !== 'loaded') {
        if (node.state === 'new') this._load(node, pri);
        else if (node.state === 'loading') this.fetcher.prioritise(this.name, node.key, pri);
        continue;
      }
      points += node.tile.count;
      for (const child of node.children) {
        const s = this._score(child, cam);
        if (s.m < limit || s.size > this.sizeFactor) open.push({ node: child, pri: place(s.pri) });
      }
    }
  }

  // 1 for each star that lies on one of the shells, or null if none does.
  _shellMask(p) {
    const mask = new Uint8Array(p.length / 3);
    let any = false;
    for (let i = 0, j = 0; i < mask.length; i++, j += 3) {
      const r = Math.hypot(p[j], p[j + 1], p[j + 2]);
      if (this.shells.some((s) => Math.abs(r - s) < SHELL_WIDTH)) any = mask[i] = 1;
    }
    return any ? mask : null;
  }

  _nearestIn(node, cam, best) {
    const p = node.tile.positions;
    const cx = -cam[0], cy = -cam[1], cz = -cam[2];
    let b2 = best * best;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i] + cx, y = p[i + 1] + cy, z = p[i + 2] + cz;
      const d2 = x * x + y * y + z * z;
      if (d2 < b2) b2 = d2;
    }
    return Math.sqrt(b2);
  }

  _load(node, priority) {
    node.state = 'loading';
    this.fetcher
      .load(this.name, node.key, node.hash, priority)
      .then((buf) => {
        const tile = decodeTile(buf);
        node.tile = tile;
        tile.shell = node.onShell ? this._shellMask(tile.positions) : null;
        node.children = tile.children.map((c) => this._node(node.key + c.digit, c.hash, c.minAbsmag, c.count));
        if (tile.count) {
          node.mesh = this.buildMesh(tile, this.shared, this);
          node.mesh.visible = false;
          this.scene.add(node.mesh);
        }
        this.loadedPoints += tile.count;
        node.state = 'loaded';
      })
      .catch((err) => {
        node.state = 'new';
        if (err.message !== 'cancelled') {
          console.warn(err);
          node.state = 'error';
          setTimeout(() => (node.state = 'new'), 10000);
        }
      });
  }

  _evict(wantedSet, now, target = this.budget) {
    const cands = [...this.nodes.values()].filter(
      (n) => n.state === 'loaded' && !n.pinned && !wantedSet.has(n) && now - n.lastWanted > 5000,
    );
    cands.sort((a, b) => a.lastWanted - b.lastWanted || b.key.length - a.key.length);
    for (const n of cands) {
      if (this.loadedPoints <= target) break;
      this._unload(n);
    }
  }

  _unload(n) {
    // Drop the whole subtree's bookkeeping below n; its children get rediscovered on reload.
    const stack = [n];
    while (stack.length) {
      const x = stack.pop();
      for (const c of x.children) stack.push(c);
      if (x.mesh) {
        this.scene.remove(x.mesh);
        x.mesh.geometry.dispose();
        x.mesh.material.dispose();
        x.mesh = null;
      }
      if (x.tile) this.loadedPoints -= x.tile.count;
      x.tile = null;
      this.fetcher.forget(Fetcher.id(this.name, x.key));
      if (x !== n) this.nodes.delete(x.key);
      x.children = [];
      x.state = 'new';
    }
  }

  // Closest object to the camera within maxDist: {node, i, dist} or null.
  nearestObject(cam, maxDist) {
    let best = null;
    let b2 = maxDist * maxDist;
    for (const n of this.nodes.values()) {
      if (!n.tile || !n.tile.count || distToBox(cam, n.center, n.half) > maxDist) continue;
      const p = n.tile.positions;
      const cx = -cam[0], cy = -cam[1], cz = -cam[2];
      for (let i = 0, j = 0; j < p.length; i++, j += 3) {
        const x = p[j] + cx, y = p[j + 1] + cy, z = p[j + 2] + cz;
        const d2 = x * x + y * y + z * z;
        if (d2 < b2) {
          b2 = d2;
          best = { node: n, i, dist: Math.sqrt(d2) };
        }
      }
    }
    return best;
  }

  // Visible objects for picking: yields {node, i, x, y, z (camera relative), absmag}.
  *visibleObjects(cam) {
    for (const n of this.nodes.values()) {
      if (!n.mesh || !n.mesh.visible) continue;
      const t = n.tile, p = t.positions;
      const cx = -cam[0], cy = -cam[1], cz = -cam[2];
      for (let i = 0, j = 0; j < p.length; i++, j += 3) {
        const x = p[j] + cx, y = p[j + 1] + cy, z = p[j + 2] + cz;
        if (t.shell?.[i] && t.absmag[i] + 5 * Math.log10(Math.max(Math.hypot(x, y, z), 1e-9) / 10) > this.even) continue;
        yield {
          node: n, i, x, y, z, absmag: t.absmag[i],
          radius: t.radius ? t.radius[i] : 0, kind: t.kind ? t.kind[2 * i] : -1,
        };
      }
    }
  }
}
