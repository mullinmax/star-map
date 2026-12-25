"""Magellanic Cloud membership, following Gaia Collaboration, Luri et al. (2021).

Stars in the Clouds are too far for Gaia to measure a parallax, and the
Bailer-Jones distances assume every star belongs to the Milky Way, so on their
own these stars would land a few kpc away in a spike pointing at the Clouds.

Gaia EDR3 paper "Structure and properties of the Magellanic Clouds"
(A&A 649, A7, Sect. 2.2) selects members by:

* a base cone: 20 deg around (81.28, -69.78) for the LMC, 11 deg around
  (12.80, -73.15) for the SMC, G < 20.5, with a parallax;
* parallax consistent with zero: parallax_over_error < 5;
* proper motion inside the 99% region of the Cloud's own motion:
  mu'^T Sigma^-1 mu' < 9.21, with mu' the orthographic proper motion relative
  to the Cloud's median and Sigma its covariance, both measured from stars
  within 5 deg (LMC) or 1.5 deg (SMC) with G < 19, then re-measured once on
  the stars that pass.

This module measures the median and covariance from a random subsample
(random_index) of those inner stars and stages them; the Gaia download then
labels every member it fetches.  The paper's small per-star parallax
correction of the proper motions (Sect. 2.2, step 5) is left out.

Members are placed at their Cloud's measured distance, from detached eclipsing
binaries: LMC 49.59 kpc (Pietrzynski et al. 2019, Nature 567, 200), SMC
62.44 kpc (Graczyk et al. 2020, ApJ 904, 13).
"""

from __future__ import annotations

import json
import logging

import numpy as np
import pandas as pd

from ..net import Tap

log = logging.getLogger(__name__)

STATIC = True
FILE = "clouds.json"

# id: (name, ra0, dec0, base radius deg, inner radius deg, distance pc)
CLOUDS = {
    1: ("LMC", 81.28, -69.78, 20.0, 5.0, 49_590.0),
    2: ("SMC", 12.80, -73.15, 11.0, 1.5, 62_440.0),
}
G_LIMIT = 20.5
INNER_G_LIMIT = 19.0
MAX_PLX_SNR = 5.0
CHI2_99 = 9.21
# About 5% of Gaia: plenty of stars for a median and a 2x2 covariance, in one small job.
RANDOM_INDEX_BELOW = 100_000_000

QUERY = """
SELECT ra, dec, pmra, pmdec
FROM {table}
WHERE 1 = CONTAINS(POINT('ICRS', ra, dec), CIRCLE('ICRS', {ra0}, {dec0}, {r}))
  AND random_index < {rnd} AND phot_g_mean_mag < {g}
  AND parallax_over_error < {snr} AND pmra IS NOT NULL
"""


def signature(cfg) -> str:
    return "luri2021-v1"


def orthographic(ra, dec, pmra, pmdec, ra0, dec0):
    """Orthographic sky position (x, y) and proper motion (mu_x, mu_y) about (ra0, dec0).

    Gaia Collaboration, Helmi et al. (2018), Eq. 2; used by Luri et al. (2021).
    """
    a, d = np.radians(np.asarray(ra, np.float64)), np.radians(np.asarray(dec, np.float64))
    a0, d0 = np.radians(ra0), np.radians(dec0)
    da = a - a0
    x = np.cos(d) * np.sin(da)
    y = np.sin(d) * np.cos(d0) - np.cos(d) * np.sin(d0) * np.cos(da)
    pmra = np.asarray(pmra, np.float64)
    pmdec = np.asarray(pmdec, np.float64)
    mux = pmra * np.cos(da) - pmdec * np.sin(d) * np.sin(da)
    muy = pmra * np.sin(d0) * np.sin(da) + pmdec * (np.cos(d) * np.cos(d0) + np.sin(d) * np.sin(d0) * np.cos(da))
    return x, y, mux, muy


def _chi2(mux, muy, med, cov):
    inv = np.linalg.inv(np.asarray(cov))
    dx, dy = mux - med[0], muy - med[1]
    return inv[0, 0] * dx * dx + 2 * inv[0, 1] * dx * dy + inv[1, 1] * dy * dy


def fit_motion(sample: pd.DataFrame, ra0: float, dec0: float, inner_deg: float) -> dict:
    """Median and covariance of the Cloud's orthographic proper motion, refined once."""
    x, y, mux, muy = orthographic(sample["ra"], sample["dec"], sample["pmra"], sample["pmdec"], ra0, dec0)
    ok = (np.hypot(x, y) < np.sin(np.radians(inner_deg))) & np.isfinite(mux) & np.isfinite(muy)
    mux, muy = mux[ok], muy[ok]
    if len(mux) < 50:
        raise RuntimeError(f"only {len(mux)} stars to measure the Cloud's motion")
    med = np.array([np.median(mux), np.median(muy)])
    cov = np.cov(np.vstack([mux, muy]))
    keep = _chi2(mux, muy, med, cov) < CHI2_99
    med = np.array([np.median(mux[keep]), np.median(muy[keep])])
    cov = np.cov(np.vstack([mux[keep], muy[keep]]))
    return {"median": med.tolist(), "cov": cov.tolist(), "stars": int(keep.sum())}


def fetch(cfg, staging, sess) -> dict:
    tap = Tap(cfg.gaia_tap_url, sess, pause=cfg.gaia_pause)
    if cfg.gaia_user and cfg.gaia_password:
        tap.login(cfg.gaia_user, cfg.gaia_password)
    out = measure(tap)
    staging.dir.mkdir(parents=True, exist_ok=True)
    save(staging.dir / FILE, out)
    return {name: out[str(cid)]["stars"] for cid, (name, *_r) in CLOUDS.items()}


def save(path, fits: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(fits, indent=1))
    tmp.replace(path)


def measure(tap, table: str = "gaiadr3.gaia_source") -> dict:
    """Fit both Clouds' motions from a sample of the given Gaia release."""
    out = {}
    for cid, (name, ra0, dec0, _base, inner, _dist) in CLOUDS.items():
        q = QUERY.format(table=table, ra0=ra0, dec0=dec0, r=inner, rnd=RANDOM_INDEX_BELOW, g=INNER_G_LIMIT, snr=MAX_PLX_SNR)
        sample = tap.run_async(q)
        fit = fit_motion(sample, ra0, dec0, inner)
        log.info("gaia_mc: %s median motion %.3f, %.3f mas/yr from %d stars", name, *fit["median"], fit["stars"])
        out[str(cid)] = fit
    return out


def load(staging) -> dict | None:
    return load_file(staging.dir / FILE)


def load_file(path) -> dict | None:
    if not path.exists():
        return None
    return {int(k): v for k, v in json.loads(path.read_text()).items()}


def classify(df: pd.DataFrame, fits: dict) -> np.ndarray:
    """Cloud id (1 LMC, 2 SMC) for each raw Gaia row that passes the published selection, else 0."""
    out = np.zeros(len(df), np.int8)
    if not fits or len(df) == 0 or "pmra" not in df.columns:
        return out
    best = np.full(len(df), np.inf)
    g = df["phot_g_mean_mag"].to_numpy(np.float64)
    snr = df["parallax_over_error"].to_numpy(np.float64)
    base_ok = (g < G_LIMIT) & (snr < MAX_PLX_SNR)  # NaN parallax (2-parameter solutions) fails
    for cid, (_name, ra0, dec0, base, _inner, _dist) in CLOUDS.items():
        fit = fits.get(cid)
        if fit is None:
            continue
        _x, _y, mux, muy = orthographic(df["ra"], df["dec"], df["pmra"], df["pmdec"], ra0, dec0)
        # Inside the base cone, on the Cloud's side of the sky.
        dec = np.radians(df["dec"].to_numpy(np.float64))
        cos_sep = np.sin(dec) * np.sin(np.radians(dec0)) + np.cos(dec) * np.cos(np.radians(dec0)) * np.cos(
            np.radians(df["ra"].to_numpy(np.float64) - ra0)
        )
        in_cone = cos_sep > np.cos(np.radians(base))
        chi = _chi2(mux, muy, fit["median"], fit["cov"])
        hit = base_ok & in_cone & np.isfinite(chi) & (chi < CHI2_99) & (chi < best)
        out[hit] = cid
        best[hit] = chi[hit]
    return out


def distance_pc(cloud_id) -> np.ndarray:
    """Measured distance for each Cloud id (NaN for 0)."""
    table = np.full(len(CLOUDS) + 1, np.nan)
    for cid, c in CLOUDS.items():
        table[cid] = c[5]
    return table[np.asarray(cloud_id, int)]
