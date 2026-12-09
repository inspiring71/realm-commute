"""Build data/neighbourhood.json for the extension from the raw downloads.

Usage:  uv run --with shapely --with openpyxl python tools/build_neighbourhood.py <raw_dir> data/neighbourhood.json

Every score is a percentile (0-100) against the GTA reference area: census tracts in the
Toronto (535), Oshawa (532) and Hamilton (537) metropolitan areas.
- income:  census tract median household income (falls back to the town's median outside tracts)
- schools: per-school EQAO percentile; the extension averages the nearest schools at runtime
- safety:  Toronto Police neighbourhood crime index, ranked within Toronto (Toronto only)
"""
import bisect
import csv
import json
import sys
from datetime import date
from pathlib import Path

import openpyxl
from shapely.geometry import Point, shape

RAW = Path(sys.argv[1])
OUT = Path(sys.argv[2])
REF_CMAS = ("535", "532", "537")


def load_income(path):
    out = {}
    for row in csv.DictReader(open(path, encoding="utf-8-sig")):
        if row["PROV_TERR"] != "35" or not row["OBS_VALUE"]:
            continue
        out[row["ALT_GEO_CODE"]] = float(row["OBS_VALUE"])
    return out


def percentile_fn(values):
    ref = sorted(values)
    n = len(ref)

    def pct(v):
        lo = bisect.bisect_left(ref, v)
        hi = bisect.bisect_right(ref, v)
        return round(100 * ((lo + hi) / 2) / n, 1)

    return pct


def encode(geom, simplify=0.0):
    """Polygon/MultiPolygon -> [[ring, ...], ...]; ring = delta-encoded ints at 1e-5 degrees."""
    if simplify:
        geom = geom.simplify(simplify, preserve_topology=True)
    polys = [geom] if geom.geom_type == "Polygon" else list(getattr(geom, "geoms", []))
    out = []
    for p in polys:
        if p.is_empty:
            continue
        rings = []
        for ring in [p.exterior, *p.interiors]:
            flat, px, py = [], 0, 0
            for x, y in ring.coords:
                ix, iy = round(x * 1e5), round(y * 1e5)
                flat += [ix - px, iy - py]
                px, py = ix, iy
            rings.append(flat)
        out.append(rings)
    return out


def bbox(geom):
    x0, y0, x1, y1 = geom.bounds
    return [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]


# ---------- income ----------
ct_income = load_income(RAW / "ct_income.csv")
csd_income = load_income(RAW / "csd_income.csv")
ref_income = [v for k, v in ct_income.items() if k[:3] in REF_CMAS]
income_pct = percentile_fn(ref_income)

ct_feats = json.load(open(RAW / "ct_on.geojson"))["features"]
ct_ids = {f["properties"]["CTUID"] for f in ct_feats}
census_ids = {k for k in ct_income}
missing = census_ids - ct_ids
assert not missing, f"tract boundaries missing census tracts: {sorted(missing)[:5]}"

cts, ct_shapes = [], []
for f in ct_feats:
    g = shape(f["geometry"])
    cid = f["properties"]["CTUID"]
    v = ct_income.get(cid)
    ct_shapes.append((cid, g))
    cts.append({"id": cid, "inc": v, "s": income_pct(v) if v else None, "b": bbox(g), "g": encode(g)})

csds = []
for f in json.load(open(RAW / "csd_on.geojson"))["features"]:
    g = shape(f["geometry"])
    cid = f["properties"]["CSDUID"]
    v = csd_income.get(cid)
    csds.append({"id": cid, "name": f["properties"]["CSDNAME"], "inc": v,
                 "s": income_pct(v) if v else None, "b": bbox(g), "g": encode(g, simplify=0.002)})

# ---------- schools ----------
def num(v):
    if isinstance(v, (int, float)):
        return float(v) * (100 if v <= 1 else 1)
    if isinstance(v, str) and v.strip().endswith("%"):
        try:
            return float(v.strip().rstrip("%"))
        except ValueError:
            return None
    return None


ELEM = [f"Percentage of Grade {g} Students Achieving the Provincial Standard in {s}"
        for g in (3, 6) for s in ("Reading", "Writing", "Mathematics")]
SEC = ["Percentage of Grade 9 Students Achieving the Provincial Standard in Mathematics",
       "Percentage of Students That Passed the Grade 10 OSSLT on Their First Attempt"]

wb = openpyxl.load_workbook(RAW / "schools.xlsx", read_only=True)
rows = wb.worksheets[0].iter_rows(values_only=True)
hdr = next(rows)
schools_raw = []
for r in rows:
    r = dict(zip(hdr, r))
    if r["School Language"] != "English" or r["School Type"] not in ("Public", "Catholic"):
        continue
    if r["School Special Condition Code"] not in ("Not applicable", "Junior High School"):
        continue
    if not r["Latitude"] or not r["Longitude"]:
        continue
    level = 0 if r["School Level"] == "Elementary" else 1
    vals = [num(r[c]) for c in (ELEM if level == 0 else SEC)]
    vals = [v for v in vals if v is not None]
    if not vals:
        continue
    schools_raw.append((float(r["Latitude"]), float(r["Longitude"]), level, sum(vals) / len(vals), r["School Name"]))


def in_ref(lat, lon):
    p = Point(lon, lat)
    for cid, g in ct_shapes:
        if cid[:3] in REF_CMAS and g.bounds[0] <= lon <= g.bounds[2] and g.bounds[1] <= lat <= g.bounds[3] and g.contains(p):
            return True
    return False


schools = []
for level in (0, 1):
    group = [s for s in schools_raw if s[2] == level]
    ref = [s[3] for s in group if in_ref(s[0], s[1])]
    pct = percentile_fn(ref)
    for lat, lon, lv, score, name in group:
        schools.append([round(lat, 5), round(lon, 5), lv, pct(score), name])

# ---------- Toronto crime ----------
WEIGHTS = {"ASSAULT": 1, "ROBBERY": 2, "BREAKENTER": 1, "HOMICIDE": 5, "SHOOTING": 3, "AUTOTHEFT": 0.5}
hoods = []
for f in json.load(open(RAW / "tps_crime.geojson"))["features"]:
    p = f["properties"]
    index = 0.0
    for c, w in WEIGHTS.items():
        rates = [p.get(f"{c}_RATE_{y}") for y in (2023, 2024, 2025)]
        rates = [x for x in rates if x is not None]
        index += w * (sum(rates) / len(rates) if rates else 0)
    hoods.append((p["AREA_NAME"], index, shape(f["geometry"])))
crime_pct = percentile_fn([h[1] for h in hoods])
crime = [{"name": n, "s": round(100 - crime_pct(i), 1), "b": bbox(g), "g": encode(g)} for n, i, g in hoods]

data = {
    "built": date.today().isoformat(),
    "sources": {
        "income": "Statistics Canada, 2021 Census of Population (median total household income, 2020)",
        "schools": "Ontario Ministry of Education, School information and student demographics (EQAO)",
        "safety": "Toronto Police Service, Neighbourhood Crime Rates 2023-2025",
    },
    "ct": cts,
    "csd": csds,
    "crime": crime,
    "schools": schools,
}
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps(data, separators=(",", ":")))
print(f"tracts {len(cts)} (with income {sum(1 for c in cts if c['s'] is not None)}), towns {len(csds)}, "
      f"schools {len(schools)}, toronto hoods {len(crime)} -> {OUT} {OUT.stat().st_size / 1e6:.2f} MB")
