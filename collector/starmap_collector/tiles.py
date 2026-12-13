"""Binary tile encoding.  The format is documented in docs/tile-format.md and
decoded by web/client/src/tiles.js; keep the three in sync."""

from __future__ import annotations

import gzip
import hashlib
import struct

import numpy as np

MAGIC = b"SMT2"  # v2: absolute float64 positions
HEADER_SIZE = 240
KIND_STARS = 0
KIND_EXTENDED = 1

FLAG_HAS_PLANETS = 1
FLAG_NAMED = 2

_HEADER = struct.Struct("<4sBBBBII4d8f8I")  # magic, kind, level, childMask, pad, count, pad, center+half, child mins, child counts
assert _HEADER.size == 112


def tile_hash(raw: bytes) -> bytes:
    return hashlib.sha256(raw).digest()[:16]


def _header(kind: int, level: int, center, half: float, count: int, children: dict) -> bytes:
    mask = 0
    mins = [0.0] * 8
    counts = [0] * 8
    hashes = [b"\0" * 16] * 8
    for d, (cmin, ccount, chash) in children.items():
        mask |= 1 << d
        mins[d] = float(cmin)
        counts[d] = int(ccount)
        hashes[d] = chash
    head = _HEADER.pack(MAGIC, kind, level, mask, 0, count, 0, *map(float, center), float(half), *mins, *counts)
    return head + b"".join(hashes)


def _positions(xyz) -> bytes:
    # Absolute float64: float32 offsets lose up to ~1 kpc in the coarse, Gpc-sized tiles.
    return np.ascontiguousarray(xyz, dtype="<f8").tobytes()


def encode_stars(level, center, half, children, xyz, absmag, teff, flags) -> bytes:
    n = len(absmag)
    teff_u16 = np.clip(np.nan_to_num(teff, nan=5800.0), 0, 65535).astype(np.uint16)
    body = b"".join(
        [
            _positions(xyz),
            absmag.astype(np.float32).tobytes(),
            teff_u16.tobytes(),
            flags.astype(np.uint16).tobytes(),
        ]
    )
    return _header(KIND_STARS, level, center, half, n, children) + body


def encode_extended(level, center, half, children, xyz, absmag, radius, normal, axis_ratio, teff, kind) -> bytes:
    n = len(absmag)
    nrm = np.zeros((n, 4), dtype=np.int8)
    nrm[:, :3] = np.clip(np.round(np.nan_to_num(normal) * 127.0), -127, 127)
    nrm[:, 3] = np.clip(np.round(np.nan_to_num(axis_ratio, nan=1.0) * 127.0), 0, 127)
    teff_u16 = np.clip(np.nan_to_num(teff, nan=5500.0), 0, 65535).astype(np.uint16)
    kind_u8 = np.zeros((n, 2), dtype=np.uint8)
    kind_u8[:, 0] = kind.astype(np.uint8)
    body = b"".join(
        [
            _positions(xyz),
            absmag.astype(np.float32).tobytes(),
            np.nan_to_num(radius, nan=1.0).astype(np.float32).tobytes(),
            nrm.tobytes(),
            teff_u16.tobytes(),
            kind_u8.tobytes(),
        ]
    )
    return _header(KIND_EXTENDED, level, center, half, n, children) + body


def compress(raw: bytes) -> bytes:
    return gzip.compress(raw, compresslevel=6, mtime=0)


def decode_header(raw: bytes) -> dict:
    """Used by tests and tooling."""
    f = _HEADER.unpack_from(raw, 0)
    mask = f[3]
    hashes = [raw[112 + 16 * d : 128 + 16 * d] for d in range(8)]
    return {
        "magic": f[0],
        "kind": f[1],
        "level": f[2],
        "child_mask": mask,
        "count": f[5],
        "center": f[7:10],
        "half": f[10],
        "child_min_absmag": f[11:19],
        "child_count": f[19:27],
        "child_hash": hashes,
    }
