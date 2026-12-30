"""Gaia DR4 from ESA's bulk files, one sky region at a time.

DR4's gaia_source (2.0 billion rows, 586 GB) is published as Parquet files behind
a CDN, so only a few small archive queries are needed.  ``_MD5SUM.txt`` lists every file:

    <md5>  ./data/region=0101/sector_001/GaiaSource_0101_001_002.parquet

A region is one nested HEALPix pixel.  Its name is the base pixel (0 to B, one hex
digit) followed by one digit 0 to 3 per level, and Gaia source_ids start with the
same pixel, so a region is one contiguous source_id range.

Files are fetched one at a time, checked against ESA's checksums, reduced to the
columns the map uses and deleted.  Regions are staged in a folder named after the
settings (staging/gaia_dr4/g3-21-snr5-v2); an interrupted download resumes at the first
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
* radius, mass, age and luminosity come from a second table, ap_xp (about 1 billion
  stars, 132 columns), whose files are split into the same regions.  Only the needed
  columns are requested from those files;
* columns the map does not use yet (motion, dust, quasar odds, ...) are kept too, in
  kept-<region>.parquet, so using them later does not mean another 586 GB download;
* source_ids are not comparable with DR3 ones.  Hipparcos stars are found through the
  official DR3 cross-match and the official DR3 to DR4 table (dr3_neighbourhood).
"""

from __future__ import annotations

import hashlib
import io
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

STAGE_VERSION = 2  # 2: kept-* and ap-* files next to the stars
EPOCH_SHIFT_YR = 1.5  # J2016 to J2017.5
DUPLICATE_ARCSEC = 0.12
BINARIES_FILE = "binaries.parquet"
RANGE_GAP = 1 << 18
COLUMNS = [
    "source_id", "ra", "dec", "parallax", "parallax_error", "tentative_parallax_bias",
    "pmra", "pmdec", "phot_g_mean_mag", "bp_rp", "teff", "unreliable_astrometry",
]
# Stored per star for later use.  Those in CARD go into the map's object records.
KEPT = [
    "phot_g_mean_mag", "bp_rp", "parallax", "parallax_error", "tentative_parallax_bias", "ruwe", "pmra", "pmdec",
    "radial_velocity", "radial_velocity_error", "mh", "logg", "ag", "ebpminrp", "phot_variable_flag",
    "phot_variable_best_class", "classprob_dsc_combmod_quasar", "classprob_dsc_combmod_galaxy",
    "classprob_dsc_combmod_star",
]
_TEXT = {"phot_variable_flag", "phot_variable_best_class"}
CARD = {"mh": "mh", "radial_velocity": "rv_kms", "phot_variable_best_class": "variable"}
# ap_xp has two estimates of each value.  FLAME starts from the star's parallax; GSP-Phot
# from its spectrum alone.  A star's values all come from one of them, never a mixture.
AP_MODULES = [
    {"radius_rsun": "radius_flame", "mass_msun": "mass_flame", "age_gyr": "age_flame", "lum_lsun": "lum_flame"},
    {"radius_rsun": "radius_gspphot", "mass_msun": "mass_gspphot", "age_gyr": "age_gspphot"},
]
AP_VALUES = ["radius_rsun", "mass_msun", "age_gyr", "lum_lsun"]
AP_COLUMNS = ["source_id"] + [c for m in AP_MODULES for c in m.values()]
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


def list_regions(base_url: str, sess, whole_sky: bool = True) -> dict[str, list[tuple[str, str]]]:
    def _go():
        r = sess.get(f"{base_url.rstrip('/')}/_MD5SUM.txt", timeout=120)
        r.raise_for_status()
        return r.text

    regions = parse_listing(retry(_go))
    if whole_sky:
        check_whole_sky(regions)
    elif not regions:
        raise RuntimeError(f"no files listed under {base_url}")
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


class NoRanges(Exception):
    """The server sent a whole file when asked for a part of it."""


def _get_part(url: str, spec: str, sess) -> tuple[bytes, int, str]:
    """Bytes of one HTTP range, the whole file's size, and the file's version tag."""
    with sess.get(url, headers={"Range": f"bytes={spec}", "Accept-Encoding": "identity"}, stream=True, timeout=120) as r:
        r.raise_for_status()
        if r.status_code != 206:
            raise NoRanges(url)
        m = re.match(r"bytes (\d+)-(\d+)/(\d+)$", r.headers.get("Content-Range", ""))
        if not m:
            raise RuntimeError(f"unreadable Content-Range from {url}")
        data = r.content
        if len(data) != int(m.group(2)) - int(m.group(1)) + 1:
            raise RuntimeError(f"{url}: part of a file arrived incomplete")
        return data, int(m.group(3)), r.headers.get("ETag", "")


def fetch_columns(base_url: str, rel: str, columns: list[str], dest: Path, sess) -> None:
    """Download only the footer and the given columns of a Parquet file.

    ``dest`` gets the file's real size with holes where the other columns are, so
    Parquet readers can open it and read those columns.  ESA's checksum covers whole
    files and cannot be checked here; lengths, the file version and Parquet's own
    decoding are.
    """
    url = f"{base_url.rstrip('/')}/{rel}"
    tail, size, tag = _get_part(url, f"-{1 << 16}", sess)
    if tail[-4:] != b"PAR1":
        raise RuntimeError(f"{rel} is not a Parquet file")
    footer = int.from_bytes(tail[-8:-4], "little") + 8
    parts = [(size - len(tail), tail)]

    def add(start: int, end: int) -> None:
        data, _size, now = _get_part(url, f"{start}-{end - 1}", sess)
        if (_size, now) != (size, tag) or len(data) != end - start:
            raise RuntimeError(f"{rel} changed on the server while downloading")
        parts.append((start, data))

    if footer > len(tail):
        add(size - footer, size - len(tail))
        tail = parts[-1][1] + tail
    meta = pq.read_metadata(io.BytesIO(tail))
    spans = []
    for g in range(meta.num_row_groups):
        rg = meta.row_group(g)
        for i in range(rg.num_columns):
            col = rg.column(i)
            if col.path_in_schema in columns:
                start = col.data_page_offset
                if col.dictionary_page_offset is not None:
                    start = min(start, col.dictionary_page_offset)
                spans.append((start, start + col.total_compressed_size))
    merged: list[list[int]] = []
    for a, b in sorted(spans):
        if merged and a - merged[-1][1] < RANGE_GAP:  # a small gap costs less than another request
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    for a, b in merged:
        add(a, b)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, "wb") as f:
        f.truncate(size)
        for at, data in parts:
            f.seek(at)
            f.write(data)


def read_columns(path: Path, columns: list[str], required: set[str]) -> pd.DataFrame:
    """Read columns by name; optional ones that are absent are filled with NaN."""
    names = set(pq.ParquetFile(path).schema_arrow.names)
    missing = required - names
    if missing:
        raise RuntimeError(f"{path.name} lacks the columns {', '.join(sorted(missing))}")
    # partitioning=None: "region=..." in the path is not a column.
    df = pq.read_table(path, columns=[c for c in columns if c in names], partitioning=None).to_pandas()
    absent = [c for c in columns if c not in df.columns]
    if absent:
        log.warning("gaia_dr4: %s has no column %s", path.name, ", ".join(absent))
    for c in absent:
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
            "radius_rsun": np.nan,  # comes from ap_xp, see read_part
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


# ------------------------------------------------------------- values beside each star
def _rows_for(df: pd.DataFrame, ids: pd.Series) -> pd.DataFrame:
    """df's rows in the order of the staged stars; empty where df has no such star."""
    df = df.drop_duplicates("source_id").set_index("source_id")
    return df.reindex(ids.astype("int64").to_numpy()).reset_index(drop=True)


def kept_columns(raw: pd.DataFrame, ids: pd.Series) -> pd.DataFrame:
    df = _rows_for(raw[["source_id", *KEPT]], ids)
    for c in KEPT:
        if c in _TEXT:
            df[c] = df[c].astype(object).where(df[c].notna(), "").astype(str)
        elif c != "parallax":
            df[c] = pd.to_numeric(df[c], errors="coerce").astype("float32")
    return df


def ap_values(ap: pd.DataFrame, ids: pd.Series) -> pd.DataFrame:
    """Radius, mass, age and luminosity per star, each star's from one module."""
    df = _rows_for(ap, ids)
    out = pd.DataFrame(np.nan, index=df.index, columns=AP_VALUES, dtype="float32")
    todo = np.ones(len(df), bool)
    for module in AP_MODULES:
        use = todo & df[module["radius_rsun"]].notna().to_numpy()
        for name, col in module.items():
            out.loc[use, name] = df.loc[use, col].to_numpy(np.float32)
        todo &= ~use
    return out


def read_part(path: Path) -> pd.DataFrame:
    """One staged region with the values shown on a star's card."""
    df = pd.read_parquet(path)
    region = path.name[len("stars-"):]
    kept = pd.read_parquet(path.with_name(f"kept-{region}"), columns=list(CARD)).rename(columns=CARD)
    ap = pd.read_parquet(path.with_name(f"ap-{region}"))
    if not len(df) == len(kept) == len(ap):
        raise RuntimeError(f"staged files of DR4 region {region} do not line up")
    df = df.drop(columns="radius_rsun")
    # ESA calls a star without a variability class "" or "NOT_AVAILABLE".
    kept["variable"] = kept["variable"].where(kept["variable"] != "NOT_AVAILABLE", "")
    return pd.concat([df, kept, ap], axis=1)


def count_details(folder: Path) -> tuple[int, dict[str, int], int]:
    """(stars, stars having each value, regions without any radius) of a finished download.

    Read from the Parquet footers alone, so it takes seconds rather than hours.  Text
    columns are left out: they use words, not empty cells, for a missing value.
    """
    stars, bare = 0, 0
    have = {c: 0 for c in [*AP_VALUES, *(k for k in KEPT if k not in _TEXT)]}
    for path in sorted(folder.glob("stars-*.parquet")):
        for kind in ("ap", "kept"):
            meta = pq.read_metadata(path.with_name(path.name.replace("stars-", f"{kind}-", 1)))
            before = have["radius_rsun"]
            for g in range(meta.num_row_groups):
                rg = meta.row_group(g)
                for i in range(rg.num_columns):
                    col = rg.column(i)
                    if col.path_in_schema in have and col.statistics is not None:
                        have[col.path_in_schema] += col.statistics.num_values
            if kind == "ap":
                stars += meta.num_rows
                bare += meta.num_rows > 0 and have["radius_rsun"] == before
    return stars, have, bare


def log_details(cfg) -> None:
    """Say in the log how many downloaded stars have a radius and the other details."""
    folder = ready_dir(cfg)
    if folder is None:
        return
    stars, have, bare = count_details(folder)
    if not stars:
        return
    log.info(
        "gaia_dr4: details of %d downloaded stars: %s", stars,
        ", ".join(f"{name} {n} ({100 * n / stars:.1f}%)" for name, n in have.items()),
    )
    empty = [name for name, n in have.items() if n == 0]
    if empty:
        log.warning("gaia_dr4: CHECK FAILED, no star has a value for %s", ", ".join(empty))
    if bare and "radius_rsun" not in empty:
        log.warning("gaia_dr4: CHECK FAILED, %d regions have no star with a radius", bare)
    if not empty and not bare:
        log.info("gaia_dr4: star details check passed, every region has star radii")


def _fetch_ap(cfg, files, folder: Path, sess) -> pd.DataFrame:
    """The needed ap_xp columns of one region."""
    frames = [pd.DataFrame({c: pd.Series(dtype="int64" if c == "source_id" else "float32") for c in AP_COLUMNS})]
    for rel, md5 in files:
        dest = folder / rel.rsplit("/", 1)[-1]
        try:
            retry(lambda: fetch_columns(cfg.gaia_dr4_ap_url, rel, AP_COLUMNS, dest, sess))
        except NoRanges:
            retry(lambda: fetch_file(cfg.gaia_dr4_ap_url, rel, md5, dest, sess))
        frames.append(read_columns(dest, AP_COLUMNS, set(AP_COLUMNS)))
        dest.unlink()
    return pd.concat([f for f in frames if len(f)] or frames[:1], ignore_index=True)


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
    done = sorted(root.glob(f"*-v{STAGE_VERSION}/{_DONE}"), key=lambda p: p.stat().st_mtime)
    return done[-1].parent if done else None


def fetch(cfg, staging, sess) -> dict:
    sig = signature(cfg)
    st = Staging(staging.dir, sig)
    st.dir.mkdir(parents=True, exist_ok=True)
    regions = list_regions(cfg.gaia_dr4_url, sess)
    ap_regions = list_regions(cfg.gaia_dr4_ap_url, sess, whole_sky=False)
    if set(ap_regions) - set(regions):
        raise RuntimeError("ESA's ap_xp files are not split into the same regions as gaia_source")
    if len(ap_regions) < len(regions):
        log.warning("gaia_dr4: %d regions have no star radii", len(regions) - len(ap_regions))
    fetch_extras(cfg, st.dir, sess)
    clouds = gaia_mc.load_file(st.dir / gaia_mc.FILE)
    binaries = pd.read_parquet(st.dir / BINARIES_FILE)
    names = sorted(regions)
    missing = [r for r in names if not st.has_part("stars", r)]
    log.info("gaia_dr4: %d of %d regions to download", len(missing), len(names))
    tmp = st.dir / "files"
    columns = list(dict.fromkeys(COLUMNS + KEPT))
    t0, stars = time.monotonic(), 0
    try:
        for n, region in enumerate(missing, 1):
            frames = []
            for rel, md5 in regions[region]:
                dest = tmp / rel.rsplit("/", 1)[-1]
                retry(lambda: fetch_file(cfg.gaia_dr4_url, rel, md5, dest, sess))
                frames.append(read_columns(dest, columns, REQUIRED))
                dest.unlink()
            raw = pd.concat(frames, ignore_index=True)
            lo, hi = region_range(region)
            if len(raw) and not raw["source_id"].between(lo, hi - 1).all():
                raise RuntimeError(f"region {region} holds stars from outside its part of the sky")
            g = raw["phot_g_mean_mag"]
            raw = raw[(g >= cfg.gaia_bright_limit) & (g < cfg.gaia_mag_limit)].reset_index(drop=True)
            raw = fill_binaries(raw, binaries)
            df = normalise(raw, clouds, cfg.min_parallax_snr)
            _write(kept_columns(raw, df["source_id"]), st.part_path("kept", region))
            ap = _fetch_ap(cfg, ap_regions.get(region, []), tmp, sess)
            _write(ap_values(ap, df["source_id"]), st.part_path("ap", region))
            rows = st.write("stars", df, part=region)  # last: marks the region as done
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
