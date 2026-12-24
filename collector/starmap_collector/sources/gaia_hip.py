"""Gaia DR3 to Hipparcos-2 official cross-match, with both catalogues' parallaxes.

The Gaia team publishes which Gaia source is each Hipparcos star
(gaiadr3.hipparcos2_best_neighbour), worked out from both catalogues' positions,
proper motions and errors.  Matching on that list is better than matching on our
own, so Gaia rows get their HIP number from it and HYG rows are joined by that
number instead of by distance.

The table also carries each catalogue's parallax and its error.  For every
matched star the build keeps whichever parallax is more precise (Hipparcos
wins for some of the brightest stars, where Gaia saturates), and the Hipparcos
V magnitude, which is measured directly rather than converted from Gaia G.

This is about 100,000 rows, fetched once (a fixed release) in a few small jobs.
It is fetched automatically whenever the ``gaia`` source is enabled.
"""

from __future__ import annotations

import logging

import numpy as np
import pandas as pd

from .. import astro
from ..net import Tap, TapTimeout

log = logging.getLogger(__name__)

STATIC = True
FILE = "hip_xmatch.parquet"
HIP_MAX = 120_500  # Hipparcos numbers run 1 to 120404
CHUNKS = 4
MIN_PARALLAX_OVER_ERROR = 5.0  # same bar as the plain 1/parallax fallback for Gaia

QUERY = """
SELECT x.source_id, x.original_ext_source_id AS hip, g.parallax, g.parallax_error,
       h.plx AS hip_plx, h.e_plx AS hip_e_plx
FROM gaiadr3.hipparcos2_best_neighbour AS x
JOIN gaiadr3.gaia_source AS g ON g.source_id = x.source_id
LEFT OUTER JOIN public.hipparcos_newreduction AS h ON h.hip = x.original_ext_source_id
WHERE x.original_ext_source_id >= {lo} AND x.original_ext_source_id < {hi}
"""

COLUMNS = ["source_id", "hip", "parallax", "parallax_error", "hip_plx", "hip_e_plx"]


def signature(cfg) -> str:
    return "dr3-hip2-v1"


def fetch_range(tap, lo: int, hi: int, depth: int = 0, query: str = QUERY) -> pd.DataFrame:
    try:
        return tap.run_async(query.format(lo=lo, hi=hi))
    except TapTimeout:
        if hi - lo < 2 or depth > 8:
            raise
        log.info("gaia_hip: HIP %d..%d timed out, splitting", lo, hi)
        mid = (lo + hi) // 2
        parts = [fetch_range(tap, lo, mid, depth + 1, query), fetch_range(tap, mid, hi, depth + 1, query)]
        return pd.concat(parts, ignore_index=True)


def fetch_all(tap, query: str) -> pd.DataFrame:
    edges = np.linspace(1, HIP_MAX, CHUNKS + 1).astype(int)
    frames = [fetch_range(tap, int(a), int(b), query=query) for a, b in zip(edges[:-1], edges[1:])]
    return pd.concat(frames, ignore_index=True)


def fetch(cfg, staging, sess) -> dict:
    tap = Tap(cfg.gaia_tap_url, sess, pause=cfg.gaia_pause)
    if cfg.gaia_user and cfg.gaia_password:
        tap.login(cfg.gaia_user, cfg.gaia_password)
    df = fetch_all(tap, QUERY)
    df = df[[c for c in COLUMNS if c in df.columns]].copy()
    df["source_id"] = df["source_id"].astype("int64")
    df["hip"] = df["hip"].astype("int64")
    for c in ("parallax", "parallax_error", "hip_plx", "hip_e_plx"):
        df[c] = pd.to_numeric(df[c], errors="coerce").astype("float64")
    staging.dir.mkdir(parents=True, exist_ok=True)
    tmp = staging.dir / (FILE + ".tmp")
    df.to_parquet(tmp, index=False)
    tmp.replace(staging.dir / FILE)
    log.info("gaia_hip: %d official Gaia to Hipparcos matches", len(df))
    return {"matches": len(df)}


def load(staging) -> pd.DataFrame | None:
    path = staging.dir / FILE
    if not staging.exists() or not path.exists():
        return None
    return pd.read_parquet(path)


def hip_more_precise(xm: pd.DataFrame) -> np.ndarray:
    """True where the Hipparcos parallax has the smaller relative error, and measures a distance."""
    g_rel = np.where(xm["parallax"] > 0, xm["parallax_error"] / xm["parallax"], np.inf)
    h_rel = np.where(xm["hip_plx"] > 0, xm["hip_e_plx"] / xm["hip_plx"], np.inf)
    g_rel = np.nan_to_num(g_rel, nan=np.inf)
    h_rel = np.nan_to_num(h_rel, nan=np.inf)
    return (h_rel < g_rel) & (h_rel < 1.0 / MIN_PARALLAX_OVER_ERROR)


def apply(part: pd.DataFrame, xm: pd.DataFrame) -> pd.DataFrame:
    """Tag Gaia rows with their official HIP number and use the more precise parallax."""
    if xm is None or len(xm) == 0 or len(part) == 0:
        return part
    sid = pd.to_numeric(part["source_id"], errors="coerce")
    lookup = xm.drop_duplicates("source_id").set_index("source_id")
    hit = sid.isin(lookup.index).to_numpy()
    if not hit.any():
        return part
    part = part.copy()
    rows = lookup.loc[sid[hit].astype("int64").to_numpy()]
    hip_alias = ("HIP " + rows["hip"].astype("int64").astype(str)).to_numpy()
    aliases = part["aliases"].to_numpy(dtype=object)
    aliases[hit] = [f"{a}|{h}" if a else h for a, h in zip(aliases[hit], hip_alias)]
    part["aliases"] = aliases

    use_hip = hip_more_precise(rows.reset_index())
    if use_hip.any():
        idx = np.nonzero(hit)[0][use_hip]
        old = part["dist_pc"].to_numpy()[idx]
        new = 1000.0 / rows["hip_plx"].to_numpy()[use_hip]
        absmag = part["absmag"].to_numpy(np.float64).copy()
        # Keep the apparent brightness; only the distance changes.
        app = absmag[idx] + astro.distance_modulus(old)
        if "vmag" in part.columns:  # stars without a distance of their own have no absolute magnitude
            app = np.where(np.isfinite(app), app, part["vmag"].to_numpy(np.float64)[idx])
        absmag[idx] = app - astro.distance_modulus(new)
        dist = part["dist_pc"].to_numpy(np.float64).copy()
        dist[idx] = new
        part["dist_pc"] = dist
        if "plx_snr" in part.columns:
            snr = part["plx_snr"].to_numpy(np.float64).copy()
            snr[idx] = (rows["hip_plx"] / rows["hip_e_plx"]).to_numpy()[use_hip]
            part["plx_snr"] = snr.astype(part["plx_snr"].dtype)
        part["absmag"] = absmag.astype(part["absmag"].dtype)
    return part
