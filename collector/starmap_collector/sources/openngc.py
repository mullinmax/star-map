"""OpenNGC: NGC, IC and addendum objects (galaxies, nebulae, clusters).

Distances come from a curated table, then parallax, then redshift (galaxies only).
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import numpy as np
import pandas as pd

from .. import astro
from ..net import download
from .dso_distances import GALAXY_MPC, MESSIER_LY
from .dso_orientation import DISC_ORIENTATION

BASE = "https://raw.githubusercontent.com/mattiaverga/OpenNGC/master/database_files/"
FILES = ["NGC.csv", "addendum.csv"]

TYPE_KIND = {
    "OCl": astro.KIND_OPEN_CLUSTER,
    "*Ass": astro.KIND_OPEN_CLUSTER,
    "GCl": astro.KIND_GLOBULAR_CLUSTER,
    "PN": astro.KIND_PLANETARY_NEBULA,
    "HII": astro.KIND_EMISSION_NEBULA,
    "EmN": astro.KIND_EMISSION_NEBULA,
    "Neb": astro.KIND_EMISSION_NEBULA,
    "RfN": astro.KIND_REFLECTION_NEBULA,
    "SNR": astro.KIND_SUPERNOVA_REMNANT,
    "Cl+N": astro.KIND_CLUSTER_NEBULA,
    "DrkN": astro.KIND_DARK_NEBULA,
}

# Rough colour temperatures used to tint non-galaxy objects.
KIND_TEFF = {
    astro.KIND_OPEN_CLUSTER: 9000.0,
    astro.KIND_GLOBULAR_CLUSTER: 5200.0,
    astro.KIND_PLANETARY_NEBULA: 12000.0,
    astro.KIND_EMISSION_NEBULA: 3000.0,
    astro.KIND_REFLECTION_NEBULA: 15000.0,
    astro.KIND_SUPERNOVA_REMNANT: 6000.0,
    astro.KIND_CLUSTER_NEBULA: 4000.0,
    astro.KIND_DARK_NEBULA: 3500.0,
    astro.KIND_ELLIPTICAL: 4600.0,
    astro.KIND_LENTICULAR: 4900.0,
    astro.KIND_SPIRAL: 5600.0,
    astro.KIND_BARRED_SPIRAL: 5500.0,
    astro.KIND_IRREGULAR: 7500.0,
    astro.KIND_GALAXY_UNKNOWN: 5500.0,
}


def _sexagesimal(series: pd.Series, hours: bool) -> np.ndarray:
    out = np.full(len(series), np.nan)
    for i, s in enumerate(series.fillna("").astype(str)):
        if not s:
            continue
        sign = -1.0 if s.startswith("-") else 1.0
        parts = s.lstrip("+-").split(":")
        try:
            v = float(parts[0]) + float(parts[1]) / 60.0 + float(parts[2]) / 3600.0
        except (ValueError, IndexError):
            continue
        out[i] = sign * v * (15.0 if hours else 1.0)
    return out


def parse(df: pd.DataFrame) -> pd.DataFrame:
    df = df[df["Type"].isin(list(TYPE_KIND) + ["G"])].copy()
    df["ra"] = _sexagesimal(df["RA"], hours=True)
    df["dec"] = _sexagesimal(df["Dec"], hours=False)
    df = df[np.isfinite(df["ra"]) & np.isfinite(df["dec"])]

    num = lambda c: pd.to_numeric(df[c], errors="coerce")  # noqa: E731
    messier = num("M")
    pax = num("Pax")
    z = num("Redshift")
    rv = num("RadVel")
    cz = (z * astro.KM_S_PER_C).fillna(rv)

    dist = pd.Series(np.nan, index=df.index)
    dist = dist.fillna(df["Name"].map(GALAXY_MPC) * 1e6)
    dist = dist.fillna(messier.map(MESSIER_LY) * astro.PC_PER_LY)
    dist = dist.fillna(pd.Series(np.where(pax > 0.3, 1000.0 / pax, np.nan), index=df.index))
    is_gal = df["Type"] == "G"
    hubble = np.where(is_gal & (cz > 600.0), cz / astro.H0 * 1e6, np.nan)
    dist = dist.fillna(pd.Series(hubble, index=df.index))
    df["dist_pc"] = dist
    keep = np.isfinite(df["dist_pc"]) & (df["dist_pc"] > 0)
    df, messier = df[keep].copy(), messier[keep]
    is_gal = df["Type"] == "G"

    vmag = pd.to_numeric(df["V-Mag"], errors="coerce")
    bmag = pd.to_numeric(df["B-Mag"], errors="coerce")
    app = vmag.fillna(bmag - 0.8)
    dm = astro.distance_modulus(df["dist_pc"].to_numpy())
    df["absmag"] = app - dm
    # Objects without photometry: assume a typical luminosity for their kind.
    df["absmag"] = df["absmag"].fillna(pd.Series(np.where(is_gal, -19.0, -4.0), index=df.index))

    kind = np.where(is_gal, df["Hubble"].map(astro.hubble_to_kind), df["Type"].map(TYPE_KIND))
    df["kind"] = kind.astype(int)
    bv = bmag - vmag
    teff_kind = df["kind"].map(KIND_TEFF)
    df["teff"] = np.where(is_gal & bv.notna(), astro.bv_to_teff(bv.fillna(0.7)), teff_kind)

    maj = pd.to_numeric(df["MajAx"], errors="coerce")
    minr = pd.to_numeric(df["MinAx"], errors="coerce")
    default_maj = np.where(is_gal, 1.0, 5.0)
    maj = maj.fillna(pd.Series(default_maj, index=df.index))
    df["radius_pc"] = df["dist_pc"] * np.tan(np.radians(maj / 60.0) / 2.0)
    df["axis_ratio"] = (minr / maj).clip(0.05, 1.0).fillna(1.0)

    seed = astro.stable_hash(df["Name"].tolist())
    normals_icrs = astro.galaxy_normal_icrs(
        df["ra"].to_numpy(), df["dec"].to_numpy(), pd.to_numeric(df["PosAng"], errors="coerce").to_numpy(),
        df["axis_ratio"].to_numpy(), seed,
    )
    # Measured orientations where we have them: the tilt and its direction.
    for row, (name, ra, dec, s) in enumerate(zip(df["Name"], df["ra"], df["dec"], seed)):
        if name in DISC_ORIENTATION:
            incl, pa, near = DISC_ORIENTATION[name]
            normals_icrs[row] = astro.disc_normal_from_inclination(ra, dec, incl, pa, near, s)
    n = astro.icrs_to_gal(normals_icrs)
    df["nx"], df["ny"], df["nz"] = n[:, 0], n[:, 1], n[:, 2]

    common = df["Common names"].fillna("").astype(str).str.split(",").str[0].str.strip()
    mname = np.where(messier.notna(), "M" + messier.fillna(0).astype(int).astype(str), "")
    pretty = df["Name"].str.replace(r"^(NGC|IC)0*", r"\1 ", regex=True)
    name = common.where(common != "", pd.Series(mname, index=df.index))
    name = name.where(name != "", pretty)
    df["name"] = name
    aliases = []
    for c, m, p, ident in zip(common, mname, pretty, df["Identifiers"].fillna("").astype(str)):
        vals = [c, m, p] + [s.strip() for s in ident.split(",")]
        aliases.append("|".join(dict.fromkeys(v for v in vals if v)))
    df["aliases"] = aliases
    df["source"] = "openngc"
    df["source_id"] = df["Name"]
    return df


def signature(cfg) -> str:
    """Restage when the curated data in this code changes (a new collector image)."""
    here = Path(__file__)
    parts = [here, here.with_name("dso_distances.py"), here.with_name("dso_orientation.py"), here.parent.parent / "astro.py"]
    return hashlib.sha256(b"".join(p.read_bytes() for p in parts)).hexdigest()[:16]


def fetch(cfg, staging, sess) -> dict:
    frames = []
    for f in FILES:
        dest = cfg.staging_dir / "_downloads" / f"openngc-{f}"
        if not dest.exists():
            download(BASE + f, dest, sess)
        frames.append(pd.read_csv(dest, sep=";", low_memory=False))
    df = parse(pd.concat(frames, ignore_index=True))
    n = staging.write("extended", df)
    return {"extended": n}
