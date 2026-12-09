"""Download the raw open data used for the neighbourhood score.

Usage:  python3 tools/fetch_data.py <raw_dir>

Sources (all open licences):
- Statistics Canada 2021 Census Profile API: median total household income (2020)
  for census tracts and census subdivisions.
- StatCan 2021 census tract boundary file (lct_000b21a_e), via an ArcGIS Online copy
  (StatCan's own map server times out). Tract IDs are checked against the census list.
- Esri Canada: 2021 census subdivision boundaries.
- Ontario Ministry of Education: School information and student demographics (EQAO results).
- Toronto Police Service: Neighbourhood crime rates.
- Ontario Ministry of Education: Licensed child care facilities (addresses; see geocode_childcare.py).
"""
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "raw")
OUT.mkdir(parents=True, exist_ok=True)

SDMX = "https://api.statcan.gc.ca/census-recensement/profile/sdmx/rest/data/STC_CP,{flow}/A5..1.229.1"
CT_LAYER = "https://services1.arcgis.com/ZozYr1WfCwexXgcn/arcgis/rest/services/lct_000b21a_e/FeatureServer/0"
CSD_LAYER = "https://services.arcgis.com/wjcPoefzjpzCgffS/arcgis/rest/services/CensusSubdivision/FeatureServer/0"
CRIME_LAYER = "https://services.arcgis.com/S9th0jAJ7bqgIRjw/ArcGIS/rest/services/Neighbourhood_Crime_Rates_Open_Data/FeatureServer/0"
SCHOOLS_PACKAGE = "https://data.ontario.ca/api/3/action/package_show?id=school-information-and-student-demographics"
CHILDCARE_PACKAGE = "https://data.ontario.ca/api/3/action/package_show?id=licensed-child-care-facilities-in-ontario"


def get(url, headers=None, raw=False):
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=headers or {})
            with urllib.request.urlopen(req, timeout=180) as r:
                data = r.read()
                return data if raw else json.loads(data)
        except Exception as e:  # noqa: BLE001
            print(f"  retry {attempt}: {e}")
            time.sleep(3 * (attempt + 1))
    raise SystemExit(f"failed: {url}")


def arcgis(layer, where, fields, offset, page, out, order="OBJECTID"):
    feats, start = [], 0
    while True:
        q = urllib.parse.urlencode({
            "where": where, "outFields": fields, "outSR": 4326, "f": "geojson",
            "maxAllowableOffset": offset, "geometryPrecision": 5,
            "resultOffset": start, "resultRecordCount": page, "orderByFields": order,
        })
        fs = get(f"{layer}/query?{q}").get("features", [])
        feats += fs
        start += len(fs)
        if len(fs) < page:
            break
    (OUT / out).write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    print(f"{out}: {len(feats)} features")


csv_hdr = {"Accept": "application/vnd.sdmx.data+csv;version=1.0.0"}
(OUT / "ct_income.csv").write_bytes(get(SDMX.format(flow="DF_CT"), csv_hdr, raw=True))
(OUT / "csd_income.csv").write_bytes(get(SDMX.format(flow="DF_CSD"), csv_hdr, raw=True))
print("census income: ok")

arcgis(CT_LAYER, "PRUID='35'", "CTUID", 0.0003, 1000, "ct_on.geojson", order="FID")
arcgis(CSD_LAYER, "CSDUID LIKE '35%'", "CSDUID,CSDNAME", 0.001, 200, "csd_on.geojson")

fields = ["AREA_NAME", "HOOD_ID"] + [
    f"{c}_RATE_{y}" for c in ["ASSAULT", "ROBBERY", "BREAKENTER", "HOMICIDE", "SHOOTING", "AUTOTHEFT"]
    for y in (2023, 2024, 2025)
]
arcgis(CRIME_LAYER, "1=1", ",".join(fields), 0.0002, 200, "tps_crime.geojson", order="OBJECTID_1")

pkg = get(SCHOOLS_PACKAGE)["result"]["resources"]
latest = [r for r in pkg if r["url"].endswith(".xlsx") and "_en" in r["url"].rsplit("/", 1)[-1]]
latest.sort(key=lambda r: r.get("created") or "", reverse=True)
url = latest[0]["url"]
(OUT / "schools.xlsx").write_bytes(get(url, raw=True))
print("schools:", url.rsplit("/", 1)[-1])

pkg = get(CHILDCARE_PACKAGE)["result"]["resources"]
files = [r for r in pkg if r.get("url", "").endswith(".xlsx") and "child_care_facilities" in r["url"]]
files.sort(key=lambda r: r.get("last_modified") or r.get("created") or "", reverse=True)
(OUT / "childcare.xlsx").write_bytes(get(files[0]["url"], raw=True))
print("child care:", files[0]["url"].rsplit("/", 1)[-1])
