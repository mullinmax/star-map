// Background prefetch: while the viewer is idle, download tiles into the
// browser cache, best first by how bright they look from home (the Sun),
// so a growing bubble around home is always available offline-fast.
// Prefetched tiles go to the persistent cache only, not into GPU memory.

import { decodeHeader, keyBounds, distToBox } from './tiles.js';

class Heap {
  constructor() {
    this.a = [];
  }
  get size() {
    return this.a.length;
  }
  push(x) {
    const a = this.a;
    a.push(x);
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (a[p].pri <= a[i].pri) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l].pri < a[m].pri) m = l;
        if (r < a.length && a[r].pri < a[m].pri) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

export class Prefetcher {
  constructor({ fetcher, cache, meta, home = [0, 0, 0], sky = false }) {
    this.fetcher = fetcher;
    this.cache = cache;
    this.home = home;
    this.heap = new Heap();
    this.busy = false;
    this.stats = { tiles: 0, bytes: 0 };
    // Deep sky tiles look much fainter per object than stars at the same priority; offset them.
    this.offset = { stars: 0, extended: -6.5 };
    // The app opens on the sky from Earth; when that layer holds every star it comes first.
    if (sky) this.offset.sky = -3;
    for (const [layer, m] of Object.entries(meta.layers)) {
      if (!(layer in this.offset)) continue; // a sky layer of leftovers is fetched when it is used
      this._push(layer, 'r', m.root_hash, m.root_min_absmag ?? -30, m.root_half);
      this.halves = { ...(this.halves || {}), [layer]: m.root_half };
    }
  }

  _push(layer, key, hash, minAbsmag, rootHalf) {
    const { center, half } = keyBounds(key, rootHalf ?? this.halves[layer]);
    const d = distToBox(this.home, center, half);
    // Sky tiles carry brightness as seen from home already.
    const pri = (layer === 'sky' ? minAbsmag : minAbsmag + 5 * Math.log10(Math.max(d, 1e-3) / 10)) + this.offset[layer];
    this.heap.push({ layer, key, hash, pri });
  }

  // Call often; starts at most one download, only when nothing else is loading.
  tick() {
    if (this.busy || !this.heap.size || this.cache.full) return;
    if (this.fetcher.active > 0 || this.fetcher.queue.length > 0) return;
    const job = this.heap.pop();
    this.busy = true;
    this.fetcher
      .fetchToCache(job.layer, job.key, job.hash)
      .then((buf) => {
        if (!buf) return;
        this.stats.tiles++;
        for (const c of decodeHeader(buf).children) this._push(job.layer, job.key + c.digit, c.hash, c.minAbsmag);
      })
      .catch(() => {})
      .finally(() => {
        // A short breather between background downloads keeps the server and the page smooth.
        setTimeout(() => (this.busy = false), 150);
      });
  }
}
