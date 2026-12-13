"""GLADE+ galaxy catalogue (Dalya et al. 2022): ~22 million galaxies with distances.

The file is ~6 GB of whitespace separated text, so it is streamed in chunks.
Column layout per the GLADE+ documentation (1-based): 9 RA, 10 Dec, 11 B,
14 B_Abs, 19 K, 33 d_L (Mpc), 8 object type flag (G = galaxy, Q = quasar), 2 PGC.
"""

from __future__ import annotations

import logging

import numpy as np
import pandas as pd

from .. import astro
from ..net import download

log = logging.getLogger(__name__)

COLS = {1: "pgc", 2: "gwgc", 3: "hyperleda", 7: "type", 8: "ra", 9: "dec", 10: "B", 13: "B_abs", 18: "K", 32: "d_L"}
CHUNK = 2_000_000


def normalise_chunk(df: pd.DataFrame, start: int) -> pd.DataFrame:
    df = df[(df["type"] == "G") & np.isfinite(df["d_L"]) & (df["d_L"] > 0)]
    dist = df["d_L"].to_numpy() * 1e6
    dm = astro.distance_modulus(dist)
    absmag = df["B_abs"].fillna(df["B"] - dm)
    absmag = absmag.fillna(df["K"] - dm + 3.5).fillna(-19.0)
    # No sizes in GLADE+: scale a Milky Way like 15 kpc radius with luminosity (R ~ L^0.35).
    radius = 15000.0 * 10 ** (-0.4 * 0.35 * (absmag.to_numpy() + 21.0))
    ids = df["pgc"].astype("Int64").astype(str).replace("<NA>", "")
    ids = ids.where(ids != "", pd.Series(np.arange(start, start + len(df)).astype(str), index=df.index))
    seed = astro.stable_hash(ids.tolist())
    axis = 0.25 + (seed % 1000) / 1333.0
    n = astro.icrs_to_gal(astro.galaxy_normal_icrs(df["ra"], df["dec"], (seed // 1000) % 180, axis, seed))
    name = df["hyperleda"].fillna("").astype(str)
    name = name.where(name != "", df["gwgc"].fillna("").astype(str))
    pgc_alias = np.where(df["pgc"].notna(), "PGC " + ids, "")
    name = name.where(name != "", pd.Series(pgc_alias, index=df.index))
    return pd.DataFrame(
        {
            "ra": df["ra"],
            "dec": df["dec"],
            "dist_pc": dist,
            "absmag": absmag,
            "teff": 5500.0,
            "radius_pc": radius,
            "axis_ratio": axis,
            "nx": n[:, 0],
            "ny": n[:, 1],
            "nz": n[:, 2],
            "kind": astro.KIND_GALAXY_UNKNOWN,
            "source": "glade",
            "source_id": ids,
            "name": name,
            "aliases": [
                "|".join(v for v in dict.fromkeys(row) if v and v != "nan")
                for row in zip(name, pgc_alias)
            ],
        }
    )


def fetch(cfg, staging, sess) -> dict:
    dest = cfg.staging_dir / "_downloads" / "GLADE+.txt"
    if not dest.exists():
        log.info("downloading GLADE+ (~6 GB)")
        download(cfg.glade_url, dest, sess)
    staging.reset()
    total = 0
    reader = pd.read_csv(
        dest, sep=r"\s+", header=None, usecols=list(COLS), names=None, chunksize=CHUNK,
        na_values=["null"], engine="c", dtype={1: "string", 2: "string", 3: "string", 7: "string"},
    )
    for i, chunk in enumerate(reader):
        chunk = chunk.rename(columns=COLS)
        chunk["pgc"] = pd.to_numeric(chunk["pgc"], errors="coerce")
        total += staging.write("extended", normalise_chunk(chunk, i * CHUNK), part=i)
        log.info("glade chunk %d: %d galaxies so far", i, total)
    return {"extended": total}
