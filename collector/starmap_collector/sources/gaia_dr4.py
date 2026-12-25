"""Gaia DR4 from ESA's bulk files, one sky region at a time.

DR4's gaia_source (2.0 billion rows, 586 GB) is published as Parquet files behind
a CDN, so only a few small archive queries are needed.  ``_MD5SUM.txt`` lists every file:

    <md5>  ./data/region=0101/sector_001/GaiaSource_0101_001_002.parquet

A region is one nested HEALPix pixel.  Its name is the base pixel (0 to B, one hex
digit) followed by one digit 0 to 3 per level, and Gaia source_ids start with the
same pixel, so a region is one contiguous source_id range.

Files are fetched one at a time, checked against ESA's checksums, reduced to the
columns the map uses and deleted.  Regions are staged in a folder named after the
settings (staging/gaia_dr4/g3-21-v1); an interrupted download resumes at the first
missing region.  The build keeps using DR3 until every region is there, then uses
DR4 alone, so the two releases are never mixed.

Differences from DR3 handled here:

* the published parallax bias (tentative_parallax_bias, mas) is subtracted;
* distances are 1 / parallax and only given where the parallax is at least
  STARMAP_MIN_PARALLAX_SNR times its error, and ESA does not flag the astrometry as
  unreliable; the other stars keep direction and brightness only;
* positions are moved back from J2017.5 to J2016, the epoch of the other catalogues;
* about 3 million binary stars lost their parallax to a bug in the release; it is
  read from the binary star tables as ESA's known issues page describes;
* of two sources within 120 mas of each other, which ESA counts as duplicates, the
  one with the better parallax is kept;
* source_ids are not comparable with DR3 ones.  Hipparcos stars are found through the
  official DR3 cross-match and the official DR3 to DR4 table (dr3_neighbourhood).
"""

from __future__ import annotations

import hashlib
import logging
import re
import shutil
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.parquet as pq
from scipy.spatial import cKDTree

from .. import astro
from ..net import Tap, download, retry
from ..schema import Staging
from . import gaia, gaia_hip, gaia_mc
from .gaia import SOURCE_ID_PER_PIXEL, g_to_v

log = logging.getLogger(__name__)

STAGE_VERSION = 1
EPOCH_SHIFT_YR = 1.5  # J2016 to J2017.5
DUPLICATE_ARCSEC = 0.12
BINARIES_FILE = "binaries.parquet"
COLUMNS = [
    "source_id", "ra", "dec", "parallax", "parallax_error", "tentative_parallax_bias",
    "pmra", "pmdec", "phot_g_mean_mag", "bp_rp", "teff", "unreliable_astrometry",
]
REQUIRED = {"source_id", "ra", "dec", "parallax", "parallax_error", "phot_g_mean_mag", "bp_rp"}

_LINE = re.compile(r"^([0-9a-f]{32})\s+\*?(?:\./)?(data/region=([0-9A-Fa-f][0-3]*)/\S+\.parquet)$")


def parse_listing(text: str) -> dict[str, list[tuple[str, str]]]:
    """Region name -> [(relative path, md5)], from _MD5SUM.txt."""
    regions: dict[str, list[tuple[str, str]]] = {}
    for line in text.splitlines():
        m = _LINE.match(line.strip())
        if m:
            regions.setdefault(m.group(3), []).append((m.group(2), m.group(1)))
        elif ".parquet" in line:
            raise RuntimeError(f"unexpected line in the DR4 file list: {line[:200]!r}")
    return regions


def check_whole_sky(regions) -> None:
    """The regions must tile the sky exactly, or part of the map would silently be missing."""
    end = 0
    for lo, hi in sorted(region_range(r) for r in regions):
        if lo != end:
            raise RuntimeError(f"the DR4 file list has a gap or overlap at source_id {min(lo, end)}")
        end = hi
    if end != gaia.HEALPIX12_PIXELS * SOURCE_ID_PER_PIXEL:
        raise RuntimeError(f"the DR4 file list stops at source_id {end}")


def list_regions(base_url: str, sess) -> dict[str, list[tuple[str, str]]]:
    def _go():
        r = sess.get(f"{base_url.rstrip('/')}/_MD5SUM.txt", timeout=120)
        r.raise_for_status()
        return r.text

    regions = parse_listing(retry(_go))
    check_whole_sky(regions)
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


def fill_binaries(df: pd.DataFrame, binaries: pd.DataFrame) -> pd.DataFrame:
    """Parallax and proper motion of binary stars that gaia_source lost, from the binary star tables."""
    need = df["parallax"].isna() & df["source_id"].isin(binaries["source_id"])
    if not need.any():
        return df
    found = binaries.set_index("source_id").loc[df.loc[need, "source_id"]]
    df = df.copy()
    for c in ("parallax", "parallax_error", "pmra", "pmdec"):
        df[c] = df[c].astype(np.float64)
        df.loc[need, c] = found[c].to_numpy(np.float64)
    return df


def measured(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    """Bias corrected parallax (mas) and its ratio to the published error, 0 where ESA calls it unreliable."""
    plx = pd.to_numeric(df["parallax"], errors="coerce").to_numpy(np.float64)
    bias = pd.to_numeric(df["tentative_parallax_bias"], errors="coerce").fillna(0.0).to_numpy(np.float64)
    err = pd.to_numeric(df["parallax_error"], errors="coerce").to_numpy(np.float64)
    plx = plx - bias
    with np.errstate(divide="ignore", invalid="ignore"):
        snr = plx / err
    return plx, np.where(is_true(df["unreliable_astrometry"]), 0.0, snr)


def is_true(col: pd.Series) -> np.ndarray:
    """Booleans that may arrive as bool, text (CSV) or missing."""
    return col.astype(str).str.lower().eq("true").to_numpy()


def drop_duplicates(df: pd.DataFrame, snr: np.ndarray) -> np.ndarray:
    """Mask that keeps one of every pair of sources closer than ESA's duplicate limit."""
    keep = np.ones(len(df), bool)
    if len(df) < 2:
        return keep
    unit = astro.radec_to_unit_icrs(df["ra"].to_numpy(), df["dec"].to_numpy())
    pairs = cKDTree(unit).query_pairs(np.radians(DUPLICATE_ARCSEC / 3600.0), output_type="ndarray")
    quality = np.nan_to_num(snr, nan=-np.inf)
    for a, b in pairs:
        if keep[a] and keep[b]:
            keep[a if quality[a] < quality[b] else b] = False
    return keep


def normalise(df: pd.DataFrame, clouds: dict | None = None, min_snr: float = 5.0) -> pd.DataFrame:
    """Rows in the same staged format as the DR3 source."""
    ok = np.isfinite(df["ra"]) & np.isfinite(df["dec"]) & np.isfinite(df["phot_g_mean_mag"])
    df = df[ok].reset_index(drop=True)
    keep = drop_duplicates(df, measured(df)[1])
    df = df[keep].reset_index(drop=True)
    plx, snr = measured(df)
    dist = np.full(len(df), np.nan)
    good = (snr >= min_snr) & (plx > 0)
    dist[good] = 1000.0 / plx[good]
    v = g_to_v(df["phot_g_mean_mag"], df["bp_rp"])
    teff = pd.to_numeric(df["teff"], errors="coerce")
    teff = teff.fillna(pd.Series(astro.bprp_to_teff(df["bp_rp"].fillna(0.82)), index=df.index))
    ids = df["source_id"].astype("int64").astype(str)
    cloud = gaia_mc.classify(df.assign(parallax_over_error=np.where(np.isfinite(plx), snr, np.nan)), clouds)
    dec = df["dec"].to_numpy(np.float64)
    pmra = pd.to_numeric(df["pmra"], errors="coerce").fillna(0.0).to_numpy(np.float64)  # includes cos(dec)
    pmdec = pd.to_numeric(df["pmdec"], errors="coerce").fillna(0.0).to_numpy(np.float64)
    cosd = np.maximum(np.cos(np.radians(dec)), 1e-6)
    return pd.DataFrame(
        {
            "ra": (df["ra"].to_numpy(np.float64) - pmra * EPOCH_SHIFT_YR / 3.6e6 / cosd) % 360.0,
            "dec": np.clip(dec - pmdec * EPOCH_SHIFT_YR / 3.6e6, -90.0, 90.0),
            "dist_pc": dist,
            "absmag": v - astro.distance_modulus(dist),
            "teff": teff,
            "radius_rsun": np.nan,  # not in DR4's main table
            "source": "gaia",
            "source_id": ids,
            "name": "Gaia DR4 " + ids,
            "aliases": "Gaia DR4 " + ids,
            "vmag": v,
            "plx_snr": snr,
            "cloud": cloud,
        }
    )


# --------------------------------------------------------------- small archive queries
HIP_QUERY = """
SELECT n.source_id, x.original_ext_source_id AS hip, n.angular_distance, n.probable_match,
       g.parallax, g.parallax_error, g.tentative_parallax_bias, g.unreliable_astrometry,
       h.plx AS hip_plx, h.e_plx AS hip_e_plx
FROM gaiadr3.hipparcos2_best_neighbour AS x
JOIN gaiadr4.dr3_neighbourhood AS n ON n.dr3_source_id = x.source_id
JOIN gaiadr4.gaia_source AS g ON g.source_id = n.source_id
LEFT OUTER JOIN public.hipparcos_newreduction AS h ON h.hip = x.original_ext_source_id
WHERE x.original_ext_source_id >= {lo} AND x.original_ext_source_id < {hi}
"""

# https://www.cosmos.esa.int/web/gaia/dr4-known-issues: solutions left out of gaia_source by mistake.
BINARY_QUERIES = [
    """
SELECT source_id, parallax, parallax_error, pmra, pmdec
FROM gaiadr4.nss_acceleration_astro
WHERE solution_type = 'JerkColour' AND source_id >= {lo} AND source_id < {hi}
""",
    """
SELECT source_id, parallax, parallax_error, pmra, pmdec
FROM gaiadr4.nss_two_body_orbit
WHERE solution_type IN ('AstroSpectroSB2', 'OrbitalPoorlyConstrained') AND source_id >= {lo} AND source_id < {hi}
""",
]
BINARY_CHUNKS = 12


def tidy_hip(df: pd.DataFrame) -> pd.DataFrame:
    """One DR4 source per Hipparcos star, in the columns gaia_hip.apply reads."""
    df = df.assign(probable=is_true(df["probable_match"]))
    df = df.sort_values(["probable", "angular_distance"], ascending=[False, True], kind="stable")
    df = df.drop_duplicates("hip").drop_duplicates("source_id").sort_values("hip")
    plx, snr = measured(df)
    out = pd.DataFrame({"source_id": df["source_id"].astype("int64"), "hip": df["hip"].astype("int64")})
    out["parallax"] = np.where(is_true(df["unreliable_astrometry"]), np.nan, plx)
    for c in ("parallax_error", "hip_plx", "hip_e_plx"):
        out[c] = pd.to_numeric(df[c], errors="coerce").astype("float64")
    return out.reset_index(drop=True)


def _write(df: pd.DataFrame, path: Path) -> None:
    tmp = path.with_suffix(".tmp")
    df.to_parquet(tmp, index=False)
    tmp.replace(path)


def fetch_extras(cfg, folder: Path, sess) -> None:
    """The small tables a region needs before it can be staged.  Each is fetched once."""
    todo = [f for f in (gaia_mc.FILE, gaia_hip.FILE, BINARIES_FILE) if not (folder / f).exists()]
    if not todo:
        return
    tap = Tap(cfg.gaia_tap_url, sess, pause=cfg.gaia_pause)
    if cfg.gaia_user and cfg.gaia_password:
        tap.login(cfg.gaia_user, cfg.gaia_password)
    if gaia_mc.FILE in todo:
        gaia_mc.save(folder / gaia_mc.FILE, gaia_mc.measure(tap, "gaiadr4.gaia_source"))
    if gaia_hip.FILE in todo:
        xm = tidy_hip(gaia_hip.fetch_all(tap, HIP_QUERY))
        log.info("gaia_dr4: %d Hipparcos stars found in DR4", len(xm))
        _write(xm, folder / gaia_hip.FILE)
    if BINARIES_FILE in todo:
        frames = [
            gaia.fetch_range(tap, a, b, 0, 0, query=q)
            for q in BINARY_QUERIES
            for _i, a, b in gaia.chunk_ranges(BINARY_CHUNKS)
        ]
        df = pd.concat(frames, ignore_index=True)
        df["source_id"] = df["source_id"].astype("int64")
        df = df[df["parallax"].notna()].sort_values("parallax_error").drop_duplicates("source_id")
        log.info("gaia_dr4: %d binary star parallaxes to restore", len(df))
        _write(df, folder / BINARIES_FILE)


# --------------------------------------------------------------------------- staging
STATIC = True
_DONE = "_ALL_REGIONS"


def signature(cfg) -> str:
    return f"g{cfg.gaia_bright_limit:g}-{cfg.gaia_mag_limit:g}-snr{cfg.min_parallax_snr:g}-v{STAGE_VERSION}"


def ready_dir(cfg) -> Path | None:
    """Folder of a complete DR4 download to build from, or None to keep using DR3.

    After a settings change the previous complete download is used until the new one is done.
    """
    if cfg.gaia_release != "dr4":
        return None
    root = cfg.staging_dir / "gaia_dr4"
    if (root / signature(cfg) / _DONE).exists():
        return root / signature(cfg)
    done = sorted(root.glob(f"*/{_DONE}"), key=lambda p: p.stat().st_mtime)
    return done[-1].parent if done else None


def fetch(cfg, staging, sess) -> dict:
    sig = signature(cfg)
    st = Staging(staging.dir, sig)
    st.dir.mkdir(parents=True, exist_ok=True)
    regions = list_regions(cfg.gaia_dr4_url, sess)
    fetch_extras(cfg, st.dir, sess)
    clouds = gaia_mc.load_file(st.dir / gaia_mc.FILE)
    binaries = pd.read_parquet(st.dir / BINARIES_FILE)
    names = sorted(regions)
    missing = [r for r in names if not st.has_part("stars", r)]
    log.info("gaia_dr4: %d of %d regions to download", len(missing), len(names))
    tmp = st.dir / "files"
    t0, stars = time.monotonic(), 0
    try:
        for n, region in enumerate(missing, 1):
            frames = []
            for rel, md5 in regions[region]:
                dest = tmp / rel.rsplit("/", 1)[-1]
                retry(lambda: fetch_file(cfg.gaia_dr4_url, rel, md5, dest, sess))
                frames.append(read_raw(dest))
                dest.unlink()
            raw = pd.concat(frames, ignore_index=True)
            lo, hi = region_range(region)
            if len(raw) and not raw["source_id"].between(lo, hi - 1).all():
                raise RuntimeError(f"region {region} holds stars from outside its part of the sky")
            g = raw["phot_g_mean_mag"]
            raw = raw[(g >= cfg.gaia_bright_limit) & (g < cfg.gaia_mag_limit)].reset_index(drop=True)
            raw = fill_binaries(raw, binaries)
            rows = st.write("stars", normalise(raw, clouds, cfg.min_parallax_snr), part=region)
            stars += rows
            left = (time.monotonic() - t0) / n * (len(missing) - n) / 3600
            log.info(
                "gaia_dr4: region %s staged, %d stars (%d of %d regions, about %.1f h left)",
                region, rows, len(names) - len(missing) + n, len(names), left,
            )
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    (st.dir / _DONE).write_text("")
    for old in staging.dir.iterdir():  # downloads made with other settings
        if old.is_dir() and old != st.dir:
            shutil.rmtree(old, ignore_errors=True)
    log.info("gaia_dr4: all %d regions are staged; the next build uses DR4", len(names))
    return {"regions": len(names), "stars_new": stars}
