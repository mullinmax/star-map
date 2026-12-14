"""Curated distances for well known deep sky objects that catalogues lack.

Values are approximate literature distances, good to roughly 10-20%.
Messier numbers map to light years; named galaxies map to megaparsecs.
"""

MESSIER_LY = {
    1: 6500, 2: 37500, 3: 33900, 4: 7200, 5: 24500, 6: 1600, 7: 980, 8: 4100, 9: 25800,
    10: 14300, 11: 6200, 12: 15700, 13: 22200, 14: 30300, 15: 33600, 16: 7000, 17: 5500,
    18: 4900, 19: 28700, 20: 4100, 21: 4250, 22: 10600, 23: 2150, 24: 10000, 25: 2000,
    26: 5000, 27: 1360, 28: 17900, 29: 4000, 30: 27100, 34: 1500, 35: 2800, 36: 4100,
    37: 4500, 38: 4200, 39: 825, 41: 2300, 42: 1344, 43: 1600, 44: 577, 45: 444,
    46: 5400, 47: 1600, 48: 1500, 50: 3200, 52: 5000, 53: 58000, 54: 87400, 55: 17600,
    56: 32900, 57: 2300, 62: 22200, 67: 2700, 68: 33600, 69: 29700, 70: 29300,
    71: 13000, 72: 53000, 75: 67500, 76: 2500, 78: 1350, 79: 41000, 80: 32600,
    92: 26700, 93: 3600, 97: 2030, 103: 8500, 107: 20900,
}

# Local Volume galaxies where redshift is useless (peculiar velocity dominates).
GALAXY_MPC = {
    "NGC0224": 0.765,  # M31 Andromeda
    "NGC0221": 0.763,  # M32
    "NGC0205": 0.824,  # M110
    "NGC0598": 0.84,  # M33 Triangulum
    "NGC0147": 0.676,
    "NGC0185": 0.617,
    "NGC6822": 0.50,  # Barnard's Galaxy
    "IC1613": 0.73,
    "IC0010": 0.66,
    "ESO056-115": 0.0496,  # Large Magellanic Cloud
    "NGC0292": 0.062,  # Small Magellanic Cloud
    "NGC3031": 3.63,  # M81
    "NGC3034": 3.53,  # M82
    "NGC5457": 6.4,  # M101
    "NGC5194": 8.58,  # M51
    "NGC5195": 8.58,
    "NGC4594": 9.55,  # M104 Sombrero
    "NGC5128": 3.8,  # Centaurus A
    "NGC5236": 4.66,  # M83
    "NGC0253": 3.5,  # Sculptor
    "NGC0300": 2.0,
    "NGC0055": 2.1,
    "NGC4826": 5.3,  # M64
    "NGC2403": 3.2,
    "NGC4236": 4.4,
    "NGC0247": 3.4,
    "NGC7793": 3.9,
    "NGC4945": 3.7,
    "IC0342": 3.3,
    "NGC6946": 7.7,
    "NGC3627": 10.6,  # M66
    "NGC3623": 10.6,  # M65
    "NGC4258": 7.6,  # M106
    "NGC5055": 8.9,  # M63
    "NGC4736": 4.7,  # M94
    "NGC0628": 9.8,  # M74
    "NGC3368": 10.4,  # M96
    "NGC3351": 10.0,  # M95
    "NGC3379": 10.4,  # M105
    "NGC4449": 4.2,
    "NGC1569": 3.4,
    "NGC3109": 1.3,
    "NGC4214": 2.9,
    # Virgo cluster Messier galaxies whose redshift is too small (or negative) to use.
    "NGC4406": 16.8,  # M86
    "NGC4552": 15.3,  # M89
    "NGC4569": 16.8,  # M90
    "NGC4548": 16.0,  # M91
    "NGC4192": 16.5,  # M98
    "NGC4621": 14.9,  # M59
}
