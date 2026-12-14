// Persistent tile cache in IndexedDB, keyed by tile content hash.
//
// Tiles are immutable and named by their hash, so a cached tile stays valid
// across collector rebuilds whenever its content did not change.  The cache
// is bounded (half the browser's quota for this site, at most MAX_BYTES) and
// evicts least recently used tiles; tiles near home are kept longest.

const DB_NAME = 'starmap-tiles';
const MAX_BYTES = 8e9;
const HOME_BONUS_MS = 30 * 86400e3; // home bubble tiles count as used 30 days in the future

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class TileCache {
  constructor() {
    this.db = null;
    this.bytes = 0;
    this.limit = 0;
    this.writes = 0;
    this.ready = this._open().catch((err) => {
      console.warn('tile cache unavailable', err);
      this.db = null;
    });
  }

  async _open() {
    if (!globalThis.indexedDB) return;
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('tiles'); // hash -> ArrayBuffer
      const meta = db.createObjectStore('meta', { keyPath: 'hash' }); // {hash, size, t}
      meta.createIndex('t', 't');
    };
    this.db = await req(open);
    navigator.storage?.persist?.().catch(() => {});
    await this._measure();
  }

  async _measure() {
    const est = (await navigator.storage?.estimate?.()) ?? {};
    this.limit = Math.min(MAX_BYTES, (est.quota ?? 2e9) * 0.5);
    this.bytes = est.usage ?? this.bytes;
  }

  get full() {
    return !this.db || this.bytes + (this.pendingBytes ?? 0) > this.limit * 0.9;
  }

  async get(hash) {
    if (!this.db || !hash) return null;
    const waiting = this.pending?.get(hash);
    if (waiting) return waiting.buf;
    try {
      // Read only, so lookups run in parallel; the "last used" times are written in batches.
      const buf = await req(this.db.transaction('tiles').objectStore('tiles').get(hash));
      if (buf) this._touch(hash);
      return buf ?? null;
    } catch {
      return null;
    }
  }

  _touch(hash) {
    this.touched ??= new Set();
    this.touched.add(hash);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this._flushTouches(), 5000);
  }

  async _flushTouches() {
    this.flushTimer = null;
    const hashes = [...this.touched];
    this.touched.clear();
    try {
      const tx = this.db.transaction('meta', 'readwrite');
      const meta = tx.objectStore('meta');
      const now = Date.now();
      for (const h of hashes) {
        const r = meta.get(h);
        r.onsuccess = () => {
          const m = r.result;
          if (m && m.t < now) {
            m.t = now;
            meta.put(m);
          }
        };
      }
    } catch {
      /* best effort */
    }
  }

  async has(hash) {
    if (!this.db || !hash) return false;
    if (this.pending?.has(hash)) return true;
    try {
      return (await req(this.db.transaction('meta').objectStore('meta').count(hash))) > 0;
    } catch {
      return false;
    }
  }

  // Writes are batched and done after a quiet spell, because a write transaction
  // holds up every lookup queued behind it while tiles are streaming in.
  put(hash, buf, home = false) {
    if (!this.db || !hash) return;
    this.pending ??= new Map();
    if (this.pending.has(hash)) return;
    this.pending.set(hash, { buf, home });
    this.pendingBytes = (this.pendingBytes ?? 0) + buf.byteLength;
    clearTimeout(this.writeTimer);
    // Flush soon when the batch is large, otherwise once loading pauses for a moment.
    this.writeTimer = setTimeout(() => this._flushWrites(), this.pendingBytes > 64e6 ? 0 : 1500);
  }

  async _flushWrites() {
    if (!this.pending?.size) return;
    const batch = this.pending;
    this.pending = new Map();
    this.pendingBytes = 0;
    try {
      const tx = this.db.transaction(['tiles', 'meta'], 'readwrite');
      const tiles = tx.objectStore('tiles');
      const meta = tx.objectStore('meta');
      const now = Date.now();
      let bytes = 0;
      for (const [hash, { buf, home }] of batch) {
        tiles.put(buf, hash);
        meta.put({ hash, size: buf.byteLength, t: now + (home ? HOME_BONUS_MS : 0) });
        bytes += buf.byteLength;
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      this.bytes += bytes;
      this.writes += batch.size;
      await this._measure();
      if (this.bytes > this.limit) await this._evict();
    } catch (err) {
      if (err?.name === 'QuotaExceededError') await this._evict();
    }
  }

  async _evict() {
    const target = this.limit * 0.8;
    const tx = this.db.transaction(['tiles', 'meta'], 'readwrite');
    const tiles = tx.objectStore('tiles');
    const cursorReq = tx.objectStore('meta').index('t').openCursor();
    await new Promise((resolve) => {
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c || this.bytes <= target) return resolve();
        tiles.delete(c.value.hash);
        this.bytes -= c.value.size;
        c.delete();
        c.continue();
      };
      cursorReq.onerror = resolve;
    });
    await this._measure();
  }
}
