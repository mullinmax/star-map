// Tile fetching: memory -> browser cache (IndexedDB) -> peers -> server, with
// hash verification of anything that comes over the network.
//
// Each tile's expected hash comes from its parent's header (or /api/meta for
// a root), so any tile from any source can be checked before use.

import { tileHash } from './tiles.js';

const MAX_CONCURRENT = 8;

export class Fetcher {
  constructor(build, cache = null) {
    this.build = build;
    this.cache = cache;
    this.raw = new Map(); // tileId -> ArrayBuffer (uncompressed)
    this.p2p = null;
    this.queue = [];
    this.queued = new Map(); // tileId -> job still waiting in the queue
    this.active = 0;
    this.stats = { fromServer: 0, bytesFromServer: 0, fromCache: 0, hashFailures: 0 };
    this.canVerify = !!(globalThis.crypto && crypto.subtle);
  }

  // Anything on its way or waiting that the current view asked for (background
  // preloads, queued far behind everything else, do not count).
  get busy() {
    return this.active > 0 || this.queue.some((j) => j.priority < 50);
  }

  static id(layer, key) {
    return `${layer}/${key}`;
  }

  // Provider interface used by P2P to serve tiles to others.
  get(tileId) {
    return this.raw.get(tileId);
  }

  keys() {
    return [...this.raw.keys()];
  }

  forget(tileId) {
    this.raw.delete(tileId);
  }

  // priority: lower first.  Returns a promise of the raw ArrayBuffer.
  load(layer, key, hash, priority) {
    return new Promise((resolve, reject) => {
      const job = { layer, key, hash, priority, resolve, reject };
      this.queue.push(job);
      this.queued.set(Fetcher.id(layer, key), job);
      this._pump();
    });
  }

  // Keep a waiting download's place in the queue in step with the moving camera.
  prioritise(layer, key, priority) {
    const job = this.queued.get(Fetcher.id(layer, key));
    if (job) job.priority = priority;
  }

  cancel(predicate) {
    const keep = [];
    for (const job of this.queue) {
      if (predicate(job.layer, job.key)) {
        this.queued.delete(Fetcher.id(job.layer, job.key));
        job.reject(new Error('cancelled'));
      } else keep.push(job);
    }
    this.queue = keep;
  }

  _pump() {
    if (this.active >= MAX_CONCURRENT || !this.queue.length) return;
    this.queue.sort((a, b) => a.priority - b.priority);
    while (this.active < MAX_CONCURRENT && this.queue.length) {
      const job = this.queue.shift();
      this.queued.delete(Fetcher.id(job.layer, job.key));
      this.active++;
      this._fetch(job)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this._pump();
        });
    }
  }

  async _verify(buf, hash) {
    if (!this.canVerify || !hash) return true;
    return (await tileHash(buf)) === hash;
  }

  async _fetch({ layer, key, hash }) {
    const id = Fetcher.id(layer, key);
    const cached = this.raw.get(id);
    if (cached) return cached;
    const stored = await this.cache?.get(hash);
    if (stored) {
      this.stats.fromCache++;
      return this._keep(id, stored);
    }
    const buf = await this._network(layer, key, hash);
    this.cache?.put(hash, buf);
    return this._keep(id, buf);
  }

  async _network(layer, key, hash) {
    const id = Fetcher.id(layer, key);
    if (this.p2p && this.canVerify) {
      const buf = await this.p2p.request(id);
      if (buf && (await this._verify(buf, hash))) return buf;
      if (buf) this.stats.hashFailures++;
    }
    const res = await fetch(`/api/${this.build}/tile/${layer}/${key}`);
    if (!res.ok) throw new Error(`tile ${id}: HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (!(await this._verify(buf, hash))) {
      this.stats.hashFailures++;
      throw new Error(`tile ${id}: hash mismatch`);
    }
    this.stats.fromServer++;
    this.stats.bytesFromServer += buf.byteLength;
    return buf;
  }

  // Background prefetch: make sure a tile is in the browser cache without keeping it
  // in memory.  Returns the tile bytes (for its header), or null.
  async fetchToCache(layer, key, hash) {
    const mem = this.raw.get(Fetcher.id(layer, key));
    if (mem) return mem;
    const stored = await this.cache?.get(hash);
    if (stored) return stored;
    if (!this.cache?.db) return null;
    const buf = await this._network(layer, key, hash);
    this.cache.put(hash, buf, true);
    return buf;
  }

  _keep(id, buf) {
    this.raw.set(id, buf);
    this.p2p?.announce(id);
    return buf;
  }
}
