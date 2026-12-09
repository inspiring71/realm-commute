// Neighbourhood score (1-100) from bundled open data. Loaded by the service worker.
// income / schools / safety are percentiles against GTA neighbourhoods (tools/build_neighbourhood.py);
// walk / shopping / daycare are absolute 0-100 scores from nearby places (tools/build_places.py).

const NB_DEFAULT_WEIGHTS = { income: 5, schools: 3, safety: 2, walk: 2, shopping: 1, daycare: 1 };
const ELEM_RADIUS_KM = 3;
const SEC_RADIUS_KM = 6;

let nbData = null;
let nbLoading = null;

function nbLoad() {
  if (nbData) return Promise.resolve(nbData);
  if (!nbLoading) {
    nbLoading = fetch(chrome.runtime.getURL("data/neighbourhood.json"))
      .then((r) => r.json())
      .then((d) => (nbData = d))
      .finally(() => (nbLoading = null));
  }
  return nbLoading;
}

// Rings are delta-encoded ints at 1e-5 degrees; decode lazily to Float64Arrays.
function nbRings(feature) {
  if (!feature._rings) {
    feature._rings = [];
    for (const poly of feature.g) {
      for (const enc of poly) {
        const ring = new Float64Array(enc.length);
        let x = 0, y = 0;
        for (let i = 0; i < enc.length; i += 2) {
          x += enc[i];
          y += enc[i + 1];
          ring[i] = x / 1e5;
          ring[i + 1] = y / 1e5;
        }
        feature._rings.push(ring);
      }
    }
  }
  return feature._rings;
}

function nbContains(feature, lon, lat) {
  const [x0, y0, x1, y1] = feature.b;
  if (lon < x0 || lon > x1 || lat < y0 || lat > y1) return false;
  let inside = false; // even-odd over all rings handles holes and multipolygons
  for (const r of nbRings(feature)) {
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function nbFind(list, lon, lat) {
  for (const f of list) if (nbContains(f, lon, lat)) return f;
  return null;
}

function nbKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

function nbNearestSchools(schools, lat, lon, level, count, radius) {
  const out = [];
  for (const s of schools) {
    if (s[2] !== level || Math.abs(s[0] - lat) > 0.1 || Math.abs(s[1] - lon) > 0.15) continue;
    const km = nbKm(lat, lon, s[0], s[1]);
    if (km <= radius) out.push({ name: s[4], s: s[3], km });
  }
  return out.sort((a, b) => a.km - b.km).slice(0, count);
}

function nbAvg(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

// ---------- places (walkability, shopping, daycare) ----------
let plData = null;
let plLoading = null;
const PL_CELL = 0.02; // grid cell size in degrees (~2 km)

function plLoad() {
  if (plData) return Promise.resolve(plData);
  if (!plLoading) {
    plLoading = fetch(chrome.runtime.getURL("data/places.json"))
      .then((r) => r.json())
      .then((d) => {
        d.grid = {};
        for (const [cat, enc] of Object.entries(d.cats)) {
          const grid = (d.grid[cat] = new Map());
          let lat = 0, lon = 0;
          for (let i = 0; i < enc.length; i += 2) {
            lat += enc[i];
            lon += enc[i + 1];
            const la = lat / 1e4, lo = lon / 1e4;
            const key = `${Math.floor(la / PL_CELL)},${Math.floor(lo / PL_CELL)}`;
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push(la, lo);
          }
        }
        delete d.cats;
        return (plData = d);
      })
      .finally(() => (plLoading = null));
  }
  return plLoading;
}

// Distances (km) to points of a category within maxKm, nearest first.
function plNearby(d, cat, lat, lon, maxKm) {
  const grid = d.grid[cat];
  const r = Math.ceil(maxKm / 111 / PL_CELL) + 1;
  const ci = Math.floor(lat / PL_CELL), cj = Math.floor(lon / PL_CELL);
  const out = [];
  for (let i = ci - r; i <= ci + r; i++) {
    for (let j = cj - r; j <= cj + r; j++) {
      const pts = grid.get(`${i},${j}`);
      if (!pts) continue;
      for (let k = 0; k < pts.length; k += 2) {
        const km = nbKm(lat, lon, pts[k], pts[k + 1]);
        if (km <= maxKm) out.push(km);
      }
    }
  }
  return out.sort((a, b) => a - b);
}

// 1 within `full` km, 0 beyond `zero` km, linear in between.
function closeness(km, full, zero) {
  if (km == null) return 0;
  return km <= full ? 1 : km >= zero ? 0 : (zero - km) / (zero - full);
}

// Walk-Score-style distance decay: full credit within 400 m (5 min walk), none past 2.4 km.
const WALK_DECAY = [[0.4, 1], [0.8, 0.75], [1.2, 0.45], [1.6, 0.2], [2.4, 0]];
function walkDecay(km) {
  if (km <= WALK_DECAY[0][0]) return 1;
  for (let i = 1; i < WALK_DECAY.length; i++) {
    const [x1, y1] = WALK_DECAY[i];
    if (km <= x1) {
      const [x0, y0] = WALK_DECAY[i - 1];
      return y0 + ((y1 - y0) * (km - x0)) / (x1 - x0);
    }
  }
  return 0;
}

// Category weights for the nearest few places of each kind (sum = 15), as in Walk Score's method.
const WALK_CATS = [
  ["grocery", ["grocery"], [3], "grocery"],
  ["restaurant", ["restaurant"], [0.75, 0.45, 0.25, 0.25, 0.225, 0.225, 0.225, 0.225, 0.2, 0.2], "restaurants"],
  ["shop", ["shop", "convenience"], [0.5, 0.45, 0.4, 0.35, 0.3], "shops"],
  ["cafe", ["cafe"], [1.25, 0.75], "cafés"],
  ["bank", ["bank"], [1], "banks"],
  ["park", ["park"], [1], "parks"],
  ["school", ["school"], [1], "schools"],
  ["culture", ["culture"], [1, 1], "libraries, gyms, cinemas"],
];

// Distances are straight-line, but walking routes are longer: about 1.2x on a connected grid, up to
// 1.8x where streets are sparse and winding (cul-de-sac suburbs, villages). Street connectivity is
// measured as intersections (3+ road segments meeting, Ontario Road Network) per km² within 800 m.
const GRID_DENSE = 80, GRID_SPARSE = 20, DETOUR_DENSE = 1.2, DETOUR_SPARSE = 1.8;

function walkability(d, lat, lon) {
  const perKm2 = plNearby(d, "intersection", lat, lon, 0.8).length / (Math.PI * 0.8 * 0.8);
  const sparse = Math.min(Math.max((GRID_DENSE - perKm2) / (GRID_DENSE - GRID_SPARSE), 0), 1);
  const detour = DETOUR_DENSE + (DETOUR_SPARSE - DETOUR_DENSE) * sparse;
  let total = 0;
  const near = {};
  for (const [key, cats, weights, label] of WALK_CATS) {
    const dists = cats.flatMap((c) => plNearby(d, c, lat, lon, 2.4)).sort((a, b) => a - b);
    weights.forEach((w, i) => {
      if (i < dists.length) total += w * walkDecay(dists[i] * detour);
    });
    near[key] = { label, within800: dists.filter((x) => x <= 0.8).length, nearest: dists[0] };
  }
  return { s: Math.round((total / 15) * 100), near, streets: { perKm2: Math.round(perKm2), detour } };
}

function nearestRetail(d, lat, lon, test) {
  let best = null;
  for (const r of d.retail) {
    if (!test(r) || Math.abs(r[0] - lat) > 0.15 || Math.abs(r[1] - lon) > 0.2) continue;
    const km = nbKm(lat, lon, r[0], r[1]);
    if (!best || km < best.km) best = { km, name: r[3], ha: r[2] };
  }
  return best;
}

function shopping(d, lat, lon) {
  const plaza = nearestRetail(d, lat, lon, () => true);
  const mall = nearestRetail(d, lat, lon, (r) => r[2] >= 10 || (r[4] && r[2] >= 3));  // OSM mall outlines are often just the building
  const s = 0.5 * closeness(plaza?.km, 0.6, 3) + 0.5 * closeness(mall?.km, 2, 10);
  return { s: Math.round(100 * s), plaza, mall };
}

function daycare(d, lat, lon) {
  const dists = plNearby(d, "daycare", lat, lon, 3);
  const within = dists.filter((x) => x <= 1.5).length;
  const s = 0.7 * closeness(dists[0], 0.5, 3) + 0.3 * Math.min(within / 5, 1);
  return { s: Math.round(100 * s), nearest: dists[0], within };
}

async function neighbourhoodScore(lat, lon, weights = NB_DEFAULT_WEIGHTS) {
  const d = await nbLoad();
  const pl = await plLoad();
  const parts = {};

  if (nbContains(pl.area, lon, lat)) {  // GTA + 50 km
    parts.walk = walkability(pl, lat, lon);
    parts.shopping = shopping(pl, lat, lon);
    parts.daycare = daycare(pl, lat, lon);
  }

  const ct = nbFind(d.ct, lon, lat);
  const area = ct && ct.s != null ? ct : nbFind(d.csd, lon, lat);
  if (area && area.s != null) {
    parts.income = {
      s: area.s,
      value: area.inc,
      area: area === ct ? `census tract ${ct.id}` : `${area.name} (town-wide)`,
    };
  }

  const elem = nbNearestSchools(d.schools, lat, lon, 0, 2, ELEM_RADIUS_KM);
  const sec = nbNearestSchools(d.schools, lat, lon, 1, 1, SEC_RADIUS_KM);
  const e = nbAvg(elem.map((x) => x.s));
  const s = nbAvg(sec.map((x) => x.s));
  if (e != null || s != null) {
    const val = e != null && s != null ? 0.6 * e + 0.4 * s : e ?? s;
    parts.schools = { s: val, list: [...elem, ...sec] };
  }

  const hood = nbFind(d.crime, lon, lat);
  if (hood) parts.safety = { s: hood.s, name: hood.name };

  let total = 0, weight = 0;
  for (const [k, w] of Object.entries({ ...NB_DEFAULT_WEIGHTS, ...weights })) {
    if (parts[k] && w > 0) {
      total += w * parts[k].s;
      weight += w;
    }
  }
  return {
    score: weight ? Math.max(1, Math.min(100, Math.round(total / weight))) : null,
    walk: parts.walk ? parts.walk.s : null,
    parts,
    weights: { ...NB_DEFAULT_WEIGHTS, ...weights },
    built: d.built,
  };
}
