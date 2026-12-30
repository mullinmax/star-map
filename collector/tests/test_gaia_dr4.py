"""Gaia DR4 bulk files, served from a local HTTP server in ESA's layout."""

import hashlib
import json
import re
import sqlite3
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from starmap_collector import __main__ as cli
from starmap_collector import build as build_mod
from starmap_collector.config import Config
from starmap_collector.dedup import stream_dedup
from starmap_collector.schema import Staging
from starmap_collector.schema import normalise as to_schema
from starmap_collector.sources import gaia, gaia_clouds, gaia_dr4, gaia_hip, gaia_mc

REGIONS = "0123456789AB"  # the coarsest possible split of the sky: one region per base pixel


def test_region_ranges():
    assert gaia_dr4.region_range("0") == (0, 2**59)
    assert gaia_dr4.region_range("B")[1] == 12 * 2**59
    # The four children of a region tile it exactly.
    lo, hi = gaia_dr4.region_range("A21")
    kids = [gaia_dr4.region_range("A21" + d) for d in "0123"]
    assert kids[0][0] == lo and kids[-1][1] == hi
    assert all(a[1] == b[0] for a, b in zip(kids, kids[1:]))
    with pytest.raises(ValueError):
        gaia_dr4.region_range("C0")


def test_listing():
    text = (
        "41168b74b704f5ad05cd3a170dab787c  ./data/region=000/sector_001/GaiaSource_000_001_001.parquet\n"
        "5fa3c05cd9063617ff5ad78721cc8369  ./data/region=A101/sector_001/GaiaSource_A101_001_001.parquet\n"
        "037d350e2cf2ca92f94eaa613e7fb92f  ./data/region=A101/sector_001/GaiaSource_A101_001_002.parquet\n"
        "00000000000000000000000000000000  ./_license.txt\n"
    )
    got = gaia_dr4.parse_listing(text)
    assert list(got) == ["000", "A101"]
    assert got["A101"][1] == (
        "data/region=A101/sector_001/GaiaSource_A101_001_002.parquet", "037d350e2cf2ca92f94eaa613e7fb92f")
    with pytest.raises(RuntimeError, match="unexpected line"):
        gaia_dr4.parse_listing("0" * 32 + "  ./data/region=X1/GaiaSource.parquet")


def test_missing_regions_are_noticed():
    gaia_dr4.check_whole_sky(REGIONS)
    gaia_dr4.check_whole_sky(["00", "01", "02", "03", *REGIONS[1:]])
    for bad in (REGIONS[:10], REGIONS[1:], ["00", "01", "03", *REGIONS[1:]]):
        with pytest.raises(RuntimeError):
            gaia_dr4.check_whole_sky(bad)


def _raw(region="0", n=40):
    """Odd rows have a good parallax (100 pc), even rows a poor one."""
    lo, _ = gaia_dr4.region_range(region)
    k = REGIONS.index(region[0])
    odd = np.arange(n) % 2 == 1
    return pd.DataFrame({
        "source_id": lo + np.arange(n) * 1000, "ra": 5.0 + 30 * k + np.arange(n) * 0.1,
        "dec": -30.0 + np.arange(n) * 0.1, "parallax": np.where(odd, 9.95, 0.02), "parallax_error": 0.05,
        "tentative_parallax_bias": -0.05, "pmra": 0.0, "pmdec": 0.0,
        "phot_g_mean_mag": 8.0 + np.arange(n) * 0.05, "bp_rp": 0.8, "teff": 5700.0,
        "unreliable_astrometry": pd.array([False] * n, dtype="boolean"), "unused": 1.0,
        "mh": 0.1, "radial_velocity": np.where(odd, -12.0, np.nan),
        "phot_variable_best_class": np.where(odd, "RR", None),
    })


def _ap(region="0", n=40):
    """ap_xp rows for the odd stars only: FLAME values for the first half, GSP-Phot alone for the rest."""
    ids = _raw(region, n)["source_id"].to_numpy()[1::2]
    flame = np.arange(len(ids)) < len(ids) // 2
    out = {"source_id": ids[::-1]}  # not in gaia_source order
    for c, v in {"radius": 2.0, "mass": 1.5, "age": 3.0, "lum": 5.0}.items():
        out[f"{c}_flame"] = np.where(flame, v, np.nan)[::-1]
    for c in ("radius", "mass", "age"):
        out[f"{c}_gspphot"] = np.full(len(ids), 9.0)
    noise = np.random.default_rng(2).uniform(size=(len(ids) * 3000, 1))  # a big column nobody asks for
    df = pd.DataFrame(out)
    df["spectrum"] = list(noise.reshape(len(ids), 3000))
    return df


def test_bias_and_poor_or_flagged_parallaxes():
    raw = _raw(n=6)
    raw.loc[3, "parallax"] = np.nan
    raw.loc[5, "unreliable_astrometry"] = True
    raw.loc[0, "unreliable_astrometry"] = pd.NA
    df = gaia_dr4.normalise(raw)
    assert df["dist_pc"][1] == pytest.approx(100.0)  # 9.95 + 0.05 mas
    assert df["plx_snr"][1] == pytest.approx(200.0)
    assert df["dist_pc"][[0, 2, 3, 4, 5]].isna().all()  # direction only
    assert np.isfinite(df["vmag"]).all()
    assert df["name"][0].startswith("Gaia DR4 ")
    measured, sky = build_mod.place_stars(to_schema(df, "stars"), 5.0)
    assert (len(measured), len(sky)) == (1, 5)


def test_positions_go_back_to_2016():
    raw = _raw(n=1).assign(ra=10.0, dec=60.0, pmra=1000.0, pmdec=-2000.0)
    df = gaia_dr4.normalise(raw)
    assert (10.0 - df["ra"][0]) * 3600 * 0.5 == pytest.approx(1.5)  # cos(60 deg) = 0.5
    assert (df["dec"][0] - 60.0) * 3600 == pytest.approx(3.0)


def test_duplicates_keep_the_better_parallax():
    raw = _raw(n=4)
    raw.loc[0, ["ra", "dec"]] = raw.loc[1, ["ra", "dec"]].to_numpy()  # poor copy of star 1
    df = gaia_dr4.normalise(raw)
    assert df["source_id"].tolist() == raw["source_id"][1:].astype(str).tolist()


def test_binary_parallaxes_are_restored():
    raw = _raw(n=4)
    raw.loc[1, "parallax"] = np.nan
    fix = pd.DataFrame({"source_id": raw["source_id"][[1, 3]], "parallax": [20.0, 99.0], "parallax_error": 0.1,
                        "pmra": 1.0, "pmdec": 2.0})
    got = gaia_dr4.fill_binaries(raw, fix)
    assert got["parallax"][1] == 20.0 and got["pmdec"][1] == 2.0
    assert got["parallax"][3] == 9.95  # only where gaia_source has none


def test_one_dr4_source_per_hipparcos_star():
    rows = pd.DataFrame({
        "source_id": [11, 12, 13], "hip": [1, 1, 2], "angular_distance": [5.0, 90.0, 1.0],
        "probable_match": ["false", "true", "true"], "parallax": [1.0, 9.95, 4.0], "parallax_error": 0.1,
        "tentative_parallax_bias": -0.05, "unreliable_astrometry": ["false", "false", "true"],
        "hip_plx": 10.0, "hip_e_plx": 1.0,
    })
    got = gaia_dr4.tidy_hip(rows)
    assert got["source_id"].tolist() == [12, 13]
    assert got["parallax"][0] == pytest.approx(10.0)
    assert np.isnan(got["parallax"][1])  # flagged as unreliable: Hipparcos wins
    assert gaia_hip.hip_more_precise(got).tolist() == [False, True]


def test_stars_without_a_distance_still_match_other_catalogues():
    part = to_schema(gaia_dr4.normalise(_raw(n=3)), "stars")
    near = part.iloc[[0]]
    small = to_schema(pd.DataFrame({
        "ra": near["ra"], "dec": near["dec"], "dist_pc": 12.0, "teff": 5000.0, "source": "hyg", "source_id": "7",
        "absmag": near["vmag"] - 5 * np.log10(12.0 / 10), "name": "Gliese 1", "aliases": "Gliese 1"}), "stars")
    out = pd.concat(stream_dedup(small, [part], "stars", keep="stream"), ignore_index=True)
    assert len(out) == 3  # no second copy
    star = out[out["name"] == "Gliese 1"].iloc[0]
    assert star["dist_pc"] == pytest.approx(12.0) and np.isfinite(star["absmag"])
    # A star of a very different brightness at the same place is not the same star.
    small["absmag"] += 5
    assert len(pd.concat(stream_dedup(small, [part], "stars", keep="stream"))) == 4


def test_hipparcos_distance_for_a_star_without_its_own():
    part = to_schema(gaia_dr4.normalise(_raw(n=1)), "stars")
    xm = pd.DataFrame({"source_id": part["source_id"].astype("int64"), "hip": 1, "parallax": np.nan,
                       "parallax_error": 0.1, "hip_plx": 50.0, "hip_e_plx": 1.0})
    got = gaia_hip.apply(part, xm).iloc[0]
    assert got["dist_pc"] == pytest.approx(20.0)
    assert got["absmag"] == pytest.approx(got["vmag"] - 5 * np.log10(2.0), abs=1e-4)


# ------------------------------------------------------------------ the whole changeover
def _publish(root, regions=REGIONS, table="GaiaSource", rows=_raw):
    lines = ["00000000000000000000000000000000  ./_license.txt"]
    for r in regions:
        rel = f"data/region={r}/sector_001/{table}_{r}_001_001.parquet"
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        rows(r).to_parquet(root / rel, index=False)
        lines.append(f"{hashlib.md5((root / rel).read_bytes()).hexdigest()}  ./{rel}")
    (root / "_MD5SUM.txt").write_text("\n".join(lines) + "\n")


# Two stars of region B as ESA's Cloud member list might have them: number 1 has a parallax of
# its own (100 pc), number 2 has none worth using.
MEMBERS = pd.DataFrame({"source_id": gaia_dr4.region_range("B")[0] + np.array([1, 2]) * 1000,
                        "probability_lmc": [0.9, 0.2], "probability_smc": [np.nan, 0.7]})


def _archive(self, q, maxrec=None):
    """The small archive queries."""
    if "lmc_smc_members" in q:
        return MEMBERS[(MEMBERS["source_id"] >= int(re.search(r"source_id >= (\d+)", q)[1]))
                       & (MEMBERS["source_id"] < int(re.search(r"source_id < (\d+)", q)[1]))]
    if "dr3_neighbourhood" in q:
        cols = ["source_id", "hip", "angular_distance", "probable_match", "parallax", "parallax_error",
                "tentative_parallax_bias", "unreliable_astrometry", "hip_plx", "hip_e_plx"]
        return pd.DataFrame(columns=cols)
    if "nss_" in q:
        return pd.DataFrame(columns=["source_id", "parallax", "parallax_error", "pmra", "pmdec"])
    ra0, dec0 = map(float, re.search(r"CIRCLE\('ICRS', ([\d.]+), (-?[\d.]+)", q).groups())
    assert "gaiadr4.gaia_source" in q
    rng = np.random.default_rng(1)
    return pd.DataFrame({"ra": ra0 + rng.normal(0, 0.1, 200), "dec": dec0 + rng.normal(0, 0.1, 200),
                         "pmra": rng.normal(1, 0.1, 200), "pmdec": rng.normal(1, 0.1, 200)})


asked_handler = [None]


@pytest.fixture
def esa(tmp_path, monkeypatch):
    root = tmp_path / "esa" / "main"
    ap = tmp_path / "esa" / "ap"
    root.mkdir(parents=True)
    ap.mkdir()
    _publish(root)
    _publish(ap, table="ApXp", rows=_ap)
    asked = []

    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            asked.append(self.path)
            want = re.match(r"bytes=(\d*)-(\d*)$", self.headers.get("Range", ""))
            if not want or not Handler.ranges:
                return super().do_GET()
            data = Path(self.translate_path(self.path)).read_bytes()
            a, b = want.groups()
            start = int(a) if a else max(0, len(data) - int(b))
            end = min(len(data), int(b) + 1) if a and b else len(data)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end - 1}/{len(data)}")
            self.send_header("Content-Length", str(end - start))
            self.end_headers()
            self.wfile.write(data[start:end])
            Handler.sent += end - start

        ranges = True
        sent = 0

    srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(root.parent)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path / "data"))
    monkeypatch.setenv("STARMAP_SOURCES", "gaia")
    monkeypatch.setenv("STARMAP_GAIA_MAG_LIMIT", "21")
    monkeypatch.setenv("STARMAP_SCHEDULE_HOURS", "0")
    monkeypatch.setenv("STARMAP_GAIA_DR4_URL", f"http://127.0.0.1:{srv.server_port}/main")
    monkeypatch.setenv("STARMAP_GAIA_DR4_AP_URL", f"http://127.0.0.1:{srv.server_port}/ap")
    monkeypatch.setattr(gaia_dr4.Tap, "run_async", _archive)
    monkeypatch.setattr(gaia_dr4, "retry", lambda fn: fn())
    monkeypatch.setattr(gaia_clouds, "MIN_MEMBERS", 1)
    monkeypatch.setattr(cli, "drop_privileges", lambda d: None)
    asked_handler[0] = Handler
    yield root, asked
    srv.shutdown()


def _dr3_map(cfg):
    """A live map built from a DR3 download that is not finished yet."""
    raw = _raw().rename(columns={"teff": "teff_gspphot"})
    raw["parallax_over_error"] = 50.0
    raw["r_med_geo"] = raw["r_med_photogeo"] = 102.0
    raw["radius_gspphot"] = 1.0
    st = Staging(cfg.staging_dir, "gaia")
    st.write("stars", gaia.normalise_chunk(raw), part=gaia._band_part(3.0, 12.0, 0))
    bands = [{"lo": 3.0, "hi": 12.0, "chunks": 1, "done": True}, {"lo": 12.0, "hi": 21.0, "chunks": 9, "done": False}]
    (st.dir / "_bands.json").write_text(json.dumps({"bands": bands, "capped_checked": True}))
    return build_mod.build(cfg)


def _names(build):
    out = set()
    for p in build.glob("stars/*.sqlite"):
        con = sqlite3.connect(p)
        out |= {r[0] for r in con.execute("SELECT name FROM objects")}
        con.close()
    return out


def test_release_setting(monkeypatch):
    for limit, setting, want in (("12", "auto", "dr3"), ("21", "auto", "dr4"), ("21", "dr3", "dr3"), ("12", "dr4", "dr4")):
        monkeypatch.setenv("STARMAP_GAIA_MAG_LIMIT", limit)
        monkeypatch.setenv("STARMAP_GAIA_RELEASE", setting)
        assert Config().gaia_release == want
    monkeypatch.setenv("STARMAP_GAIA_RELEASE", "dr5")
    with pytest.raises(ValueError):
        Config()


def test_switch_happens_once_and_only_when_complete(tmp_path, monkeypatch, esa):
    root, asked = esa
    cfg = Config()
    old = _dr3_map(cfg)
    dr3_names = _names(old)
    assert dr3_names and all(n.startswith("Gaia DR3") for n in dr3_names)

    # One file is damaged: the regions before it are kept and the old map stays live.
    bad = next((root / "data" / "region=7").rglob("*.parquet"))
    good = bad.read_bytes()
    bad.write_bytes(good[:-1] + b"x")
    assert cli.main(["run"]) == 0
    assert build_mod.current_build(cfg) == old and gaia_dr4.ready_dir(cfg) is None
    assert not list(cfg.staging_dir.rglob("GaiaSource*"))  # nothing left of the originals

    # The next run fetches only what is missing, then switches.
    bad.write_bytes(good)
    asked.clear()
    assert cli.main(["run"]) == 0
    assert sorted(re.findall(r"main/data/region=(.)", " ".join(asked))) == list("789AB")
    new = build_mod.current_build(cfg)
    names = _names(new)
    assert new != old and names and all(n.startswith("Gaia DR4") for n in names)
    assert len(names) == 12 * 20  # every region, the well measured half
    assert (cfg.staging_dir / "gaia" / "_bands.json").exists()  # DR3 is kept

    # Nothing more to do, and going back needs only the setting.
    asked.clear()
    assert cli.main(["run"]) == 0
    assert asked == [] and build_mod.current_build(cfg) == new
    monkeypatch.setenv("STARMAP_GAIA_RELEASE", "dr3")
    assert _names(build_mod.build(Config())) == dr3_names


def test_incomplete_file_list_is_refused(tmp_path, esa):
    root, _ = esa
    _publish(root, REGIONS[:10])  # what a parser that skips A and B would see
    cfg = Config()
    old = _dr3_map(cfg)
    res = cli.fetch_all(cfg)
    assert "stops at" in res["gaia_dr4"]["error"]
    assert build_mod.current_build(cfg) == old


def test_changed_limit_uses_the_old_download_until_the_new_one_is_done(tmp_path, monkeypatch, esa):
    cli.fetch_all(Config())
    first = gaia_dr4.ready_dir(Config())
    monkeypatch.setenv("STARMAP_GAIA_MAG_LIMIT", "20")
    cfg = Config()
    assert gaia_dr4.ready_dir(cfg) == first
    cli.fetch_all(cfg)
    assert gaia_dr4.ready_dir(cfg) != first and not first.exists()


@pytest.mark.parametrize("ranges", [True, False])
def test_star_details_reach_the_map(tmp_path, esa, ranges):
    """Radius and the rest arrive in the object records, from a partial or a whole download."""
    handler = asked_handler[0]
    handler.ranges = ranges
    cfg = Config()
    assert "error" not in cli.fetch_all(cfg)["gaia_dr4"]
    if ranges:
        whole = sum(p.stat().st_size for p in (tmp_path / "esa" / "ap").rglob("*.parquet"))
        assert 0 < handler.sent < whole / 3
    built = build_mod.build(cfg)
    rows = {}
    for p in built.glob("stars/*.sqlite"):
        con = sqlite3.connect(p)
        con.row_factory = sqlite3.Row
        rows |= {int(r["source_id"]): dict(r) for r in con.execute("SELECT * FROM objects")}
        con.close()
    lo, _ = gaia_dr4.region_range("B")
    first, last = rows[lo + 1000], rows[lo + 39000]
    assert (first["radius"], first["mass_msun"], first["age_gyr"], first["lum_lsun"]) == (2.0, 1.5, 3.0, 5.0)
    # Only GSP-Phot knows this one: no luminosity is borrowed or made up.
    assert (last["radius"], last["mass_msun"], last["age_gyr"], last["lum_lsun"]) == (9.0, 9.0, 9.0, None)
    assert first["rv_kms"] == -12.0 and first["variable"] == "RR" and first["mh"] == pytest.approx(0.1)
    # The direction only copy of a star without a second table row has empty details.
    con = sqlite3.connect(next(built.glob("sky/*.sqlite")))
    assert con.execute("SELECT count(*) FROM objects WHERE dist_pc IS NULL AND radius IS NOT NULL").fetchone()[0] == 0
    con.close()
    # Columns for later use are stored next to the stars, row by row.
    kept = pd.read_parquet(gaia_dr4.ready_dir(cfg) / "kept-B.parquet")
    stars = pd.read_parquet(gaia_dr4.ready_dir(cfg) / "stars-B.parquet")
    assert len(kept) == len(stars) and {"pmra", "ag", "classprob_dsc_combmod_quasar"} <= set(kept.columns)


def test_large_footer_is_read_in_full(tmp_path, esa):
    """VO metadata can make the footer larger than the first request."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    path = tmp_path / "esa" / "ap" / "big.parquet"
    table = pa.table({"source_id": [1, 2], "x": [0.5, 1.5], "y": [1, 2]})
    pq.write_table(table.replace_schema_metadata({"vo": "x" * 200_000}), path)
    dest = tmp_path / "got.parquet"
    gaia_dr4.fetch_columns(Config().gaia_dr4_ap_url, "big.parquet", ["source_id", "x"], dest, cli.session())
    assert gaia_dr4.read_columns(dest, ["source_id", "x"], {"x"})["x"].tolist() == [0.5, 1.5]


# ------------------------------------------------------------- published Cloud members
def test_member_labels():
    raw = pd.DataFrame({"source_id": [5, 6, 7, 8], "probability_lmc": [0.9, 0.3, 0.005, np.nan],
                        "probability_smc": [np.nan, 0.6, 0.002, 0.02]})
    got = gaia_clouds.label(raw)
    assert got["source_id"].tolist() == [5, 6, 8] and got["cloud"].tolist() == [1, 2, 2]
    # The list replaces the labels made while staging, both ways.
    part = pd.DataFrame({"source_id": ["8", "9", "5"], "cloud": [0, 1, 2]})
    assert gaia_clouds.apply(part, got)["cloud"].tolist() == [2, 0, 1]
    assert gaia_clouds.apply(part, got.iloc[:0])["cloud"].tolist() == [0, 0, 0]


def test_only_files_near_the_clouds_are_relabelled(tmp_path):
    for name, dec, want in (("n", [-49.0, 80.0], False), ("s", [-49.0, -70.0], True)):
        pd.DataFrame({"ra": 1.0, "dec": dec}).to_parquet(tmp_path / name)
        assert gaia_clouds.near_clouds(tmp_path / name) is want


def _distances(build):
    out = {}
    for p in build.glob("stars/*.sqlite"):
        con = sqlite3.connect(p)
        out |= dict(con.execute("SELECT source_id, dist_pc FROM objects"))
        con.close()
    return out


def test_member_list_arrives_after_an_upgrade(monkeypatch, esa):
    root, _ = esa

    def south(region):  # region B reaches the Clouds
        df = _raw(region)
        return df.assign(dec=-70.0 + np.arange(len(df)) * 0.1) if region == "B" else df

    _publish(root, rows=south)
    fetches = []
    fetch = gaia_clouds.fetch

    def down(cfg, staging, sess):
        fetches.append(1)
        raise RuntimeError("archive down")

    # A map from before the list was used.
    monkeypatch.setattr(gaia_clouds, "fetch", down)
    cfg = Config()
    assert cli.main(["run"]) == 0
    old = build_mod.current_build(cfg)
    one, two = MEMBERS["source_id"].astype(str)
    assert _distances(old)[one] == pytest.approx(100.0) and two not in _distances(old)

    # Until the whole list is there, no rebuild: neither for asking nor for a part of it.
    def half(self, q, maxrec=None):
        if "lmc_smc_members" in q and len(list(cfg.staging_dir.glob("gaia_clouds/chunks-*/*.parquet"))) == 30:
            raise RuntimeError("archive down")
        return _archive(self, q)

    monkeypatch.setattr(gaia_clouds, "fetch", fetch)
    monkeypatch.setattr(gaia_dr4.Tap, "run_async", half)
    assert cli.main(["run"]) == 0
    assert build_mod.current_build(cfg) == old

    # Then one rebuild, which downloads no stars again.
    asked = []

    def rest(self, q, maxrec=None):
        asked.append(q)
        return _archive(self, q)

    monkeypatch.setattr(gaia_dr4.Tap, "run_async", rest)
    assert cli.main(["run"]) == 0
    assert len(asked) == gaia_clouds.CHUNKS - 30 and all("lmc_smc_members" in q for q in asked)
    new = build_mod.current_build(cfg)
    assert new != old
    got = _distances(new)
    # The measured parallax of a listed star no longer pulls it out of its Cloud.
    assert got[one] == 49_590.0 and got[two] == 62_440.0
    assert len(got) == len(_distances(old)) + 1
    assert not list(cfg.staging_dir.glob("gaia_clouds/chunks-*"))
    assert cli.main(["run"]) == 0 and build_mod.current_build(cfg) == new


def test_a_short_member_list_is_refused(monkeypatch, esa):
    monkeypatch.setattr(gaia_clouds, "MIN_MEMBERS", 3)
    cfg = Config()
    st = Staging(cfg.staging_dir, "gaia_clouds")
    with pytest.raises(RuntimeError, match="only 2"):
        gaia_clouds.fetch(cfg, st, None)
    assert gaia_clouds.load(st) is None


def test_viewer_knows_the_cloud_distances():
    """The viewer finds Cloud stars by their distance from the Sun (CLOUD_DISTANCES_PC)."""
    js = (Path(__file__).parents[2] / "web/client/src/main.js").read_text()
    want = [int(c[5]) for c in gaia_mc.CLOUDS.values()]
    assert json.loads(re.search(r"CLOUD_DISTANCES_PC = (\[.*?\])", js)[1]) == want


def test_details_are_counted_in_the_log(tmp_path, esa, caplog):
    """Counts come from the staged files; a value no star has, or a region without radii, is reported."""
    caplog.set_level("INFO")
    cfg = Config()
    cli.check_dr4(cfg)
    assert "details" not in caplog.text  # nothing to count before the download is complete
    cli.fetch_all(cfg)
    folder = gaia_dr4.ready_dir(cfg)
    stars, have, bare = gaia_dr4.count_details(folder)
    ap = pd.concat([pd.read_parquet(p) for p in folder.glob("ap-*.parquet")])
    assert (stars, bare) == (len(ap), 0)
    assert {c: have[c] for c in ap.columns} == ap.notna().sum().to_dict()
    assert 0 < have["lum_lsun"] < have["radius_rsun"] < stars

    before = build_mod.staging_fingerprint(cfg)
    cli.check_dr4(cfg)
    assert f"radius_rsun {have['radius_rsun']} (" in caplog.text
    assert "CHECK FAILED, no star has a value for ruwe" in caplog.text  # the fake files lack it
    assert build_mod.staging_fingerprint(cfg) == before  # looking must not start a rebuild
    build_mod.build(cfg)
    assert f"stars: {have['radius_rsun']} of " in caplog.text

    one = folder / "ap-B.parquet"
    pd.read_parquet(one).assign(radius_rsun=np.float32("nan")).to_parquet(one, index=False)
    caplog.clear()
    cli.check_dr4(cfg)
    assert "CHECK FAILED, 1 regions have no star with a radius" in caplog.text
    one.unlink()
    cli.check_dr4(cfg)  # a missing file is reported, not fatal
    assert "could not check the star details" in caplog.text
