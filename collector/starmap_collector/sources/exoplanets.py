"""NASA Exoplanet Archive, Planetary Systems Composite Parameters table.

Hosts are emitted as stars (deduplicated against Gaia/HYG later) and planets
are linked to them through ``system_id``.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from .. import astro
from ..net import Tap

QUERY = """
SELECT pl_name, hostname, ra, dec, sy_dist, sy_vmag, sy_gaiamag, st_teff, st_rad, st_mass,
       pl_orbsmax, pl_orbeccen, pl_orbincl, pl_orblper, pl_orbper, pl_rade, pl_bmasse, pl_eqt
FROM pscomppars
"""


# The archive gains planets every week, but picking them up once a year is enough: a refresh
# also rebuilds the whole database.  See STARMAP_REFRESH_DAYS.
STATIC = False


def fetch(cfg, staging, sess) -> dict:
    df = Tap(cfg.exoplanet_tap_url, sess).sync(QUERY)
    df = df[np.isfinite(df["sy_dist"]) & (df["sy_dist"] > 0)].copy()

    hosts = df.groupby("hostname", as_index=False).first()
    vmag = hosts["sy_vmag"].fillna(hosts["sy_gaiamag"])
    hosts_out = pd.DataFrame(
        {
            "ra": hosts["ra"],
            "dec": hosts["dec"],
            "dist_pc": hosts["sy_dist"],
            "absmag": vmag - astro.distance_modulus(hosts["sy_dist"].to_numpy()),
            "teff": hosts["st_teff"],
            "radius_rsun": hosts["st_rad"],
            "source": "exoplanets",
            "source_id": hosts["hostname"],
            "name": hosts["hostname"],
            "aliases": hosts["hostname"],
            "system_id": "exo:" + hosts["hostname"].astype(str),
        }
    )
    # Without a magnitude we cannot place the host on the luminosity scale; assume a Sun-like star.
    hosts_out["absmag"] = hosts_out["absmag"].fillna(4.8)

    # Orbital reference plane = plane of the sky at the host; pole points back at Earth.
    los, east, north = astro.sky_basis_icrs(df["ra"].to_numpy(), df["dec"].to_numpy())
    pole = astro.icrs_to_gal(-los)
    xaxis = astro.icrs_to_gal(north)

    a = df["pl_orbsmax"].copy()
    # Fill semi-major axis from Kepler's third law where only the period is known.
    mstar = df["st_mass"].fillna(1.0)
    p_yr = df["pl_orbper"] / 365.25
    a = a.fillna((mstar * p_yr**2) ** (1.0 / 3.0))
    period = df["pl_orbper"].fillna(365.25 * np.sqrt(a**3 / mstar))
    seed = astro.stable_hash(df["pl_name"].tolist())

    planets = pd.DataFrame(
        {
            "system_id": "exo:" + df["hostname"].astype(str),
            "name": df["pl_name"],
            "source": "exoplanets",
            "a_au": a,
            "ecc": df["pl_orbeccen"].fillna(0.0),
            "incl_deg": df["pl_orbincl"].fillna(90.0),
            "node_deg": (seed % 360).astype(float),  # unknown from transits/RV: random but stable
            "peri_deg": df["pl_orblper"].fillna(0.0),
            "mean_anom_deg": ((seed // 360) % 360).astype(float),
            "period_days": period,
            "radius_earth": df["pl_rade"],
            "mass_earth": df["pl_bmasse"],
            "eq_temp": df["pl_eqt"],
            "ref_pole_x": pole[:, 0],
            "ref_pole_y": pole[:, 1],
            "ref_pole_z": pole[:, 2],
            "ref_x_x": xaxis[:, 0],
            "ref_x_y": xaxis[:, 1],
            "ref_x_z": xaxis[:, 2],
        }
    )
    planets = planets[np.isfinite(planets["a_au"])]
    staging.write("stars", hosts_out)
    staging.write("planets", planets)
    return {"stars": len(hosts_out), "planets": len(planets)}
