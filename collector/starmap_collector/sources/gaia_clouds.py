"""ESA's published list of Magellanic Cloud members in Gaia DR4.

``gaiadr4.lmc_smc_members`` (Gaia Collaboration 2026, "Gaia Data Release 4: From the
Magellanic Clouds to M31 and M33", arXiv:2612.04025) gives every candidate star the
probability of belonging to the LMC and to the SMC, from a neural network that weighs
position, motion, parallax, brightness and colour together.  The paper's clean samples
take a probability above 0.01: 14.0 million LMC and 2.4 million SMC stars down to
G 20.5, with about 2% Milky Way stars among them.

It replaces the proper motion cut in ``gaia_mc``, which has three faults on DR4:

* it asks for a parallax below 5 times its error.  DR4 is precise enough to measure a
  parallax for the Clouds' brightest stars, so those failed the cut and were placed at
  1 / parallax, a stream of stars between us and the Clouds;
* faint Milky Way stars in front of a Cloud often share its motion within the errors.
  They filled the whole search cone, a disc with a sharp round edge;
* SMC stars on the LMC side could pass as LMC stars and landed at the LMC's distance.

Only the list is downloaded (about 16 million rows of three numbers); the stars
themselves are already staged.
"""

from __future__ import annotations

import logging
import shutil

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from ..net import Tap
from . import gaia

log = logging.getLogger(__name__)

STATIC = True
FILE = "members.parquet"
MIN_PROBABILITY = 0.01
# Far fewer than this and the archive did not send the published list.
MIN_MEMBERS = 5_000_000

# The Clouds lie wholly inside the four southern HEALPix base pixels, 8 to 11, and
# source_ids start with the pixel.
FIRST_ID = 8 * 2**59
LAST_ID = 12 * 2**59
CHUNKS = 64
MAX_DEC = -50.0  # north of every member

QUERY = """
SELECT source_id, probability_lmc, probability_smc
FROM gaiadr4.lmc_smc_members
WHERE source_id >= {lo} AND source_id < {hi}
  AND (probability_lmc > %g OR probability_smc > %g)
""" % (MIN_PROBABILITY, MIN_PROBABILITY)


def signature(cfg) -> str:
    return f"dr4-members-p{MIN_PROBABILITY:g}-v1"


def label(raw: pd.DataFrame) -> pd.DataFrame:
    """source_id and Cloud (1 LMC, 2 SMC); a star listed for both goes to the likelier one."""
    lmc = pd.to_numeric(raw["probability_lmc"], errors="coerce").fillna(0.0).to_numpy(np.float64)
    smc = pd.to_numeric(raw["probability_smc"], errors="coerce").fillna(0.0).to_numpy(np.float64)
    out = pd.DataFrame({
        "source_id": raw["source_id"].astype("int64").to_numpy(),
        "cloud": np.where(smc > lmc, 2, 1).astype(np.int8),
    })
    return out[np.maximum(lmc, smc) > MIN_PROBABILITY].reset_index(drop=True)


def _write(df: pd.DataFrame, path) -> None:
    tmp = path.with_suffix(".tmp")
    df.to_parquet(tmp, index=False)
    tmp.replace(path)


def fetch(cfg, staging, sess) -> dict:
    tap = Tap(cfg.gaia_tap_url, sess, pause=cfg.gaia_pause)
    if cfg.gaia_user and cfg.gaia_password:
        tap.login(cfg.gaia_user, cfg.gaia_password)
    # Finished chunks survive a restart.  They sit in their own folder, where a build does
    # not look, so an unfinished list never triggers a rebuild.
    parts = staging.dir / f"chunks-{signature(cfg)}"
    parts.mkdir(parents=True, exist_ok=True)
    edges = [FIRST_ID + (LAST_ID - FIRST_ID) * i // CHUNKS for i in range(CHUNKS + 1)]
    paths = [parts / f"{i:03d}.parquet" for i in range(CHUNKS)]
    for i, path in enumerate(paths):
        if path.exists():
            continue
        df = label(gaia.fetch_range(tap, edges[i], edges[i + 1], 0, 0, query=QUERY))
        _write(df, path)
        log.info("gaia_clouds: part %d of %d, %d members", i + 1, CHUNKS, len(df))
    df = pd.concat([pd.read_parquet(p) for p in paths], ignore_index=True)
    df = df.drop_duplicates("source_id").sort_values("source_id").reset_index(drop=True)
    if len(df) < MIN_MEMBERS:
        shutil.rmtree(parts, ignore_errors=True)
        raise RuntimeError(f"only {len(df)} Magellanic Cloud members arrived; keeping the previous selection")
    _write(df, staging.dir / FILE)
    shutil.rmtree(parts, ignore_errors=True)
    return {"LMC": int((df["cloud"] == 1).sum()), "SMC": int((df["cloud"] == 2).sum())}


def load(staging) -> pd.DataFrame | None:
    """The member list sorted by source_id, or None while it has not been downloaded."""
    path = staging.dir / FILE
    return pd.read_parquet(path) if path.exists() else None


def near_clouds(path) -> bool:
    """Whether a staged file reaches the Clouds' part of the sky, from its Parquet footer."""
    meta = pq.read_metadata(path)
    col = meta.schema.names.index("dec")
    for g in range(meta.num_row_groups):
        stats = meta.row_group(g).column(col).statistics
        if stats is None or not stats.has_min_max or stats.min < MAX_DEC:
            return True
    return False


def apply(part: pd.DataFrame, members: pd.DataFrame) -> pd.DataFrame:
    """Replace the Cloud labels given while staging by the published ones."""
    ids = members["source_id"].to_numpy()
    sid = part["source_id"].astype("int64").to_numpy()
    cloud = np.zeros(len(part), np.int8)
    if len(ids):
        at = np.minimum(np.searchsorted(ids, sid), len(ids) - 1)
        hit = ids[at] == sid
        cloud[hit] = members["cloud"].to_numpy()[at[hit]]
    return part.assign(cloud=cloud)
