"""Hand written star groups for the viewer's Star groups panel.

Each member lists catalogue names to look up (first match wins), so the
viewer can find the real object in the current build. Objects that are not in
any catalogue we load (pulsars, black holes, some brown dwarfs) carry their own
position: ``radec=(ra_deg, dec_deg, dist_pc)`` or ``gal=(l_deg, b_deg, dist_pc)``.

``lines`` connects members by index, or "sun" for lines from the Sun.
Run build_groups.py after editing to regenerate src/groups.json.
"""

M = dict  # a member


def m(name, *ids, note="", kind="star", **kw):
    return M(name=name, ids=list(ids) or [name], note=note, kind=kind, **kw)


STAR_TREK = [
    m("40 Eridani A", "Omi-2 Eri", "HIP 19849", note="Vulcan, Spock's home world"),
    m("Wolf 359", note="The Battle of Wolf 359 against the Borg"),
    m("Rigel", note="The Rigel system, home of several inhabited worlds"),
    m("Deneb", note="Deneb IV, site of Farpoint Station"),
    m("Altair", note="Altair VI, where Kirk was to attend an inauguration"),
    m("Vega", note="The Vega colony mentioned in The Cage"),
    m("Alpha Centauri", "Rigil Kentaurus", note="Where Zefram Cochrane lived after first contact"),
    m("Tau Ceti", "Tau Cet", note="Tau Ceti Prime"),
    m("Aldebaran", note="Home of Aldebaran whiskey"),
    m("Arcturus", note="Home of the Arcturians"),
    m("Sun", note="Earth and Starfleet Headquarters", kind="sun"),
]

GROUPS = [
    # ------------------------------------------------------------ space probes
    dict(
        id="voyager-pulsars", category="Space probes", title="Voyager pulsar map",
        desc="The map on the Voyager Golden Record (and the Pioneer plaques) locates the Sun using 14 pulsars, "
             "each line giving the pulsar's direction and its pulse period in binary. The long line points to "
             "the centre of the galaxy. Pulsar distances are modern estimates and several are uncertain.",
        members=[
            m("Sun", note="The centre of the map", kind="sun"),
            m("Galactic centre", "Sgr A*", gal=(359.944, -0.046, 8178), kind="blackhole",
              note="The long reference line on the map"),
            m("PSR J1731-4744", gal=(342.57, -7.67, 4980), kind="pulsar", note="Period 0.830 s"),
            m("PSR J1456-6843", gal=(313.87, -8.54, 458), kind="pulsar", note="Period 0.263 s"),
            m("PSR J1243-6423", gal=(302.05, -1.53, 7400), kind="pulsar", note="Period 0.388 s"),
            m("Vela Pulsar", "PSR J0835-4510", gal=(263.55, -2.79, 287), kind="pulsar",
              note="Period 0.089 s, in the Vela supernova remnant"),
            m("PSR J0953+0755", gal=(228.91, 43.70, 262), kind="pulsar", note="Period 0.253 s"),
            m("PSR J0826+2637", gal=(196.96, 31.74, 320), kind="pulsar", note="Period 0.531 s"),
            m("Crab Pulsar", "PSR J0534+2200", gal=(184.56, -5.78, 2000), kind="pulsar",
              note="Period 0.033 s, inside the Crab Nebula (M1)"),
            m("PSR J0528+2200", gal=(183.86, -6.90, 1220), kind="pulsar", note="Period 3.746 s"),
            m("PSR J0332+5434", gal=(145.00, -1.22, 1000), kind="pulsar", note="Period 0.715 s"),
            m("PSR J2219+4754", gal=(98.38, -7.60, 2450), kind="pulsar", note="Period 0.538 s"),
            m("PSR J2018+2839", gal=(68.10, -3.98, 950), kind="pulsar", note="Period 0.558 s"),
            m("PSR J1935+1616", gal=(52.44, -2.09, 3700), kind="pulsar", note="Period 0.359 s"),
            m("PSR J1932+1059", gal=(47.38, -3.88, 361), kind="pulsar", note="Period 0.227 s"),
            m("PSR J1645-0317", gal=(14.11, 26.06, 2900), kind="pulsar", note="Period 0.388 s"),
        ],
        lines=[["sun", i] for i in range(1, 16)],
    ),
    dict(
        id="probe-destinations", category="Space probes", title="Where the probes are going",
        desc="The stars that NASA's four interstellar probes will pass closest to, many thousands of years from now.",
        members=[
            m("Sun", note="Launch point, 1972 to 1977", kind="sun"),
            m("Gliese 445", "Gl 445", note="Voyager 1 passes within 1.6 light years in about 40,000 years"),
            m("Ross 248", note="Voyager 2 passes within 1.7 light years in about 40,000 years"),
            m("Sirius", note="Voyager 2 passes within 4.3 light years in about 296,000 years"),
            m("Aldebaran", note="Pioneer 10 heads this way, about 2 million years"),
            m("Lambda Aquilae", "Lam Aql", note="Pioneer 11 passes near it in about 4 million years"),
        ],
        lines=[["sun", i] for i in range(1, 6)],
    ),
    # ------------------------------------------------------------ stories
    dict(
        id="project-hail-mary", category="Stories", title="Project Hail Mary",
        desc="Andy Weir's novel. Astrophage spreads from star to star, dimming each one, except Tau Ceti. "
             "The lines follow one reading of how it spread, after David A. Wheeler's map of the book.",
        members=[
            m("Sun", note="Earth, dimming from Astrophage", kind="sun"),
            m("Tau Ceti", "Tau Cet", note="The Hail Mary's destination, immune to Astrophage"),
            m("40 Eridani", "Omi-2 Eri", "HIP 19849", note="Erid, Rocky's home world"),
            m("Epsilon Eridani", "Eps Eri", note="Infected"),
            m("Sirius", note="Infected"),
            m("WISE 0855-0714", radec=(133.7867, -7.2447, 2.28), kind="browndwarf",
              note="Infected brown dwarf that passed Astrophage on"),
            m("Wolf 359", note="Infected"),
            m("Lalande 21185", note="Infected"),
            m("Ross 128", note="Infected"),
        ],
        lines=[[1, 3], [3, 4], [4, 5], [5, 6], [5, 7], [5, 8], [5, 0]],
    ),
    dict(
        id="bobiverse", category="Stories", title="Bobiverse",
        desc="Dennis E. Taylor's We Are Legion (We Are Bob) series. Bob and his clones spread through the "
             "nearby stars, meeting the Deltans, the Pav and the Others.",
        members=[
            m("Sun", note="Riker and Homer return to Earth", kind="sun"),
            m("Epsilon Eridani", "Eps Eri", note="Bob's first stop; Bill's base and Ragnarok"),
            m("Delta Eridani", "Del Eri", note="The Deltans, Bob's adopted people"),
            m("40 Eridani", "Omi-2 Eri", "HIP 19849", note="Milo finds Vulcan and Romulus"),
            m("82 Eridani", "HIP 15510", note="Battles with the Brazilian probes; Japanese and Canadian colonies"),
            m("Alpha Centauri", "Rigil Kentaurus", note="A Brazilian autofactory; Garfield's skunkworks"),
            m("Epsilon Indi", "Eps Ind", note="Linus finds the Australian probe Henry Roberts"),
            m("Beta Hydri", "Bet Hyi", note="Mario finds traces of the Others"),
            m("Zeta Tucanae", "Zet Tuc", note="A system stripped by the Others"),
            m("Kappa Ceti", "Kap-1 Cet", "HIP 15457", note="Luke's system"),
            m("Gamma Leporis", "Gam Lep", note="Bender's destination"),
            m("Gliese 54", "Gl 54", "HIP 5896", note="Mario's station; first contact with the Others"),
            m("Gliese 877", "Gl 877", note="The Others' home system"),
            m("Eta Cassiopeiae", "Eta Cas", note="Mulder finds Poseidon"),
            m("Delta Pavonis", "Del Pav", note="The Pav, and the first battle with the Others"),
            m("Gamma Pavonis", "Gam Pav", note="Claude's New Home and the Battle of Newholme"),
            m("HIP 14101", note="Howard finds Odin, a gas giant with life"),
            m("HIP 84051", note="Jacques helps the Pav resettle"),
            m("Eta Leporis", "Eta Lep", note="Heaven's River, the Quinlan megastructure"),
            m("Sagittarius A*", "Sgr A*", gal=(359.944, -0.046, 8178), kind="blackhole",
              note="Icarus and Daedalus head for the galaxy's central black hole"),
        ],
        lines=[],
    ),
    dict(
        id="dune", category="Stories", title="Dune",
        desc="Frank Herbert's Dune names real stars for several of its worlds.",
        members=[
            m("Canopus", note="Arrakis (Dune) is its third planet"),
            m("Delta Pavonis", "Del Pav", note="Caladan, home of House Atreides, is its third planet"),
            m("36 Ophiuchi B", "Gl 663B", note="Giedi Prime, home of House Harkonnen"),
            m("Alkalurops", note="Mu Bootis, star of Ix in the Dune Encyclopedia"),
            m("Alpha Centauri B", "Toliman", "Alp-2 Cen", note="Ecaz is its fourth planet"),
        ],
        lines=[],
    ),
    dict(
        id="star-trek", category="Stories", title="Star Trek",
        desc="Real stars that Star Trek uses for its worlds and battles.",
        members=STAR_TREK, lines=[],
    ),
    dict(
        id="known-space", category="Stories", title="Known Space",
        desc="Larry Niven's Known Space stories (Ringworld, the Man-Kzin Wars) settle humanity around the nearby stars.",
        members=[
            m("Sun", note="Earth, Mars and the Belt", kind="sun"),
            m("Alpha Centauri", "Rigil Kentaurus", note="Wunderland"),
            m("Tau Ceti", "Tau Cet", note="Plateau and Mount Lookitthat"),
            m("Procyon", note="We Made It"),
            m("Sirius", note="Jinx"),
            m("Epsilon Indi", "Eps Ind", note="Home"),
            m("Luyten's Star", "Gl 273", note="Down, home of the Grogs"),
            m("Beta Hydri", "Bet Hyi", note="Silvereyes"),
            m("Lambda Serpentis", "Lam Ser", note="Margrave"),
            m("p Eridani", note="Canyon, once the Kzin world Warhead"),
            m("61 Ursae Majoris", "HIP 56997", note="Kzin, the Kzinti home world"),
        ],
        lines=[],
    ),
    dict(
        id="more-sci-fi", category="Stories", title="More science fiction",
        desc="Real places from other famous stories.",
        members=[
            m("Alpha Centauri A", "Rigil Kentaurus", note="Avatar: Pandora orbits a gas giant here; Lost in Space's destination"),
            m("Proxima Centauri", note="The Three Body Problem: Trisolaris circles the Alpha Centauri triple"),
            m("Zeta Reticuli", "Zet-2 Ret", note="Alien and Aliens: LV-426"),
            m("Vega", note="Contact: the source of the Message"),
            m("Epsilon Eridani", "Eps Eri", note="Babylon 5 station; Reach in Halo"),
            m("Tau Ceti", "Tau Cet", note="Aurora in Asimov's robot novels and Kim Stanley Robinson's Aurora"),
            m("Betelgeuse", note="The Hitchhiker's Guide: Ford Prefect is from a small planet nearby"),
            m("LHS 2520", radec=(182.5233, -15.0714, 8.31), kind="star",
              note="Superman: Krypton's red sun, chosen with Neil deGrasse Tyson"),
            m("Arcturus", note="Mass Effect: Arcturus Station"),
            m("Andromeda Galaxy", "M31", kind="galaxy", note="Mass Effect: Andromeda's destination"),
        ],
        lines=[],
    ),
    # ------------------------------------------------------------ science
    dict(
        id="black-holes", category="Science", title="Black holes",
        desc="Known black holes, from the nearest dormant ones found by Gaia to the giants at the centres of galaxies.",
        members=[
            m("Sagittarius A*", "Sgr A*", gal=(359.944, -0.046, 8178), kind="blackhole",
              note="The Milky Way's central black hole, 4 million suns"),
            m("Gaia BH1", radec=(262.1713, -0.5808, 480), kind="blackhole", note="The nearest known black hole, about 10 suns"),
            m("Gaia BH2", radec=(207.5695, -59.2390, 1160), kind="blackhole", note="About 9 suns, with a red giant companion"),
            m("Gaia BH3", radec=(294.8276, 14.9302, 590), kind="blackhole", note="33 suns, the heaviest stellar black hole known in the galaxy"),
            m("Cygnus X-1", radec=(299.5903, 35.2016, 2220), kind="blackhole", note="The first black hole ever identified, 21 suns"),
            m("V404 Cygni", radec=(306.0159, 33.8672, 2390), kind="blackhole", note="An X-ray binary with outbursts"),
            m("A0620-00", radec=(95.6854, -0.3456, 1060), kind="blackhole", note="One of the nearest X-ray binaries"),
            m("M87*", "M87", kind="blackhole", note="The first black hole ever photographed, 6.5 billion suns"),
        ],
        lines=[],
    ),
    dict(
        id="messier", category="Science", title="Messier catalogue",
        desc="Charles Messier's 18th century list of 110 fuzzy objects that are not comets: nebulae, star clusters and galaxies.",
        members=[
            m("M40", radec=(185.552, 58.083, 156), kind="dso", note="Winnecke 4, a double star"),
            m("M73", radec=(314.750, -12.633, 760), kind="dso", note="A small chance grouping of four stars"),
            m("M102", "M102", "NGC 5866", kind="dso", note="Usually identified as the Spindle Galaxy, NGC 5866"),
        ] + [m(f"M{i}", f"M{i}", kind="dso") for i in range(1, 111) if i not in (40, 73, 102)],
        lines=[],
    ),
]

# Asterisms: famous patterns that are not whole constellations.
ASTERISMS = [
    ("orions-belt", "Orion's Belt", "Three stars that look evenly spaced in a line, but sit at very different distances.",
     ["Alnitak", "Alnilam", "Mintaka"], [[0, 1], [1, 2]]),
    ("big-dipper", "Big Dipper", "Seven stars of Ursa Major. Five of them travel together as a moving group.",
     ["Dubhe", "Merak", "Phecda", "Megrez", "Alioth", "Mizar", "Alkaid"],
     [[0, 1], [1, 2], [2, 3], [3, 0], [3, 4], [4, 5], [5, 6]]),
    ("summer-triangle", "Summer Triangle", "Vega, Deneb and Altair. Deneb looks as bright as the others but is about 100 times farther away.",
     ["Vega", "Deneb", "Altair"], [[0, 1], [1, 2], [2, 0]]),
    ("winter-hexagon", "Winter Hexagon", "Six bright winter stars around Orion.",
     ["Sirius", "Procyon", "Pollux", "Capella", "Aldebaran", "Rigel"],
     [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0]]),
    ("spring-triangle", "Spring Triangle", "Arcturus, Spica and Regulus.",
     ["Arcturus", "Spica", "Regulus"], [[0, 1], [1, 2], [2, 0]]),
    ("great-square", "Great Square of Pegasus", "Four stars of autumn; Alpheratz actually belongs to Andromeda.",
     ["Markab", "Scheat", "Alpheratz", "Algenib"], [[0, 1], [1, 2], [2, 3], [3, 0]]),
    ("pleiades", "Pleiades (Seven Sisters)", "A young open star cluster, one of the nearest.",
     ["Alcyone", "Atlas", "Electra", "Maia", "Merope", "Taygeta", "Pleione", "Celaeno", "Asterope"], []),
]
for aid, title, desc, names, lines in ASTERISMS:
    GROUPS.append(dict(id=aid, category="Asterisms", title=title, desc=desc,
                       members=[m(n) for n in names], lines=lines))
