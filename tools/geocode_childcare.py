"""Add coordinates to Ontario's licensed child care centre list (which has addresses only).

Usage:  uv run --with openpyxl python tools/geocode_childcare.py <raw_dir>
Reads <raw_dir>/childcare.xlsx, schools.xlsx and region_margin.geojson (from region.py),
writes <raw_dir>/childcare_points.json and childcare_todo.json (the centres in the area, for progress.py).

Only centres in the scored area (GTA + 50 km, plus a 10 km margin) are looked up. Their location
isn't known before the lookup, so each is placed by its postal code's first three characters,
using the middle of the schools that share them; unknown codes are looked up anyway.

1. Centres at a school's exact street address take the school's coordinates (from the school file).
2. The rest are geocoded with OpenStreetMap Nominatim, single-threaded at 1 request/second as its
   usage policy requires. Results are saved as it goes, so an interrupted run resumes where it stopped.
"""
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import openpyxl

RAW = Path(sys.argv[1])
OUT = RAW / "childcare_points.json"
UA = "realm-commute-extension-build/1.4 (one-off geocode of Ontario licensed child care list)"


def rows(path):
    ws = openpyxl.load_workbook(path, read_only=True).worksheets[0]
    it = ws.iter_rows(values_only=True)
    hdr = next(it)
    return [dict(zip(hdr, r)) for r in it]


def key(number, street):
    words = re.sub(r"[^a-z0-9 ]", " ", f"{number or ''} {street or ''}".lower()).split()
    return " ".join(words[:2])


def city(c):
    return re.sub(r"[^a-z]", "", (c or "").lower())


# Many centres operate inside schools: same street number and street name.
schools = {}
for r in rows(RAW / "schools.xlsx"):
    if r.get("Latitude") and r.get("Street"):
        m = re.match(r"\s*(\S+)\s+(.*)", str(r["Street"]))
        if m:
            schools.setdefault(key(m.group(1), m.group(2)), []).append(
                (city(r.get("City")), float(r["Latitude"]), float(r["Longitude"])))


def school_match(number, street, c):
    cands = schools.get(key(number, street), [])
    same_city = [x for x in cands if x[0] == city(c)]
    if same_city:
        return same_city[0][1:]
    # Different spelling of the city (e.g. North York vs Toronto): accept only if the address is unambiguous.
    if cands and all(abs(x[1] - cands[0][1]) < 0.05 and abs(x[2] - cands[0][2]) < 0.05 for x in cands):
        return cands[0][1:]
    return None


def polygons(path):
    geom = json.loads(path.read_text())["geometry"]
    return geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]


AREA = polygons(RAW / "region_margin.geojson")


def in_area(lat, lon):
    inside = False  # even-odd over every ring handles holes
    for poly in AREA:
        for ring in poly:
            j = len(ring) - 1
            for i in range(len(ring)):
                (xi, yi), (xj, yj) = ring[i], ring[j]
                if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
                    inside = not inside
                j = i
    return inside


def median(v):
    v = sorted(v)
    return v[len(v) // 2]


fsa_pts = {}
for r in rows(RAW / "schools.xlsx"):
    if r.get("Latitude") and r.get("Postal Code"):
        fsa_pts.setdefault(str(r["Postal Code"])[:3].upper(), []).append((float(r["Latitude"]), float(r["Longitude"])))
fsa_in = {k: in_area(median(a for a, _ in v), median(b for _, b in v)) for k, v in fsa_pts.items()}

done = json.loads(OUT.read_text()) if OUT.exists() else {}
active = [r for r in rows(RAW / "childcare.xlsx")
          if r.get("Program Type Desc") == "Child Care Centre" and r.get("Licence Status") == "Active"]
centres = [r for r in active if fsa_in.get(str(r.get("Postal Code") or "")[:3].upper(), True)]
(RAW / "childcare_todo.json").write_text(json.dumps([str(r["Licence Number"]) for r in centres]))
left = sum(1 for r in centres if done.get(str(r["Licence Number"])) is None)
print(f"{len(active)} active centres, {len(centres)} in the area, {left} still to look up", flush=True)


def nominatim(params):
    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
        {**params, "format": "jsonv2", "limit": 1, "countrycodes": "ca"})
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                d = json.load(r)
            return (float(d[0]["lat"]), float(d[0]["lon"])) if d else None
        except Exception as e:  # noqa: BLE001
            print("  retry", attempt, e, flush=True)
            time.sleep(10 * (attempt + 1))
        finally:
            time.sleep(1.1)
    return None


matched = geocoded = failed = n = 0
for r in centres:
    lic = str(r["Licence Number"])
    if done.get(lic) is not None:
        continue
    street = " ".join(str(x) for x in (r.get("Street Number"), r.get("Street Name"), r.get("Street Type")) if x)
    pt = school_match(r.get("Street Number"), r.get("Street Name"), r.get("City"))
    src = "school"
    if not pt:
        src = "osm"
        pt = nominatim({"street": street, "city": r.get("City") or "", "state": "Ontario"})
        if not pt and r.get("Postal Code"):
            pt = nominatim({"q": f"{street}, {r.get('City')}, ON {r['Postal Code']}"})
    if pt:
        done[lic] = [round(pt[0], 5), round(pt[1], 5), src]
        matched += src == "school"
        geocoded += src == "osm"
    else:
        done[lic] = None
        failed += 1
    n += 1
    if n % 50 == 0:
        OUT.write_text(json.dumps(done))
        print(f"{n}/{left} school-matched {matched} geocoded {geocoded} failed {failed}", flush=True)

OUT.write_text(json.dumps(done))
ok = sum(1 for v in done.values() if v)
print(f"done: {ok}/{len(done)} located", flush=True)
