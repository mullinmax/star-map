"""Measured disc orientations for well known galaxies.

Catalogues give only the apparent axis ratio, which fixes how far a disc is tilted
but not which way: the near side is ambiguous from an image alone.  For these
galaxies the tilt and position angle come from published kinematic or isophote
fits, good to a few degrees, and where the near side is known it is given as the
position angle (degrees east of north) of the half of the minor axis closest to us.

name: (inclination deg, major axis position angle deg, near side position angle or None)
"""

DISC_ORIENTATION = {
    "NGC0224": (77.7, 37.7, 307.7),  # M31: dust lanes show the north west side is near
    "ESO056-115": (34.7, 122.5, 32.5),  # LMC (van der Marel & Cioni 2001): north east is near
    "NGC0598": (55.0, 22.0, None),  # M33
    "NGC3031": (59.0, 157.0, None),  # M81
    "NGC5194": (22.0, 172.0, None),  # M51
    "NGC5457": (18.0, 39.0, None),  # M101
    "NGC4594": (84.0, 90.0, 180.0),  # Sombrero: seen from just north of the plane, lane south of the core
    "NGC3034": (81.0, 65.0, None),  # M82
    "NGC0253": (76.0, 52.0, None),  # Sculptor
    "NGC4565": (87.5, 135.0, None),  # Needle
    "NGC0891": (89.0, 22.0, None),
    "NGC4826": (60.0, 115.0, None),  # M64
    "NGC5055": (55.0, 102.0, None),  # M63
    "NGC5236": (24.0, 45.0, None),  # M83
    "NGC6946": (33.0, 62.0, None),
    "NGC4258": (72.0, 150.0, None),  # M106
    "NGC2403": (61.0, 124.0, None),
    "NGC7331": (75.0, 168.0, None),
    "NGC4631": (85.0, 86.0, None),  # Whale
    "NGC3628": (87.0, 104.0, None),
}
