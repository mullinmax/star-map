# Tile format (SMT2)

A tile is one octree node: a cube of space holding up to `capacity` objects
(default 8192), sorted brightest first. Tiles are immutable within a build and
are what browsers download, cache and share with each other.

Encoder: `collector/starmap_collector/tiles.py`. Decoder: `web/client/src/tiles.js`.
Keep both in sync with this file. All values are little endian.

## Keys

`r` is the root. Each further character is the child octant `0`-`7`:
bit 0 set means +x half, bit 1 means +y, bit 2 means +z. Layer extents are
fixed (stars: half size 2^17 pc, extended: 2^34 pc) so keys are stable between builds.

The `sky` layer (half size 16 pc) is the index for views from Earth. It uses the
star tile format with every star placed on a sphere of 10 pc around the Sun in its
direction, and its apparent magnitude from the Sun in place of the absolute one (the
two are equal at 10 pc, so the viewer's brightness maths needs no special case).
Tiles are therefore sorted by brightness as seen from Earth. The object record of a
star with a measured distance holds its real position and absolute magnitude.

Coordinates are galactic cartesian parsecs centred on the Sun:
+x towards the Galactic centre, +y along Galactic rotation, +z to the north Galactic pole.

## Header (240 bytes)

| Offset | Type | Field |
|---|---|---|
| 0 | 4 bytes | magic `SMT2` |
| 4 | u8 | layer kind (0 = stars, 1 = extended) |
| 5 | u8 | level (key length minus 1) |
| 6 | u8 | child mask (bit d set = child d exists) |
| 7 | u8 | reserved |
| 8 | u32 | object count n |
| 12 | u32 | reserved |
| 16 | 3 x f64 | cube centre |
| 40 | f64 | cube half size |
| 48 | 8 x f32 | per child: brightest absolute magnitude in its subtree |
| 80 | 8 x u32 | per child: number of objects in its subtree |
| 112 | 8 x 16 bytes | per child: first 16 bytes of SHA-256 of the child's raw tile |

The child hashes make the tree a Merkle tree. The root hash is published in
`/api/meta`, so a browser can verify any tile it receives from a peer.
The per child brightness lets the browser skip children whose brightest
object would be invisible from the camera without downloading them.

## Body (structure of arrays, n objects)

Positions are absolute float64 galactic coordinates. (Version 1 used float32
offsets from the cube centre, which in the coarse tiles of the extended layer,
billions of parsecs across, put objects up to ~1 kpc off and snapped them to a
visible lattice.) The client splits each coordinate into a high and a low
float32 and renders relative to the camera, so precision holds at every scale.

Stars (32 bytes per object):

| Array | Type |
|---|---|
| position | 3n x f64 |
| absolute magnitude (V) | n x f32 |
| effective temperature, K | n x u16 |
| flags (1 = has planets, 2 = proper name) | n x u16 |

Extended objects (40 bytes per object):

| Array | Type |
|---|---|
| position | 3n x f64 |
| absolute magnitude | n x f32 |
| radius, pc | n x f32 |
| disc normal x, y, z and axis ratio, each /127 | 4n x i8 |
| colour temperature, K | n x u16 |
| kind code, padding | 2n x u8 |

The normal is the disc's spin axis for disc galaxies (measured for some famous
galaxies, see `collector/starmap_collector/sources/dso_orientation.py`, otherwise
estimated from the axis ratio).  For every other kind the viewer only uses it to
find the major axis on the sky (normal x line of sight) and builds the object as an
ellipsoid matching its catalogued shape from Earth.

Kind codes: 0 elliptical, 1 lenticular, 2 spiral, 3 barred spiral,
4 irregular, 5 galaxy (unknown type), 6 Milky Way (drawn volumetrically),
10 open cluster, 11 globular cluster, 12 planetary nebula, 13 emission nebula,
14 reflection nebula, 15 supernova remnant, 16 cluster with nebula, 17 dark nebula.

Full object details (names, catalogue ids, exact double precision position,
planets) are not in tiles; fetch them from
`/api/{build}/object/{layer}/{key}/{index}`.
