"""Gaia DR4 bulk files, served from a local HTTP server in ESA's layout."""

import hashlib
import json
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import pandas as pd
import pytest

from starmap_collector import __main__ as cli
from starmap_collector.config import Config
from starmap_collector.schema import Staging
from starmap_collector.sources import gaia, gaia_dr4

REGION = "0101"


def test_region_ranges():
    assert gaia_dr4.region_range("0") == (0, 2**59)
    assert gaia_dr4.region_range("b")[1] == 12 * 2**59
    # The four children of a region tile it exactly.
    lo, hi = gaia_dr4.region_range("a21")
    kids = [gaia_dr4.region_range("a21" + d) for d in "0123"]
    assert kids[0][0] == lo and kids[-1][1] == hi
    assert all(a[1] == b[0] for a, b in zip(kids, kids[1:]))
    with pytest.raises(ValueError):
        gaia_dr4.region_range("c0")


def test_listing():
    text = (
        "41168b74b704f5ad05cd3a170dab787c  ./data/region=000/sector_001/GaiaSource_000_001_001.parquet\n"
        "5fa3c05cd9063617ff5ad78721cc8369  ./data/region=0101/sector_001/GaiaSource_0101_001_001.parquet\n"
        "037d350e2cf2ca92f94eaa613e7fb92f  ./data/region=0101/sector_001/GaiaSource_0101_001_002.parquet\n"
        "00000000000000000000000000000000  ./_license.txt\n"
    )
    got = gaia_dr4.parse_listing(text)
    assert list(got) == ["000", "0101"]
    assert got["0101"][1] == (
        "data/region=0101/sector_001/GaiaSource_0101_001_002.parquet", "037d350e2cf2ca92f94eaa613e7fb92f")


def _raw(n=200):
    lo, _ = gaia_dr4.region_range(REGION)
    rng = np.random.default_rng(4)
    return pd.DataFrame({
        "source_id": lo + np.arange(n) * 1000, "ra": 40 + rng.uniform(0, 2, n), "dec": 10 + rng.uniform(0, 2, n),
        "parallax": np.where(np.arange(n) % 2, 9.95, 0.02), "parallax_error": 0.05,
        "tentative_parallax_bias": -0.05, "pmra": 0.0, "pmdec": 0.0, "phot_g_mean_mag": rng.uniform(8, 11, n),
        "bp_rp": 0.8, "teff": 5700.0, "unreliable_astrometry": False, "unused": rng.uniform(0, 1, n),
    })


def test_normalise_corrects_bias_and_keeps_poor_parallaxes_off_3d():
    raw = _raw(4)
    raw.loc[3, "parallax"] = np.nan
    df = gaia_dr4.normalise(raw)
    assert df["dist_pc"][1] == pytest.approx(100.0)  # 9.95 + 0.05 mas
    assert df["plx_snr"][1] == pytest.approx(200.0)
    assert df["dist_pc"][[0, 2, 3]].isna().all()  # direction only
    assert np.isfinite(df["vmag"]).all()
    assert df["name"][0].startswith("Gaia DR4 ")


@pytest.fixture
def esa(tmp_path):
    root = tmp_path / "esa"
    rel = f"data/region={REGION}/sector_001/GaiaSource_{REGION}_001_001.parquet"
    (root / rel).parent.mkdir(parents=True)
    _raw().to_parquet(root / rel, index=False)
    md5 = hashlib.md5((root / rel).read_bytes()).hexdigest()
    (root / "_MD5SUM.txt").write_text(f"{md5}  ./{rel}\n")

    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(root)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield root, f"http://127.0.0.1:{srv.server_port}"
    srv.shutdown()


def _stage_dr3(cfg):
    """The same stars as DR3 saw them: half the precision, slightly different distances."""
    raw = _raw().rename(columns={"teff": "teff_gspphot"})
    raw["parallax_over_error"] = np.where(np.arange(len(raw)) % 2, 100.0, 0.2)
    raw["r_med_geo"] = raw["r_med_photogeo"] = 102.0
    raw["radius_gspphot"] = 1.0
    st = Staging(cfg.staging_dir, "gaia")
    st.write("stars", gaia.normalise_chunk(raw), part=gaia._band_part(3.0, 12.0, 0))
    (st.dir / "_bands.json").write_text(json.dumps({"bands": [{"lo": 3.0, "hi": 12.0, "chunks": 1, "done": True}]}))


def _files(root):
    return {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}


def test_trial_reports_and_changes_nothing(tmp_path, monkeypatch, esa, capsys):
    _, url = esa
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path / "data"))
    monkeypatch.setenv("STARMAP_GAIA_DR4_URL", url)
    monkeypatch.setattr(cli, "drop_privileges", lambda d: None)
    cfg = Config()
    _stage_dr3(cfg)
    before = _files(cfg.data_dir)
    assert cli.main(["trial-dr4"]) == 0
    out = capsys.readouterr().out
    assert "outside the region's id range: 0" in out
    assert "200 found again in DR4" in out
    assert "median 2.00 times better; distances move by 2.0%" in out
    assert "server can send parts of a file: no" in out
    after = _files(cfg.data_dir)
    report = cfg.work_dir / "trial-dr4" / "report.txt"
    assert after.pop(report)
    assert after == before


def test_corrupt_file_is_refused(tmp_path, monkeypatch, esa):
    root, url = esa
    listing = root / "_MD5SUM.txt"
    listing.write_text("0" * 32 + listing.read_text()[32:])
    monkeypatch.setenv("STARMAP_DATA", str(tmp_path / "data"))
    monkeypatch.setenv("STARMAP_GAIA_DR4_URL", url)
    monkeypatch.setattr(cli, "drop_privileges", lambda d: None)
    with pytest.raises(RuntimeError, match="checksum"):
        cli.main(["trial-dr4"])
