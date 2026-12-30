"""Turn staged catalogues into a sharded, LOD octree database.

Output layout (one directory per build, swapped in atomically via CURRENT):

    db/
      CURRENT                    -> "build-20261213T171000"
      build-20261213T171000/
        index.sqlite             meta, layers, shard list, names (search), planets
        stars/_top.sqlite        tiles + objects of the top levels above the shards
        stars/r0346.sqlite       one shard: a subtree of tiles + its objects
        extended/r1.sqlite
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import sqlite3
import time
from pathlib import Path

import numpy as np
import pandas as pd

from . import astro, tiles
from .dedup import merge_small, official_pairs, name_rank, stream_dedup
from .octree import LAYER_HALF_SIZE, Node, build_subtree, iter_post_order, key_bounds, select_brightest
from .partition import BucketStore
from .schema import Staging, normalise
from .sources import EXTENDED_PRIORITY, STAR_PRIORITY

log = logging.getLogger(__name__)

SCHEMA_VERSION = 2  # 2: the sky layer holds every star, sorted by brightness from Earth

NODE_DDL = """
CREATE TABLE nodes (
  key TEXT PRIMARY KEY, level INTEGER, count INTEGER, subtree_count INTEGER,
  min_absmag REAL, hash BLOB, tile BLOB
) WITHOUT ROWID;
"""
OBJECT_DDL = """
CREATE TABLE objects (
  node TEXT, i INTEGER, name TEXT, aliases TEXT, source TEXT, source_id TEXT,
  x REAL, y REAL, z REAL, ra REAL, dec REAL, dist_pc REAL, absmag REAL, teff REAL,
  radius REAL, axis_ratio REAL, kind INTEGER, system_id TEXT,
  mass_msun REAL, age_gyr REAL, lum_lsun REAL, mh REAL, rv_kms REAL, variable TEXT,
  PRIMARY KEY (node, i)
) WITHOUT ROWID;
"""


# Only Gaia DR4 gives these; other stars leave them empty.
STAR_DETAILS = ("mass_msun", "age_gyr", "lum_lsun", "mh", "rv_kms", "variable")


def _milky_way() -> pd.DataFrame:
    """Our own galaxy, so it can be seen from outside.  Sgr A* direction, 8.18 kpc."""
    return normalise(
        pd.DataFrame(
            [
                {
                    "ra": 266.41683,
                    "dec": -29.00781,
                    "dist_pc": 8178.0,
                    "absmag": -20.9,
                    "teff": 5800.0,
                    "radius_pc": 15000.0,
                    "axis_ratio": 1.0,
                    "nx": 0.0,
                    "ny": 0.0,
                    "nz": 1.0,
                    "kind": astro.KIND_MILKY_WAY,
                    "source": "synthetic",
                    "source_id": "MilkyWay",
                    "name": "Milky Way",
                    "aliases": "Milky Way|Galaxy",
                }
            ]
        ),
        "extended",
    )


def _with_xyz(df: pd.DataFrame) -> pd.DataFrame:
    xyz = astro.radec_dist_to_gal_xyz(df["ra"].to_numpy(), df["dec"].to_numpy(), df["dist_pc"].to_numpy())
    df = df.copy()
    df["x"], df["y"], df["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    return df[np.isfinite(df["absmag"]) & np.all(np.isfinite(xyz), axis=1)]


def place_stars(df: pd.DataFrame, min_snr: float) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Split stars into those with a measured 3D position and those known by direction only.

    Magellanic Cloud members go to their Cloud's measured distance.  A star whose own
    parallax is below min_snr times its error, and that no other catalogue gives a
    distance for, keeps only its direction and apparent brightness (the sky layer).
    Rows without plx_snr (other catalogues, older staging) count as measured.
    """
    if "plx_snr" not in df.columns or len(df) == 0:
        return df, df.iloc[:0]
    from .sources import gaia_mc

    df = df.copy()
    cloud = df["cloud"].fillna(0).to_numpy(int) if "cloud" in df.columns else np.zeros(len(df), int)
    vmag = df["vmag"].to_numpy(np.float64)
    member = (cloud > 0) & np.isfinite(vmag)
    if member.any():
        d = gaia_mc.distance_pc(cloud[member])
        dist = df["dist_pc"].to_numpy(np.float64).copy()
        absmag = df["absmag"].to_numpy(np.float64).copy()
        dist[member] = d
        absmag[member] = vmag[member] - astro.distance_modulus(d)
        df["dist_pc"] = dist
        df["absmag"] = absmag.astype(np.float32)
    snr = df["plx_snr"].to_numpy(np.float64)
    sky = (snr < min_snr) & ~member & np.isfinite(vmag)
    sky |= np.isnan(df["dist_pc"].to_numpy(np.float64)) & np.isfinite(vmag) & ~member
    return df[~sky], df[sky]


def _sky_xyz(df: pd.DataFrame) -> pd.DataFrame:
    """Directions on the sky sphere, apparent magnitude in place of absolute; distance unknown."""
    from .octree import SKY_RADIUS_PC

    df = df.copy()
    xyz = astro.radec_dist_to_gal_xyz(df["ra"].to_numpy(), df["dec"].to_numpy(), np.full(len(df), SKY_RADIUS_PC))
    df["x"], df["y"], df["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    df["absmag"] = df["vmag"].astype(np.float32)
    df["dist_pc"] = np.nan
    for col in ("tx", "ty", "tz", "tabsmag"):  # no true position (see _sky_copy)
        df[col] = np.nan
    return df


def _sky_copy(df: pd.DataFrame) -> pd.DataFrame:
    """Stars with a measured position, as the sky layer stores them: where they appear from
    the Sun and how bright.  The sky layer then holds every star sorted by brightness as seen
    from Earth, so a view from Earth can load exactly the brightest first.  The true position
    and magnitude ride along (t* columns) for the object records."""
    from .octree import SKY_RADIUS_PC

    xyz = df[["x", "y", "z"]].to_numpy(np.float64)
    dist = np.linalg.norm(xyz, axis=1)
    df = df[dist > 1e-3].copy()  # not the Sun itself: from Earth it has no fixed direction
    xyz, dist = xyz[dist > 1e-3], dist[dist > 1e-3]
    absmag = df["absmag"].to_numpy(np.float64)
    df["tx"], df["ty"], df["tz"], df["tabsmag"] = xyz[:, 0], xyz[:, 1], xyz[:, 2], absmag
    unit = xyz / dist[:, None] * SKY_RADIUS_PC
    df["x"], df["y"], df["z"] = unit[:, 0], unit[:, 1], unit[:, 2]
    df["absmag"] = (absmag + astro.distance_modulus(dist)).astype(np.float32)
    return df


def _big_parts(cfg, source: str, layer: str) -> list[Path]:
    st = Staging(cfg.staging_dir, source)
    if source == "gaia":
        from .sources import gaia, gaia_dr4

        dr4 = gaia_dr4.ready_dir(cfg)
        return sorted(dr4.glob("stars-*.parquet")) if dr4 else gaia.staged_parts(st)
    return st.parts(layer)


def staging_fingerprint(cfg) -> str:
    """Hash of everything a build reads, so an unchanged input can skip the rebuild."""
    h = hashlib.sha256()
    # The published Cloud member list counts once it is staged, not by being asked for:
    # an upgrade that adds it must not rebuild before it has arrived, and then again.
    sources = sorted(s for s in cfg.sources if s != "gaia_clouds")
    h.update(json.dumps([SCHEMA_VERSION, sources, cfg.node_capacity, cfg.shard_max_objects]).encode())
    for src in sorted(cfg.sources):
        d = Staging(cfg.staging_dir, src).dir
        # (DR4's stars stand in for gaia's, also where DR3 was never staged or has been deleted.)
        files = _big_parts(cfg, src, "stars") if src == "gaia" else sorted(d.glob("*.parquet"))
        for p in files:
            st = p.stat()
            h.update(f"{src}/{p.name}:{st.st_size}:{int(st.st_mtime)}".encode())
    return h.hexdigest()


def current_build(cfg) -> Path | None:
    cur = cfg.db_dir / "CURRENT"
    if not cur.exists():
        return None
    path = cfg.db_dir / cur.read_text().strip()
    return path if (path / "index.sqlite").exists() else None


def _current_fingerprint(cfg) -> str | None:
    path = current_build(cfg)
    if path is None:
        return None
    try:
        con = sqlite3.connect(f"file:{path / 'index.sqlite'}?mode=ro", uri=True)
        row = con.execute("SELECT value FROM meta WHERE key='fingerprint'").fetchone()
        con.close()
    except sqlite3.Error:
        return None
    return json.loads(row[0]) if row else None


def build_is_outdated(cfg) -> bool:
    """True when the live build was written by an older version of the build format, so
    the viewer is missing something only a rebuild of the staged data can give it."""
    path = current_build(cfg)
    if path is None:
        return False
    try:
        con = sqlite3.connect(f"file:{path / 'index.sqlite'}?mode=ro", uri=True)
        row = con.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        con.close()
    except sqlite3.Error:
        return True
    return row is None or json.loads(row[0]) != SCHEMA_VERSION


def build_age_hours(cfg) -> float:
    path = current_build(cfg)
    if path is None:
        return float("inf")
    return (time.time() - (cfg.db_dir / "CURRENT").stat().st_mtime) / 3600.0


def _layer_streams(cfg, layer: str):
    """Yield deduplicated frames for a layer from all enabled, staged sources."""
    prio = STAR_PRIORITY if layer == "stars" else EXTENDED_PRIORITY
    big = "gaia" if layer == "stars" else "glade"
    small_frames = []
    for src in sorted((s for s in cfg.sources if s in prio and s != big), key=lambda s: prio[s]):
        st = Staging(cfg.staging_dir, src)
        df = st.read(layer)
        if len(df):
            small_frames.append(df)
    if layer == "extended":
        small_frames.insert(0, _milky_way())
    small = merge_small(small_frames, layer) if small_frames else normalise(pd.DataFrame(), layer)
    big_parts = _big_parts(cfg, big, layer) if big in cfg.sources else []
    if big_parts:
        from .sources import gaia_clouds, gaia_dr4

        dr4 = gaia_dr4.ready_dir(cfg) if layer == "stars" else None
        members = gaia_clouds.load(Staging(cfg.staging_dir, "gaia_clouds")) if dr4 else None

        def read(p: Path) -> pd.DataFrame:
            if not dr4:
                return pd.read_parquet(p)
            part = gaia_dr4.read_part(p)
            if members is not None and gaia_clouds.near_clouds(p):
                part = gaia_clouds.apply(part, members)
            return part

        parts = (read(p) for p in big_parts)
        keep = "stream" if layer == "stars" else "small"
        official = None
        if layer == "stars":
            from .sources import gaia_hip

            if dr4:
                xm = pd.read_parquet(dr4 / gaia_hip.FILE)
            else:
                xm = gaia_hip.load(Staging(cfg.staging_dir, "gaia_hip")) if "gaia_hip" in cfg.sources else None
            if xm is not None:
                parts = (gaia_hip.apply(p, xm) for p in parts)
                small = small.reset_index(drop=True)
                official = official_pairs(small, xm)
        yield from stream_dedup(small, parts, layer, keep=keep, official=official, min_snr=cfg.min_parallax_snr)
    else:
        yield small


class LayerBuilder:
    def __init__(self, cfg, layer: str, store: BucketStore, out_dir: Path, index: sqlite3.Connection):
        self.cfg = cfg
        self.layer = layer
        self.store = store
        self.out_dir = out_dir
        self.index = index
        self.cap = cfg.node_capacity
        self.root_half = store.root_half
        self.kind = tiles.KIND_EXTENDED if layer == "extended" else tiles.KIND_STARS
        self.planet_systems: set[str] = set()
        self.extra_meta: dict = {}

    # ----------------------------------------------------------------- encode
    def _flags(self, df: pd.DataFrame) -> np.ndarray:
        flags = np.zeros(len(df), np.uint16)
        if "system_id" in df.columns:
            flags |= np.where(df["system_id"].isin(self.planet_systems), tiles.FLAG_HAS_PLANETS, 0).astype(np.uint16)
        named = np.array([name_rank(n) == 0 for n in df["name"].to_numpy(dtype=object)])
        flags |= np.where(named, tiles.FLAG_NAMED, 0).astype(np.uint16)
        return flags

    def _encode(self, node_key: str, center, half, df: pd.DataFrame, children: dict) -> bytes:
        level = len(node_key) - 1
        xyz = df[["x", "y", "z"]].to_numpy()
        absmag = df["absmag"].to_numpy(np.float32)
        teff = df["teff"].to_numpy(np.float64)
        if self.kind == tiles.KIND_STARS:
            return tiles.encode_stars(level, center, half, children, xyz, absmag, teff, self._flags(df))
        normal = df[["nx", "ny", "nz"]].to_numpy()
        return tiles.encode_extended(
            level, center, half, children, xyz, absmag, df["radius_pc"].to_numpy(),
            normal, df["axis_ratio"].to_numpy(), teff, df["kind"].to_numpy(),
        )

    def _object_rows(self, node_key: str, df: pd.DataFrame):
        star = self.layer != "extended"
        cols = {
            "radius": df["radius_rsun"] if star else df["radius_pc"],
            "axis_ratio": None if star else df["axis_ratio"],
            "kind": None if star else df["kind"],
            "system_id": df["system_id"] if star else None,
        }
        n = len(df)
        if "tx" in df.columns:
            # Sky layer: a star with a measured position is recorded as it really is.
            df = df.copy()
            real = df["tx"].notna().to_numpy()
            for col, true in (("x", "tx"), ("y", "ty"), ("z", "tz"), ("absmag", "tabsmag")):
                df[col] = np.where(real, df[true].to_numpy(np.float64), df[col].to_numpy(np.float64))
        get = lambda c: df[c].to_numpy() if c in df.columns else [None] * n  # noqa: E731
        opt = lambda v: v.to_numpy() if v is not None else [None] * n  # noqa: E731
        for i, row in enumerate(
            zip(
                get("name"), get("aliases"), get("source"), get("source_id"), get("x"), get("y"), get("z"),
                get("ra"), get("dec"), get("dist_pc"), get("absmag"), get("teff"),
                opt(cols["radius"]), opt(cols["axis_ratio"]), opt(cols["kind"]), opt(cols["system_id"]),
                *(get(c) for c in STAR_DETAILS),
            )
        ):
            vals = [None if (isinstance(v, float) and np.isnan(v)) else v for v in row]
            vals = [v.item() if isinstance(v, np.generic) else v for v in vals]
            yield (node_key, i, *vals)

    @staticmethod
    def _open(path: Path) -> sqlite3.Connection:
        con = sqlite3.connect(path)
        con.execute("PRAGMA journal_mode=OFF")
        con.execute("PRAGMA synchronous=OFF")
        con.execute("PRAGMA page_size=16384")
        con.executescript(NODE_DDL + OBJECT_DDL)
        return con

    def _write_node(self, con, node: Node, df: pd.DataFrame, children: dict) -> None:
        raw = self._encode(node.key, node.center, node.half, df, children)
        node.hash = tiles.tile_hash(raw)
        own_min = float(df["absmag"].min()) if len(df) else np.inf
        node.subtree_min_absmag = min([own_min] + [c[0] for c in children.values()])
        node.subtree_count = len(df) + sum(c[1] for c in children.values())
        con.execute(
            "INSERT INTO nodes VALUES (?,?,?,?,?,?,?)",
            (node.key, node.level, len(df), node.subtree_count,
             node.subtree_min_absmag if np.isfinite(node.subtree_min_absmag) else None,
             node.hash, tiles.compress(raw)),
        )
        con.executemany("INSERT INTO objects VALUES (" + ",".join("?" * 24) + ")", self._object_rows(node.key, df))

    # ------------------------------------------------------------------ build
    def build(self) -> dict:
        shards = self.store.shard_keys()
        shard_set = set(shards)
        internal = {s[:j] for s in shards for j in range(1, len(s))}
        log.info("%s: %d shards, %d top level nodes", self.layer, len(shards), len(internal))

        # Pass 1: from each shard, the brightest cap*depth rows are the only
        # ones that can be promoted into the top levels above it.
        pool_mag, pool_shard, pool_row = [], [], []
        for si, s in enumerate(shards):
            k = len(s) - 1
            if k == 0:
                continue
            df = self.store.read(s)
            mag = df["absmag"].to_numpy(np.float32)
            take = min(len(mag), self.cap * k)
            idx = np.argpartition(mag, take - 1)[:take] if take < len(mag) else np.arange(len(mag))
            pool_mag.append(mag[idx])
            pool_shard.append(np.full(len(idx), si, np.int32))
            pool_row.append(idx.astype(np.int64))
        pool_mag = np.concatenate(pool_mag) if pool_mag else np.empty(0, np.float32)
        pool_shard = np.concatenate(pool_shard) if pool_shard else np.empty(0, np.int32)
        pool_row = np.concatenate(pool_row) if pool_row else np.empty(0, np.int64)

        # Top-down selection over the pool, routing by shard key path.
        top_sel: dict[str, np.ndarray] = {}
        top_children: dict[str, list[str]] = {}
        if "r" in internal:
            stack = [("r", np.arange(len(pool_mag)))]
            while stack:
                key, cand = stack.pop()
                chosen, rest = select_brightest(pool_mag, cand, self.cap)
                top_sel[key] = chosen
                kids = sorted({s[: len(key) + 1] for s in shards if s.startswith(key) and len(s) > len(key)})
                top_children[key] = kids
                digit = np.array([shards[pool_shard[i]][len(key)] for i in rest]) if len(rest) else np.array([])
                for kid in kids:
                    if kid in internal:
                        stack.append((kid, rest[digit == kid[-1]] if len(rest) else rest))
        promoted: dict[int, dict[int, tuple[str, int]]] = {}
        for key, sel in top_sel.items():
            for order, p in enumerate(sel):
                promoted.setdefault(int(pool_shard[p]), {})[int(pool_row[p])] = (key, order)

        # Pass 2: build every shard's subtree; collect promoted rows for the top.
        layer_dir = self.out_dir / self.layer
        layer_dir.mkdir(parents=True, exist_ok=True)
        top_frames: dict[str, list[pd.DataFrame]] = {k: [] for k in top_sel}
        top_orders: dict[str, list[np.ndarray]] = {k: [] for k in top_sel}
        shard_summary: dict[str, tuple[float, int, bytes]] = {}
        shard_rows = []
        with_radius = 0
        for si, s in enumerate(shards):
            df = self.store.read(s)
            if self.layer == "stars":
                with_radius += int(df["radius_rsun"].notna().sum())
            prom = promoted.get(si, {})
            mask = np.ones(len(df), bool)
            if prom:
                rows = np.fromiter(prom.keys(), np.int64)
                mask[rows] = False
                keys = np.array([prom[r][0] for r in rows])
                orders = np.array([prom[r][1] for r in rows])
                for k in np.unique(keys):
                    sel = keys == k
                    top_frames[k].append(df.iloc[rows[sel]])
                    top_orders[k].append(orders[sel])
            rest = df[mask].reset_index(drop=True)
            center, half = key_bounds(s, self.root_half)
            xyz = rest[["x", "y", "z"]].to_numpy()
            root = build_subtree(xyz, rest["absmag"].to_numpy(np.float32), np.arange(len(rest)), s, center, half, self.cap)
            path = layer_dir / f"{s}.sqlite"
            con = self._open(path)
            n_nodes = 0
            for node in iter_post_order(root):
                children = {
                    d: (c.subtree_min_absmag, c.subtree_count, c.hash) for d, c in node.children.items()
                }
                self._write_node(con, node, rest.iloc[node.rows], children)
                n_nodes += 1
            con.commit()
            con.close()
            shard_summary[s] = (root.subtree_min_absmag, root.subtree_count, root.hash)
            shard_rows.append((self.layer, s, f"{self.layer}/{s}.sqlite", n_nodes, root.subtree_count))
            log.info("%s shard %s: %d objects, %d nodes", self.layer, s, root.subtree_count, n_nodes)

        # Top level tiles, deepest first so child hashes exist.
        summary = dict(shard_summary)
        n_top = 0
        top_con = self._open(layer_dir / "_top.sqlite") if top_sel else None
        for key in sorted(top_sel, key=len, reverse=True):
            frames = top_frames[key]
            if frames:
                df = pd.concat(frames, ignore_index=True)
                order = np.argsort(np.concatenate(top_orders[key]), kind="stable")
                df = df.iloc[order].reset_index(drop=True)
            else:
                df = self.store.read(shards[0]).iloc[:0]
            center, half = key_bounds(key, self.root_half)
            node = Node(key, center, half, np.arange(len(df)))
            children = {int(kid[-1]): summary[kid] for kid in top_children[key]}
            self._write_node(top_con, node, df, children)
            summary[key] = (node.subtree_min_absmag, node.subtree_count, node.hash)
            n_top += 1
        if top_con is not None:
            top_con.commit()
            top_con.close()
        self.index.executemany("INSERT INTO shards VALUES (?,?,?,?,?)", shard_rows)

        root_min, root_count, root_hash = summary["r"]
        if self.layer == "stars":
            log.info("stars: %d of %d in the new map have a radius", with_radius, root_count)
        meta = {
            "name": self.layer,
            "kind": self.kind,
            "root_half": self.root_half,
            "capacity": self.cap,
            "count": int(root_count),
            "root_hash": root_hash.hex(),
            "root_min_absmag": float(root_min) if np.isfinite(root_min) else None,
            "shards": len(shards),
            "top_nodes": n_top,
            "top_file": f"{self.layer}/_top.sqlite" if n_top else None,
            **self.extra_meta,
        }
        self.index.execute(
            "INSERT INTO layers VALUES (?,?)", (self.layer, json.dumps(meta))
        )
        return meta


def _write_names(index: sqlite3.Connection, out_dir: Path) -> int:
    """Search index over every name and alias except bare survey ids."""
    index.execute(
        "CREATE TABLE names (name_lc TEXT, display TEXT, layer TEXT, node TEXT, i INTEGER, absmag REAL)"
    )
    total = 0
    for path in sorted(out_dir.glob("*/*.sqlite")):
        layer = path.parent.name
        con = sqlite3.connect(path)
        # The sky layer repeats every star that has a measured position; search finds the original.
        twin = " AND dist_pc IS NULL" if layer == "sky" else ""
        rows = con.execute(
            "SELECT node, i, name, aliases, absmag, source FROM objects "
            f"WHERE (source NOT IN ('gaia', 'glade') OR name NOT LIKE 'Gaia DR%'){twin}"
        )
        batch = []
        for node, i, name, aliases, absmag, source in rows:
            for alias in dict.fromkeys([name or ""] + (aliases or "").split("|")):
                if alias and not alias.startswith("Gaia DR") and not (source == "glade" and alias.startswith("PGC")):
                    batch.append((alias.lower(), alias, layer, node, i, absmag))
            if len(batch) > 100_000:
                index.executemany("INSERT INTO names VALUES (?,?,?,?,?,?)", batch)
                total += len(batch)
                batch = []
        index.executemany("INSERT INTO names VALUES (?,?,?,?,?,?)", batch)
        total += len(batch)
        con.close()
    index.execute("CREATE INDEX names_lc ON names(name_lc)")
    return total


def _write_planets(cfg, index: sqlite3.Connection) -> set[str]:
    frames = [Staging(cfg.staging_dir, s).read("planets") for s in cfg.sources]
    frames = [f for f in frames if len(f)]
    index.execute("CREATE TABLE planets (system_id TEXT, name TEXT, data TEXT)")
    if not frames:
        return set()
    df = pd.concat(frames, ignore_index=True)
    rows = []
    for rec in df.to_dict(orient="records"):
        clean = {k: (None if isinstance(v, float) and np.isnan(v) else v) for k, v in rec.items()}
        rows.append((rec["system_id"], rec["name"], json.dumps(clean)))
    index.executemany("INSERT INTO planets VALUES (?,?,?)", rows)
    index.execute("CREATE INDEX planets_sys ON planets(system_id)")
    return set(df["system_id"])


def build(cfg, force: bool = False) -> Path | None:
    fingerprint = staging_fingerprint(cfg)
    if not force and fingerprint == _current_fingerprint(cfg):
        log.info("staged data unchanged since the live build, skipping the rebuild")
        return current_build(cfg)
    build_id = time.strftime("build-%Y%m%dT%H%M%S", time.gmtime())
    n = 1
    while (cfg.db_dir / build_id).exists():  # two builds within one second
        n += 1
        build_id = time.strftime("build-%Y%m%dT%H%M%S", time.gmtime()) + f"-{n}"
    cfg.db_dir.mkdir(parents=True, exist_ok=True)
    tmp = cfg.db_dir / f".{build_id}.tmp"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    index = sqlite3.connect(tmp / "index.sqlite")
    index.execute("PRAGMA journal_mode=OFF")
    index.execute("PRAGMA page_size=16384")
    index.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    index.execute("CREATE TABLE layers (name TEXT PRIMARY KEY, meta TEXT)")
    index.execute("CREATE TABLE shards (layer TEXT, key TEXT, file TEXT, nodes INTEGER, objects INTEGER)")

    systems = _write_planets(cfg, index)
    layers = {}
    sky = BucketStore(cfg.work_dir / "buckets" / "sky", LAYER_HALF_SIZE["sky"], cfg.shard_max_objects)
    n_sky = 0
    for layer in ("stars", "extended", "sky"):
        if layer == "sky":
            store, n_in = sky, n_sky
        else:
            store = BucketStore(cfg.work_dir / "buckets" / layer, LAYER_HALF_SIZE[layer], cfg.shard_max_objects)
            n_in = 0
            for df in _layer_streams(cfg, layer):
                if layer == "stars":
                    df, direction_only = place_stars(df, cfg.min_parallax_snr)
                    if len(direction_only):
                        sky.add(_sky_xyz(direction_only))
                        n_sky += len(direction_only)
                df = _with_xyz(df)
                n_in += len(df)
                store.add(df)
                if layer == "stars":
                    twin = _sky_copy(df)
                    sky.add(twin)
                    n_sky += len(twin)
        if store.dropped:
            log.warning("%s: %d objects outside the layer extent were dropped", layer, store.dropped)
        if n_in == 0:
            if layer != "sky":
                log.warning("%s: no data", layer)
            shutil.rmtree(store.root, ignore_errors=True)
            continue
        lb = LayerBuilder(cfg, layer, store, tmp, index)
        lb.planet_systems = systems
        if layer == "sky":
            lb.extra_meta = {"all_stars": True}
        layers[layer] = lb.build()
        shutil.rmtree(store.root, ignore_errors=True)

    n_names = _write_names(index, tmp)
    sources = {}
    for s in cfg.sources:
        marker = Staging(cfg.staging_dir, s).dir / "_COMPLETE"
        if marker.exists():
            sources[s] = json.loads(marker.read_text() or "{}")
    meta = {
        "schema_version": SCHEMA_VERSION,
        "build_id": build_id,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "sources": sources,
        "names": n_names,
        "fingerprint": fingerprint,
    }
    index.executemany("INSERT INTO meta VALUES (?,?)", [(k, json.dumps(v)) for k, v in meta.items()])
    index.commit()
    index.execute("CREATE INDEX shards_layer ON shards(layer, key)")
    index.commit()
    index.close()

    final = cfg.db_dir / build_id
    tmp.rename(final)
    current_tmp = cfg.db_dir / "CURRENT.tmp"
    current_tmp.write_text(build_id)
    os.replace(current_tmp, cfg.db_dir / "CURRENT")
    log.info("build %s is live: %s", build_id, {k: v["count"] for k, v in layers.items()})
    _prune(cfg, build_id)
    return final


def _prune(cfg, live: str) -> None:
    builds = sorted(p for p in cfg.db_dir.glob("build-*") if p.is_dir())
    for p in builds[: max(0, len(builds) - cfg.keep_builds)]:
        if p.name != live:
            shutil.rmtree(p, ignore_errors=True)
            log.info("pruned old build %s", p.name)
