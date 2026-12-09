"""Outline of the area the place scores cover: the GTA plus 50 km around it, within Ontario.

Usage:  uv run --with shapely python tools/region.py <raw_dir>
Input:  csd_on.geojson from fetch_data.py (Ontario census subdivisions).
Writes: <raw_dir>/region.geojson         the area itself (walk, shopping and daycare are scored inside it)
        <raw_dir>/region_margin.geojson  10 km wider, used to choose which data to download and keep,
                                         so places near the edge still see what's just outside it.
"""
import json
import math
import sys
from pathlib import Path

import shapely
from shapely.geometry import box, mapping, shape
from shapely.ops import unary_union

RAW = Path(sys.argv[1])
GTA_DIVISIONS = {"3518": "Durham", "3519": "York", "3520": "Toronto", "3521": "Peel", "3524": "Halton"}
BUFFER_KM = 50
MARGIN_KM = 10

# Local flat projection (km) centred on the GTA: accurate to well under 1% over this area.
LAT0, LON0 = 43.8, -79.4
KX = 111.32 * math.cos(math.radians(LAT0))
KY = 110.57


def to_km(g):
    return shapely.transform(g, lambda c: (c - (LON0, LAT0)) * (KX, KY))


def to_deg(g):
    return shapely.transform(g, lambda c: c / (KX, KY) + (LON0, LAT0))


features = [(f["properties"]["CSDUID"], to_km(shape(f["geometry"]).buffer(0)).simplify(0.05))
            for f in json.loads((RAW / "csd_on.geojson").read_text())["features"]]
gta = unary_union([g for uid, g in features if uid[:4] in GTA_DIVISIONS])
window = box(*gta.buffer(BUFFER_KM + MARGIN_KM + 5).bounds)
ontario = unary_union([g.intersection(window) for _, g in features if g.intersects(window)])
ontario = ontario.buffer(1).buffer(-1)  # close slivers between subdivisions
print(f"GTA {gta.area:,.0f} km²", flush=True)

for name, km in (("region", BUFFER_KM), ("region_margin", BUFFER_KM + MARGIN_KM)):
    area = gta.buffer(km).intersection(ontario).simplify(0.2)  # Ontario side only: no lake, no US
    geo = to_deg(area)
    (RAW / f"{name}.geojson").write_text(json.dumps({"type": "Feature", "properties": {"km": km},
                                                     "geometry": mapping(geo)}))
    b = geo.bounds
    print(f"{name}: {area.area:,.0f} km², lat {b[1]:.2f}–{b[3]:.2f}, lon {b[0]:.2f}–{b[2]:.2f}")
