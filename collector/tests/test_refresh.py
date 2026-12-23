"""Refetch policy: settings changes, incremental Gaia magnitude bands, skipped rebuilds."""

import numpy as np
import pytest
import pandas as pd

from starmap_collector import __main__ as cli
from starmap_collector import sources
from starmap_collector.build import build
from starmap_collector.config import Config
from starmap_collector.schema import Staging
from starmap_collector.sources import gaia, gaia_hip, gaia_mc


def _fake_clouds(cfg, staging, sess):
    staging.dir.mkdir(parents=True, exist_ok=True)
    (staging.dir / gaia_mc.FILE).write_text('{"1": {"median": [0, 0], "cov": [[1, 0], [0, 1]], "stars": 9}}')
    return {}


@pytest.fixture(autouse=True)
def _no_small_gaia_tables(monkeypatch):
    """These tests count Gaia band queries; the small cross-match and Cloud fetches are tested elsewhere."""
    monkeypatch.setattr(gaia_hip, "fetch", lambda cfg, staging, sess: {})
    monkeypatch.setattr(gaia_mc, "fetch", _fake_clouds)


def _fake_raw(query: str) -> pd.DataFrame:
    """A tiny Gaia answer whose magnitudes sit inside the queried band."""
    import re

    bright = float(re.search(r"phot_g_mean_mag >= ([\d.]+)", query).group(1))
    lo = int(re.search(r"source_id >= (\d+)", query).group(1))
    n = 3
    return pd.DataFrame(
        {"source_id": np.arange(lo, lo + n), "ra": np.linspace(1, 300, n), "dec": np.linspace(-60, 60, n),
         "phot_g_mean_mag": np.full(n, bright + 0.5), "bp_rp": np.full(n, 0.8), "parallax": np.full(n, 10.0),
         "parallax_over_error": np.full(n, 50.0), "r_med_geo": np.full(n, 100.0),
         "r_med_photogeo": np.full(n, 100.0), "teff_gspphot": np.full(n, 5800.0), "radius_gspphot": np.full(n, 1.0)}
    )


def _setup(tmp_path, monkeypatch, limit):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_SOURCES", "solar,gaia")
    monkeypatch.setenv("STARMAP_GAIA_MAG_LIMIT", str(limit))
    monkeypatch.setenv("STARMAP_GAIA_CHUNKS", "2")
    monkeypatch.setenv("STARMAP_GAIA_PARALLEL", "1")
    queries = []

    def run_async(self, q, maxrec=None):
        queries.append(q)
        return _fake_raw(q)

    monkeypatch.setattr(gaia.Tap, "run_async", run_async)
    return Config(), queries


def test_band_edges():
    assert gaia.band_edges(3, 12) == [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    assert gaia.band_edges(12, 14.5) == [12, 13, 14, 14.5]
    assert gaia.band_edges(12.5, 13) == [12.5, 13]


def test_raising_the_limit_only_fetches_new_bands(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch, 5)
    cli.fetch_all(cfg)
    assert len(queries) == 2 * 2  # bands 3-4, 4-5, two chunks each
    queries.clear()

    cli.fetch_all(cfg)  # nothing changed: Gaia is a fixed release, no refetch
    assert queries == []

    cfg, queries = _setup(tmp_path, monkeypatch, 7)
    cli.fetch_all(cfg)
    assert len(queries) == 2 * 2  # only bands 5-6 and 6-7
    assert all("phot_g_mean_mag >= 5" in q or "phot_g_mean_mag >= 6" in q for q in queries)
    st = Staging(cfg.staging_dir, "gaia")
    assert len(gaia.staged_parts(st)) == 8

    # Lowering the limit drops the faint bands without downloading anything.
    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    cli.fetch_all(cfg)
    assert queries == []
    assert len(gaia.staged_parts(st)) == 2
    assert len(list(st.dir.glob("stars-*.parquet"))) == 2


def test_legacy_chunks_are_kept(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch, 13)
    st = Staging(cfg.staging_dir, "gaia")
    for i in range(3):  # what the previous version left behind for G 3 to 12
        st.write("stars", gaia.normalise_chunk(_fake_raw(f"source_id >= {i * 10} phot_g_mean_mag >= 3")), part=i)
    (st.dir / "_signature").write_text("3.0-12.0-3")
    st.mark_complete({"chunks": 3})
    cli.fetch_all(cfg)
    assert len(queries) == 2 and all("phot_g_mean_mag >= 12" in q for q in queries)
    assert len(gaia.staged_parts(st)) == 5
    assert not (st.dir / "_signature").exists()


def test_failed_band_resumes(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    calls = {"n": 0}

    def flaky(self, q, maxrec=None):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("archive hiccup")
        queries.append(q)
        return _fake_raw(q)

    monkeypatch.setattr(gaia.Tap, "run_async", flaky)
    res = cli.fetch_all(cfg)
    assert "error" in res["gaia"]
    st = Staging(cfg.staging_dir, "gaia")
    assert gaia.staged_parts(st) == []  # half a band is never used by a build
    cli.fetch_all(cfg)
    assert len(queries) == 2  # one chunk before the failure, the missing one after
    assert len(gaia.staged_parts(st)) == 2


def test_static_and_refreshing_sources(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_REFRESH_DAYS", "7")
    cfg = Config()
    st = Staging(cfg.staging_dir, "exoplanets")
    st.mark_complete({})
    exo = sources.get("exoplanets")
    assert cli.needs_fetch(cfg, "exoplanets", exo, st) is None
    monkeypatch.setattr(Staging, "age_days", lambda self: 8.0)
    assert cli.needs_fetch(cfg, "exoplanets", exo, st)
    hyg = sources.get("hyg")
    st2 = Staging(cfg.staging_dir, "hyg")
    st2.mark_complete({})
    assert cli.needs_fetch(cfg, "hyg", hyg, st2) is None  # a fixed catalogue never expires
    solar = sources.get("solar")
    st3 = Staging(cfg.staging_dir, "solar")
    st3.mark_complete({})  # no signature recorded: restage once
    assert cli.needs_fetch(cfg, "solar", solar, st3) == "settings changed"


def test_changing_sources_refresh_yearly_by_default(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.delenv("STARMAP_REFRESH_DAYS", raising=False)
    cfg = Config()
    st = Staging(cfg.staging_dir, "exoplanets")
    st.mark_complete({})
    exo = sources.get("exoplanets")
    monkeypatch.setattr(Staging, "age_days", lambda self: 360.0)
    assert cli.needs_fetch(cfg, "exoplanets", exo, st) is None
    monkeypatch.setattr(Staging, "age_days", lambda self: 366.0)
    assert cli.needs_fetch(cfg, "exoplanets", exo, st)


def test_unchanged_staging_skips_rebuild(tmp_path, monkeypatch):
    cfg, _ = _setup(tmp_path, monkeypatch, 4)
    cli.fetch_all(cfg)
    first = build(cfg)
    assert build(cfg) == first
    assert build(cfg, force=True) != first


def test_progressive_build_after_band(tmp_path, monkeypatch):
    cfg, _ = _setup(tmp_path, monkeypatch, 5)
    monkeypatch.setenv("STARMAP_BUILD_EVERY_HOURS", "0.0001")
    cfg = Config()
    built = []
    monkeypatch.setattr(cli, "build", lambda c, force=False: built.append(1))
    cli.fetch_all(cfg, on_progress=cli.progressive_builder(cfg))
    assert len(built) == 2  # no live build yet, so each finished band publishes one


def test_row_capped_answers_are_split(tmp_path, monkeypatch):
    """A server that stops at 1,000 rows: chunks are split until every answer is complete."""
    import re

    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    gaia._limit["rows"] = 0
    per_id = 1e-3 * 2 / (gaia.HEALPIX12_PIXELS * gaia.SOURCE_ID_PER_PIXEL)  # stars per source_id unit
    total = 4000

    def capped(self, q, maxrec=None):
        queries.append(q)
        lo = int(re.search(r"source_id >= (\d+)", q).group(1))
        hi = int(re.search(r"source_id < (\d+)", q).group(1))
        span = gaia.HEALPIX12_PIXELS * gaia.SOURCE_ID_PER_PIXEL
        ids = np.arange(int(lo / span * total), int(hi / span * total))
        n = min(len(ids), 1000)
        df = _fake_raw(f"source_id >= 0 phot_g_mean_mag >= 3")
        df = df.loc[np.zeros(n, dtype=int)].reset_index(drop=True)
        df["source_id"] = ids[:n]
        return df

    monkeypatch.setattr(gaia.Tap, "run_async", capped)
    cli.fetch_all(cfg)
    st = Staging(cfg.staging_dir, "gaia")
    staged = pd.concat([pd.read_parquet(p) for p in gaia.staged_parts(st)])
    assert len(staged) == total and staged["source_id"].is_unique
    gaia._limit["rows"] = 0


def test_old_capped_chunks_are_refetched(tmp_path, monkeypatch):
    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    cli.fetch_all(cfg)
    st = Staging(cfg.staging_dir, "gaia")
    # Pretend one chunk came from the old version and was cut off at 50,000 rows.
    part = gaia.staged_parts(st)[0]
    big = pd.read_parquet(part)
    big = big.loc[np.zeros(49_600, dtype=int)].reset_index(drop=True)
    big.to_parquet(part)
    state = st.dir / "_bands.json"
    import json
    data = json.loads(state.read_text())
    data.pop("capped_checked")
    state.write_text(json.dumps(data))
    queries.clear()
    cfg, queries = _setup(tmp_path, monkeypatch, 4.5)  # any later run
    cli.fetch_all(cfg)
    assert any("phot_g_mean_mag >= 3" in q for q in queries)  # the capped chunk again
    assert len(gaia.staged_parts(st)) == 4  # bands 3-4 and 4-4.5


def test_timeouts_split_the_query(tmp_path, monkeypatch):
    """Jobs over a size time out (like the anonymous 60 s limit); they are split until they pass."""
    import re
    from starmap_collector.net import TapTimeout

    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    gaia._limit["rows"] = 0
    span = gaia.HEALPIX12_PIXELS * gaia.SOURCE_ID_PER_PIXEL

    def slow(self, q, maxrec=None):
        lo = int(re.search(r"source_id >= (\d+)", q).group(1))
        hi = int(re.search(r"source_id < (\d+)", q).group(1))
        if (hi - lo) > span / 16:
            raise TapTimeout("Maximum execution time (60 s) reached. Job aborted.")
        queries.append(q)
        return _fake_raw(q)

    monkeypatch.setattr(gaia.Tap, "run_async", slow)
    res = cli.fetch_all(cfg)
    assert "error" not in res["gaia"]
    st = Staging(cfg.staging_dir, "gaia")
    assert len(gaia.staged_parts(st)) == 2
    assert len(queries) >= 16
    gaia._limit["rows"] = 0


def test_upgrade_rebuilds_at_startup_without_fetching(tmp_path, monkeypatch):
    """A build written by an older format is replaced as soon as the collector starts,
    from the staged catalogues, while the old build stays in place until the swap."""
    import sqlite3

    from starmap_collector import build as build_mod

    cfg, queries = _setup(tmp_path, monkeypatch, 4)
    monkeypatch.setenv("STARMAP_BUILD_EVERY_HOURS", "6")
    monkeypatch.setenv("STARMAP_SCHEDULE_HOURS", "0")
    cli.fetch_all(cfg)
    old = build_mod.build(cfg)
    assert not build_mod.build_is_outdated(cfg)
    # Pretend the live build came from the previous format.
    con = sqlite3.connect(old / "index.sqlite")
    con.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
    con.execute("UPDATE meta SET value='\"old\"' WHERE key='fingerprint'")
    con.commit()
    con.close()
    assert build_mod.build_is_outdated(cfg)
    queries.clear()
    seen = []
    real = build_mod.build

    def spy(c, force=False):
        seen.append((build_mod.current_build(c).name, list(queries)))
        return real(c, force=force)

    monkeypatch.setattr(cli, "build", spy)
    monkeypatch.setattr(cli, "drop_privileges", lambda data_dir: None)
    assert cli.main(["run"]) == 0
    # First thing after boot, with the old build still live and nothing downloaded.
    assert seen[0] == (old.name, [])
    assert queries == []
    assert not build_mod.build_is_outdated(cfg)
    assert build_mod.current_build(cfg).name != old.name and old.exists()
