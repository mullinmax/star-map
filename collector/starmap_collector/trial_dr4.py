"""``trial-dr4``: download one region of Gaia DR4, compare it with the staged DR3 stars, report.

Nothing is staged or built.  Files go to work/trial-dr4 and are deleted afterwards,
except the report.  It is safe to run next to a collector that is downloading or building.
"""

from __future__ import annotations

import logging
import shutil

import numpy as np
import pandas as pd
from scipy.spatial import cKDTree

from . import astro
from .net import session
from .schema import Staging
from .sources import gaia, gaia_dr4

log = logging.getLogger("starmap_collector")

MATCH_ARCSEC = 1.0
MATCH_DMAG = 0.5


def staged_dr3(cfg, lo: int, hi: int) -> tuple[pd.DataFrame, float]:
    """Staged DR3 stars with source_id in [lo, hi), and the faintest finished band's limit.

    Reads the band list directly: opening it through BandState may tidy up files,
    which would interfere with a collector that is running.
    """
    import json

    st = Staging(cfg.staging_dir, "gaia")
    path = st.dir / "_bands.json"
    if not path.exists():
        return pd.DataFrame(), float("nan")
    frames, depth = [], float("nan")
    cols = ["ra", "dec", "source_id", "vmag", "plx_snr", "dist_pc"]
    for band in json.loads(path.read_text()).get("bands", []):
        if not band["done"]:
            continue
        depth = np.nanmax([depth, band["hi"]])
        for i, a, b in gaia.chunk_ranges(band["chunks"]):
            p = st.part_path("stars", gaia._band_part(band["lo"], band["hi"], i))
            if a >= hi or b <= lo or not p.exists() or gaia.part_version(p) < gaia.STAGE_VERSION:
                continue
            df = pd.read_parquet(p, columns=cols)
            sid = df["source_id"].astype("int64")
            frames.append(df[(sid >= lo) & (sid < hi)])
    return (pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()), depth


def compare(new: pd.DataFrame, old: pd.DataFrame) -> dict:
    """Pair DR4 and DR3 stars by position and brightness (ids are not comparable)."""
    unit = lambda d: astro.radec_to_unit_icrs(d["ra"].to_numpy(), d["dec"].to_numpy())  # noqa: E731
    dist, j = cKDTree(unit(new)).query(unit(old), distance_upper_bound=np.radians(MATCH_ARCSEC / 3600))
    i = np.nonzero(np.isfinite(dist))[0]
    j = j[i]
    ok = np.abs(new["vmag"].to_numpy()[j] - old["vmag"].to_numpy()[i]) < MATCH_DMAG
    i, j = i[ok], j[ok]
    s_new, s_old = new["plx_snr"].to_numpy(np.float64)[j], old["plx_snr"].to_numpy(np.float64)[i]
    both = (s_new >= 5) & (s_old >= 5)
    d_new, d_old = new["dist_pc"].to_numpy(np.float64)[j][both], old["dist_pc"].to_numpy(np.float64)[i][both]
    med = lambda v: float(np.median(v)) if len(v) else float("nan")  # noqa: E731
    return {
        "matched": len(i),
        "gain": med(s_new[both] / s_old[both]),
        "shift": med(np.abs(d_new / d_old - 1)),
        "gained": int(((s_new >= 5) & ~(s_old >= 5)).sum()),
        "lost": int((~(s_new >= 5) & (s_old >= 5)).sum()),
    }


def run(cfg, region: str) -> str:
    sess = session()
    base = cfg.gaia_dr4_url
    regions = gaia_dr4.list_regions(base, sess)
    n_files = sum(len(v) for v in regions.values())
    if region not in regions:
        raise SystemExit(f"no DR4 region {region!r}; names look like {', '.join(list(regions)[:5])}")
    files = regions[region]
    lo, hi = gaia_dr4.region_range(region)
    work = cfg.work_dir / "trial-dr4"
    tmp = work / "files"
    frames, size, used, secs = [], 0, 0, 0.0
    ranges = gaia_dr4.supports_ranges(base, files[0][0], sess)
    try:
        for rel, md5 in files:
            log.info("trial: downloading %s", rel)
            dest = tmp / rel.rsplit("/", 1)[-1]
            secs += gaia_dr4.fetch_file(base, rel, md5, dest, sess)
            size += dest.stat().st_size
            used += gaia_dr4.used_bytes(dest)
            frames.append(gaia_dr4.read_raw(dest))
            dest.unlink()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    raw = pd.concat(frames, ignore_index=True)
    sid = raw["source_id"].astype("int64")
    outside = int(((sid < lo) | (sid >= hi)).sum())
    absent = [c for c in gaia_dr4.COLUMNS if raw[c].isna().all()]
    new = gaia_dr4.normalise(raw)
    old, depth = staged_dr3(cfg, lo, hi)

    speed = size / max(secs, 1e-6)
    whole = size / len(files) * n_files
    three_d = new["plx_snr"] >= gaia_dr4.MIN_SNR
    unreliable = raw["unreliable_astrometry"].eq(True)
    raw_snr = gaia_dr4.parallax(raw)[1]
    out = [
        f"Gaia DR4 trial, region {region}",
        f"ESA lists {len(regions)} regions in {n_files} files",
        f"downloaded {len(files)} files, {size / 1e6:.0f} MB in {secs:.0f} s ({speed / 1e6:.1f} MB/s), checksums match",
        f"at this speed ESA's 586 GB table takes {586e9 / speed / 3600:.1f} hours"
        f" (this region's file size scales to {whole / 1e9:.0f} GB)",
        f"server can send parts of a file: {'yes' if ranges else 'no'};"
        f" the columns the map uses are {100 * used / size:.0f}% of the bytes",
        f"columns empty or missing: {', '.join(absent) or 'none'}",
        f"rows: {len(raw)}, outside the region's id range: {outside}",
        f"rows without a parallax: {int(raw['parallax'].isna().sum())}",
        f"stars with a 3D position: {int(three_d.sum())}"
        f" (of these ESA flags {int((unreliable & (raw_snr >= gaia_dr4.MIN_SNR)).sum())} as unreliable astrometry)",
    ]
    if len(old):
        r = compare(new, old)
        out += [
            f"DR3 stars staged here: {len(old)}, down to G {depth:g}; {r['matched']} found again in DR4",
            f"distance precision: median {r['gain']:.2f} times better; distances move by {100 * r['shift']:.1f}% (median)",
            f"3D positions gained: {r['gained']}, lost: {r['lost']}",
        ]
    else:
        out.append("no finished DR3 stars are staged for this region, so nothing to compare")
    disk = shutil.disk_usage(cfg.data_dir)
    out.append(f"free disk under {cfg.data_dir}: {disk.free / 1e9:.0f} GB of {disk.total / 1e9:.0f} GB")
    report = "\n".join(out)
    work.mkdir(parents=True, exist_ok=True)
    (work / "report.txt").write_text(report + "\n")
    return report
