"""Build data/places.json (amenity points for walkability, shopping and daycare scores).

Usage:  python3 tools/build_places.py <raw_dir> data/places.json
Inputs: osm_*.json and osm_retail.json from fetch_osm.py, childcare_points.json from geocode_childcare.py,
        junctions.json from fetch_roads.py, region.geojson and region_margin.geojson from region.py.
Walk, shopping and daycare are scored only inside the region (GTA + 50 km); places are kept out to the
margin (10 km further) so listings near the edge still count what's just outside it.
Points are stored sorted by latitude, as delta-encoded integers at 1e-4 degrees (about 10 m).
"""
import json
import sys
from datetime import date
from pathlib import Path

RAW = Path(sys.argv[1])
OUT = Path(sys.argv[2])
CATS = ["grocery", "convenience", "restaurant", "cafe", "shop", "bank", "park", "school", "culture"]


def polygons(name):
    geom = json.loads((RAW / name).read_text())["geometry"]
    return geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]


def contains(polys, lat, lon):
    inside = False  # even-odd over every ring handles holes
    for poly in polys:
        for ring in poly:
            j = len(ring) - 1
            for i in range(len(ring)):
                (xi, yi), (xj, yj) = ring[i], ring[j]
                if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
                    inside = not inside
                j = i
    return inside


REGION = polygons("region.geojson")
MARGIN = polygons("region_margin.geojson")
xs = [x for poly in MARGIN for x, _ in poly[0]]
ys = [y for poly in MARGIN for _, y in poly[0]]
MB = (min(ys), min(xs), max(ys), max(xs))


def keep(lat, lon):
    return MB[0] <= lat <= MB[2] and MB[1] <= lon <= MB[3] and contains(MARGIN, lat, lon)


def encode_ring(ring):
    flat, px, py = [], 0, 0
    for x, y in ring:
        x, y = round(x * 1e5), round(y * 1e5)
        flat += [x - px, y - py]
        px, py = x, y
    return flat


rx = [x for poly in REGION for x, _ in poly[0]]
ry = [y for poly in REGION for _, y in poly[0]]
area = {"b": [min(rx), min(ry), max(rx), max(ry)], "g": [[encode_ring(r) for r in poly] for poly in REGION]}


def encode(points):
    points = [p for p in points if keep(*p)]
    flat, plat, plon = [], 0, 0
    for lat, lon in sorted({(round(a * 1e4), round(b * 1e4)) for a, b in points}):
        flat += [lat - plat, lon - plon]
        plat, plon = lat, lon
    return flat


cats = {c: encode(json.loads((RAW / f"osm_{c}.json").read_text())) for c in CATS}

daycares = [v[:2] for v in json.loads((RAW / "childcare_points.json").read_text()).values() if v]
cats["daycare"] = encode(daycares)

# Street junctions (Ontario Road Network): intersections where 3+ road segments meet, and dead ends.
junctions = json.loads((RAW / "junctions.json").read_text())
cats["intersection"] = encode([j[:2] for j in junctions if j[2] >= 3])
cats["deadend"] = encode([j[:2] for j in junctions if j[2] == 1])

# Retail areas: [lat, lon, hectares, name, is_mall]. Drop tiny unnamed retail parcels.
retail = [r for r in json.loads((RAW / "osm_retail.json").read_text())
          if (r[2] >= 0.5 or r[3] or r[4]) and keep(r[0], r[1])]

data = {
    "built": date.today().isoformat(),
    "area": area,  # same encoding as neighbourhood.json boundaries: [lon, lat] rings, delta ints at 1e-5
    "sources": {
        "amenities": "OpenStreetMap contributors (ODbL)",
        "daycare": "Ontario Ministry of Education, Licensed child care facilities (active centres)",
        "streets": "Ontario Ministry of Natural Resources, Ontario Road Network (Open Government Licence – Ontario)",
    },
    "cats": cats,
    "retail": [[round(r[0], 4), round(r[1], 4), r[2], r[3], r[4]] for r in retail],
}
OUT.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False))
counts = ", ".join(f"{k} {len(v) // 2}" for k, v in cats.items())
print(f"{counts}, retail {len(data['retail'])} -> {OUT} {OUT.stat().st_size / 1e6:.2f} MB")
