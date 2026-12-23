"""Gaia DR4 from ESA's bulk files, one sky region at a time.

DR4's gaia_source (2.0 billion rows, 586 GB) is published as Parquet files behind
a CDN, so no archive queries are needed.  ``_MD5SUM.txt`` lists every file:

    <md5>  ./data/region=0101/sector_001/GaiaSource_0101_001_002.parquet

A region is one nested HEALPix pixel.  Its name is the base pixel (0 to b, one hex
digit) followed by one digit 0 to 3 per level, and Gaia source_ids start with the
same pixel, so a region is one contiguous source_id range.

Differences from DR3 handled here:

* the published parallax bias (tentative_parallax_bias, mas) is subtracted;
* distances are 1 / parallax and only given where the parallax is at least
  MIN_SNR times its error; the other stars keep direction and brightness only;
* source_ids are not comparable with DR3 ones, so stars are never joined on them.

So far only the ``trial-dr4`` command uses this; the map is still built from DR3.
"""

from __future__ import annotations

import hashlib
import logging
import re
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from .. import astro
from ..net import download, retry
from . import gaia_mc
from .gaia import SOURCE_ID_PER_PIXEL, g_to_v

log = logging.getLogger(__name__)

MIN_SNR = 5.0
COLUMNS = [
    "source_id", "ra", "dec", "parallax", "parallax_error", "tentative_parallax_bias",
    "pmra", "pmdec", "phot_g_mean_mag", "bp_rp", "teff", "unreliable_astrometry",
]
REQUIRED = {"source_id", "ra", "dec", "parallax", "parallax_error", "phot_g_mean_mag", "bp_rp"}

_LINE = re.compile(r"^([0-9a-f]{32})\s+\*?(?:\./)?(data/region=([0-9a-f][0-3]*)/\S+\.parquet)$")


def parse_listing(text: str) -> dict[str, list[tuple[str, str]]]:
    """Region name -> [(relative path, md5)], from _MD5SUM.txt."""
    regions: dict[str, list[tuple[str, str]]] = {}
    for line in text.splitlines():
        m = _LINE.match(line.strip())
        if m:
            regions.setdefault(m.group(3), []).append((m.group(2), m.group(1)))
    return regions


def list_regions(base_url: str, sess) -> dict[str, list[tuple[str, str]]]:
    def _go():
        r = sess.get(f"{base_url.rstrip('/')}/_MD5SUM.txt", timeout=120)
        r.raise_for_status()
        return r.text

    regions = parse_listing(retry(_go))
    if not regions:
        raise RuntimeError("the DR4 file list has no region files in the expected layout")
    return regions


def region_range(name: str) -> tuple[int, int]:
    """source_id range [lo, hi) of a region."""
    base = int(name[0], 16)
    level = len(name) - 1
    if base > 11 or level > 12:
        raise ValueError(f"not a HEALPix region name: {name!r}")
    pixel = base * 4**level + (int(name[1:], 4) if level else 0)
    width = 4 ** (12 - level) * SOURCE_ID_PER_PIXEL
    return pixel * width, (pixel + 1) * width


def _md5(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch_file(base_url: str, rel: str, md5: str, dest: Path, sess) -> float:
    """Download one file and check it against its published checksum.  Returns the seconds it took."""
    t0 = time.monotonic()
    download(f"{base_url.rstrip('/')}/{rel}", dest, sess)
    took = time.monotonic() - t0
    if _md5(dest) != md5:
        dest.unlink()
        raise RuntimeError(f"{rel}: checksum does not match ESA's list")
    return took


def supports_ranges(base_url: str, rel: str, sess) -> bool:
    """Whether the server can send part of a file, so unused columns could be skipped."""
    with sess.get(f"{base_url.rstrip('/')}/{rel}", headers={"Range": "bytes=0-3"}, stream=True, timeout=60) as r:
        return r.status_code == 206


def read_raw(path: Path) -> pd.DataFrame:
    """The columns the map uses; optional ones that are absent are filled with NaN."""
    names = set(pq.ParquetFile(path).schema_arrow.names)
    missing = REQUIRED - names
    if missing:
        raise RuntimeError(f"{path.name} lacks the columns {', '.join(sorted(missing))}")
    # partitioning=None: "region=..." in the path is not a column.
    df = pq.read_table(path, columns=[c for c in COLUMNS if c in names], partitioning=None).to_pandas()
    for c in COLUMNS:
        if c not in df.columns:
            df[c] = np.nan
    return df


def used_bytes(path: Path) -> int:
    """Compressed size of the columns the map uses, within one file."""
    meta = pq.ParquetFile(path).metadata
    total = 0
    for g in range(meta.num_row_groups):
        rg = meta.row_group(g)
        for c in range(rg.num_columns):
            col = rg.column(c)
            if col.path_in_schema in COLUMNS:
                total += col.total_compressed_size
    return total


def parallax(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    """Bias corrected parallax (mas) and its ratio to the published error."""
    plx = pd.to_numeric(df["parallax"], errors="coerce").to_numpy(np.float64)
    bias = pd.to_numeric(df["tentative_parallax_bias"], errors="coerce").fillna(0.0).to_numpy(np.float64)
    err = pd.to_numeric(df["parallax_error"], errors="coerce").to_numpy(np.float64)
    plx = plx - bias
    with np.errstate(divide="ignore", invalid="ignore"):
        return plx, plx / err


def normalise(df: pd.DataFrame, clouds: dict | None = None) -> pd.DataFrame:
    """Rows in the same staged format as the DR3 source."""
    ok = np.isfinite(df["ra"]) & np.isfinite(df["dec"]) & np.isfinite(df["phot_g_mean_mag"])
    df = df[ok].reset_index(drop=True)
    plx, snr = parallax(df)
    dist = np.full(len(df), np.nan)
    good = (snr >= MIN_SNR) & (plx > 0)
    dist[good] = 1000.0 / plx[good]
    v = g_to_v(df["phot_g_mean_mag"], df["bp_rp"])
    teff = pd.to_numeric(df["teff"], errors="coerce")
    teff = teff.fillna(pd.Series(astro.bprp_to_teff(df["bp_rp"].fillna(0.82)), index=df.index))
    ids = df["source_id"].astype("int64").astype(str)
    return pd.DataFrame(
        {
            "ra": df["ra"],
            "dec": df["dec"],
            "dist_pc": dist,
            "absmag": v - astro.distance_modulus(dist),
            "teff": teff,
            "radius_rsun": np.nan,
            "source": "gaia",
            "source_id": ids,
            "name": "Gaia DR4 " + ids,
            "aliases": "Gaia DR4 " + ids,
            "vmag": v,
            "plx_snr": snr,
            "cloud": gaia_mc.classify(df.assign(parallax_over_error=snr), clouds),
        }
    )
