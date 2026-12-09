# REALM Commute Time (Chrome extension)

Adds a tag like **🚗 25 min** to the photo of every listing card on https://app.realmmlp.ca/,
showing travel time from the listing to an address you choose.

## On iPhone (or Android)
Phones' Chrome can't run extensions, so the same code is also built as a userscript, which runs in Safari through
the free **Userscripts** app.

1. Install **Userscripts** from the App Store (by Justin Wasack) and open it once.
2. In Settings → Apps → Safari → Extensions → Userscripts, turn it on and set "All Websites" (or app.realmmlp.ca) to Allow.
3. In Safari, open https://raw.githubusercontent.com/inspiring71/realm-commute/main/dist/realm-commute.user.js,
   tap the **aA** (or puzzle) button → Userscripts → **Install**.
4. Open REALM in Safari (app.realmmlp.ca). Tap the round **⚙︎** button at the bottom left to set your address and options.

Tap a 🏘 or 👣 tag to see its breakdown; tap a commute tag to open the route in Maps. The first visit downloads the
neighbourhood data (about 4.6 MB) once; after that it's stored on the phone. Settings, including a Google API key,
stay on the phone. On Android, the same file works in Firefox with Tampermonkey or Violentmonkey.

After changing the extension, run `python3 tools/build_userscript.py` and push: the Userscripts app picks up the
new version from GitHub.

## Install
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick this `realm-commute-extension` folder.
3. The settings page opens. Enter your address, pick a travel mode, and click **Save**.
   (Later, click the extension's toolbar icon to reopen settings.)

## Settings
- **Your address**: the destination (work, school, …).
- **Travel mode**: driving, walking, cycling, or transit (transit needs Google).
- **Routing service**
  - *OpenStreetMap* (default): free, no key. Limited to ~1 lookup/second, so new cards fill in gradually.
  - *Google Maps*: more accurate addresses, supports transit. Needs an API key with the **Routes API** enabled.
- **When**: *Leave now*, *Depart at* or *Arrive by* a date and time (Google Maps only; affects driving and transit).
  If the date passes, the same weekday and time next week is used, so "Monday 8:30" stays useful.
  Driving at a set time uses predicted traffic; driving "arrive by" is an estimate (2 requests per listing).
- **Region**: appended to card addresses (cards show only "street, city"). Default `ON, Canada`.

## Reading the tags
- `🚗 25 min`: travel time.
- `🚗 ~1 h 10 min`: approximate. The exact address wasn't on the map (common for rural lots), so the street or town was used.
- `🚗 ?` (red): lookup failed; hover for the reason.
- Click any tag to open that route in Google Maps (with your travel mode and time).
- On a listing's own page, the commute time (with your address and time) appears under the address line; click it to open the route.

Results are cached for 30 days. Use **Clear cache** in settings after changing providers if something looks stale.

## Neighbourhood score (🏘 1–100) and walkability (👣 0–100)
Two more tags under the commute time, e.g. **🏘 82** and **👣 74**, coloured green (70+), amber (40–69) or red (under 40).
On a listing's page they show as *🏘 Neighbourhood 82/100 · Income 88 · Schools 79 · …* and *👣 Walkability 74/100 · walkable*.
Hover either one for the full breakdown. Each can be turned off in settings.

Everything is built from open data bundled in `data/` (no key, no extra requests; the listing's location comes
from the commute lookup, or OpenStreetMap).

### Parts of the neighbourhood score (weights adjustable in settings, defaults shown)
| Part | Default weight | How it's scored |
|---|---|---|
| Income | 5 | Median household income of the census tract, ranked against GTA tracts (Statistics Canada, 2021 Census). Outside tracts, the town's median. |
| Schools | 3 | EQAO results of the 2 nearest elementary schools (3 km) and nearest high school (6 km), English public and Catholic, ranked against the GTA (Ontario, 2024–25). |
| Safety | 2 | Toronto Police crime rates 2023–25 per neighbourhood, ranked within Toronto. Toronto only. |
| Walkability | 2 | Walk-Score-style: grocery, restaurants, shops, cafés, banks, parks, schools, libraries/gyms; full credit within 400 m, none past 2.4 km (OpenStreetMap). Distances are stretched for the street layout: 1.2× on a connected grid (80+ intersections/km²) up to 1.8× on sparse, winding streets (20 or fewer), from the Ontario Road Network. |
| Shopping | 1 | Nearest plaza or retail area (full marks within 600 m, none past 3 km) and nearest major mall (tagged mall of 3+ ha, or any retail area of 10+ ha) (full within 2 km, none past 10 km) (OpenStreetMap). |
| Daycare | 1 | Nearest licensed child care centre (full within 500 m, none past 3 km) plus choice (5+ within 1.5 km) (Ontario licensed child care list). |

A weight of 0 leaves a part out. Parts without data for a listing (e.g. safety outside Toronto, or places outside the
covered area, the GTA plus 50 km) are skipped and the rest share the weight. Income, schools and safety are GTA
percentiles (50 ≈ average); walkability, shopping and daycare are absolute distance-based scores.

Limits: income and school results are close to an area's reputation but aren't a judgement of a street; tract
averages cover a few thousand people. Retirement communities score low on income. Crime rates are per resident, so
areas next to busy strips score lower on safety. OpenStreetMap coverage is good in cities, thinner in rural areas. Brand-new subdivisions may be missing from
the road and place data for a while, which makes their walkability look lower than it will be.
Daycare locations are geocoded from addresses; a few percent couldn't be located.

### Refreshing the data
```bash
python3 tools/fetch_data.py /tmp/realm-raw              # census, boundaries, schools, crime, child care list
python3 tools/fetch_osm.py /tmp/realm-raw               # OpenStreetMap places (a few minutes)
uv run --with shapely python tools/region.py /tmp/realm-raw   # outline of the GTA + 50 km
python3 tools/fetch_roads.py /tmp/realm-raw             # street intersections, Ontario Road Network (~15 min)
uv run --with openpyxl python tools/geocode_childcare.py /tmp/realm-raw   # centres in the area only, ~1 hour (1 lookup/second)
uv run --with shapely --with openpyxl python tools/build_neighbourhood.py /tmp/realm-raw data/neighbourhood.json
python3 tools/build_places.py /tmp/realm-raw data/places.json
```
`geocode_childcare.py` saves progress, so it can be stopped and re-run; `python3 tools/progress.py /tmp/realm-raw`
shows how far the downloads have got. Reload the extension afterwards.
