"""Download street junctions from the Ontario Road Network (ORN), for walkability's street-connectivity factor.

Usage:  python3 tools/fetch_roads.py <raw_dir>
Writes <raw_dir>/junctions.json: [[lat, lon, segments meeting there], ...] for the area in
region_margin.geojson's bounding box (run region.py first).

Each ORN road element lists the junctions at its two ends, so a junction where 3+ elements meet is an
intersection and one with a single element is a dead end (cul-de-sac or court).
Source: Ontario Ministry of Natural Resources, Ontario Road Network: Road Net Element (Open Government Licence – Ontario).
"""
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

RAW = Path(sys.argv[1])
LAYER = "https://ws.lioservices.lrc.gov.on.ca/arcgis2/rest/services/LIO_OPEN_DATA/LIO_Open09/MapServer/0/query"
UA = "realm-commute-extension-build/1.4 (one-off street junction extract)"
PAGE = 1000

geom = json.loads((RAW / "region_margin.geojson").read_text())["geometry"]
polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
xs = [x for p in polys for x, _ in p[0]]
ys = [y for p in polys for _, y in p[0]]
envelope = f"{min(xs)},{min(ys)},{max(xs)},{max(ys)}"


def post(params):
    req = urllib.request.Request(LAYER, data=urllib.parse.urlencode({**params, "f": "json"}).encode(),
                                 headers={"User-Agent": UA})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                d = json.load(r)
            if "error" in d:
                raise RuntimeError(d["error"])
            return d
        except Exception as e:  # noqa: BLE001
            print("  retry", attempt, e, flush=True)
            time.sleep(20 * (attempt + 1))
    raise SystemExit("road download failed")


AREA = {"where": "ROAD_ELEMENT_TYPE = 'ROAD ELEMENT'", "geometry": envelope, "geometryType": "esriGeometryEnvelope",
        "inSR": 4326, "spatialRel": "esriSpatialRelIntersects"}
# Page by record ID: offset paging on this server stops early without saying so.
ids = sorted(post({**AREA, "returnIdsOnly": "true"})["objectIds"])
print(f"{len(ids):,} road segments to fetch", flush=True)

junctions = {}  # id -> [lat, lon, count]
for start in range(0, len(ids), PAGE):
    batch = ids[start:start + PAGE]
    d = post({"objectIds": ",".join(map(str, batch)), "outFields": "FROM_JUNCTION_ID,TO_JUNCTION_ID",
              "returnGeometry": "true", "outSR": 4326, "maxAllowableOffset": 0.01, "geometryPrecision": 5})
    for f in d.get("features", []):
        paths = (f.get("geometry") or {}).get("paths")
        if not paths:
            continue
        a = f["attributes"]
        for jid, (x, y) in ((a["FROM_JUNCTION_ID"], paths[0][0]), (a["TO_JUNCTION_ID"], paths[-1][-1])):
            if jid is None:
                continue
            j = junctions.setdefault(int(jid), [round(y, 5), round(x, 5), 0])
            j[2] += 1
    if len(d.get("features", [])) < len(batch):
        print(f"  note: asked for {len(batch)}, got {len(d.get('features', []))}", flush=True)
    print(f"{min(start + PAGE, len(ids)):,}/{len(ids):,} segments, {len(junctions):,} junctions", flush=True)
    time.sleep(0.5)

out = sorted(junctions.values())
(RAW / "junctions.json").write_text(json.dumps(out))
print(f"done: {len(out):,} junctions, {sum(1 for j in out if j[2] >= 3):,} intersections, "
      f"{sum(1 for j in out if j[2] == 1):,} dead ends", flush=True)
