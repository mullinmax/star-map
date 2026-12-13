// Tile fetching: memory cache -> peers -> server, with hash verification.
//
// Each tile's expected hash comes from its parent's header (or /api/meta for
// a root), so any tile from any source can be checked before use.

import { tileHash } from './tiles.js';

const MAX_CONCURRENT = 8;

export class Fetcher {
  constructor(build) {
    this.build = build;
    this.raw = new Map(); // tileId -> ArrayBuffer (uncompressed)
    this.p2p = null;
    this.queue = [];
    this.active = 0;
    this.stats = { fromServer: 0, bytesFromServer: 0, hashFailures: 0 };
    this.canVerify = !!(globalThis.crypto && crypto.subtle);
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
      this.queue.push({ layer, key, hash, priority, resolve, reject });
      this._pump();
    });
  }

  reprioritise(fn) {
    for (const job of this.queue) job.priority = fn(job.layer, job.key, job.priority);
  }

  cancel(predicate) {
    const keep = [];
    for (const job of this.queue) {
      if (predicate(job.layer, job.key)) job.reject(new Error('cancelled'));
      else keep.push(job);
    }
    this.queue = keep;
  }

  _pump() {
    if (this.active >= MAX_CONCURRENT || !this.queue.length) return;
    this.queue.sort((a, b) => a.priority - b.priority);
    while (this.active < MAX_CONCURRENT && this.queue.length) {
      const job = this.queue.shift();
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
    if (this.p2p && this.canVerify) {
      const buf = await this.p2p.request(id);
      if (buf && (await this._verify(buf, hash))) return this._keep(id, buf);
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
    return this._keep(id, buf);
  }

  _keep(id, buf) {
    this.raw.set(id, buf);
    this.p2p?.announce(id);
    return buf;
  }
}
