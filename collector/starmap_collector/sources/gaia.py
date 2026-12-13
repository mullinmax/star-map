"""Gaia DR3 via the ESA archive TAP service, chunked over the sky.

Gaia source_ids encode a HEALPix level 12 (nested) pixel in their top bits, so
contiguous source_id ranges are contiguous patches of sky.  Each chunk is one
async query whose result is staged as its own parquet part, so an interrupted
run resumes where it stopped.

Stars are fetched in whole-magnitude bands (G 3 to 12, 12 to 13, ...).  Raising
STARMAP_GAIA_MAG_LIMIT only downloads the new, fainter bands; lowering it drops
the bands past the limit.  Distances come from Bailer-Jones et al. (2021).
"""

from __future__ import annotations

import json
import logging
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd

from .. import astro
from ..net import Tap

log = logging.getLogger(__name__)

HEALPIX12_PIXELS = 12 * 4**12
SOURCE_ID_PER_PIXEL = 2**35
TARGET_ROWS_PER_CHUNK = 400_000

# Approximate cumulative star counts N(G < m), used only to size the chunks.
_COUNTS = [(6, 5e3), (8, 4.5e4), (10, 4e5), (12, 3e6), (13, 8e6), (15, 5e7), (17, 2e8), (19, 6e8), (21, 1.8e9)]

QUERY = """
SELECT g.source_id, g.ra, g.dec, g.phot_g_mean_mag, g.bp_rp, g.parallax, g.parallax_over_error,
       d.r_med_geo, d.r_med_photogeo, ap.teff_gspphot, ap.radius_gspphot
FROM gaiadr3.gaia_source AS g
LEFT OUTER JOIN external.gaiaedr3_distance AS d ON d.source_id = g.source_id
LEFT OUTER JOIN gaiadr3.astrophysical_parameters AS ap ON ap.source_id = g.source_id
WHERE g.source_id >= {lo} AND g.source_id < {hi}
  AND g.phot_g_mean_mag >= {bright} AND g.phot_g_mean_mag < {faint}
"""


def expected_rows(mag_limit: float) -> float:
    mags, counts = zip(*_COUNTS)
    return float(10 ** np.interp(mag_limit, mags, np.log10(counts)))


def chunk_ranges(n: int):
    edges = np.linspace(0, HEALPIX12_PIXELS, n + 1).astype(np.int64)
    for i in range(n):
        yield i, int(edges[i]) * SOURCE_ID_PER_PIXEL, int(edges[i + 1]) * SOURCE_ID_PER_PIXEL


def g_to_v(g, bp_rp):
    """Gaia DR3 G to Johnson V (Riello et al. 2021 polynomial)."""
    c = np.asarray(bp_rp, dtype=np.float64)
    g_minus_v = -0.02704 + 0.01424 * c - 0.2156 * c**2 + 0.01426 * c**3
    v = np.asarray(g, dtype=np.float64) - np.nan_to_num(g_minus_v, nan=0.0)
    return v


def normalise_chunk(df: pd.DataFrame) -> pd.DataFrame:
    dist = df["r_med_photogeo"].fillna(df["r_med_geo"])
    plx_ok = (df["parallax_over_error"] > 5) & (df["parallax"] > 0)
    dist = dist.fillna(pd.Series(np.where(plx_ok, 1000.0 / df["parallax"], np.nan), index=df.index))
    df = df.assign(dist_pc=dist)
    df = df[np.isfinite(df["dist_pc"]) & (df["dist_pc"] > 0)]
    v = g_to_v(df["phot_g_mean_mag"], df["bp_rp"])
    teff = df["teff_gspphot"].fillna(pd.Series(astro.bprp_to_teff(df["bp_rp"].fillna(0.82)), index=df.index))
    ids = df["source_id"].astype("int64").astype(str)
    return pd.DataFrame(
        {
            "ra": df["ra"],
            "dec": df["dec"],
            "dist_pc": df["dist_pc"],
            "absmag": v - astro.distance_modulus(df["dist_pc"].to_numpy()),
            "teff": teff,
            "radius_rsun": df["radius_gspphot"],
            "source": "gaia",
            "source_id": ids,
            "name": "Gaia DR3 " + ids,
            "aliases": "Gaia DR3 " + ids,
        }
    )


# Gaia is a fixed data release: never refetch it on a timer, only when the settings change.
STATIC = True
PROGRESSIVE = True


def signature(cfg) -> str:
    return f"{cfg.gaia_bright_limit:g}-{cfg.gaia_mag_limit:g}"


def _band_part(lo: float, hi: float, i: int) -> str:
    return f"m{lo:g}-{hi:g}-{i:05d}"


def _band_glob(lo: float, hi: float) -> str:
    return f"stars-m{lo:g}-{hi:g}-*.parquet"


def band_chunks(cfg, lo: float, hi: float) -> int:
    if cfg.gaia_chunks > 0:
        return cfg.gaia_chunks
    rows = expected_rows(hi) - (expected_rows(lo) if lo > _COUNTS[0][0] else 0.0)
    return max(12, int(np.ceil(rows / TARGET_ROWS_PER_CHUNK)))


def band_edges(lo: float, hi: float) -> list[float]:
    """Split [lo, hi) into whole-magnitude bands so each finished band is a uniform depth."""
    edges = [lo]
    m = np.floor(lo) + 1
    while m < hi - 1e-9:
        if m > edges[-1] + 1e-9:
            edges.append(float(m))
        m += 1
    edges.append(hi)
    return edges


class BandState:
    """Which magnitude bands are staged, in staging/gaia/_bands.json."""

    def __init__(self, staging):
        self.staging = staging
        self.path = staging.dir / "_bands.json"
        self.bands: list[dict] = []
        if self.path.exists():
            self.bands = json.loads(self.path.read_text()).get("bands", [])
        self._migrate_legacy()

    def _migrate_legacy(self) -> None:
        """Older versions staged one band as stars-<i>.parquet with a _signature file."""
        legacy = self.staging.dir / "_signature"
        if not legacy.exists():
            return
        try:
            bright, faint, n = legacy.read_text().strip().split("-")
            lo, hi, n = float(bright), float(faint), int(n)
        except ValueError:
            log.warning("gaia: unreadable legacy signature, discarding old chunks")
            for p in self.staging.dir.glob("stars-*.parquet"):
                p.unlink()
            legacy.unlink()
            return
        done = True
        for i in range(n):
            old = self.staging.part_path("stars", i)
            if old.exists():
                old.replace(self.staging.part_path("stars", _band_part(lo, hi, i)))
            else:
                done = False
        self.bands = [{"lo": lo, "hi": hi, "chunks": n, "done": done}]
        legacy.unlink()
        self.save()
        log.info("gaia: kept previously staged G %g to %g chunks", lo, hi)

    def save(self) -> None:
        self.staging.dir.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"bands": self.bands}, indent=1))
        tmp.replace(self.path)

    def drop(self, band: dict) -> None:
        for p in self.staging.dir.glob(_band_glob(band["lo"], band["hi"])):
            p.unlink()
        self.bands.remove(band)

    def plan(self, cfg) -> list[dict]:
        """Reconcile staged bands with the settings and return the bands to download."""
        bright, faint = float(cfg.gaia_bright_limit), float(cfg.gaia_mag_limit)
        self.bands.sort(key=lambda b: b["lo"])
        cursor = bright
        for band in list(self.bands):
            # Keep a contiguous run of bands from the bright limit that fits under the faint limit.
            if band["lo"] == cursor and band["hi"] <= faint + 1e-9:
                cursor = band["hi"]
            else:
                log.info("gaia: discarding staged band G %g to %g", band["lo"], band["hi"])
                self.drop(band)
        edges = band_edges(cursor, faint) if cursor < faint - 1e-9 else []
        for lo, hi in zip(edges[:-1], edges[1:]):
            self.bands.append({"lo": lo, "hi": hi, "chunks": band_chunks(cfg, lo, hi), "done": False})
        self.save()
        return [b for b in self.bands if not b["done"]]

    def complete_parts(self) -> list:
        parts = []
        for band in self.bands:
            if band["done"]:
                parts += sorted(self.staging.dir.glob(_band_glob(band["lo"], band["hi"])))
        return parts


def staged_parts(staging) -> list:
    """Parquet parts of finished bands only, so a build never mixes in half a band."""
    if not staging.dir.exists():
        return []
    return BandState(staging).complete_parts()


def fetch(cfg, staging, sess, on_band=None) -> dict:
    tap = Tap(cfg.gaia_tap_url, sess)
    state = BandState(staging)
    todo = state.plan(cfg)
    if not todo:
        log.info("gaia: G %g to %g already staged", cfg.gaia_bright_limit, cfg.gaia_mag_limit)
    total = 0
    for band in todo:
        lo, hi, n = band["lo"], band["hi"], band["chunks"]
        missing = [(i, a, b) for i, a, b in chunk_ranges(n) if not staging.has_part("stars", _band_part(lo, hi, i))]
        log.info("gaia: band G %g to %g, %d of %d chunks to download", lo, hi, len(missing), n)
        done = n - len(missing)

        def one(chunk):
            i, a, b = chunk
            raw = tap.run_async(QUERY.format(lo=a, hi=b, bright=lo, faint=hi))
            return staging.write("stars", normalise_chunk(raw), part=_band_part(lo, hi, i))

        pool = ThreadPoolExecutor(max_workers=max(1, cfg.gaia_parallel))
        try:
            for rows in pool.map(one, missing):
                total += rows
                done += 1
                log.info("gaia band G %g to %g: chunk %d/%d, %d stars", lo, hi, done, n, rows)
        finally:
            # On failure, stop queued chunks; finished ones stay staged and the next run resumes.
            pool.shutdown(wait=True, cancel_futures=True)
        band["done"] = True
        state.save()
        if on_band:
            on_band(lo, hi)
    return {"stars_new": total, "bands": [[b["lo"], b["hi"]] for b in state.bands]}
