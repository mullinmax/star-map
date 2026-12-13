"""Out-of-core spatial bucketing.

Rows are streamed in and appended to the leaf bucket containing them.  When a
bucket grows past ``max_rows`` it is split into its eight children on disk.
The final leaf buckets become the SQLite shards, so memory use is bounded by
the shard size no matter how large the catalogue is.
"""

from __future__ import annotations

import logging
import shutil
from pathlib import Path

import numpy as np
import pandas as pd

from .octree import MAX_DEPTH, key_bounds, octant

log = logging.getLogger(__name__)


class BucketStore:
    def __init__(self, root: Path, root_half: float, max_rows: int):
        self.root = root
        self.root_half = root_half
        self.max_rows = max_rows
        if root.exists():
            shutil.rmtree(root)
        root.mkdir(parents=True)
        self.leaves: dict[str, int] = {"r": 0}  # leaf key -> row count
        self.internal: set[str] = set()
        self._seq = 0
        self.dropped = 0

    def _dir(self, key: str) -> Path:
        return self.root / key

    def _write(self, key: str, df: pd.DataFrame) -> None:
        d = self._dir(key)
        d.mkdir(exist_ok=True)
        self._seq += 1
        df.to_parquet(d / f"{self._seq:09d}.parquet", index=False)
        self.leaves[key] += len(df)

    def _route(self, xyz: np.ndarray) -> np.ndarray:
        """Leaf key for each row, by descending through internal nodes."""
        keys = np.full(len(xyz), "r", dtype=object)
        frontier = ["r"] if "r" in self.internal else []
        while frontier:
            nxt = []
            for key in frontier:
                sel = np.nonzero(keys == key)[0]
                if len(sel) == 0:
                    continue
                center, _ = key_bounds(key, self.root_half)
                kids = np.array([key + str(d) for d in range(8)], dtype=object)
                oct_ = octant(xyz[sel], center)
                keys[sel] = kids[oct_]
                nxt.extend(k for k in kids[np.unique(oct_)] if k in self.internal)
            frontier = nxt
        return keys

    def add(self, df: pd.DataFrame) -> None:
        if len(df) == 0:
            return
        xyz = df[["x", "y", "z"]].to_numpy()
        inside = np.all(np.abs(xyz) < self.root_half, axis=1)
        if not inside.all():
            self.dropped += int((~inside).sum())
            df, xyz = df[inside], xyz[inside]
        keys = self._route(xyz)
        for key in np.unique(keys):
            if key not in self.leaves:
                self.leaves[key] = 0
            self._write(key, df[keys == key])
            if self.leaves[key] > self.max_rows and len(key) - 1 < MAX_DEPTH - 8:
                self._split(key)

    def _split(self, key: str) -> None:
        df = self.read(key)
        shutil.rmtree(self._dir(key))
        del self.leaves[key]
        self.internal.add(key)
        center, _ = key_bounds(key, self.root_half)
        oct_ = octant(df[["x", "y", "z"]].to_numpy(), center)
        for d in range(8):
            sub = df[oct_ == d]
            if len(sub):
                child = key + str(d)
                self.leaves[child] = 0
                self._write(child, sub)
        log.debug("split bucket %s (%d rows)", key, len(df))
        for d in range(8):
            child = key + str(d)
            if self.leaves.get(child, 0) > self.max_rows:
                self._split(child)

    def read(self, key: str) -> pd.DataFrame:
        files = sorted(self._dir(key).glob("*.parquet"))
        return pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)

    def shard_keys(self) -> list[str]:
        return sorted(k for k, n in self.leaves.items() if n > 0)
