"""star-map collector.

    python -m starmap_collector run      # fetch stale sources, then build (default)
    python -m starmap_collector fetch    # only fetch
    python -m starmap_collector build    # only build from staged data
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import time
import traceback

from . import sources
from .build import build
from .config import Config
from .net import session
from .schema import Staging

log = logging.getLogger("starmap_collector")


def fetch_all(cfg: Config, force: bool = False) -> dict:
    sess = session()
    results = {}
    for name in cfg.sources:
        st = Staging(cfg.staging_dir, name)
        if not force and st.exists() and st.age_days() < cfg.refresh_days:
            log.info("%s: staged %.1f days ago, skipping", name, st.age_days())
            continue
        log.info("%s: fetching", name)
        t0 = time.time()
        try:
            mod = sources.get(name)
            info = mod.fetch(cfg, st, sess) or {}
            info["fetched_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            st.mark_complete(info)
            results[name] = info
            log.info("%s: done in %.0fs %s", name, time.time() - t0, info)
        except Exception as exc:  # one broken source must not stop the others
            log.error("%s: failed: %s", name, exc)
            log.debug(traceback.format_exc())
            results[name] = {"error": str(exc)}
    return results


def drop_privileges(data_dir) -> None:
    """When started as root, make the data dir writable by PUID/PGID and switch to that user.

    This lets the collector work with bind mounted host folders owned by any user.
    """
    if os.name != "posix" or os.getuid() != 0:
        return
    uid = int(os.environ.get("PUID", "1000"))
    gid = int(os.environ.get("PGID", str(uid)))
    if uid == 0:
        log.warning("PUID=0: running as root")
        return
    data_dir.mkdir(parents=True, exist_ok=True)
    st = data_dir.stat()
    if (st.st_uid, st.st_gid) != (uid, gid):
        log.info("taking ownership of %s for %d:%d", data_dir, uid, gid)
        for root, dirs, files in os.walk(data_dir):
            os.chown(root, uid, gid)
            for name in files:
                os.chown(os.path.join(root, name), uid, gid, follow_symlinks=False)
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    os.environ["HOME"] = str(data_dir)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="starmap-collector")
    p.add_argument("command", nargs="?", default="run", choices=["run", "fetch", "build"])
    p.add_argument("--force", action="store_true", help="refetch sources even if staged data is fresh")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    cfg = Config()
    drop_privileges(cfg.data_dir)
    log.info("data dir %s, sources %s", cfg.data_dir, ",".join(cfg.sources))

    while True:
        if args.command in ("run", "fetch"):
            fetch_all(cfg, force=args.force)
        if args.command in ("run", "build"):
            build(cfg)
        if cfg.schedule_hours <= 0:
            return 0
        log.info("sleeping %.1f hours until the next run", cfg.schedule_hours)
        time.sleep(cfg.schedule_hours * 3600)
        args.force = False


if __name__ == "__main__":
    sys.exit(main())
