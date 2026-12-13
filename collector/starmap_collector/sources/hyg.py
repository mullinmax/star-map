"""HYG database: Hipparcos, Yale Bright Star and Gliese catalogues merged (~120k stars).

It provides proper names and the brightest stars that Gaia saturates on.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from .. import astro
from ..net import download

URLS = [
    "https://raw.githubusercontent.com/astronexus/HYG-Database/main/hyg/CURRENT/hygdata_v41.csv",
    "https://raw.githubusercontent.com/astronexus/HYG-Database/main/hyg/v3/hyg_v38.csv.gz",
]

GAIA_EPOCH_SHIFT_YR = 16.0  # J2000 -> J2016, so positions line up with Gaia for matching


def _str(series: pd.Series) -> pd.Series:
    return series.fillna("").astype(str).str.strip()


def _ids(prefix: str, series: pd.Series) -> pd.Series:
    v = pd.to_numeric(series, errors="coerce")
    out = pd.Series("", index=series.index)
    ok = v.notna() & (v > 0)
    out[ok] = prefix + " " + v[ok].astype("int64").astype(str)
    return out


def fetch(cfg, staging, sess) -> dict:
    raw = cfg.staging_dir / "_downloads"
    path = None
    last_err = None
    for url in URLS:
        dest = raw / url.rsplit("/", 1)[-1]
        try:
            path = dest if dest.exists() else download(url, dest, sess)
            break
        except Exception as exc:  # try the next mirror
            last_err = exc
    if path is None:
        raise RuntimeError(f"could not download HYG: {last_err}")

    df = pd.read_csv(path, low_memory=False)
    df = df[(df["id"] != 0) & (df["dist"] > 0) & (df["dist"] < 100000)].copy()

    ra_deg = df["ra"].astype(float) * 15.0
    dec_deg = df["dec"].astype(float)
    pmra = pd.to_numeric(df["pmra"], errors="coerce").fillna(0.0)  # mas/yr, includes cos(dec)
    pmdec = pd.to_numeric(df["pmdec"], errors="coerce").fillna(0.0)
    cosd = np.maximum(np.cos(np.radians(dec_deg)), 1e-6)
    df["ra"] = (ra_deg + pmra * GAIA_EPOCH_SHIFT_YR / 3.6e6 / cosd) % 360.0
    df["dec"] = np.clip(dec_deg + pmdec * GAIA_EPOCH_SHIFT_YR / 3.6e6, -90.0, 90.0)
    df["dist_pc"] = df["dist"].astype(float)

    ci = pd.to_numeric(df["ci"], errors="coerce")
    teff = pd.Series(astro.bv_to_teff(ci.fillna(0.65)), index=df.index)
    teff[ci.isna()] = df.loc[ci.isna(), "spect"].map(astro.spectral_type_to_teff)
    df["teff"] = teff

    proper = _str(df["proper"])
    bf = _str(df["bf"])
    gl = _str(df["gl"])
    hip = _ids("HIP", df["hip"])
    hd = _ids("HD", df["hd"])
    hr = _ids("HR", df["hr"])
    bayer = _str(df["bayer"])
    con = _str(df["con"])
    bayer_con = np.where((bayer != "") & (con != ""), bayer + " " + con, "")

    name = proper.copy()
    for alt in (pd.Series(bayer_con, index=df.index), bf, hip, hd, gl):
        name = name.where(name != "", alt)
    df["name"] = name

    alias_cols = [proper, pd.Series(bayer_con, index=df.index), bf, hip, hd, hr, gl]
    stacked = pd.concat(alias_cols, axis=1).astype(str)
    df["aliases"] = stacked.apply(lambda r: "|".join(dict.fromkeys(v for v in r if v)), axis=1)
    df["absmag"] = df["absmag"].astype(float)
    df["source"] = "hyg"
    df["source_id"] = df["id"].astype(str)

    n = staging.write("stars", df)
    return {"stars": n}
