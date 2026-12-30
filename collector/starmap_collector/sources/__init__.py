"""Catalogue sources.  Each module exposes ``fetch(cfg, staging, sess)``."""

from __future__ import annotations

from importlib import import_module

SOURCE_MODULES = {
    "solar": "solar",
    "hyg": "hyg",
    "openngc": "openngc",
    "exoplanets": "exoplanets",
    "gaia": "gaia",
    "gaia_hip": "gaia_hip",
    "gaia_mc": "gaia_mc",
    "gaia_clouds": "gaia_clouds",
    "gaia_dr4": "gaia_dr4",
    "glade": "glade",
}

# Lower number = preferred when the same object appears in several catalogues.
STAR_PRIORITY = {"solar": 0, "gaia": 1, "hyg": 2, "exoplanets": 3}
EXTENDED_PRIORITY = {"openngc": 0, "glade": 1}


def get(name: str):
    if name not in SOURCE_MODULES:
        raise KeyError(f"unknown source {name!r}; known: {', '.join(SOURCE_MODULES)}")
    return import_module(f"{__name__}.{SOURCE_MODULES[name]}")
