"""star-map collector.

    python -m starmap_collector run      # fetch what changed, then build if needed (default)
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
from .build import build, build_age_hours, build_is_outdated, current_build
from .config import Config
from .net import session
from .schema import Staging
from .sources import gaia_dr4

log = logging.getLogger("starmap_collector")


def needs_fetch(cfg: Config, name: str, mod, st: Staging, force: bool = False) -> str | None:
    """Why a source should be fetched now, or None to keep the staged copy."""
    if force:
        return "forced"
    if not st.exists():
        return "not staged yet"
    sig_fn = getattr(mod, "signature", None)
    if sig_fn is not None:
        sig = sig_fn(cfg)
        if st.info().get("signature") != sig:
            return "settings changed"
    if not getattr(mod, "STATIC", True) and st.age_days() >= cfg.refresh_days:
        return f"staged {st.age_days():.1f} days ago"
    return None


def fetch_all(cfg: Config, force: bool = False, on_progress=None) -> dict:
    """Fetch every source that needs it.

    ``on_progress`` is called after each finished Gaia magnitude band, so a long
    download can publish intermediate builds.
    """
    sess = session()
    results = {}
    for name in cfg.sources:
        if cfg.gaia_release == "dr4" and name in ("gaia", "gaia_hip", "gaia_mc"):
            continue  # what DR3 left behind stays in use until DR4 is complete; nothing is added to it
        st = Staging(cfg.staging_dir, name)
        try:
            mod = sources.get(name)
        except KeyError as exc:
            log.error("%s", exc)
            continue
        reason = needs_fetch(cfg, name, mod, st, force)
        if reason is None:
            log.info("%s: staged copy is current, skipping", name)
            continue
        log.info("%s: fetching (%s)", name, reason)
        t0 = time.time()
        try:
            kwargs = {"on_band": on_progress} if on_progress and getattr(mod, "PROGRESSIVE", False) else {}
            info = mod.fetch(cfg, st, sess, **kwargs) or {}
            info["fetched_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            if hasattr(mod, "signature"):
                info["signature"] = mod.signature(cfg)
            st.mark_complete(info)
            results[name] = info
            log.info("%s: done in %.0fs %s", name, time.time() - t0, info)
        except Exception as exc:  # one broken source must not stop the others
            log.error("%s: failed: %s", name, exc)
            log.debug(traceback.format_exc())
            results[name] = {"error": str(exc)}
    return results


def check_dr4(cfg: Config) -> None:
    """Log how complete the staged DR4 star details are.  Never stops the collector."""
    try:
        gaia_dr4.log_details(cfg)
    except Exception as exc:
        log.warning("gaia_dr4: could not check the star details: %s", exc)


def waiting_for_dr4(cfg: Config) -> bool:
    """True while DR4 downloads and there is a good map to serve meanwhile.

    Rebuilding a deep DR3 map takes many hours and would only delay the switch.
    """
    if cfg.gaia_release != "dr4" or "gaia" not in cfg.sources or gaia_dr4.ready_dir(cfg):
        return False
    return current_build(cfg) is not None and not build_is_outdated(cfg)


def progressive_builder(cfg: Config):
    """Return a callback that rebuilds mid-download when the live build is old enough."""
    if cfg.build_every_hours <= 0:
        return None

    def on_band(lo, hi):
        age_h = build_age_hours(cfg)
        if age_h < cfg.build_every_hours:
            log.info("gaia G %g to %g staged; live build is %.1f h old, not rebuilding yet", lo, hi, age_h)
            return
        log.info("gaia G %g to %g staged; publishing an intermediate build", lo, hi)
        try:
            build(cfg)
        except Exception as exc:
            log.error("intermediate build failed: %s", exc)
            log.debug(traceback.format_exc())

    return on_band


def drop_privileges(data_dir) -> None:
    """When started as root, make the data dir writable by PUID/PGID and switch to that user.

    This lets the collector work with bind mounted host folders owned by any user.
    """
    if os.name != "posix" or os.getuid() != 0:
        return
    uid = int(os.environ.get("PUID", "555"))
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
    p.add_argument("--force", action="store_true", help="refetch every source (Gaia keeps staged bands) and rebuild")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    cfg = Config()
    drop_privileges(cfg.data_dir)
    log.info("data dir %s, sources %s", cfg.data_dir, ",".join(cfg.sources))

    check_dr4(cfg)
    while True:
        stale = cfg.build_every_hours > 0 and build_age_hours(cfg) >= cfg.build_every_hours
        if args.command == "run" and (stale or build_is_outdated(cfg)) and not waiting_for_dr4(cfg):
            # Publish what is already staged before a possibly days long download starts
            # (skipped automatically when nothing changed since the live build).  After an
            # upgrade that changed the build format this happens at once, whatever the age
            # of the live build, which keeps being served until the new one is ready.
            log.info("publishing already staged data before fetching")
            try:
                build(cfg)
            except Exception as exc:
                log.error("build failed: %s", exc)
        if args.command in ("run", "fetch"):
            on_progress = progressive_builder(cfg) if args.command == "run" else None
            results = fetch_all(cfg, force=args.force, on_progress=on_progress)
        else:
            results = {}
        if "error" not in results.get("gaia_dr4", {"error": ""}):  # just downloaded
            check_dr4(cfg)
        if args.command == "run" and waiting_for_dr4(cfg):
            log.info("Gaia DR4 is not complete yet; the live map stays as it is until then")
        elif args.command in ("run", "build"):
            build(cfg, force=args.force or args.command == "build")
        if cfg.schedule_hours <= 0:
            return 0
        # A failed source (say the archive was down) is retried within the hour, not next week.
        failed = [k for k, v in results.items() if "error" in v]
        wait = min(cfg.schedule_hours, 1.0) if failed else cfg.schedule_hours
        log.info("sleeping %.1f hours until the next run%s", wait, f" (retrying {', '.join(failed)})" if failed else "")
        time.sleep(wait * 3600)
        args.force = False


if __name__ == "__main__":
    sys.exit(main())
