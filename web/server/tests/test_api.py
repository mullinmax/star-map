import importlib

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    monkeypatch.setenv("STARMAP_SOURCES", "solar,hyg")
    monkeypatch.setenv("STARMAP_NODE_CAPACITY", "32")
    monkeypatch.setenv("STARMAP_SHARD_MAX", "200")
    from starmap_collector.build import build
    from starmap_collector.config import Config
    from starmap_collector.schema import Staging
    from starmap_collector.sources import solar

    cfg = Config()
    rng = np.random.default_rng(3)
    n = 800
    names = [f"HIP {i}" for i in range(n)]
    names[5] = "Vega"
    Staging(cfg.staging_dir, "hyg").write(
        "stars",
        pd.DataFrame(
            {"ra": rng.uniform(0, 360, n), "dec": rng.uniform(-60, 60, n), "dist_pc": rng.uniform(1, 300, n),
             "absmag": rng.uniform(-3, 12, n), "teff": 6000.0, "source": "hyg", "source_id": names,
             "name": names, "aliases": names}
        ),
    )
    solar.fetch(cfg, Staging(cfg.staging_dir, "solar"), None)
    build(cfg)
    monkeypatch.setenv("STARMAP_DB", str(cfg.db_dir))
    monkeypatch.setenv("STARMAP_STATIC", str(tmp_path / "nostatic"))
    import app

    importlib.reload(app)
    return TestClient(app.app)


def test_meta_tiles_objects_search(client):
    meta = client.get("/api/meta").json()
    b = meta["build"]
    assert meta["layers"]["stars"]["count"] == 801
    r = client.get(f"/api/{b}/tile/stars/r")
    assert r.status_code == 200 and r.content[:4] == b"SMT2"
    assert "immutable" in r.headers["cache-control"]
    res = client.get("/api/search", params={"q": "veg"}).json()["results"]
    assert res and res[0]["name"] == "Vega"
    assert [r["layer"] for r in res] == ["stars"]  # not its twin in the sky layer
    o = client.get(f"/api/{b}/object/stars/{res[0]['node']}/{res[0]['i']}").json()
    assert o["name"] == "Vega"
    sun = client.get("/api/search", params={"q": "sun"}).json()["results"][0]
    o = client.get(f"/api/{b}/object/stars/{sun['node']}/{sun['i']}").json()
    assert len(o["planets"]) == 9
    assert client.get(f"/api/{b}/tile/stars/r9").status_code in (400, 404)
    assert client.get("/api/build-nope/tile/stars/r").status_code == 410


def test_p2p_signalling(client):
    with client.websocket_connect("/api/p2p") as a, client.websocket_connect("/api/p2p") as b:
        a.send_json({"t": "hello", "build": "x", "cell": "r01"})
        wa = a.receive_json()
        b.send_json({"t": "hello", "build": "x", "cell": "r02"})
        wb = b.receive_json()
        assert wb["peers"] == [wa["id"]]
        b.send_json({"t": "signal", "to": wa["id"], "data": {"sdp": "offer"}})
        msg = a.receive_json()
        assert msg == {"t": "signal", "from": wb["id"], "data": {"sdp": "offer"}}


def test_lookup(client):
    b = client.get("/api/meta").json()["build"]
    res = client.post(f"/api/{b}/lookup", json={"names": ["vega", "HIP 7", "Sun", "nothing here"]}).json()["results"]
    assert res["vega"]["name"] == "Vega"
    assert res["HIP 7"]["layer"] == "stars"
    assert res["Sun"]["x"] == 0 or abs(res["Sun"]["x"]) < 1e-3
    assert "nothing here" not in res
    assert client.post("/api/build-nope/lookup", json={"names": ["Vega"]}).status_code == 410


def test_open_connections_stay_bounded(client, monkeypatch):
    """Many users across many shards and threads must not exhaust file handles."""
    import sqlite3
    from concurrent.futures import ThreadPoolExecutor

    import app

    monkeypatch.setattr(app.pool, "limit", 3)
    b = app.store.current()
    keys = []
    for layer, files in b.shards.items():
        for f in files.values():
            con = sqlite3.connect(b.path / f)
            keys += [(layer, k) for (k,) in con.execute("SELECT key FROM nodes")]
            con.close()
    assert len({f for files in b.shards.values() for f in files.values()}) > 3

    def get(lk):
        assert client.get(f"/api/{b.id}/tile/{lk[0]}/{lk[1]}").status_code == 200

    with ThreadPoolExecutor(8) as ex:
        list(ex.map(get, keys))
    assert app.pool.open <= 3
    app.pool.retire(b.path)
    assert app.pool.open == 0
