"""Gaia DR3 via the ESA archive TAP service, chunked over the sky.

Gaia source_ids encode a HEALPix level 12 (nested) pixel in their top bits, so
contiguous source_id ranges are contiguous patches of sky.  Each chunk is one
async query whose result is staged as its own parquet part, so an interrupted
run resumes where it stopped.  Distances come from Bailer-Jones et al. (2021).
"""

from __future__ import annotations

import logging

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


def chunk_count(cfg) -> int:
    if cfg.gaia_chunks > 0:
        return cfg.gaia_chunks
    return max(12, int(np.ceil(expected_rows(cfg.gaia_mag_limit) / TARGET_ROWS_PER_CHUNK)))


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


def fetch(cfg, staging, sess) -> dict:
    tap = Tap(cfg.gaia_tap_url, sess)
    n = chunk_count(cfg)
    signature = f"{cfg.gaia_bright_limit}-{cfg.gaia_mag_limit}-{n}"
    marker = staging.dir / "_signature"
    if marker.exists() and marker.read_text() != signature:
        log.info("gaia settings changed, discarding staged chunks")
        staging.reset()
    staging.dir.mkdir(parents=True, exist_ok=True)
    marker.write_text(signature)

    total = 0
    for i, lo, hi in chunk_ranges(n):
        if staging.has_part("stars", i):
            continue
        q = QUERY.format(lo=lo, hi=hi, bright=cfg.gaia_bright_limit, faint=cfg.gaia_mag_limit)
        raw = tap.run_async(q)
        rows = staging.write("stars", normalise_chunk(raw), part=i)
        total += rows
        log.info("gaia chunk %d/%d: %d stars", i + 1, n, rows)
    return {"stars_new": total, "chunks": n}
