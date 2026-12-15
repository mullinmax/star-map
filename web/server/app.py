"""star-map web server: tile API, object details, search and P2P signalling.

Reads the collector's output read only.  Tile URLs embed the build id, so
responses are immutable and cached forever by browsers and proxies.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import resource
import secrets
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import closing, contextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

log = logging.getLogger("starmap.web")
logging.basicConfig(level=os.environ.get("STARMAP_LOG_LEVEL", "INFO"))

DB_DIR = Path(os.environ.get("STARMAP_DB", "/data/db"))
STATIC_DIR = Path(os.environ.get("STARMAP_STATIC", Path(__file__).resolve().parent.parent / "client" / "dist"))
STUN_SERVERS = [s for s in os.environ.get("STARMAP_STUN", "stun:stun.l.google.com:19302").split(",") if s]
P2P_ENABLED = os.environ.get("STARMAP_P2P", "1") not in ("0", "false", "no")
MAX_SHARD_CONNECTIONS = int(os.environ.get("STARMAP_MAX_OPEN_SHARDS", "256"))
IMMUTABLE = "public, max-age=31536000, immutable"


def _raise_file_limit() -> None:
    """Containers often start with a soft limit of 1024 open files; use the hard limit instead."""
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = hard if hard != resource.RLIM_INFINITY else 65536
        if soft != resource.RLIM_INFINITY and soft < want:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
            log.info("raised open file limit from %d to %d", soft, want)
    except (ValueError, OSError) as e:
        log.warning("could not raise open file limit: %s", e)


_raise_file_limit()


def _connect(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, check_same_thread=False)
    con.execute("PRAGMA query_only=1")
    return con


class ConnectionPool:
    """One bounded pool of read only SQLite connections shared by every thread and build.

    A connection is used by one request at a time (checked out, then returned).
    Idle connections are kept for reuse and the least recently used are closed
    once more than `limit` are open, so the number of open files stays bounded
    no matter how many worker threads or users there are.  Connections into a
    retired build are closed as soon as they are idle, so deleted shard files
    do not keep using disk space.
    """

    def __init__(self, limit: int):
        self.limit = max(1, limit)
        self._lock = threading.Lock()
        self._idle: OrderedDict[int, tuple[tuple[Path, str], sqlite3.Connection]] = OrderedDict()
        self._idle_by_key: dict[tuple[Path, str], list[int]] = {}
        self._retired: set[Path] = set()
        self.open = 0

    def _pop_idle(self, cid: int) -> sqlite3.Connection:
        key, con = self._idle.pop(cid)
        ids = self._idle_by_key[key]
        ids.remove(cid)
        if not ids:
            del self._idle_by_key[key]
        return con

    def _close(self, con: sqlite3.Connection) -> None:
        self.open -= 1
        try:
            con.close()
        except sqlite3.Error:
            pass

    def _trim(self) -> None:
        while self.open > self.limit and self._idle:
            self._close(self._pop_idle(next(iter(self._idle))))

    @contextmanager
    def connection(self, build: Path, rel: str):
        key = (build, rel)
        with self._lock:
            ids = self._idle_by_key.get(key)
            con = self._pop_idle(ids[-1]) if ids else None
            if con is None:
                self.open += 1
                self._trim()
        if con is None:
            try:
                con = _connect(build / rel)
            except BaseException:
                with self._lock:
                    self.open -= 1
                raise
        try:
            yield con
        finally:
            with self._lock:
                if build in self._retired or self.open > self.limit:
                    self._close(con)
                else:
                    self._idle[id(con)] = (key, con)
                    self._idle_by_key.setdefault(key, []).append(id(con))

    def retire(self, build: Path) -> None:
        """Close idle connections into a build that is no longer served."""
        with self._lock:
            self._retired.add(build)
            for cid in [c for c, (k, _) in self._idle.items() if k[0] == build]:
                self._close(self._pop_idle(cid))


pool = ConnectionPool(MAX_SHARD_CONNECTIONS)


class Build:
    """One collector build: the index plus lazily opened shard files."""

    def __init__(self, path: Path):
        self.path = path
        self.id = path.name
        with closing(_connect(path / "index.sqlite")) as idx:
            self.meta = {k: json.loads(v) for k, v in idx.execute("SELECT key, value FROM meta")}
            self.layers = {n: json.loads(m) for n, m in idx.execute("SELECT name, meta FROM layers")}
            self.shards: dict[str, dict[str, str]] = {}
            for layer, key, file in idx.execute("SELECT layer, key, file FROM shards"):
                self.shards.setdefault(layer, {})[key] = file
        self.top_keys: dict[str, set[str]] = {}
        for layer, m in self.layers.items():
            keys = set()
            if m.get("top_file"):
                with closing(_connect(path / m["top_file"])) as top:
                    keys = {k for (k,) in top.execute("SELECT key FROM nodes")}
            self.top_keys[layer] = keys

    def con(self, rel: str):
        """Borrow a connection to one of this build's files: `with build.con(rel) as con: ...`"""
        return pool.connection(self.path, rel)

    def locate(self, layer: str, key: str) -> str | None:
        """File holding a node: the layer's top file above the shards, else the shard prefixing it."""
        if layer not in self.layers:
            return None
        if key in self.top_keys[layer]:
            return self.layers[layer]["top_file"]
        shards = self.shards.get(layer, {})
        for j in range(len(key), 0, -1):
            f = shards.get(key[:j])
            if f:
                return f
        return None

    def tile(self, layer: str, key: str) -> bytes | None:
        f = self.locate(layer, key)
        if f is None:
            return None
        with self.con(f) as con:
            row = con.execute("SELECT tile FROM nodes WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def obj(self, layer: str, key: str, i: int) -> dict | None:
        f = self.locate(layer, key)
        if f is None:
            return None
        with self.con(f) as con:
            cur = con.execute("SELECT * FROM objects WHERE node=? AND i=?", (key, i))
            row = cur.fetchone()
            cols = [d[0] for d in cur.description] if row else None
        if row is None:
            return None
        rec = dict(zip(cols, row))
        rec["layer"] = layer
        rec["aliases"] = [a for a in (rec.get("aliases") or "").split("|") if a]
        sys_id = rec.get("system_id")
        if sys_id:
            with self.con("index.sqlite") as con:
                rows = con.execute("SELECT data FROM planets WHERE system_id=?", (sys_id,)).fetchall()
            rec["planets"] = [json.loads(d) for (d,) in rows]
        return rec

    def search(self, q: str, limit: int) -> list[dict]:
        q = q.strip().lower()
        if not q:
            return []
        with self.con("index.sqlite") as con:
            rows = con.execute(
                "SELECT display, layer, node, i, absmag FROM names WHERE name_lc >= ? AND name_lc < ? "
                "ORDER BY (name_lc = ?) DESC, absmag LIMIT ?",
                (q, q + "￿", q, limit * 3),
            ).fetchall()
        out, seen = [], set()
        for display, layer, node, i, absmag in rows:
            if (layer, node, i) in seen:
                continue
            seen.add((layer, node, i))
            o = self.obj(layer, node, i)
            if o:
                out.append({"match": display, "name": o["name"], "layer": layer, "node": node, "i": i,
                            "x": o["x"], "y": o["y"], "z": o["z"], "absmag": absmag, "source": o["source"]})
            if len(out) >= limit:
                break
        return out


    def lookup(self, names: list[str]) -> dict[str, dict]:
        """Exact (case insensitive) name matches, brightest first, for star groups."""
        out: dict[str, dict] = {}
        found = []
        with self.con("index.sqlite") as con:
            for name in dict.fromkeys(names):
                row = con.execute(
                    "SELECT layer, node, i FROM names WHERE name_lc = ? ORDER BY absmag LIMIT 1",
                    (name.strip().lower(),),
                ).fetchone()
                if row:
                    found.append((name, row))
        for name, row in found:
            o = self.obj(*row)
            if o:
                out[name] = {"name": o["name"], "layer": row[0], "node": row[1], "i": row[2],
                             "x": o["x"], "y": o["y"], "z": o["z"]}
        return out


class Store:
    """Tracks the live build (db/CURRENT) and keeps recent builds open."""

    def __init__(self, root: Path):
        self.root = root
        self.builds: dict[str, Build] = {}
        self.current_id: str | None = None
        self._checked = 0.0
        self._lock = threading.Lock()

    def refresh(self, force: bool = False) -> None:
        if not force and time.time() - self._checked < 5:
            return
        with self._lock:
            self._checked = time.time()
            cur = self.root / "CURRENT"
            if not cur.exists():
                return
            bid = cur.read_text().strip()
            if bid != self.current_id and (self.root / bid / "index.sqlite").exists():
                self.builds[bid] = Build(self.root / bid)
                self.current_id = bid
                log.info("serving build %s", bid)
            for old in [b for b in self.builds if b != self.current_id and not (self.root / b).exists()]:
                pool.retire(self.builds.pop(old).path)

    def current(self) -> Build:
        self.refresh()
        if not self.current_id:
            raise HTTPException(503, "no data yet: the collector has not finished its first build")
        return self.builds[self.current_id]

    def get(self, build_id: str) -> Build:
        self.refresh()
        b = self.builds.get(build_id)
        if b is None and build_id.startswith("build-") and (self.root / build_id / "index.sqlite").exists():
            with self._lock:
                b = self.builds.get(build_id)
                if b is None:
                    b = self.builds[build_id] = Build(self.root / build_id)
        if b is None:
            raise HTTPException(410, "build no longer available, reload /api/meta")
        return b


store = Store(DB_DIR)
app = FastAPI(title="star-map", docs_url="/api/docs", openapi_url="/api/openapi.json")


@app.get("/api/health")
def health():
    store.refresh(force=True)
    return {"ok": True, "build": store.current_id}


@app.get("/api/meta")
def meta():
    b = store.current()
    body = {
        "build": b.id,
        "meta": b.meta,
        "layers": b.layers,
        "p2p": {"enabled": P2P_ENABLED, "iceServers": [{"urls": s} for s in STUN_SERVERS]},
    }
    return JSONResponse(body, headers={"Cache-Control": "no-cache"})


@app.get("/api/{build_id}/tile/{layer}/{key}")
def tile(build_id: str, layer: str, key: str):
    if not key.startswith("r") or (key != "r" and not all(c in "01234567" for c in key[1:])):
        raise HTTPException(400, "bad key")
    blob = store.get(build_id).tile(layer, key)
    if blob is None:
        raise HTTPException(404, "no such tile")
    return Response(
        blob,
        media_type="application/octet-stream",
        headers={"Content-Encoding": "gzip", "Cache-Control": IMMUTABLE},
    )


@app.get("/api/{build_id}/object/{layer}/{key}/{i}")
def obj(build_id: str, layer: str, key: str, i: int):
    rec = store.get(build_id).obj(layer, key, i)
    if rec is None:
        raise HTTPException(404, "no such object")
    return JSONResponse(rec, headers={"Cache-Control": IMMUTABLE})


@app.get("/api/search")
def search(q: str = Query(..., min_length=1, max_length=100), limit: int = Query(12, ge=1, le=50)):
    b = store.current()
    return {"build": b.id, "results": b.search(q, limit)}


class LookupRequest(BaseModel):
    names: list[str] = Field(..., max_length=2000)


@app.post("/api/{build_id}/lookup")
def lookup(build_id: str, req: LookupRequest):
    """Resolve catalogue names (for example "HIP 27989" or "M42") to objects in one call."""
    names = [n for n in req.names if 0 < len(n) <= 100]
    return {"build": build_id, "results": store.get(build_id).lookup(names)}


# ------------------------------------------------------------------ P2P signalling
class Hub:
    """Pairs browsers looking at the same region and relays WebRTC signalling.

    The server never sees tile data on this path; peers verify everything they
    receive against hashes from tiles they already trust.
    """

    MAX_PEERS_SUGGESTED = 6
    MAX_MSG = 64 * 1024

    def __init__(self):
        self.peers: dict[str, dict] = {}  # id -> {ws, build, cell}

    def suggest(self, me: str) -> list[str]:
        mine = self.peers[me]
        cands = [
            (self._shared(mine["cell"], p["cell"]), pid)
            for pid, p in self.peers.items()
            if pid != me and p["build"] == mine["build"]
        ]
        cands.sort(reverse=True)
        return [pid for _, pid in cands[: self.MAX_PEERS_SUGGESTED]]

    @staticmethod
    def _shared(a: str, b: str) -> int:
        n = 0
        for x, y in zip(a, b):
            if x != y:
                break
            n += 1
        return n


hub = Hub()


@app.websocket("/api/p2p")
async def p2p(ws: WebSocket):
    if not P2P_ENABLED:
        await ws.close(code=1008)
        return
    await ws.accept()
    pid = secrets.token_hex(8)
    hub.peers[pid] = {"ws": ws, "build": None, "cell": "r"}
    try:
        while True:
            text = await ws.receive_text()
            if len(text) > Hub.MAX_MSG:
                continue
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                continue
            t = msg.get("t")
            me = hub.peers[pid]
            if t == "hello":
                me["build"] = str(msg.get("build", ""))[:64]
                me["cell"] = str(msg.get("cell", "r"))[:48]
                await ws.send_json({"t": "welcome", "id": pid, "peers": hub.suggest(pid)})
            elif t == "cell":
                me["cell"] = str(msg.get("cell", "r"))[:48]
            elif t == "find":
                await ws.send_json({"t": "peers", "peers": hub.suggest(pid)})
            elif t == "signal":
                to = hub.peers.get(str(msg.get("to")))
                if to is not None:
                    try:
                        await to["ws"].send_json({"t": "signal", "from": pid, "data": msg.get("data")})
                    except Exception:
                        pass
    except WebSocketDisconnect:
        pass
    finally:
        hub.peers.pop(pid, None)


@app.get("/api/p2p/stats")
def p2p_stats():
    return {"peers": len(hub.peers)}


# ------------------------------------------------------------------ static client
if STATIC_DIR.exists():
    app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets", check_dir=False), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        f = (STATIC_DIR / path).resolve()
        if path and f.is_file() and STATIC_DIR.resolve() in f.parents:
            return FileResponse(f)
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})
