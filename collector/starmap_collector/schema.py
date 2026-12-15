"""Normalised staging schemas shared by every source.

Each source writes parquet files into ``staging/<source>/`` named
``<layer>-<part>.parquet`` where layer is ``stars``, ``extended`` or ``planets``.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

STAR_COLUMNS = {
    "ra": "float64",  # deg, ICRS, epoch J2016 when known
    "dec": "float64",
    "dist_pc": "float64",
    "absmag": "float32",  # absolute V (approximately)
    "teff": "float32",  # kelvin, NaN if unknown
    "radius_rsun": "float32",  # NaN if unknown
    "source": "string",
    "source_id": "string",
    "name": "string",  # best display name, may be empty
    "aliases": "string",  # '|' separated catalogue designations
    "system_id": "string",  # links to planets staging, empty if none
    "vmag": "float32",  # apparent V, NaN if not staged (only needed when the distance is unknown)
    "plx_snr": "float32",  # the source's own parallax over its error; NaN = not from a parallax survey
    "cloud": "int8",  # Magellanic Cloud member: 1 LMC, 2 SMC, 0 none
}

EXTENDED_COLUMNS = {
    "ra": "float64",
    "dec": "float64",
    "dist_pc": "float64",
    "absmag": "float32",  # integrated absolute magnitude
    "teff": "float32",  # colour temperature used for tinting
    "radius_pc": "float32",  # semi-major axis radius
    "axis_ratio": "float32",  # minor / major
    "nx": "float32",  # disc normal, galactic frame
    "ny": "float32",
    "nz": "float32",
    "kind": "int16",  # see astro.KIND_*
    "source": "string",
    "source_id": "string",
    "name": "string",
    "aliases": "string",
}

PLANET_COLUMNS = {
    "system_id": "string",
    "name": "string",
    "source": "string",
    "a_au": "float64",
    "ecc": "float64",
    "incl_deg": "float64",
    "node_deg": "float64",
    "peri_deg": "float64",
    "mean_anom_deg": "float64",  # at J2000.0
    "period_days": "float64",
    "radius_earth": "float64",
    "mass_earth": "float64",
    "eq_temp": "float64",
    # Reference plane of the orbital elements, as galactic unit vectors.
    "ref_pole_x": "float64",
    "ref_pole_y": "float64",
    "ref_pole_z": "float64",
    "ref_x_x": "float64",
    "ref_x_y": "float64",
    "ref_x_z": "float64",
    "color": "string",  # optional hex colour hint
}

LAYER_SCHEMAS = {"stars": STAR_COLUMNS, "extended": EXTENDED_COLUMNS, "planets": PLANET_COLUMNS}


def normalise(df: pd.DataFrame, layer: str) -> pd.DataFrame:
    cols = LAYER_SCHEMAS[layer]
    out = pd.DataFrame(index=df.index)
    for c, dtype in cols.items():
        if c in df.columns:
            v = df[c]
        elif dtype == "string":
            v = pd.Series("", index=df.index)
        elif dtype.startswith("int"):
            v = pd.Series(0, index=df.index)
        else:
            v = pd.Series(np.nan, index=df.index)
        if dtype == "string":
            v = v.fillna("").astype(str)
        out[c] = v.astype(dtype)
    return out.reset_index(drop=True)


class Staging:
    """Writes and reads one source's staged parquet parts."""

    def __init__(self, root: Path, source: str):
        self.dir = root / source
        self.source = source

    def exists(self) -> bool:
        return (self.dir / "_COMPLETE").exists()

    def info(self) -> dict:
        marker = self.dir / "_COMPLETE"
        try:
            return json.loads(marker.read_text() or "{}")
        except (OSError, ValueError):
            return {}

    def age_days(self) -> float:
        marker = self.dir / "_COMPLETE"
        if not marker.exists():
            return float("inf")
        return (time.time() - marker.stat().st_mtime) / 86400.0

    def part_path(self, layer: str, part: str | int) -> Path:
        return self.dir / f"{layer}-{part}.parquet"

    def has_part(self, layer: str, part: str | int) -> bool:
        return self.part_path(layer, part).exists()

    def write(self, layer: str, df: pd.DataFrame, part: str | int = 0) -> int:
        self.dir.mkdir(parents=True, exist_ok=True)
        df = normalise(df, layer)
        path = self.part_path(layer, part)
        tmp = path.with_suffix(".tmp")
        df.to_parquet(tmp, index=False)
        tmp.replace(path)
        return len(df)

    def mark_complete(self, info: dict | None = None) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / "_COMPLETE").write_text(json.dumps(info or {}))

    def reset(self) -> None:
        if self.dir.exists():
            for p in self.dir.iterdir():
                if p.is_file():
                    p.unlink()

    def parts(self, layer: str) -> list[Path]:
        if not self.dir.exists():
            return []
        return sorted(self.dir.glob(f"{layer}-*.parquet"))

    def read(self, layer: str) -> pd.DataFrame:
        parts = self.parts(layer)
        if not parts:
            return normalise(pd.DataFrame(), layer)
        return pd.concat([pd.read_parquet(p) for p in parts], ignore_index=True)
