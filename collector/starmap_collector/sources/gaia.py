"""Gaia DR3 via the ESA archive TAP service, chunked over the sky.

Gaia source_ids encode a HEALPix level 12 (nested) pixel in their top bits, so
contiguous source_id ranges are contiguous patches of sky.  Each chunk is one
async query whose result is staged as its own parquet part, so an interrupted
run resumes where it stopped.

Stars are fetched in whole-magnitude bands (G 3 to 12, 12 to 13, ...).  Raising
STARMAP_GAIA_MAG_LIMIT only downloads the new, fainter bands; lowering it drops
the bands past the limit.  Distances come from Bailer-Jones et al. (2021).

Each staged star also keeps its own parallax over error and its apparent V, so
the build can tell a measured distance from one that mostly reflects the
Bailer-Jones galaxy model, and Magellanic Cloud members are labelled here with
the published selection (see gaia_mc).  Bands staged by older versions lack
those columns; they are fetched again chunk by chunk, and stay in use until
each chunk is replaced.
"""

from __future__ import annotations

import json
import logging
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from .. import astro
from ..net import Tap, TapTimeout
from ..schema import Staging
from . import gaia_mc

log = logging.getLogger(__name__)

HEALPIX12_PIXELS = 12 * 4**12
SOURCE_ID_PER_PIXEL = 2**35
TARGET_ROWS_PER_CHUNK = 400_000

# Approximate cumulative star counts N(G < m), used only to size the chunks.
_COUNTS = [(6, 5e3), (8, 4.5e4), (10, 4e5), (12, 3e6), (13, 8e6), (15, 5e7), (17, 2e8), (19, 6e8), (21, 1.8e9)]

QUERY = """
SELECT g.source_id, g.ra, g.dec, g.phot_g_mean_mag, g.bp_rp, g.parallax, g.parallax_over_error,
       g.pmra, g.pmdec, d.r_med_geo, d.r_med_photogeo, ap.teff_gspphot, ap.radius_gspphot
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


# Staged chunk format: 2 adds vmag, plx_snr and cloud.
STAGE_VERSION = 2


def normalise_chunk(df: pd.DataFrame, clouds: dict | None = None) -> pd.DataFrame:
    dist = df["r_med_photogeo"].fillna(df["r_med_geo"])
    plx_ok = (df["parallax_over_error"] > 5) & (df["parallax"] > 0)
    dist = dist.fillna(pd.Series(np.where(plx_ok, 1000.0 / df["parallax"], np.nan), index=df.index))
    df = df.assign(dist_pc=dist)
    # Stars without any distance are kept for the sky view (direction and brightness only).
    df = df[np.isfinite(df["ra"]) & np.isfinite(df["dec"]) & np.isfinite(df["phot_g_mean_mag"])]
    df = df[~(df["dist_pc"] <= 0)]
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
            "vmag": v,
            "plx_snr": df["parallax_over_error"],
            "cloud": gaia_mc.classify(df, clouds),
        }
    )


def part_version(path) -> int:
    """Staged chunk format of a parquet part (1 = before plx_snr was kept)."""
    try:
        names = pq.ParquetFile(path).schema_arrow.names
    except Exception:
        return 0
    return STAGE_VERSION if "plx_snr" in names else 1


# Ask for everything an anonymous async job may return (the archive's own cap).
MAXREC = 3_000_000


def looks_truncated(n_rows: int) -> bool:
    """A result that stops at a round number hit a server row limit rather than the sky."""
    return n_rows >= 1000 and n_rows % 1000 == 0


# Rows one query can safely return, learned from row limits and time outs, so later
# chunks are pre-split instead of hitting the same limit again.
_limit = {"rows": 0.0}


def _learn(rows: float) -> None:
    rows = max(rows, 2000.0)
    _limit["rows"] = rows if not _limit["rows"] else min(_limit["rows"], rows)


def fetch_range(
    tap, a: int, b: int, bright: float, faint: float, expect: float = 0, depth: int = 0, query: str = QUERY
) -> pd.DataFrame:
    """Query source_id range [a, b), splitting it while the answer is cut off by a row limit
    or the job runs into the archive's execution time limit."""
    lim = _limit["rows"]
    pieces = int(np.ceil(expect * 1.3 / lim)) if lim and expect > lim else 1
    if pieces > 1 and b - a >= pieces and depth < 16:
        edges = np.linspace(a, b, pieces + 1).astype(np.int64)
        return pd.concat(
            [fetch_range(tap, int(x), int(y), bright, faint, expect / pieces, depth + 1, query) for x, y in zip(edges[:-1], edges[1:])],
            ignore_index=True,
        )
    can_split = b - a >= 2 and depth < 16
    try:
        raw = tap.run_async(query.format(lo=a, hi=b, bright=bright, faint=faint), maxrec=MAXREC)
    except TapTimeout:
        if not can_split:
            raise
        log.info("gaia: source_id %d..%d timed out, splitting", a, b)
        if expect:
            _learn(expect * 0.6)
    else:
        if not looks_truncated(len(raw)) or not can_split:
            if lim and expect >= lim * 0.5 and not looks_truncated(len(raw)):
                _limit["rows"] = lim * 1.05  # creep back up after a slow spell on the archive
            if looks_truncated(len(raw)):
                log.warning("gaia: source_id %d..%d still returns a round %d rows", a, b, len(raw))
            return raw
        log.info("gaia: %d rows for source_id %d..%d looks like a row limit, splitting", len(raw), a, b)
        _learn(len(raw) * 0.9)
        expect = max(expect, len(raw) * 2)
    mid = (a + b) // 2
    return pd.concat(
        [
            fetch_range(tap, a, mid, bright, faint, expect / 2, depth + 1, query),
            fetch_range(tap, mid, b, bright, faint, expect / 2, depth + 1, query),
        ],
        ignore_index=True,
    )


# Gaia is a fixed data release: never refetch it on a timer, only when the settings change.
STATIC = True
PROGRESSIVE = True


def signature(cfg) -> str:
    return f"{cfg.gaia_bright_limit:g}-{cfg.gaia_mag_limit:g}-s{STAGE_VERSION}"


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
        self.capped_checked = True  # a fresh download already guards against row limits
        if self.path.exists():
            saved = json.loads(self.path.read_text())
            self.bands = saved.get("bands", [])
            self.capped_checked = bool(saved.get("capped_checked"))
        elif (staging.dir / "_signature").exists():
            self.capped_checked = False
        self._migrate_legacy()
        self._recheck_capped()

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

    def _recheck_capped(self) -> None:
        """Earlier versions did not notice row capped answers (about 50,000 rows per chunk).

        Drop staged chunks of that size once, so they are downloaded again in full.
        """
        if self.capped_checked:
            return
        dropped = 0
        for band in self.bands:
            for p in self.staging.dir.glob(_band_glob(band["lo"], band["hi"])):
                try:
                    rows = pq.ParquetFile(p).metadata.num_rows
                except Exception:
                    rows = -1
                if rows < 0 or 40_000 <= rows <= 50_000:
                    p.unlink()
                    band["done"] = False
                    dropped += 1
        if dropped:
            log.warning("gaia: %d staged chunks look cut off by a row limit; they will be fetched again", dropped)
        self.capped_checked = True
        self.save()

    def save(self) -> None:
        self.staging.dir.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"bands": self.bands, "capped_checked": self.capped_checked}, indent=1))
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


def _outdated(staging, band: dict) -> list[int]:
    """Chunks of a finished band staged in an older format."""
    out = []
    for i in range(band["chunks"]):
        p = staging.part_path("stars", _band_part(band["lo"], band["hi"], i))
        if p.exists() and part_version(p) < STAGE_VERSION:
            out.append(i)
    return out


def fetch(cfg, staging, sess, on_band=None) -> dict:
    clouds = gaia_mc.load(Staging(cfg.staging_dir, "gaia_mc"))
    if clouds is None:
        raise RuntimeError("Magellanic Cloud motions are not staged yet (gaia_mc); Gaia waits for them")
    tap = Tap(cfg.gaia_tap_url, sess, pause=cfg.gaia_pause)
    if cfg.gaia_user and cfg.gaia_password:
        if tap.login(cfg.gaia_user, cfg.gaia_password):
            log.info("gaia: signed in to the archive as %s", cfg.gaia_user)
    state = BandState(staging)
    todo = state.plan(cfg)
    # Older finished bands first (they are the brighter ones), then any new bands.
    upgrades = [b for b in state.bands if b["done"] and _outdated(staging, b)]
    if not todo and not upgrades:
        log.info("gaia: G %g to %g already staged", cfg.gaia_bright_limit, cfg.gaia_mag_limit)
    total = 0
    for band in upgrades + todo:
        lo, hi, n = band["lo"], band["hi"], band["chunks"]
        if band["done"]:
            missing = [(i, a, b) for i, a, b in chunk_ranges(n) if i in set(_outdated(staging, band))]
            log.info("gaia: band G %g to %g, refetching %d of %d chunks to keep parallax quality", lo, hi, len(missing), n)
        else:
            missing = [(i, a, b) for i, a, b in chunk_ranges(n) if not staging.has_part("stars", _band_part(lo, hi, i))]
            log.info("gaia: band G %g to %g, %d of %d chunks to download", lo, hi, len(missing), n)
        done = n - len(missing)
        band_rows = expected_rows(hi) - (expected_rows(lo) if lo > _COUNTS[0][0] else 0.0)

        def one(chunk):
            i, a, b = chunk
            raw = fetch_range(tap, a, b, lo, hi, expect=band_rows / n)
            return staging.write("stars", normalise_chunk(raw, clouds), part=_band_part(lo, hi, i))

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
