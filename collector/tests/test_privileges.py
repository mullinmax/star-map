import os

from starmap_collector.__main__ import drop_privileges


def test_noop_when_not_root(tmp_path):
    if os.getuid() == 0:
        return  # the CI and dev case; root behaviour is exercised in the container
    drop_privileges(tmp_path / "data")
    assert not (tmp_path / "data").exists()
