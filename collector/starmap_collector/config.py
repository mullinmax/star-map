"""Runtime configuration, read from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ALL_SOURCES = ["solar", "hyg", "openngc", "exoplanets", "gaia", "glade"]
DEFAULT_SOURCES = ["solar", "hyg", "openngc", "exoplanets", "gaia"]


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


def _list(name: str, default: list[str]) -> list[str]:
    raw = os.environ.get(name)
    if not raw:
        return list(default)
    if raw.strip().lower() == "all":
        return list(ALL_SOURCES)
    return [s.strip().lower() for s in raw.split(",") if s.strip()]


@dataclass
class Config:
    data_dir: Path = field(default_factory=lambda: Path(_env("STARMAP_DATA", "/data")))
    sources: list[str] = field(default_factory=lambda: _list("STARMAP_SOURCES", DEFAULT_SOURCES))

    # Refetch sources that change over time (the exoplanet archive) when older than this;
    # yearly by default, because every refresh also rebuilds the whole database.
    # Fixed releases (Gaia DR3, HYG, OpenNGC, GLADE+) are only refetched when their settings change.
    refresh_days: float = field(default_factory=lambda: float(_env("STARMAP_REFRESH_DAYS", "365")))
    # 0 = run once and exit; otherwise rerun the whole pipeline every N hours.
    schedule_hours: float = field(default_factory=lambda: float(_env("STARMAP_SCHEDULE_HOURS", "0")))

    # Gaia DR3: faintest G magnitude to collect.  ~13 gives ~10M stars, 21 is everything (1.8B).
    gaia_mag_limit: float = field(default_factory=lambda: float(_env("STARMAP_GAIA_MAG_LIMIT", "12")))
    gaia_bright_limit: float = field(default_factory=lambda: float(_env("STARMAP_GAIA_BRIGHT_LIMIT", "3")))
    # Number of sky chunks for Gaia queries.  0 = choose from the magnitude limit.
    gaia_chunks: int = field(default_factory=lambda: int(_env("STARMAP_GAIA_CHUNKS", "0")))
    # Optional ESA Gaia archive account: signed in jobs get far longer time limits than
    # anonymous ones (60 s), so far fewer, larger queries.
    gaia_user: str = field(default_factory=lambda: _env("STARMAP_GAIA_USER", ""))
    gaia_password: str = field(default_factory=lambda: _env("STARMAP_GAIA_PASSWORD", ""))
    # Gaia async TAP jobs to run at once, and the pause in seconds before each new job.
    # Kept gentle on purpose: the archive is a shared public service.
    gaia_parallel: int = field(default_factory=lambda: int(_env("STARMAP_GAIA_PARALLEL", "1")))
    gaia_pause: float = field(default_factory=lambda: float(_env("STARMAP_GAIA_PAUSE", "5")))
    # During a long Gaia download, publish an intermediate build after each finished
    # magnitude band (and at startup) if the live build is older than this many hours.
    # 0 = only build at the end.
    build_every_hours: float = field(default_factory=lambda: float(_env("STARMAP_BUILD_EVERY_HOURS", "6")))
    gaia_tap_url: str = field(
        default_factory=lambda: _env("STARMAP_GAIA_TAP", "https://gea.esac.esa.int/tap-server/tap")
    )
    # Which Gaia release to build from: dr3, dr4, or auto.  DR4 comes as bulk files of
    # 586 GB whatever the magnitude limit, so auto uses it only for deep maps.
    gaia_release_setting: str = field(default_factory=lambda: _env("STARMAP_GAIA_RELEASE", "auto").strip().lower())
    gaia_dr4_url: str = field(
        default_factory=lambda: _env("STARMAP_GAIA_DR4_URL", "https://cdn.gea.esac.esa.int/Gaia/gdr4/GaiaSource")
    )
    gaia_dr4_ap_url: str = field(
        default_factory=lambda: _env(
            "STARMAP_GAIA_DR4_AP_URL", "https://cdn.gea.esac.esa.int/Gaia/gdr4/Astrophysical_parameters/ApXp"
        )
    )
    exoplanet_tap_url: str = field(
        default_factory=lambda: _env("STARMAP_EXOPLANET_TAP", "https://exoplanetarchive.ipac.caltech.edu/TAP")
    )
    glade_url: str = field(
        default_factory=lambda: _env("STARMAP_GLADE_URL", "https://glade.elte.hu/GLADE+.txt")
    )

    # A star is placed in 3D only when its own parallax is at least this many times its
    # error (about 20% distance error at 5).  Fainter measurements go to the sky view only.
    min_parallax_snr: float = field(default_factory=lambda: float(_env("STARMAP_MIN_PARALLAX_SNR", "5")))

    # Octree: objects kept per node, and target objects per SQLite shard.
    node_capacity: int = field(default_factory=lambda: int(_env("STARMAP_NODE_CAPACITY", "8192")))
    shard_max_objects: int = field(default_factory=lambda: int(_env("STARMAP_SHARD_MAX", "2000000")))
    # How many finished builds to keep on disk (the live one included).
    keep_builds: int = field(default_factory=lambda: int(_env("STARMAP_KEEP_BUILDS", "2")))

    def __post_init__(self) -> None:
        # Gaia's official Hipparcos cross-match and the Magellanic Cloud motions are small
        # and always go with Gaia.  They are fetched first: the Gaia download needs the
        # Cloud motions to label members, and the first full download can take days.
        if self.gaia_release_setting not in ("auto", "dr3", "dr4"):
            raise ValueError(f"STARMAP_GAIA_RELEASE must be auto, dr3 or dr4, not {self.gaia_release_setting!r}")
        extras = ("gaia_hip", "gaia_mc") if self.gaia_release == "dr3" else (
            "gaia_hip", "gaia_mc", "gaia_clouds", "gaia_dr4"
        )
        for extra in extras:
            if "gaia" in self.sources and extra not in self.sources:
                self.sources.insert(self.sources.index("gaia"), extra)

    @property
    def gaia_release(self) -> str:
        if self.gaia_release_setting != "auto":
            return self.gaia_release_setting
        return "dr4" if self.gaia_mag_limit > 15 else "dr3"

    @property
    def staging_dir(self) -> Path:
        return self.data_dir / "staging"

    @property
    def work_dir(self) -> Path:
        return self.data_dir / "work"

    @property
    def db_dir(self) -> Path:
        return self.data_dir / "db"
