"""Magellanic Cloud members, the sky-only layer, and re-staging old Gaia bands."""

import json
import sqlite3

import numpy as np
import pandas as pd
import pytest

from starmap_collector import __main__ as cli
from starmap_collector.build import build, place_stars
from starmap_collector.config import Config
from starmap_collector.dedup import stream_dedup
from starmap_collector.schema import Staging
from starmap_collector.sources import gaia, gaia_hip, gaia_mc

LMC = gaia_mc.CLOUDS[1]
FITS = {1: {"median": [1.85, 0.32], "cov": [[0.04, 0.0], [0.0, 0.04]], "stars": 1}}


def _raw(ra, dec, pmra, pmdec, snr, g=18.0):
    n = len(ra)
    return pd.DataFrame({
        "source_id": np.arange(n) + 1, "ra": ra, "dec": dec, "pmra": pmra, "pmdec": pmdec,
        "phot_g_mean_mag": np.full(n, g), "bp_rp": np.full(n, 0.8), "parallax": np.full(n, 0.05),
        "parallax_over_error": snr, "r_med_geo": np.full(n, 3000.0), "r_med_photogeo": np.full(n, 2500.0),
        "teff_gspphot": np.nan, "radius_gspphot": np.nan,
    })


def test_orthographic_at_the_centre_is_plain_proper_motion():
    x, y, mux, muy = gaia_mc.orthographic([LMC[1]], [LMC[2]], [1.8], [0.3], LMC[1], LMC[2])
    assert abs(x[0]) < 1e-12 and abs(y[0]) < 1e-12
    assert np.allclose([mux[0], muy[0]], [1.8, 0.3])


def test_fit_motion_finds_the_cloud_among_foreground():
    rng = np.random.default_rng(3)
    n, m = 4000, 200
    ra = np.concatenate([LMC[1] + rng.normal(0, 1, n), LMC[1] + rng.normal(0, 1, m)])
    dec = np.concatenate([LMC[2] + rng.normal(0, 0.5, n), LMC[2] + rng.normal(0, 0.5, m)])
    pmra = np.concatenate([rng.normal(1.85, 0.2, n), rng.normal(5, 4, m)])
    pmdec = np.concatenate([rng.normal(0.32, 0.2, n), rng.normal(-3, 4, m)])
    fit = gaia_mc.fit_motion(pd.DataFrame({"ra": ra, "dec": dec, "pmra": pmra, "pmdec": pmdec}), LMC[1], LMC[2], LMC[4])
    # The orthographic frame turns slightly away from the centre; the median stays close.
    assert abs(fit["median"][0] - 1.85) < 0.1 and abs(fit["median"][1] - 0.32) < 0.1
    assert np.sqrt(fit["cov"][0][0]) < 0.4


def test_classify_uses_the_published_cuts():
    raw = _raw(
        ra=[LMC[1], LMC[1], LMC[1], LMC[1] + 0.0, 200.0],
        dec=[LMC[2], LMC[2], LMC[2], LMC[2] + 25.0, 30.0],
        pmra=[1.85, 1.85, 6.0, 1.85, 1.85], pmdec=[0.32, 0.32, 0.32, 0.32, 0.32],
        snr=[1.0, 8.0, 1.0, 1.0, 1.0],
    )
    # member, parallax measured (foreground), wrong motion, outside the 20 deg cone, other side of the sky
    assert gaia_mc.classify(raw, FITS).tolist() == [1, 0, 0, 0, 0]
    faint = _raw([LMC[1]], [LMC[2]], [1.85], [0.32], [1.0], g=20.7)
    assert gaia_mc.classify(faint, FITS).tolist() == [0]  # G < 20.5 only
    assert gaia_mc.classify(raw, None).tolist() == [0] * 5


def test_fetch_measures_each_cloud(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    rng = np.random.default_rng(1)
    queries = []

    def run_async(self, q, maxrec=None):
        queries.append(q)
        ra0 = float(q.split("CIRCLE('ICRS', ")[1].split(",")[0])
        dec0 = float(q.split("CIRCLE('ICRS', ")[1].split(",")[1])
        n = 500
        return pd.DataFrame({"ra": ra0 + rng.normal(0, 0.3, n), "dec": dec0 + rng.normal(0, 0.3, n),
                             "pmra": rng.normal(1.0, 0.1, n), "pmdec": rng.normal(-1.0, 0.1, n)})

    monkeypatch.setattr(gaia_mc.Tap, "run_async", run_async)
    cfg = Config()
    st = Staging(cfg.staging_dir, "gaia_mc")
    gaia_mc.fetch(cfg, st, None)
    assert len(queries) == 2 and all("random_index <" in q and "parallax_over_error < 5" in q for q in queries)
    fits = gaia_mc.load(st)
    assert set(fits) == {1, 2}


def test_place_stars_members_measured_and_sky_only():
    df = pd.DataFrame({
        "ra": [80.0, 10.0, 20.0, 30.0], "dec": [-70.0, 5.0, 6.0, 7.0], "dist_pc": [2500.0, 100.0, 3000.0, 50.0],
        "absmag": [5.0, 3.0, 2.0, 4.0], "vmag": [17.0, 8.0, 14.4, np.nan],
        "plx_snr": [1.0, 30.0, 2.0, np.nan], "cloud": [1, 0, 0, 0],
    })
    known, sky = place_stars(df, 5.0)
    assert known["dist_pc"].tolist() == [49_590.0, 100.0, 50.0]  # member, measured, other catalogue
    assert abs(known["absmag"].iloc[0] - (17.0 - 5 * np.log10(4959.0))) < 1e-4
    assert sky["ra"].tolist() == [20.0]


def test_poor_parallax_takes_another_catalogues_distance():
    small = pd.DataFrame({"ra": [10.0], "dec": [20.0], "dist_pc": [8.0], "absmag": [9.0], "teff": np.nan,
                          "radius_rsun": np.nan, "source": "hyg", "source_id": "GJ 1", "name": "GJ 1",
                          "aliases": "GJ 1", "system_id": ""})
    part = pd.DataFrame({"ra": [10.0], "dec": [20.0], "dist_pc": [900.0], "absmag": [np.float32(0.0)],
                         "teff": np.nan, "radius_rsun": np.nan, "source": "gaia", "source_id": "5",
                         "name": "Gaia DR3 5", "aliases": "Gaia DR3 5", "system_id": "",
                         "vmag": [np.float32(9.0 + 5 * np.log10(0.8))], "plx_snr": [np.float32(2.0)], "cloud": [0]})
    part["absmag"] = (part["vmag"] - 5 * np.log10(90.0)).astype(np.float32)
    out = pd.concat(list(stream_dedup(small, [part], "stars", keep="stream")), ignore_index=True)
    assert len(out) == 1 and out["dist_pc"].iloc[0] == 8.0 and np.isnan(out["plx_snr"].iloc[0])


def _clouds(cfg, staging, sess):
    staging.dir.mkdir(parents=True, exist_ok=True)
    (staging.dir / gaia_mc.FILE).write_text(json.dumps({"1": FITS[1]}))
    return {}


def _setup(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_SOURCES", "solar,gaia")
    monkeypatch.setenv("STARMAP_GAIA_MAG_LIMIT", "4")
    monkeypatch.setenv("STARMAP_GAIA_CHUNKS", "2")
    monkeypatch.setenv("STARMAP_NODE_CAPACITY", "64")
    monkeypatch.setattr(gaia_hip, "fetch", lambda cfg, staging, sess: {})
    monkeypatch.setattr(gaia_mc, "fetch", _clouds)
    queries = []

    def run_async(self, q, maxrec=None):
        queries.append(q)
        lo = int(q.split("source_id >= ")[1].split()[0])
        rng = np.random.default_rng(lo % 1000)
        n = 40
        # Half measured nearby stars, half LMC stars with no usable parallax, a few faint unknowns.
        raw = _raw(
            ra=np.concatenate([rng.uniform(0, 360, n), LMC[1] + rng.normal(0, 1, n)]),
            dec=np.concatenate([rng.uniform(-60, 60, n), LMC[2] + rng.normal(0, 1, n)]),
            pmra=np.concatenate([rng.normal(30, 10, n), np.full(n, 1.85)]),
            pmdec=np.concatenate([rng.normal(-30, 10, n), np.full(n, 0.32)]),
            snr=np.concatenate([np.full(n - 5, 40.0), np.full(5, 1.5), np.full(n, 0.5)]),
            g=3.5,
        )
        raw["source_id"] = lo + np.arange(len(raw))
        raw["r_med_photogeo"] = np.concatenate([rng.uniform(5, 200, n), np.full(n, 2500.0)])
        return raw

    monkeypatch.setattr(gaia.Tap, "run_async", run_async)
    return Config(), queries


def test_build_has_cloud_members_and_a_sky_layer(tmp_path, monkeypatch):
    cfg, _ = _setup(tmp_path, monkeypatch)
    res = cli.fetch_all(cfg)
    assert "error" not in res["gaia"], res
    out = build(cfg)
    idx = sqlite3.connect(out / "index.sqlite")
    layers = {n: json.loads(m) for n, m in idx.execute("SELECT name, meta FROM layers")}
    assert layers["stars"]["count"] == 1 + 2 * (35 + 40)  # Sun, measured stars, LMC members
    # The sky layer holds every star but the Sun: five faint unknowns per chunk, and each
    # measured star again as it appears from Earth.
    assert layers["sky"]["count"] == 2 * 5 + 2 * (35 + 40)
    assert layers["sky"]["all_stars"] is True
    rows, tiles_ = [], []
    for f in (out / "sky").glob("*.sqlite"):
        con = sqlite3.connect(f)
        rows += con.execute("SELECT node, i, x, y, z, dist_pc, absmag FROM objects").fetchall()
        tiles_ += con.execute("SELECT key, tile FROM nodes").fetchall()
    unknown = [r for r in rows if r[5] is None]
    assert len(unknown) == 10
    for _, _, x, y, z, _, _ in unknown:
        assert abs(np.hypot(np.hypot(x, y), z) - 10.0) < 1e-6
    # A measured star: its record is the real one, its tile entry the view from Earth.
    import gzip

    raw = {k: gzip.decompress(t) for k, t in tiles_}
    checked = 0
    for node, i, x, y, z, d, absmag in rows:
        if d is None:
            continue
        n = int.from_bytes(raw[node][8:12], "little")
        pos = np.frombuffer(raw[node], "<f8", 3 * n, 240).reshape(n, 3)[i]
        mag = np.frombuffer(raw[node], "<f4", n, 240 + 24 * n)[i]
        r = np.hypot(np.hypot(x, y), z)
        assert abs(r - d) < 1e-6 * max(d, 1) and abs(np.linalg.norm(pos) - 10.0) < 1e-6
        assert np.allclose(pos / 10.0, np.array([x, y, z]) / r, atol=1e-9)
        assert abs(mag - (absmag + 5 * np.log10(d / 10))) < 1e-3
        checked += 1
    assert checked == 150
    rows = []
    for f in (out / "stars").glob("*.sqlite"):
        rows += sqlite3.connect(f).execute("SELECT dist_pc FROM objects WHERE source='gaia'").fetchall()
    dists = sorted(r[0] for r in rows)
    assert sum(abs(d - 49_590.0) < 1e-6 for d in dists) == 80
    assert not any(1000 < d < 40_000 for d in dists)  # no spike


def test_old_bands_are_refetched_and_kept_until_replaced(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch)
    cli.fetch_all(cfg)
    st = Staging(cfg.staging_dir, "gaia")
    parts = gaia.staged_parts(st)
    assert len(parts) == 2 and all(gaia.part_version(p) == gaia.STAGE_VERSION for p in parts)
    # Pretend the bands were staged by the previous version.
    for p in parts:
        df = pd.read_parquet(p).drop(columns=["vmag", "plx_snr", "cloud"])
        df.to_parquet(p)
    info = json.loads((st.dir / "_COMPLETE").read_text())
    info["signature"] = "3-4"
    (st.dir / "_COMPLETE").write_text(json.dumps(info))
    assert all(gaia.part_version(p) == 1 for p in gaia.staged_parts(st))
    queries.clear()
    cli.fetch_all(cfg)
    assert len(queries) == 2
    assert all(gaia.part_version(p) == gaia.STAGE_VERSION for p in gaia.staged_parts(st))
    queries.clear()
    cli.fetch_all(cfg)
    assert queries == []


def test_gaia_waits_for_the_cloud_motions(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch)

    def broken(cfg, staging, sess):
        raise RuntimeError("archive down")

    monkeypatch.setattr(gaia_mc, "fetch", broken)
    res = cli.fetch_all(cfg)
    assert "error" in res["gaia"] and queries == []
