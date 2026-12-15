"""Astronomy helpers: coordinate frames, photometry and colour conversions.

All positions in the database are galactic cartesian coordinates in parsecs,
centred on the Sun:  +x towards the Galactic centre, +y in the direction of
Galactic rotation, +z towards the north Galactic pole.
"""

from __future__ import annotations

import numpy as np

# ICRS (equatorial J2000) -> Galactic rotation matrix (Hipparcos convention).
ICRS_TO_GAL = np.array(
    [
        [-0.0548755604162154, -0.8734370902348850, -0.4838350155487132],
        [+0.4941094278755837, -0.4448296299600112, +0.7469822444972189],
        [-0.8676661490190047, -0.1980763734312015, +0.4559837761750669],
    ]
)

# Mean obliquity of the ecliptic at J2000, used for Solar System orbits.
OBLIQUITY_J2000_DEG = 23.43928

PC_PER_AU = 4.84813681109536e-6
PC_PER_LY = 0.306601394
KM_S_PER_C = 299792.458
H0 = 70.0  # km/s/Mpc, used only for redshift based distances


def radec_to_unit_icrs(ra_deg, dec_deg):
    ra = np.radians(np.asarray(ra_deg, dtype=np.float64))
    dec = np.radians(np.asarray(dec_deg, dtype=np.float64))
    cd = np.cos(dec)
    return np.stack([cd * np.cos(ra), cd * np.sin(ra), np.sin(dec)], axis=-1)


def icrs_to_gal(vec):
    """Rotate (..., 3) ICRS vectors into the Galactic frame."""
    return np.asarray(vec, dtype=np.float64) @ ICRS_TO_GAL.T


def radec_dist_to_gal_xyz(ra_deg, dec_deg, dist_pc):
    u = radec_to_unit_icrs(ra_deg, dec_deg)
    return icrs_to_gal(u * np.asarray(dist_pc, dtype=np.float64)[..., None])


def sky_basis_icrs(ra_deg, dec_deg):
    """Local sky basis at a position: (line_of_sight, east, north), each (..., 3)."""
    ra = np.radians(np.asarray(ra_deg, dtype=np.float64))
    dec = np.radians(np.asarray(dec_deg, dtype=np.float64))
    los = radec_to_unit_icrs(ra_deg, dec_deg)
    east = np.stack([-np.sin(ra), np.cos(ra), np.zeros_like(ra)], axis=-1)
    north = np.stack(
        [-np.sin(dec) * np.cos(ra), -np.sin(dec) * np.sin(ra), np.cos(dec)], axis=-1
    )
    return los, east, north


def ecliptic_basis_gal():
    """(pole, x_axis) of the J2000 ecliptic frame expressed in galactic coordinates."""
    eps = np.radians(OBLIQUITY_J2000_DEG)
    # Ecliptic x axis = vernal equinox = ICRS x; ecliptic pole in ICRS:
    pole_icrs = np.array([0.0, -np.sin(eps), np.cos(eps)])
    x_icrs = np.array([1.0, 0.0, 0.0])
    return icrs_to_gal(pole_icrs), icrs_to_gal(x_icrs)


def distance_modulus(dist_pc):
    d = np.maximum(np.asarray(dist_pc, dtype=np.float64), 1e-9)
    return 5.0 * np.log10(d / 10.0)


def bv_to_teff(bv):
    """Ballesteros (2012) B-V colour index to effective temperature in kelvin."""
    bv = np.clip(np.asarray(bv, dtype=np.float64), -0.4, 2.0)
    return 4600.0 * (1.0 / (0.92 * bv + 1.7) + 1.0 / (0.92 * bv + 0.62))


def bprp_to_teff(bprp):
    """Approximate Gaia BP-RP colour to effective temperature (dwarfs, ~5% accuracy)."""
    c = np.clip(np.asarray(bprp, dtype=np.float64), -0.5, 4.5)
    # Polynomial fit in theta = 5040/T against BP-RP (Mucciarelli & Bellazzini 2020 style).
    theta = 0.4929 + 0.5092 * c - 0.0353 * c * c
    return 5040.0 / np.maximum(theta, 0.15)


_SPECTRAL_TEFF = {
    "O": 35000.0,
    "B": 15000.0,
    "A": 8500.0,
    "F": 6500.0,
    "G": 5600.0,
    "K": 4400.0,
    "M": 3200.0,
    "L": 2000.0,
    "T": 1200.0,
    "Y": 500.0,
    "W": 50000.0,
    "C": 3000.0,
    "S": 3100.0,
    "D": 12000.0,
}


def spectral_type_to_teff(spect):
    if not isinstance(spect, str) or not spect:
        return np.nan
    s = spect.strip().upper()
    if s.startswith("SD"):
        s = s[2:]
    if not s:
        return np.nan
    return _SPECTRAL_TEFF.get(s[0], np.nan)


def galaxy_normal_icrs(ra_deg, dec_deg, pa_deg, axis_ratio, seed):
    """Estimate a disc normal from sky position angle and apparent axis ratio.

    The sign of the tilt is ambiguous from imaging alone, so it is chosen from a
    deterministic per object seed.  Returns (..., 3) unit vectors in ICRS.
    """
    los, east, north = sky_basis_icrs(ra_deg, dec_deg)
    pa = np.radians(np.nan_to_num(np.asarray(pa_deg, dtype=np.float64), nan=0.0))
    q = np.clip(np.nan_to_num(np.asarray(axis_ratio, dtype=np.float64), nan=1.0), 0.0, 1.0)
    q0 = 0.2  # intrinsic thickness of a disc
    cos_i = np.sqrt(np.clip((q * q - q0 * q0) / (1.0 - q0 * q0), 0.0, 1.0))
    sin_i = np.sqrt(1.0 - cos_i * cos_i)
    minor = -north * np.sin(pa)[..., None] + east * np.cos(pa)[..., None]
    sign = np.where(np.asarray(seed) % 2 == 0, 1.0, -1.0)[..., None]
    n = los * cos_i[..., None] + sign * minor * sin_i[..., None]
    return n / np.linalg.norm(n, axis=-1, keepdims=True)


def disc_normal_from_inclination(ra_deg, dec_deg, incl_deg, pa_deg, near_pa_deg=None, seed=0):
    """Disc normal (ICRS) from a measured inclination and major axis position angle.

    near_pa_deg is the position angle of the near half of the minor axis; without it
    the tilt direction falls back to the seed, as in galaxy_normal_icrs.
    """
    los, east, north = sky_basis_icrs(ra_deg, dec_deg)
    pa = np.radians(pa_deg)
    i = np.radians(incl_deg)
    minor = -north * np.sin(pa) + east * np.cos(pa)  # position angle pa + 90
    if near_pa_deg is None:
        sign = 1.0 if seed % 2 == 0 else -1.0
    else:
        # The half of the disc along +minor is tilted towards us when sign is +1.
        sign = 1.0 if np.cos(np.radians(near_pa_deg) - (pa + np.pi / 2)) > 0 else -1.0
    n = los * np.cos(i) + sign * minor * np.sin(i)
    return n / np.linalg.norm(n)


# Morphology / kind codes shared with the web renderer (see docs/tile-format.md).
KIND_ELLIPTICAL = 0
KIND_LENTICULAR = 1
KIND_SPIRAL = 2
KIND_BARRED_SPIRAL = 3
KIND_IRREGULAR = 4
KIND_GALAXY_UNKNOWN = 5
KIND_MILKY_WAY = 6  # rendered volumetrically by the client, not as a sprite
KIND_OPEN_CLUSTER = 10
KIND_GLOBULAR_CLUSTER = 11
KIND_PLANETARY_NEBULA = 12
KIND_EMISSION_NEBULA = 13
KIND_REFLECTION_NEBULA = 14
KIND_SUPERNOVA_REMNANT = 15
KIND_CLUSTER_NEBULA = 16
KIND_DARK_NEBULA = 17


def hubble_to_kind(hubble):
    if not isinstance(hubble, str) or not hubble.strip():
        return KIND_GALAXY_UNKNOWN
    h = hubble.strip()
    if h.startswith("E") and not h.startswith("E-S0"):
        return KIND_ELLIPTICAL
    if h.startswith(("S0", "SA0", "SB0", "SAB0", "E-S0")):
        return KIND_LENTICULAR
    if h in ("Sm", "SAm", "SBm", "SABm"):
        # Magellanic spirals (the Clouds among them): lopsided, clumpy, at most one arm.
        return KIND_IRREGULAR
    if h.startswith(("SB", "SAB")):
        return KIND_BARRED_SPIRAL
    if h.startswith("S"):
        return KIND_SPIRAL
    if h.startswith("I"):
        return KIND_IRREGULAR
    return KIND_GALAXY_UNKNOWN


def stable_hash(values) -> np.ndarray:
    """Deterministic 32 bit hash of strings (FNV-1a), for reproducible pseudo randomness."""
    out = np.empty(len(values), dtype=np.uint32)
    for i, v in enumerate(values):
        h = 2166136261
        for b in str(v).encode():
            h = ((h ^ b) * 16777619) & 0xFFFFFFFF
        out[i] = h
    return out
