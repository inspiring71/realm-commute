"""Download amenity locations from OpenStreetMap (Overpass API) for walkability and shopping.

Usage:  python3 tools/fetch_osm.py <raw_dir> [category ...]   (default: all categories and retail)
Writes <raw_dir>/osm_<category>.json (lists of [lat, lon]) and <raw_dir>/osm_retail.json.
Data (c) OpenStreetMap contributors, ODbL.
"""
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

RAW = Path(sys.argv[1])
ONLY = set(sys.argv[2:])
BBOX = "42.8,-81.0,45.0,-77.5"  # southern Ontario: Niagara/Kitchener to Grey Highlands, Barrie, Peterborough
URL = "https://overpass-api.de/api/interpreter"
UA = "realm-commute-extension-build/1.4 (one-off amenity extract)"

CATEGORIES = {
    "grocery": ['nwr["shop"~"^(supermarket|greengrocer|butcher|bakery)$"]'],
    "convenience": ['nwr["shop"="convenience"]'],
    "restaurant": ['nwr["amenity"~"^(restaurant|fast_food)$"]'],
    "cafe": ['nwr["amenity"="cafe"]'],
    "shop": ['nwr["shop"~"^(clothes|department_store|hardware|doityourself|variety_store|chemist|books|shoes|electronics|furniture|gift|sports)$"]',
             'nwr["amenity"="pharmacy"]'],
    "bank": ['nwr["amenity"="bank"]'],
    "park": ['nwr["leisure"~"^(park|playground)$"]'],
    "school": ['nwr["amenity"="school"]'],
    "culture": ['nwr["amenity"~"^(library|cinema|theatre|community_centre|bar|pub)$"]',
                'nwr["leisure"~"^(fitness_centre|sports_centre)$"]'],
}


def overpass(query):
    data = urllib.parse.urlencode({"data": query}).encode()
    for attempt in range(5):
        try:
            req = urllib.request.Request(URL, data=data, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=900) as r:
                return json.load(r)["elements"]
        except Exception as e:  # noqa: BLE001
            print("  retry", attempt, e, flush=True)
            time.sleep(30 * (attempt + 1))
    raise SystemExit("overpass failed")


def point(el):
    if "lat" in el:
        return el["lat"], el["lon"]
    c = el.get("center")
    if c:
        return c["lat"], c["lon"]
    b = el.get("bounds")  # "out bb" gives a bounding box instead of a centre
    return ((b["minlat"] + b["maxlat"]) / 2, (b["minlon"] + b["maxlon"]) / 2) if b else None


for name, selectors in CATEGORIES.items():
    if ONLY and name not in ONLY:
        continue
    body = "".join(f"{s}({BBOX});" for s in selectors)
    els = overpass(f"[out:json][timeout:900];({body});out skel center qt;")
    pts = sorted({(round(p[0], 5), round(p[1], 5)) for p in map(point, els) if p})
    (RAW / f"osm_{name}.json").write_text(json.dumps(pts))
    print(f"{name}: {len(pts)}", flush=True)
    time.sleep(10)

# Malls and plazas, with approximate size from their bounding box (hectares).
if ONLY and "retail" not in ONLY:
    raise SystemExit(0)
els = overpass(f'[out:json][timeout:900];(nwr["shop"="mall"]({BBOX});way["landuse"="retail"]({BBOX});'
               f'relation["landuse"="retail"]({BBOX}););out bb qt;')
retail = []
for el in els:
    p = point(el)
    if not p:
        continue
    b = el.get("bounds")
    ha = 0.0
    if b:
        h = (b["maxlat"] - b["minlat"]) * 111_320
        w = (b["maxlon"] - b["minlon"]) * 111_320 * math.cos(math.radians(p[0]))
        ha = h * w / 10_000 * 0.6  # bounding box overstates the footprint
    tags = el.get("tags", {})
    retail.append([round(p[0], 5), round(p[1], 5), round(ha, 1), tags.get("name", ""), 1 if tags.get("shop") == "mall" else 0])
(RAW / "osm_retail.json").write_text(json.dumps(retail))
print(f"retail areas: {len(retail)}", flush=True)
