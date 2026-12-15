"""Gaia's official Hipparcos cross-match, precision choice, and angle-first matching."""

import numpy as np
import pandas as pd

from starmap_collector import astro
from starmap_collector.config import Config
from starmap_collector.dedup import official_pairs, stream_dedup
from starmap_collector.schema import Staging
from starmap_collector.sources import gaia_hip


def _stars(ra, dec, dist, absmag, source, names, aliases=None, ids=None):
    return pd.DataFrame(
        {"ra": ra, "dec": dec, "dist_pc": dist, "absmag": absmag, "teff": np.nan, "radius_rsun": np.nan,
         "source": source, "source_id": ids or names, "name": names, "aliases": aliases or names, "system_id": ""}
    )


def _xm(rows):
    return pd.DataFrame(rows, columns=gaia_hip.COLUMNS)


def test_config_adds_crossmatch_before_gaia(monkeypatch):
    monkeypatch.setenv("STARMAP_SOURCES", "solar,hyg,gaia")
    assert Config().sources == ["solar", "hyg", "gaia_hip", "gaia_mc", "gaia"]
    monkeypatch.setenv("STARMAP_SOURCES", "solar,hyg")
    assert Config().sources == ["solar", "hyg"]


def test_fetch_stages_the_table(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    queries = []

    def run_async(self, q, maxrec=None):
        queries.append(q)
        assert "gaiadr3.hipparcos2_best_neighbour" in q and "public.hipparcos_newreduction" in q
        return _xm([[len(queries), 100 + len(queries), 10.0, 0.1, 10.1, 0.5]])

    monkeypatch.setattr(gaia_hip.Tap, "run_async", run_async)
    cfg = Config()
    st = Staging(cfg.staging_dir, "gaia_hip")
    assert gaia_hip.fetch(cfg, st, None) == {"matches": gaia_hip.CHUNKS}
    st.mark_complete({})
    assert len(gaia_hip.load(st)) == gaia_hip.CHUNKS


def test_apply_tags_hip_and_keeps_the_more_precise_parallax():
    part = _stars([10.0, 20.0, 30.0], [0.0, 0.0, 0.0], [100.0, 50.0, 70.0], [1.0, 2.0, 3.0], "gaia",
                  ["1", "2", "3"], ["Gaia DR3 1", "Gaia DR3 2", "Gaia DR3 3"])
    xm = _xm([
        [1, 11, 10.0, 2.0, 12.5, 0.2],   # Hipparcos 1.6% vs Gaia 20%: use Hipparcos (80 pc)
        [2, 22, 20.0, 0.02, 19.0, 0.8],  # Gaia far better: keep Gaia's published distance
    ])
    out = gaia_hip.apply(part, xm)
    assert out["aliases"].tolist() == ["Gaia DR3 1|HIP 11", "Gaia DR3 2|HIP 22", "Gaia DR3 3"]
    assert out["dist_pc"].tolist() == [80.0, 50.0, 70.0]
    app_before = 1.0 + astro.distance_modulus(np.array([100.0]))[0]
    app_after = out["absmag"].iloc[0] + astro.distance_modulus(np.array([80.0]))[0]
    assert abs(app_before - app_after) < 1e-9  # brightness on the sky unchanged
    assert out["absmag"].iloc[1] == 2.0


def test_hip_precision_needs_a_real_measurement():
    xm = _xm([[1, 1, np.nan, np.nan, 2.0, 1.0], [2, 2, -1.0, 0.5, 5.0, 0.5]])
    assert gaia_hip.hip_more_precise(xm).tolist() == [False, True]


def test_official_match_beats_position_and_ignores_distance():
    # HYG's HIP 7 sits 8" from its Gaia source (old epoch) at a very different distance,
    # and a fainter, unrelated Gaia star sits right on HYG's position.
    hyg = _stars([10.0, 50.0], [20.0, 0.0], [100.0, 40.0], [1.0, 4.0], "hyg", ["Alpha", "HIP 8"],
                 ["Alpha|HIP 7", "HIP 8"])
    gaia = _stars([10.0 + 8 / 3600, 10.0, 50.0 + 1 / 3600], [20.0, 20.0, 0.0], [300.0, 300.0, 120.0],
                  [-1.4, 1.0 - 5 * np.log10(3), 4.0 - 5 * np.log10(3)], "gaia", ["Gaia DR3 a", "Gaia DR3 b", "Gaia DR3 c"],
                  ["Gaia DR3 a|HIP 7", "Gaia DR3 b", "Gaia DR3 c"])
    official = official_pairs(hyg, _xm([[123, 7, 3.3, 0.1, 9.0, 1.0]]))  # HIP 8 has no official match
    gaia["source_id"] = ["123", "124", "125"]
    out = pd.concat(list(stream_dedup(hyg, [gaia], "stars", keep="stream", official=official)), ignore_index=True)
    assert len(out) == 3
    a = out[out["source_id"] == "123"].iloc[0]
    assert a["name"] == "Alpha" and a["dist_pc"] == 300.0
    # HYG's directly measured V replaces the G-converted magnitude.
    v_hyg = 1.0 + astro.distance_modulus(np.array([100.0]))[0]
    assert abs(a["absmag"] + astro.distance_modulus(np.array([300.0]))[0] - v_hyg) < 1e-4
    assert out[out["source_id"] == "124"].iloc[0]["name"] == "Gaia DR3 b"  # not stolen by position
    # HIP 8 has no official match: paired by angle and brightness, though distances differ 3x.
    assert out[out["source_id"] == "125"].iloc[0]["name"] == "HIP 8"
    assert "HIP 8" not in out["source_id"].tolist()


def test_build_uses_crossmatch(tmp_path, monkeypatch):
    from starmap_collector.build import _layer_streams

    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_SOURCES", "hyg,gaia")
    cfg = Config()
    hyg = _stars([10.0], [20.0], [100.0], [1.0], "hyg", ["Alpha"], ["Alpha|HIP 7"])
    st = Staging(cfg.staging_dir, "hyg")
    st.write("stars", hyg)
    st.mark_complete({})
    g = Staging(cfg.staging_dir, "gaia")
    g.write("stars", _stars([10.0 + 6 / 3600], [20.0], [90.0], [0.8], "gaia", ["Gaia DR3 5"], ids=["5"]), part="m3-4-00000")
    g.dir.joinpath("_bands.json").write_text('{"bands": [{"lo": 3, "hi": 4, "chunks": 1, "done": true}], "capped_checked": true}')
    g.mark_complete({})
    x = Staging(cfg.staging_dir, "gaia_hip")
    x.dir.mkdir(parents=True)
    _xm([[5, 7, 10.0, 1.0, 10.5, 0.1]]).to_parquet(x.dir / gaia_hip.FILE)
    x.mark_complete({})
    out = pd.concat(list(_layer_streams(cfg, "stars")), ignore_index=True)
    assert len(out) == 1
    row = out.iloc[0]
    assert row["name"] == "Alpha" and "HIP 7" in row["aliases"]
    assert abs(row["dist_pc"] - 1000 / 10.5) < 1e-4  # Hipparcos was more precise here
