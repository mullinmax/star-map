"""The Sun and its planets (JPL approximate Keplerian elements, J2000)."""

from __future__ import annotations

import hashlib
from pathlib import Path

import pandas as pd

from .. import astro

# name, a (AU), e, I, L, long.peri, long.node (deg), radius (Earth), mass (Earth), colour
_PLANETS = [
    ("Mercury", 0.38709927, 0.20563593, 7.00497902, 252.25032350, 77.45779628, 48.33076593, 0.383, 0.0553, "#9c9a96"),
    ("Venus", 0.72333566, 0.00677672, 3.39467605, 181.97909950, 131.60246718, 76.67984255, 0.949, 0.815, "#e8d7a8"),
    ("Earth", 1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0.0, 1.0, 1.0, "#4f7cc4"),
    ("Mars", 1.52371034, 0.09339410, 1.84969142, -4.55343205, -23.94362959, 49.55953891, 0.532, 0.107, "#c1562e"),
    ("Jupiter", 5.20288700, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909, 11.21, 317.8, "#d6c49b"),
    ("Saturn", 9.53667594, 0.05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448, 9.45, 95.2, "#e3cf8e"),
    ("Uranus", 19.18916464, 0.04725744, 0.77263783, 313.23810451, 170.95427630, 74.01692503, 4.01, 14.5, "#a5e1ea"),
    ("Neptune", 30.06992276, 0.00859048, 1.77004347, -55.12002969, 44.96476227, 131.78422574, 3.88, 17.1, "#4b70dd"),
    ("Pluto", 39.48211675, 0.24882730, 17.14001206, 238.92903833, 224.06891629, 110.30393684, 0.187, 0.0022, "#c8b49c"),
]


def signature(cfg) -> str:
    """Restage when the curated data in this code changes (a new collector image)."""
    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:16]


def fetch(cfg, staging, sess) -> dict:
    sun = pd.DataFrame(
        [
            {
                "ra": 0.0,
                "dec": 0.0,
                "dist_pc": 0.0,
                "absmag": 4.83,
                "teff": 5772.0,
                "radius_rsun": 1.0,
                "source": "solar",
                "source_id": "Sun",
                "name": "Sun",
                "aliases": "Sun|Sol",
                "system_id": "solar:Sun",
            }
        ]
    )
    pole, xaxis = astro.ecliptic_basis_gal()
    rows = []
    for name, a, e, inc, mean_long, long_peri, node, rad, mass, colour in _PLANETS:
        rows.append(
            {
                "system_id": "solar:Sun",
                "name": name,
                "source": "solar",
                "a_au": a,
                "ecc": e,
                "incl_deg": inc,
                "node_deg": node,
                "peri_deg": long_peri - node,
                "mean_anom_deg": (mean_long - long_peri) % 360.0,
                "period_days": 365.25636 * a**1.5,
                "radius_earth": rad,
                "mass_earth": mass,
                "eq_temp": 278.6 / a**0.5,
                "ref_pole_x": pole[0],
                "ref_pole_y": pole[1],
                "ref_pole_z": pole[2],
                "ref_x_x": xaxis[0],
                "ref_x_y": xaxis[1],
                "ref_x_z": xaxis[2],
                "color": colour,
            }
        )
    staging.write("stars", sun)
    staging.write("planets", pd.DataFrame(rows))
    return {"stars": 1, "planets": len(rows)}
