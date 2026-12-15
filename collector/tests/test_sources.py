"""Offline checks of the network sources' parsing, using fake service responses."""

import numpy as np
import pandas as pd

from starmap_collector.config import Config
from starmap_collector.schema import Staging
from starmap_collector.sources import exoplanets, gaia, glade


def test_gaia_chunking_and_normalise():
    ranges = list(gaia.chunk_ranges(12))
    assert ranges[0][1] == 0 and ranges[-1][2] == gaia.HEALPIX12_PIXELS * gaia.SOURCE_ID_PER_PIXEL
    raw = pd.DataFrame(
        {"source_id": [1, 2, 3], "ra": [10.0, 20.0, 30.0], "dec": [0.0, 10.0, -10.0],
         "phot_g_mean_mag": [8.0, 9.0, 10.0], "bp_rp": [0.8, np.nan, 1.5],
         "parallax": [10.0, 0.1, 5.0], "parallax_over_error": [50.0, 1.0, 20.0],
         "r_med_geo": [np.nan, np.nan, 210.0], "r_med_photogeo": [99.0, np.nan, np.nan],
         "teff_gspphot": [np.nan, 6000.0, 4500.0], "radius_gspphot": [1.0, np.nan, 0.7]}
    )
    out = gaia.normalise_chunk(raw)
    assert list(out["source_id"]) == ["1", "2", "3"]  # star 2 has no distance: kept for the sky view
    assert np.allclose(out["dist_pc"], [99.0, np.nan, 210.0], equal_nan=True)
    assert np.isnan(out["absmag"].iloc[1]) and np.isfinite(out["vmag"]).all()
    assert list(out["plx_snr"]) == [50.0, 1.0, 20.0] and list(out["cloud"]) == [0, 0, 0]
    assert out["name"].iloc[0] == "Gaia DR3 1"


def test_exoplanets(tmp_path, monkeypatch):
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path))
    fake = pd.DataFrame(
        {"pl_name": ["X b", "X c"], "hostname": ["X", "X"], "ra": [5.0, 5.0], "dec": [5.0, 5.0],
         "sy_dist": [20.0, 20.0], "sy_vmag": [8.0, 8.0], "sy_gaiamag": [7.9, 7.9], "st_teff": [5000.0, 5000.0],
         "st_rad": [0.8, 0.8], "st_mass": [0.9, 0.9], "pl_orbsmax": [0.05, np.nan],
         "pl_orbeccen": [0.0, 0.1], "pl_orbincl": [88.0, np.nan], "pl_orblper": [np.nan, 90.0],
         "pl_orbper": [4.0, 30.0], "pl_rade": [11.0, 2.0], "pl_bmasse": [300.0, 5.0], "pl_eqt": [1200.0, 500.0]}
    )
    monkeypatch.setattr(exoplanets.Tap, "sync", lambda self, q: fake)
    cfg = Config()
    st = Staging(cfg.staging_dir, "exoplanets")
    assert exoplanets.fetch(cfg, st, None) == {"stars": 1, "planets": 2}
    planets = st.read("planets")
    assert planets["a_au"].notna().all()  # second planet's a filled from Kepler's law
    assert st.read("stars")["system_id"].iloc[0] == "exo:X"


def test_glade_normalise():
    df = pd.DataFrame(
        {"pgc": [2557.0, np.nan], "gwgc": ["NGC0224", None], "hyperleda": ["NGC0224", None], "type": ["G", "G"],
         "ra": [10.68, 150.0], "dec": [41.27, 2.0], "B": [4.36, 15.0], "B_abs": [np.nan, np.nan],
         "K": [0.8, 12.0], "d_L": [0.78, 100.0]}
    )
    out = glade.normalise_chunk(df, 0)
    assert len(out) == 2 and out["name"].iloc[0] == "NGC0224"
    assert np.allclose(np.linalg.norm(out[["nx", "ny", "nz"]].to_numpy(), axis=1), 1, atol=1e-5)


def test_tap_login_url():
    from starmap_collector.net import Tap

    class Sess:
        def post(self, url, **kw):
            self.url = url

            class R:
                status_code = 200

            return R()

    s = Sess()
    assert Tap("https://gea.esac.esa.int/tap-server/tap", s).login("u", "p")
    assert s.url == "https://gea.esac.esa.int/tap-server/login"


def test_tap_job_running_too_long_is_dropped(monkeypatch):
    """A job stuck executing past our own limit raises TapTimeout (so it gets split) and is deleted."""
    import pytest
    from starmap_collector import net

    clock = {"t": 0.0}
    monkeypatch.setattr(net.time, "time", lambda: clock["t"])
    monkeypatch.setattr(net.time, "sleep", lambda s: clock.__setitem__("t", clock["t"] + s))

    class R:
        def __init__(self, status=200, text="", headers=None):
            self.status_code, self.text, self.headers, self.url = status, text, headers or {}, ""

    class Sess:
        deleted = []

        def post(self, url, **kw):
            return R(303, headers={"Location": "https://tap.example/tap/async/job1"})

        def get(self, url, **kw):
            return R(text="EXECUTING")

        def delete(self, url, **kw):
            self.deleted.append(url)

    s = Sess()
    tap = net.Tap("https://tap.example/tap", s)
    with pytest.raises(net.TapTimeout):
        tap.run_async("SELECT 1")
    assert s.deleted == ["https://tap.example/tap/async/job1"]


def test_maintenance_page_is_reported_briefly(monkeypatch):
    """A maintenance page instead of a TAP answer raises ArchiveUnavailable with a one line summary."""
    import pytest
    from starmap_collector import net

    page = (
        '<!DOCTYPE HTML><HTML><HEAD><TITLE>Gaia ESA Archive — Temporarily unavailable</TITLE>'
        "<STYLE>body{margin:0}</STYLE><LINK HREF='data:image/svg+xml;base64," + "A" * 100000 + "'></HEAD>"
        "<BODY><H1>We'll be back soon</H1><P>Scheduled maintenance.</P></BODY></HTML>"
    )

    class R:
        status_code, headers, url, text = 200, {"Content-Type": "text/html"}, "https://tap.example/tap/async", page

    class Sess:
        def post(self, url, **kw):
            return R()

    tap = net.Tap("https://tap.example/tap", Sess())
    monkeypatch.setattr(net, "retry", lambda fn, **kw: fn())
    with pytest.raises(net.ArchiveUnavailable) as exc:
        tap.run_async("SELECT 1")
    msg = str(exc.value)
    assert "Temporarily unavailable" in msg and len(msg) < 260
    assert "base64" not in msg


def test_disc_orientation_near_side():
    import numpy as np
    from starmap_collector import astro

    # M31-like: tilt 77.7 deg, major axis PA 37.7, near side to the north west.
    ra, dec = 10.68, 41.27
    n = astro.disc_normal_from_inclination(ra, dec, 77.7, 37.7, 307.7)
    los, east, north = astro.sky_basis_icrs(ra, dec)
    assert abs(np.degrees(np.arccos(abs(n @ los))) - 77.7) < 1e-6
    # A point on the disc towards the near side (projected PA 307.7) is closer to us.
    near = np.radians(307.7)
    sky = north * np.cos(near) + east * np.sin(near)
    in_disc = sky - n * (sky @ n)
    assert in_disc @ los < 0
    far = astro.disc_normal_from_inclination(ra, dec, 77.7, 37.7, 127.7)
    in_disc = sky - far * (sky @ far)
    assert in_disc @ los > 0


def test_magellanic_types_are_irregular():
    from starmap_collector import astro

    assert astro.hubble_to_kind("SBm") == astro.KIND_IRREGULAR
    assert astro.hubble_to_kind("Sdm") == astro.KIND_SPIRAL
    assert astro.hubble_to_kind("SBc") == astro.KIND_BARRED_SPIRAL
