import gzip
import sqlite3

import numpy as np
import pandas as pd
import pytest

from starmap_collector import astro, octree, tiles
from starmap_collector.build import build
from starmap_collector.config import Config
from starmap_collector.dedup import merge_small, stream_dedup
from starmap_collector.schema import Staging


def test_galactic_frame():
    # Galactic centre direction (Sgr A*) maps to +x, the north galactic pole to +z.
    gc = astro.radec_dist_to_gal_xyz(266.405, -28.936, 1.0)
    assert gc[0] > 0.999
    ngp = astro.radec_dist_to_gal_xyz(192.859, 27.128, 1.0)
    assert ngp[2] > 0.999


def test_colour_temperatures():
    assert 5500 < astro.bv_to_teff(0.65) < 6000  # the Sun
    assert astro.bv_to_teff(-0.3) > 12000
    assert 5200 < astro.bprp_to_teff(0.82) < 6300


def test_key_bounds_roundtrip():
    half = 1024.0
    c, h = octree.key_bounds("r7", half)
    assert h == 512 and list(c) == [512, 512, 512]
    c, h = octree.key_bounds("r70", half)
    assert list(c) == [256, 256, 256]


def test_subtree_orders_by_luminosity():
    rng = np.random.default_rng(1)
    xyz = rng.uniform(-100, 100, (5000, 3))
    mag = rng.uniform(-5, 15, 5000).astype(np.float32)
    root = octree.build_subtree(xyz, mag, np.arange(5000), "r", np.zeros(3), 128.0, 100)
    seen = 0
    for node in octree.iter_post_order(root):
        seen += len(node.rows)
        assert len(node.rows) <= 100 or node.level >= octree.MAX_DEPTH
        # Every object in a node is at least as bright as everything below it.
        stack = list(node.children.values())
        while stack and len(node.rows):
            ch = stack.pop()
            if len(ch.rows):
                assert mag[node.rows].max() <= mag[ch.rows].min()
            stack.extend(ch.children.values())
    assert seen == 5000


def test_tile_roundtrip():
    xyz = np.array([[1.0, 2.0, 3.0], [-1.0, 0.5, 0.0]])
    raw = tiles.encode_stars(
        2, np.array([0.5, 0.5, 0.5]), 4.0, {3: (1.5, 10, b"x" * 16)},
        xyz, np.array([1.0, 2.0], np.float32), np.array([5800.0, np.nan]), np.array([1, 0]),
    )
    h = tiles.decode_header(raw)
    assert h["magic"] == b"SMT1" and h["count"] == 2 and h["child_mask"] == 8
    assert h["child_count"][3] == 10 and h["child_hash"][3] == b"x" * 16
    assert len(raw) == tiles.HEADER_SIZE + 2 * 20
    pos = np.frombuffer(raw, np.float32, 6, tiles.HEADER_SIZE).reshape(2, 3)
    assert np.allclose(pos + 0.5, xyz)


def _stars(ra, dec, dist, absmag, source, names):
    return pd.DataFrame(
        {"ra": ra, "dec": dec, "dist_pc": dist, "absmag": absmag, "teff": np.nan, "radius_rsun": np.nan,
         "source": source, "source_id": names, "name": names, "aliases": names, "system_id": ""}
    )


def test_dedup_merges_names_into_gaia():
    hyg = _stars([10.0, 50.0], [20.0, -5.0], [100.0, 50.0], [1.0, 3.0], "hyg", ["Bright", "HIP 2"])
    gaia = _stars([10.0 + 0.5 / 3600, 120.0], [20.0, 1.0], [105.0, 80.0], [1.1, 5.0], "gaia",
                  ["Gaia DR3 1", "Gaia DR3 2"])
    out = pd.concat(list(stream_dedup(hyg, [gaia], "stars", keep="stream")), ignore_index=True)
    assert len(out) == 3
    row = out[out["source_id"] == "Gaia DR3 1"].iloc[0]
    assert row["name"] == "Bright" and "Gaia DR3 1" in row["aliases"]


def test_merge_small_alias_match():
    hyg = _stars([10.0], [20.0], [100.0], [1.0], "hyg", ["HD 1"])
    exo = _stars([10.2], [20.0], [101.0], [1.0], "exoplanets", ["HD 1"])
    out = merge_small([hyg, exo], "stars")
    assert len(out) == 1


@pytest.fixture
def small_build(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_SOURCES", "solar,hyg")
    monkeypatch.setenv("STARMAP_NODE_CAPACITY", "64")
    monkeypatch.setenv("STARMAP_SHARD_MAX", "400")
    cfg = Config()
    rng = np.random.default_rng(7)
    n = 3000
    stars = _stars(
        rng.uniform(0, 360, n), np.degrees(np.arcsin(rng.uniform(-1, 1, n))), rng.uniform(1, 500, n),
        rng.uniform(-5, 15, n), "hyg", [f"HIP {i}" for i in range(n)],
    )
    st = Staging(cfg.staging_dir, "hyg")
    st.write("stars", stars)
    st.mark_complete({})
    from starmap_collector.sources import solar

    s2 = Staging(cfg.staging_dir, "solar")
    solar.fetch(cfg, s2, None)
    s2.mark_complete({})
    return cfg, build(cfg)


def test_build_is_complete_and_hash_chained(small_build):
    cfg, out = small_build
    assert (cfg.db_dir / "CURRENT").read_text() == out.name
    idx = sqlite3.connect(out / "index.sqlite")
    (meta,) = idx.execute("SELECT meta FROM layers WHERE name='stars'").fetchone()
    import json

    meta = json.loads(meta)
    assert meta["count"] == 3001 and meta["shards"] > 1

    # Walk the whole tree from the root hash, checking every child hash and counting objects.
    files = {k: f for k, f in idx.execute("SELECT key, file FROM shards WHERE layer='stars'")}

    def locate(key):
        for j in range(len(key), 0, -1):
            if key[:j] in files:
                return out / files[key[:j]]
        return out / meta["top_file"]

    total = 0
    stack = [("r", bytes.fromhex(meta["root_hash"]))]
    while stack:
        key, expect = stack.pop()
        con = sqlite3.connect(locate(key))
        row = con.execute("SELECT tile FROM nodes WHERE key=?", (key,)).fetchone()
        if row is None:  # top level node lives in _top
            con = sqlite3.connect(out / meta["top_file"])
            row = con.execute("SELECT tile FROM nodes WHERE key=?", (key,)).fetchone()
        raw = gzip.decompress(row[0])
        assert tiles.tile_hash(raw) == expect
        h = tiles.decode_header(raw)
        total += h["count"]
        n_obj = con.execute("SELECT COUNT(*) FROM objects WHERE node=?", (key,)).fetchone()[0]
        assert n_obj == h["count"]
        for d in range(8):
            if h["child_mask"] & (1 << d):
                stack.append((key + str(d), h["child_hash"][d]))
    assert total == 3001

    # Planets are attached to the Sun and searchable.
    assert idx.execute("SELECT COUNT(*) FROM planets WHERE system_id='solar:Sun'").fetchone()[0] == 9
    assert idx.execute("SELECT COUNT(*) FROM names WHERE name_lc='sun'").fetchone()[0] == 1


def test_top_levels_hold_the_brightest(small_build):
    cfg, out = small_build
    top = sqlite3.connect(out / "stars" / "_top.sqlite")
    root_max = top.execute("SELECT MAX(absmag) FROM objects WHERE node='r'").fetchone()[0]
    others = []
    for f in (out / "stars").glob("r*.sqlite"):
        others.append(sqlite3.connect(f).execute("SELECT MIN(absmag) FROM objects").fetchone()[0])
    assert root_max <= min(o for o in others if o is not None)
