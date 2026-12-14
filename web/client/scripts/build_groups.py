"""Regenerate web/client/src/groups.json from groups_source.py and constellation lines.

    python web/client/scripts/build_groups.py --build /path/to/data/db/build-XXXX

The build is used to find fallback positions for every member, so the viewer can
draw a group straight away; at run time it looks the names up again in the live
build. Constellation stick figures come from d3-celestial (BSD 3 clause, Olaf
Frohn) and are matched to Hipparcos stars with the HYG catalogue.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "web" / "server"))
sys.path.insert(0, str(ROOT / "collector"))

from groups_source import GROUPS  # noqa: E402
from starmap_collector.astro import radec_dist_to_gal_xyz  # noqa: E402

D3 = "https://raw.githubusercontent.com/ofrohn/d3-celestial/master/data/"
HYG = "https://raw.githubusercontent.com/astronexus/HYG-Database/main/hyg/CURRENT/hygdata_v41.csv"
ZODIAC = {"Ari", "Tau", "Gem", "Cnc", "Leo", "Vir", "Lib", "Sco", "Sgr", "Cap", "Aqr", "Psc"}
GREEK = dict(Alp="α", Bet="β", Gam="γ", Del="δ", Eps="ε", Zet="ζ", Eta="η", The="θ", Iot="ι", Kap="κ", Lam="λ",
             Mu="μ", Nu="ν", Xi="ξ", Omi="ο", Pi="π", Rho="ρ", Sig="σ", Tau="τ", Ups="υ", Phi="φ", Chi="χ",
             Psi="ψ", Ome="ω")


def fetch(url: str, cache: Path) -> Path:
    if not cache.exists():
        print("downloading", url, file=sys.stderr)
        cache.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(url, cache)
    return cache


def gal_lb_to_xyz(l_deg, b_deg, d):
    lr, br = math.radians(l_deg), math.radians(b_deg)
    return [d * math.cos(br) * math.cos(lr), d * math.cos(br) * math.sin(lr), d * math.sin(br)]


def rnd(p):
    return [float(f"{v:.6g}") for v in p]


class Resolver:
    def __init__(self, build_dir: Path):
        from app import Build

        self.build = Build(build_dir)
        self.missing = []

    def member(self, mem: dict, group: str) -> dict | None:
        hits = self.build.lookup(mem["ids"])
        hit = next((hits[i] for i in mem["ids"] if i in hits), None)
        if hit:
            p = [hit["x"], hit["y"], hit["z"]]
        elif "radec" in mem:
            p = list(radec_dist_to_gal_xyz(*mem["radec"]))
        elif "gal" in mem:
            p = gal_lb_to_xyz(*mem["gal"])
        else:
            self.missing.append(f"{group}: {mem['name']} {mem['ids']}")
            return None
        out = {"n": mem["name"], "ids": mem["ids"], "p": rnd(p), "k": mem.get("kind", "star")}
        if mem.get("note"):
            out["note"] = mem["note"]
        if not hit:
            out["fixed"] = True  # not in the catalogue: keep this position
        return out


def build_groups(res: Resolver) -> list[dict]:
    out = []
    for g in GROUPS:
        members, remap = [], {}
        for i, mem in enumerate(g["members"]):
            r = res.member(mem, g["id"])
            if r:
                remap[i] = len(members)
                members.append(r)
        lines = []
        for a, b in g.get("lines", []):
            if a == "sun":
                a = next((i for i, m in enumerate(g["members"]) if m.get("kind") == "sun"), None)
            if a in remap and b in remap:
                lines.append([remap[a], remap[b]])
        out.append({k: g[k] for k in ("id", "category", "title", "desc")} | {"members": members, "lines": lines})
    return out


def constellations(res: Resolver, cache: Path) -> list[dict]:
    lines = json.loads(fetch(D3 + "constellations.lines.json", cache / "constellations.lines.json").read_text())
    names = json.loads(fetch(D3 + "constellations.json", cache / "constellations.json").read_text())
    full = {f["id"]: f["properties"]["name"] for f in names["features"]}
    stars = []
    with open(fetch(HYG, cache / "hygdata_v41.csv"), newline="") as fh:
        for r in csv.DictReader(fh):
            if r["mag"] and float(r["mag"]) < 7 and (r["hip"] or r["hd"] or r["proper"]):
                stars.append((float(r["ra"]) * 15, float(r["dec"]), float(r["mag"]), r))

    def nearest(ra, dec):
        best, bd = None, 0.3
        cd = math.cos(math.radians(dec))
        for sra, sdec, mag, r in stars:
            dd = abs(sdec - dec)
            if dd > bd:
                continue
            dr = ((sra - ra + 540) % 360 - 180) * cd
            d = math.hypot(dr, dd)
            if d < bd:
                best, bd = r, d
        return best

    out = []
    for f in lines["features"]:
        cid = f["id"]
        members, index, segs, decs = [], {}, [], []
        for path in f["geometry"]["coordinates"]:
            prev = None
            for ra, dec in path:
                decs.append(dec)
                r = nearest(ra % 360, dec)
                if r is None:
                    res.missing.append(f"{cid}: no HYG star near {ra:.3f} {dec:.3f}")
                    prev = None
                    continue
                hip = f"HIP {r['hip']}" if r["hip"] else f"HD {r['hd']}" if r["hd"] else r["proper"]
                if hip not in index:
                    if r["proper"]:
                        label = r["proper"]
                    elif r["bayer"]:
                        b = r["bayer"].split("-")
                        label = GREEK.get(b[0], b[0]) + (b[1] if len(b) > 1 else "") + " " + r["con"]
                    elif r["flam"]:
                        label = f"{r['flam']} {r['con']}"
                    else:
                        label = hip
                    mem = {"name": label, "ids": [hip] + ([r["proper"]] if r["proper"] else []),
                           "radec": (float(r["ra"]) * 15, float(r["dec"]), float(r["dist"]))}
                    got = res.member(mem, cid)
                    if got is None:
                        prev = None
                        continue
                    got.pop("fixed", None)
                    got["mag"] = round(float(r["mag"]), 2)
                    index[hip] = len(members)
                    members.append(got)
                cur = index[hip]
                if prev is not None and prev != cur:
                    segs.append([prev, cur])
                prev = cur
        mean_dec = sum(decs) / len(decs)
        cat = "Zodiac" if cid in ZODIAC else ("Northern constellations" if mean_dec >= 0 else "Southern constellations")
        out.append({"id": f"con-{cid}", "category": cat, "title": full.get(cid, cid), "desc": "",
                    "constellation": cid, "members": members, "lines": segs})
    out.sort(key=lambda g: g["title"])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", required=True, type=Path, help="a collector build directory (db/build-...)")
    ap.add_argument("--cache", type=Path, default=Path("/tmp/starmap-groups"))
    ap.add_argument("--out", type=Path, default=HERE.parent / "src" / "groups.json")
    a = ap.parse_args()
    res = Resolver(a.build)
    groups = constellations(res, a.cache) + build_groups(res)
    a.out.write_text(json.dumps({"groups": groups}, ensure_ascii=False, separators=(",", ":")))
    print(f"{len(groups)} groups, {sum(len(g['members']) for g in groups)} members -> {a.out}")
    for m in res.missing:
        print("MISSING", m)


if __name__ == "__main__":
    main()
