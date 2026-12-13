// Binary tile decoder. Mirrors collector/starmap_collector/tiles.py and
// docs/tile-format.md; keep all three in sync.

export const HEADER_SIZE = 240;
export const KIND_STARS = 0;
export const KIND_EXTENDED = 1;
export const FLAG_HAS_PLANETS = 1;
export const FLAG_NAMED = 2;

const MAGIC = 0x32544d53; // "SMT2" little endian

export function decodeHeader(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('bad tile magic');
  const kind = dv.getUint8(4);
  const level = dv.getUint8(5);
  const childMask = dv.getUint8(6);
  const count = dv.getUint32(8, true);
  const center = [dv.getFloat64(16, true), dv.getFloat64(24, true), dv.getFloat64(32, true)];
  const half = dv.getFloat64(40, true);
  const children = [];
  for (let d = 0; d < 8; d++) {
    if (!(childMask & (1 << d))) continue;
    children.push({
      digit: d,
      minAbsmag: dv.getFloat32(48 + 4 * d, true),
      count: dv.getUint32(80 + 4 * d, true),
      hash: hex(new Uint8Array(buf, 112 + 16 * d, 16)),
    });
  }
  return { kind, level, childMask, count, center, half, children };
}

export function decodeTile(buf) {
  const h = decodeHeader(buf);
  const n = h.count;
  let off = HEADER_SIZE;
  const take = (Ctor, len) => {
    const arr = new Ctor(buf, off, len);
    off += len * Ctor.BYTES_PER_ELEMENT;
    return arr;
  };
  if (h.kind === KIND_STARS) {
    h.positions = take(Float64Array, 3 * n);
    h.absmag = take(Float32Array, n);
    h.teff = take(Uint16Array, n);
    h.flags = take(Uint16Array, n);
  } else {
    h.positions = take(Float64Array, 3 * n);
    h.absmag = take(Float32Array, n);
    h.radius = take(Float32Array, n);
    h.normal = take(Int8Array, 4 * n); // nx, ny, nz, axisRatio (all /127)
    h.teff = take(Uint16Array, n);
    h.kind = take(Uint8Array, 2 * n); // kind, padding
  }
  return h;
}

// Split absolute float64 coordinates into high and low float32 parts so the GPU
// can compute camera relative positions without losing precision at any scale.
export function splitHiLo(f64) {
  const hi = new Float32Array(f64.length);
  const lo = new Float32Array(f64.length);
  for (let i = 0; i < f64.length; i++) {
    hi[i] = f64[i];
    lo[i] = f64[i] - hi[i];
  }
  return { hi, lo };
}

export function hex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export async function tileHash(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return hex(new Uint8Array(digest, 0, 16));
}

// Geometry helpers for octree keys ("r" root, then one octant digit per level).
export function keyBounds(key, rootHalf) {
  const c = [0, 0, 0];
  let h = rootHalf;
  for (let i = 1; i < key.length; i++) {
    const d = key.charCodeAt(i) - 48;
    h /= 2;
    c[0] += d & 1 ? h : -h;
    c[1] += d & 2 ? h : -h;
    c[2] += d & 4 ? h : -h;
  }
  return { center: c, half: h };
}

export function keyForPoint(p, rootHalf, depth) {
  let key = 'r';
  const c = [0, 0, 0];
  let h = rootHalf;
  for (let i = 0; i < depth; i++) {
    let d = 0;
    if (p[0] >= c[0]) d |= 1;
    if (p[1] >= c[1]) d |= 2;
    if (p[2] >= c[2]) d |= 4;
    h /= 2;
    c[0] += d & 1 ? h : -h;
    c[1] += d & 2 ? h : -h;
    c[2] += d & 4 ? h : -h;
    key += d;
  }
  return key;
}

export function distToBox(p, center, half) {
  const dx = Math.max(Math.abs(p[0] - center[0]) - half, 0);
  const dy = Math.max(Math.abs(p[1] - center[1]) - half, 0);
  const dz = Math.max(Math.abs(p[2] - center[2]) - half, 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
