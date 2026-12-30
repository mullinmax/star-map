# star-map

A 3D map of the universe you can fly through in a browser. Two Docker images:

* **collector** downloads star, galaxy, nebula and planet catalogues, deduplicates them,
  and builds a sharded, level of detail octree database.
* **web** serves that database as small binary tiles plus a WebGL viewer that
  streams only what is visible from the camera, and lets visitors share tiles
  with each other peer to peer.

No imagery is stored. Every object is stored as numbers (position, absolute
magnitude, temperature, size, orientation, type) and the renderer recreates its
appearance: blackbody colour and brightness for stars, procedural discs for
galaxies, and a raymarched model for the Milky Way's diffuse light.

## Quick start

```sh
docker compose up -d
open http://localhost:8080
```

The first build takes a few minutes with the default settings (about 3 million
Gaia stars). The page shows a waiting message until it's done. Images are published
to `ghcr.io/mullinmax/star-map-collector` and `ghcr.io/mullinmax/star-map-web`
and contain no data.

## How it scales

The browser never downloads the whole catalogue. Each data layer (stars and
extended objects) is a sparse octree:

* Every node holds up to 8192 objects: **the most luminous ones in its cube**
  that no ancestor already took. The root holds the brightest supergiants (or
  galaxies) in the whole layer, and deeper nodes hold progressively fainter
  objects in smaller cubes. Shallow tiles are the "visible from far away" set
  and deep tiles are the detail.
* Each tile's header records, per child, the brightest object in that child's
  subtree. The viewer only fetches a child if that object would be brighter than
  the magnitude limit when seen from the camera, or if the cube is large on
  screen. Anything it skips would have been invisible anyway, so the result
  looks the same as rendering everything.
* Loading is best first under a point budget sized from the device's memory.
  The loaded depth (magnitude limit) starts near naked eye and grows as soon as
  the previous step has arrived and the frame rate holds, in big steps while the
  budget is mostly empty; it backs off if frames get slow or the budget is
  spent. Tiles in view are fetched before the rest of the sky, and a flight
  starts fetching what its destination needs when it takes off. Unused tiles
  are evicted least recently used first.
* Views from Earth use a second index, the `sky` layer: every star, placed
  where it appears from the Sun and sorted by how bright it looks from there.
  Its root tile is the 8192 brightest stars in the sky and every level below
  is the next brightest of its patch, so the sky downloads brightest first.
  These views draw one even depth: down to the faintest magnitude loaded
  everywhere in view (`cut` in `lod.js`). Without that, tiles whose cube clips
  only a corner of the sky show as bright triangles, because their full load of
  stars covers a sliver of sky and so reaches much fainter. Stars with a
  measured distance are in both indexes, which costs disk (the test set grew
  from 260 MB to 490 MB).
* In 3D the index is sorted by true brightness and tiles are fetched in order
  of how bright their brightest star looks from the camera. Everything loaded
  is drawn there too. A tile holds far more stars than the ones that made it
  worth fetching, so from far outside the cubes of loaded tiles can show as
  denser patches; the loader can hide them by drawing only to the depth loaded
  everywhere, as from Earth, but that is switched off for 3D. The Magellanic
  Clouds are the exception (`shells` in `lod.js`): all stars of a Cloud share one
  distance, so they form a thin sheet that the cubes would cut into a patchwork.
  They are drawn to one even depth, and fainter Cloud stars wait until that depth
  has loaded across them.
* Every loaded star within that depth is drawn, however faint; the ones too
  dim to see one by one add up to a glow. The star count on the status chip uses the same rule
  as the shader, so it counts every star drawn on screen.
* Tiles are kept in the browser (IndexedDB, keyed by content hash, up to half
  the site's storage quota or 8 GB), so reloads and unchanged tiles in new builds
  come from disk. While idle, the viewer prefetches tiles into that cache, best
  first by how bright they look from the Sun, growing a bubble around home.
* In the views from Earth, scrolling in narrows the field of view like a
  telescope. Only tiles inside the view are loaded and the depth grows with the
  zoom. Scrolling out widens it as far as modern games go: 120 degrees along the
  longer side of the screen, and at least 90 from top to bottom.
* Exposure is automatic: the brightness reference is set so a few thousand
  stars are at full brightness, and the fainter dots are dimmed as the screen
  fills, so deep views never wash out.

On the server, the octree is split into **SQLite shards**: the collector
streams objects into spatial buckets on disk and splits any bucket that grows
past `STARMAP_SHARD_MAX` objects. Dense regions (the solar neighbourhood) end up
in small cubes and sparse regions in large ones. Each bucket becomes one
SQLite file with its subtree's tiles and object details. The few top levels
above the shards live in `<layer>/_top.sqlite`. Memory use is bounded by the
shard size, which is what makes a full Gaia (1.8 billion stars) build feasible.

Builds are written to a new directory and swapped in atomically through
`db/CURRENT`. Tile URLs include the build id, so they're cached forever by
browsers and CDNs.

## Peer to peer

Browsers that are looking at the same region of space are paired by the web
server (WebSocket signalling at `/api/p2p`) and exchange tiles over WebRTC data
channels. A browser asks connected peers first and falls back to the server.
Tiles form a Merkle tree (each header carries its children's SHA-256 hashes,
and the root hash comes from `/api/meta`), so every tile received from a peer is
verified before use. A bad peer can only waste time.

P2P needs a secure context (HTTPS, or `localhost`) and a STUN server so browsers
behind NAT can connect. The default is Google's public STUN server. Set
`STARMAP_STUN` to use your own, or `STARMAP_P2P=0` to turn it off.

## Data sources

| Source | What | Default |
|---|---|---|
| `solar` | The Sun and planets (JPL Keplerian elements) | on |
| `hyg` | HYG v4.1: Hipparcos, Yale, Gliese (~120k stars, proper names) | on |
| `openngc` | OpenNGC: NGC/IC/addendum galaxies, nebulae, clusters | on |
| `exoplanets` | NASA Exoplanet Archive composite parameters | on |
| `gaia` | Gaia DR3 with Bailer-Jones distances, via ESA TAP, or Gaia DR4 from ESA's bulk files (see [Gaia DR4](#gaia-dr4)) | on, G < 12 |
| `glade` | GLADE+ galaxy catalogue (22M galaxies, 6 GB download) | off |

Gaia and HYG stars are paired using Gaia's official Hipparcos cross-match
(`gaiadr3.hipparcos2_best_neighbour`, fetched automatically with `gaia`). For
each of those stars the build keeps whichever parallax is more precise (Gaia's
published Bailer-Jones distance, or Hipparcos for some of the brightest stars)
and HYG's directly measured V magnitude. Other duplicates are matched by sky
position and brightness only, never by distance, since the direction to a star
is measured far more precisely than how far away it is.
Gaia is the backbone for stars; HYG names and exoplanet systems are merged into
the matching Gaia rows. OpenNGC is preferred over GLADE+ for galaxies.
Positions are compared at the Gaia epoch (HYG is propagated by proper motion).

### Only measured depth in 3D

A star is placed in 3D only when a distance has actually been measured for it:
its own parallax is at least `STARMAP_MIN_PARALLAX_SNR` (default 5) times its
error, or another catalogue (Hipparcos, Gliese, the exoplanet archive) gives
one. Below that, the Bailer-Jones distance mostly reflects their Milky Way
model rather than the star, so in the `sky` layer (the index for views from
Earth) it has only its direction and apparent brightness, and it is not in the
3D index at all. The viewer draws the `sky` layer only in Sky from here and the
From Earth view, never while flying.

Magellanic Cloud stars are the exception the Bailer-Jones model gets most
wrong (it assumes every star is in the Milky Way, which made a spike of stars
pointing at the Clouds). With DR4, members come from ESA's published list
(`gaiadr4.lmc_smc_members`, Gaia Collaboration 2026, arXiv:2612.04025): stars with a
membership probability above 0.01, the paper's clean samples, about 14 million in
the LMC and 2.4 million in the SMC. A listed star goes to its Cloud's distance even
if DR4 gives it a parallax of its own, which for the brightest members is real but
far less certain than the Cloud's distance. The list (`gaia_clouds`) is about 16
million short rows, fetched through the archive once; when it arrives the map is
rebuilt once from the staged stars. Until then, and with DR3, members are picked with the published selection of
Gaia Collaboration, Luri et al. (2021, A&A 649, A7): a cone around each Cloud,
parallax consistent with zero, and proper motion within the 99% region of the
Cloud's own motion, measured from a random subsample (`gaia_mc`, fetched
automatically). Members are placed at the Clouds' eclipsing binary distances:
LMC 49.59 kpc (Pietrzynski et al. 2019), SMC 62.44 kpc (Graczyk et al. 2020).

Gaia bands staged by earlier versions lack the parallax quality, so they are
fetched again one chunk at a time; each old chunk stays in use until its
replacement arrives.

## Configuration (collector)

| Variable | Default | Meaning |
|---|---|---|
| `PUID` / `PGID` | `555` | User and group that own the data. The container starts as root, chowns `/data` to them, then drops privileges. Set to your host user's ids when bind mounting a folder |
| `STARMAP_MIN_PARALLAX_SNR` | `5` | Parallax over error needed to place a star in 3D; below it the star is shown in views from Earth only |
| `STARMAP_SOURCES` | `solar,hyg,openngc,exoplanets,gaia` | Sources to use, or `all` |
| `STARMAP_GAIA_MAG_LIMIT` | `12` | Faintest Gaia G magnitude. 13 is ~8M stars, 21 is everything |
| `STARMAP_GAIA_RELEASE` | `auto` | `dr3`, `dr4`, or `auto`: DR4 when the magnitude limit is above 15. DR4 always downloads 586 GB, whatever the limit |
| `STARMAP_GAIA_CHUNKS` | auto | Sky chunks (async TAP jobs) per magnitude band |
| `STARMAP_GAIA_USER` / `STARMAP_GAIA_PASSWORD` | empty | Optional ESA Gaia archive account ([register here](https://www.cosmos.esa.int/web/gaia-users/register)). Anonymous jobs are stopped after 60 s, so queries get split very small; signed in jobs can run much longer |
| `STARMAP_GAIA_PARALLEL` | `1` | Gaia TAP jobs running at once |
| `STARMAP_GAIA_PAUSE` | `5` | Seconds to wait before starting each Gaia TAP job |
| `STARMAP_BUILD_EVERY_HOURS` | `6` | During a long Gaia download, publish an intermediate build at startup and after each finished magnitude band when the live build is older than this. 0 builds only at the end |
| `STARMAP_SCHEDULE_HOURS` | `0` (compose: `168`) | Rerun the pipeline every N hours; 0 runs once |
| `STARMAP_REFRESH_DAYS` | `365` | Refetch the exoplanet archive (the only source that changes) when its staged copy is older |
| `STARMAP_NODE_CAPACITY` | `8192` | Objects per tile |
| `STARMAP_SHARD_MAX` | `2000000` | Objects per SQLite shard |
| `STARMAP_KEEP_BUILDS` | `2` | Finished builds kept on disk |

Commands: `run` (fetch what is needed, then build if anything changed; default),
`fetch`, `build`, with `--force` to refetch every source and rebuild.

What gets downloaded when:

* Fixed releases (Gaia DR3 and DR4, HYG, OpenNGC, GLADE+) are downloaded once and never
  again on a schedule. They are only refetched when their settings change.
* The exoplanet archive grows weekly, but it is refreshed only once a year
  (`STARMAP_REFRESH_DAYS`), because new data means rebuilding the database.
* A scheduled run where nothing changed skips the rebuild.

Upgrading: when a new collector version changes the database format (as the
brightness index for views from Earth did), it rebuilds from the staged
catalogues as soon as it starts, before fetching anything, and downloads
nothing again. The web app keeps serving the old build until the new one is
complete, then switches to it within seconds without a restart. The old build
stays on disk until the build after that (`STARMAP_KEEP_BUILDS`), so during and
after the rebuild the disk holds the staging data, both builds and, while it
runs, the build's working copy under `work/`.

Gaia is fetched in whole-magnitude bands (G 3 to 12, 12 to 13, 13 to 14, ...),
each split into sky chunks that resume where they stopped. Raising
`STARMAP_GAIA_MAG_LIMIT` only downloads the new fainter bands, and lowering it
deletes the bands past the limit. The change is picked up on the next run, so
restart the collector after editing it. The full catalogue (G 21) is about 1.8
billion stars: thousands of TAP jobs, days of downloading and well over 100 GB
of staging data. To download Gaia again from scratch, delete `staging/gaia`.
Restarting the collector mid download is safe: every finished chunk is kept and
the next start carries on from the first missing chunk. If a source fails (the
archive is down, say), the next attempt comes within the hour instead of at the
next scheduled run. Answers cut off by the archive's row limit (a round number
of rows) or stopped at the archive's execution time limit are split into
smaller queries automatically.

### Gaia DR4

DR4 (December 2026) has distances about 1.4 times more accurate than DR3. With a
magnitude limit above 15 the collector moves to it by itself:

1. It stops adding to the DR3 download and starts on DR4, from ESA's bulk files
   instead of queries: 586 GB, one file at a time, each checked against ESA's
   checksum, reduced to the useful columns and deleted.
2. The app keeps serving the current map. Restarting the collector is safe; it
   carries on at the first missing sky region.
3. When all 1,788 regions are in, it builds the DR4 map and switches to it.

The DR3 files stay in `staging/gaia`. Set `STARMAP_GAIA_RELEASE` to `dr3` and restart
to go back. Once the new map looks right, delete `staging/gaia` and `staging/gaia_mc` to
free the space. Leave `staging/gaia_hip`: it is tiny, and removing it starts a rebuild.
Changing a Gaia limit downloads DR4 again, while
the map keeps using the previous download. Each star also gets its
radius, mass, age and light output where DR4 has them (the collector logs how many
stars got each value at every start, and `CHECK FAILED` if something is missing), from a second table of about a
billion stars; only the needed columns of those files are requested. Motion, dust,
quasar odds and other columns the map does not use yet are stored too, in
`kept-<region>.parquet`, so later features need no new download. Allow roughly 250 GB
of staging data at G 21.

## Controls

The app opens on the sky as seen from Earth, facing away from the Sun, or standing at
your location if the browser already shares it with the site. `3D`, next to it in the
dock, flies out into space, and pressing the sky button brings you back. The status
chip shows how much of the whole sky is on screen (ground does not count). The bar along
its lower edge fills as the visible stars are drawn and fades once no more are coming.

Drag to look, `W A S D` to move, `R F` up and down, `Q E` roll, `Shift` to boost.
Scroll moves the camera towards or away from what is in the middle of the view
(or the selection), by an amount matched to its distance, and movement speed follows
the zoom level, so the same keys work from a planetary system to galaxy clusters.
Right drag orbits the selection. Click to select, double click or search to fly
there. `Home` (or `H`) returns to the Sun. `Sky from here` uses your location to
show the night sky from where you stand, with the ground below the horizon.
Nothing moves on its own; pick a date under Date to see the planets and sky at
another time. Close to a star with known planets, its system appears with orbits.
The URL keeps your view, so you can share it: a link to a place in space opens there
instead of on Earth.

## Star groups

`Star groups` opens a dropdown of famous collections: the 88 constellations
(split into zodiac, northern and southern), asterisms such as Orion's Belt and
the Summer Triangle, the 14 pulsars of the Voyager Golden Record map, where the
Voyager and Pioneer probes are heading, black holes, the Messier catalogue, and
the real stars of stories (Project Hail Mary, the Bobiverse, Dune, Star Trek,
Known Space and more). The chosen group is ringed and labelled, with stick
figure lines where it has them. Two buttons move the camera:

* **From Earth** looks out from the centre of the Earth (no ground), framing the
  group as it appears in our sky. Scroll zooms like a telescope.
* **In 3D** looks at the group from the side, with the Sun marked, so you can
  see how far apart its members really are. Right drag orbits the group.

Members are looked up by catalogue name in the live build (`POST
/api/<build>/lookup`), so they match the drawn stars and can be selected.
Objects that are in no catalogue we load, such as pulsars and black holes, carry
their own positions. The groups live in `web/client/scripts/groups_source.py`;
after editing, regenerate `web/client/src/groups.json` against a local build:

```sh
python web/client/scripts/build_groups.py --build ./data/db/build-...
```

Constellation stick figures come from
[d3-celestial](https://github.com/ofrohn/d3-celestial) (BSD 3 clause, Olaf Frohn).

## Development

```sh
# collector
pip install -r collector/requirements.txt pytest httpx
STARMAP_DATA=./data STARMAP_SOURCES=solar,hyg,openngc python -m starmap_collector --help

# web server (reads ./data/db)
pip install -r web/server/requirements.txt
cd web/server && STARMAP_DB=../../data/db uvicorn app:app --port 8080

# client with hot reload (proxies /api to :8080)
cd web/client && npm install && npm run dev

pytest -q
```

The tile format is documented in [docs/tile-format.md](docs/tile-format.md).
