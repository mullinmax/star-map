"""Cross catalogue deduplication by sky position.

Distances to one object disagree a lot between catalogues (10%+), so matching
is done on the sky (angular separation) with loose checks on distance and
apparent brightness.  Small catalogues are merged in memory; the big one
(Gaia, GLADE+) is streamed part by part against a KD-tree of the small ones.
"""

from __future__ import annotations

import logging
import re
from typing import Iterable, Iterator

import numpy as np
import pandas as pd
from scipy.spatial import cKDTree

from . import astro

log = logging.getLogger(__name__)

STAR_MATCH_ARCSEC = 3.0
STAR_MATCH_ARCSEC_FALLBACK = 30.0  # for catalogues with poor astrometry (looser checks below)
EXTENDED_MATCH_ARCSEC = 20.0

_CATALOGUE_NAME = re.compile(r"^(Gaia DR\d|HIP|HD|HR|GJ|Gl|TYC|2MASS|PGC|NGC|IC|WISE|TIC|KIC|KOI)\b", re.I)


def name_rank(name: str) -> int:
    """Lower is a nicer display name: proper names beat catalogue designations."""
    if not name:
        return 9
    if name.startswith("Gaia DR"):
        return 8
    if _CATALOGUE_NAME.match(name):
        return 5
    return 0


def _unit(df: pd.DataFrame) -> np.ndarray:
    return astro.radec_to_unit_icrs(df["ra"].to_numpy(), df["dec"].to_numpy())


def _chord(arcsec: float) -> float:
    return 2.0 * np.sin(np.radians(arcsec / 3600.0) / 2.0)


def _app_mag(df: pd.DataFrame) -> np.ndarray:
    return df["absmag"].to_numpy(np.float64) + astro.distance_modulus(df["dist_pc"].to_numpy())


def _compatible(a: pd.DataFrame, ia, b: pd.DataFrame, ib, max_dlogd: float, max_dmag: float) -> np.ndarray:
    da = a["dist_pc"].to_numpy()[ia]
    db = b["dist_pc"].to_numpy()[ib]
    ok = np.abs(np.log10(np.maximum(da, 1e-6) / np.maximum(db, 1e-6))) < max_dlogd
    ma = _app_mag(a)[ia]
    mb = _app_mag(b)[ib]
    ok &= ~(np.abs(ma - mb) > max_dmag)  # NaN magnitudes pass
    return ok


def _merge_into(keep: pd.DataFrame, ik: np.ndarray, other: pd.DataFrame, io: np.ndarray, layer: str) -> None:
    """Copy names, aliases and missing physical values from other[io] into keep[ik] (in place)."""
    if len(ik) == 0:
        return
    kn = keep["name"].to_numpy(dtype=object)
    on = other["name"].to_numpy(dtype=object)
    ka = keep["aliases"].to_numpy(dtype=object)
    oa = other["aliases"].to_numpy(dtype=object)
    new_names = kn[ik].copy()
    new_alias = ka[ik].copy()
    for j, (k, o) in enumerate(zip(ik, io)):
        if name_rank(on[o]) < name_rank(kn[k]):
            new_names[j] = on[o]
        parts = [p for p in (str(ka[k]) + "|" + str(oa[o])).split("|") if p]
        new_alias[j] = "|".join(dict.fromkeys(parts))
    cols = keep.columns
    keep.iloc[ik, cols.get_loc("name")] = new_names
    keep.iloc[ik, cols.get_loc("aliases")] = new_alias
    fill_cols = ["teff", "radius_rsun"] if layer == "stars" else ["teff"]
    for c in fill_cols:
        kv = keep[c].to_numpy()[ik]
        ov = other[c].to_numpy()[io]
        keep.iloc[ik, cols.get_loc(c)] = np.where(np.isnan(kv), ov, kv)
    if "system_id" in cols:
        ks = keep["system_id"].to_numpy(dtype=object)[ik]
        os_ = other["system_id"].to_numpy(dtype=object)[io]
        keep.iloc[ik, cols.get_loc("system_id")] = np.where(ks == "", os_, ks)


def _match(a: pd.DataFrame, b: pd.DataFrame, arcsec: float, layer: str):
    """Return index pairs (ia, ib) of one-to-one matches between a and b."""
    if len(a) == 0 or len(b) == 0:
        return np.empty(0, int), np.empty(0, int)
    ua, ub = _unit(a), _unit(b)
    tree = cKDTree(ua)
    dist, ia = tree.query(ub, k=1, distance_upper_bound=_chord(arcsec))
    ib = np.nonzero(np.isfinite(dist))[0]
    ia = ia[ib]
    dist = dist[ib]
    if layer == "stars":
        ok = _compatible(a, ia, b, ib, max_dlogd=0.25, max_dmag=1.5)
        near = a["dist_pc"].to_numpy()[ia] > 1e-3  # never match the Sun
        ok &= near
    else:
        ok = _compatible(a, ia, b, ib, max_dlogd=0.35, max_dmag=2.5)
    ia, ib, dist = ia[ok], ib[ok], dist[ok]
    # One-to-one: keep the closest b for each a.
    order = np.lexsort((dist, ia))
    ia, ib = ia[order], ib[order]
    first = np.ones(len(ia), bool)
    first[1:] = ia[1:] != ia[:-1]
    return ia[first], ib[first]


def _match_by_alias(a: pd.DataFrame, b: pd.DataFrame):
    """Exact designation matches (e.g. 'HD 209458' in both catalogues)."""
    amap: dict[str, int] = {}
    for i, al in enumerate(a["aliases"].to_numpy(dtype=object)):
        for p in str(al).split("|"):
            if p and not p.startswith("Gaia DR"):
                amap.setdefault(p.lower(), i)
    ia, ib = [], []
    for j, al in enumerate(b["aliases"].to_numpy(dtype=object)):
        for p in str(al).split("|"):
            i = amap.get(p.lower())
            if i is not None:
                ia.append(i)
                ib.append(j)
                break
    return np.array(ia, int), np.array(ib, int)


def merge_small(frames: list[pd.DataFrame], layer: str) -> pd.DataFrame:
    """Merge small catalogues in priority order; later frames only add unmatched objects."""
    master: pd.DataFrame | None = None
    for df in frames:
        df = df.reset_index(drop=True)
        if master is None:
            master = df.copy()
            continue
        if layer == "stars":
            ia1, ib1 = _match_by_alias(master, df)
            rest = np.setdiff1d(np.arange(len(df)), ib1)
            ia2, ib2r = _match(master, df.iloc[rest].reset_index(drop=True), STAR_MATCH_ARCSEC_FALLBACK, layer)
            ia = np.concatenate([ia1, ia2])
            ib = np.concatenate([ib1, rest[ib2r]])
        else:
            ia, ib = _match(master, df, EXTENDED_MATCH_ARCSEC, layer)
        _merge_into(master, ia, df, ib, layer)
        added = df.drop(index=ib)
        log.info("merge %s: %d matched, %d added", df["source"].iloc[0] if len(df) else "?", len(ib), len(added))
        master = pd.concat([master, added], ignore_index=True)
    return master if master is not None else pd.DataFrame()


def stream_dedup(
    small: pd.DataFrame, parts: Iterable[pd.DataFrame], layer: str, keep: str
) -> Iterator[pd.DataFrame]:
    """Deduplicate a streamed big catalogue against an in-memory small one.

    keep="stream": the streamed row survives and inherits names (Gaia beats HYG).
    keep="small": the small catalogue's row survives (OpenNGC beats GLADE+).
    Yields deduplicated frames; the surviving small rows are yielded last.
    """
    small = small.reset_index(drop=True)
    consumed = np.zeros(len(small), bool)
    arcsec = STAR_MATCH_ARCSEC if layer == "stars" else EXTENDED_MATCH_ARCSEC
    small_unit = _unit(small) if len(small) else np.empty((0, 3))
    tree = cKDTree(small_unit) if len(small) else None
    for part in parts:
        part = part.reset_index(drop=True)
        if tree is None or len(part) == 0:
            yield part
            continue
        dist, isml = tree.query(_unit(part), k=1, distance_upper_bound=_chord(arcsec))
        ip = np.nonzero(np.isfinite(dist))[0]
        isml, dist = isml[ip], dist[ip]
        if layer == "stars":
            ok = _compatible(small, isml, part, ip, max_dlogd=0.25, max_dmag=1.5)
            ok &= small["dist_pc"].to_numpy()[isml] > 1e-3
        else:
            ok = _compatible(small, isml, part, ip, max_dlogd=0.35, max_dmag=2.5)
        ok &= ~consumed[isml]
        ip, isml, dist = ip[ok], isml[ok], dist[ok]
        order = np.lexsort((dist, isml))
        ip, isml = ip[order], isml[order]
        first = np.ones(len(ip), bool)
        first[1:] = isml[1:] != isml[:-1]
        ip, isml = ip[first], isml[first]
        consumed[isml] = True
        if keep == "stream":
            _merge_into(part, ip, small, isml, layer)
            yield part
        else:
            _merge_into(small, isml, part, ip, layer)
            yield part.drop(index=ip)
    log.info("stream dedup (%s): %d of %d small catalogue rows matched", layer, consumed.sum(), len(small))
    if keep == "stream":
        yield small[~consumed]
    else:
        yield small
