// Service worker: geocodes addresses and computes travel times, with caching.
importScripts("timing.js", "neighbourhood.js");

const DEFAULTS = {
  destination: "",
  mode: "drive", // drive | transit | walk | bike
  provider: "free", // free (OpenStreetMap) | google
  googleKey: "",
  region: "ON, Canada",
  enabled: true,
  timing: "now", // now | depart | arrive
  when: "", // YYYY-MM-DDTHH:MM local
  showScore: true,
  showWalk: true,
  weights: { income: 5, schools: 3, safety: 2, walk: 2, shopping: 1, daycare: 1 },
};

const CACHE_KEY = "cache_v1";
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const s = await chrome.storage.sync.get(DEFAULTS);
  await chrome.storage.sync.set(s);
  if (reason === "install") chrome.runtime.openOptionsPage();
});

async function getSettings() {
  return chrome.storage.sync.get(DEFAULTS);
}

// ---------- cache ----------
let memCache = null;
let saveTimer = null;

async function loadCache() {
  if (!memCache) {
    const r = await chrome.storage.local.get(CACHE_KEY);
    memCache = r[CACHE_KEY] || {};
  }
  return memCache;
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.local.set({ [CACHE_KEY]: memCache }), 1000);
}

async function cacheGet(key) {
  const c = await loadCache();
  const hit = c[key];
  if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.v;
  return undefined;
}

async function cacheSet(key, v) {
  const c = await loadCache();
  c[key] = { v, t: Date.now() };
  scheduleSave();
}

// ---------- rate-limited queue for the free OSM services (1 req/s policy) ----------
let osmChain = Promise.resolve();
let lastOsm = 0;
function osmFetch(url) {
  const run = async () => {
    const wait = Math.max(0, lastOsm + 1100 - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastOsm = Date.now();
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const p = osmChain.then(run, run);
  osmChain = p.catch(() => {});
  return p;
}

// ---------- address cleanup ----------
const ABBR = {
  crt: "Court", ct: "Court", cres: "Crescent", cr: "Crescent", rd: "Road", st: "Street",
  ave: "Avenue", av: "Avenue", dr: "Drive", blvd: "Boulevard", pl: "Place", ln: "Lane",
  cir: "Circle", circ: "Circle", pkwy: "Parkway", hwy: "Highway", trl: "Trail", tr: "Trail",
  gdns: "Gardens", sq: "Square", terr: "Terrace", ter: "Terrace", gt: "Gate", hts: "Heights",
  pt: "Point", grv: "Grove", gr: "Grove", hill: "Hill", lane: "Lane", way: "Way", sdrd: "Sideroad",
  conc: "Concession", line: "Line", pk: "Park", mews: "Mews", path: "Path", row: "Row",
};

// Words after which a trailing number is part of the road name ("Highway 7"), not a unit.
const ROAD_NUMBER_WORDS = /^(hwy|highway|road|rd|line|concession|conc|sideroad|sdrd|county|regional|route)$/i;

function stripUnit(addr) {
  // "1203 - 15 Queen St W" -> "15 Queen St W", "#5 - 10 Main St" -> "10 Main St"
  let out = addr.replace(/^\s*#?\s*[\w-]+\s+-\s+/, "").replace(/\s+(unit|apt|suite|#)\s*\S+/i, "").trim();
  // Basement/upper/lower-level rentals: "17 Bighorn Tr Basement, King" -> "17 Bighorn Tr, King"
  out = out.replace(/\s+(basement|bsmt|lower( level)?|upper( level)?|main( floor| level)?|ground floor|rear|coach house)\s*(?=,|$)/i, "");
  // REALM cards put the unit last: "6 Sonic Way 2207, Toronto" -> "6 Sonic Way, Toronto"
  const [street, ...rest] = out.split(",");
  const words = street.trim().split(/\s+/);
  if (
    words.length >= 4 &&
    /^\d/.test(words[0]) &&
    /^(PH|LPH|UPH|TH|GPH)?\d+[A-Z]?$/i.test(words[words.length - 1]) &&
    !ROAD_NUMBER_WORDS.test(words[words.length - 2])
  ) {
    words.pop();
    out = [words.join(" "), ...rest].join(",");
  }
  return out;
}

function expandAbbr(addr) {
  return addr.replace(/\b([A-Za-z]+)\b\.?/g, (m, w) => ABBR[w.toLowerCase()] || m);
}

function withRegion(addr, region) {
  if (!region) return addr;
  return /\b(ON|Ontario|Canada)\b/i.test(addr) ? addr : `${addr}, ${region}`;
}

// ---------- free provider: Nominatim + OSRM ----------
async function geocodeOSM(address, region) {
  const key = `geo2|${address}|${region}`;
  const cached = await cacheGet(key);
  if (cached !== undefined) return cached;

  const base = stripUnit(address);
  const noPostal = base.replace(/\s*[A-Z]\d[A-Z] ?\d[A-Z]\d\s*$/i, "").trim();
  const [street, ...rest] = noPostal.split(",");
  const city = rest.join(",").trim();
  const noNumber = street.replace(/^\s*\d+[A-Za-z]?\s+/, "").trim();
  const candidates = [
    [withRegion(base, region), false],
    [withRegion(expandAbbr(base), region), false],
    [withRegion(noPostal, region), false],
    [withRegion(expandAbbr(noPostal), region), false],
    [withRegion(address, region), false],
  ];
  // Rural addresses often have no house numbers in OpenStreetMap: fall back to the
  // street, then the town, and flag the result as approximate.
  if (city) {
    if (noNumber && noNumber !== street.trim()) {
      candidates.push([withRegion(`${noNumber}, ${city}`, region), true]);
      candidates.push([withRegion(`${expandAbbr(noNumber)}, ${city}`, region), true]);
    }
    candidates.push([withRegion(city, region), true]);
  }

  const seen = new Set();
  for (const [q, approx] of candidates) {
    if (seen.has(q)) continue;
    seen.add(q);
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=ca&q=${encodeURIComponent(q)}`;
    const data = await osmFetch(url);
    if (data && data[0]) {
      const pt = { lat: +data[0].lat, lon: +data[0].lon, approx };
      await cacheSet(key, pt);
      return pt;
    }
  }
  await cacheSet(key, null);
  return null;
}

const OSRM_PROFILE = { drive: "routed-car", walk: "routed-foot", bike: "routed-bike" };

async function routeOSM(from, to, mode) {
  const profile = OSRM_PROFILE[mode];
  if (!profile) throw new Error("Transit needs the Google provider");
  const url = `https://routing.openstreetmap.de/${profile}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
  const data = await osmFetch(url);
  if (data.code !== "Ok" || !data.routes?.[0]) throw new Error("No route found");
  return data.routes[0].duration; // seconds
}

// ---------- Google Routes API ----------
const GOOGLE_MODE = { drive: "DRIVE", transit: "TRANSIT", walk: "WALK", bike: "BICYCLE" };

async function googleRequest(origin, destination, mode, apiKey, extra = {}) {
  const body = {
    origin: { address: origin },
    destination: { address: destination },
    travelMode: GOOGLE_MODE[mode] || "DRIVE",
    ...extra,
  };
  if (mode === "drive" && !body.routingPreference) body.routingPreference = "TRAFFIC_UNAWARE";
  const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "routes.duration,routes.legs.startLocation",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  const route = data.routes?.[0];
  const d = route?.duration; // e.g. "1534s"
  if (!d) throw new Error("No route found");
  const ll = route.legs?.[0]?.startLocation?.latLng;
  return { seconds: parseInt(d, 10), lat: ll?.latitude, lon: ll?.longitude };
}

async function routeGoogle(origin, destination, mode, apiKey, timing) {
  if (!timing || mode === "walk" || mode === "bike") {
    return googleRequest(origin, destination, mode, apiKey);
  }
  const at = timing.date;
  if (mode === "transit") {
    const field = timing.kind === "arrive" ? "arrivalTime" : "departureTime";
    return googleRequest(origin, destination, mode, apiKey, { [field]: at.toISOString() });
  }
  // Driving: traffic depends on when you leave.
  const traffic = { routingPreference: "TRAFFIC_AWARE" };
  if (timing.kind === "depart") {
    return googleRequest(origin, destination, mode, apiKey, { ...traffic, departureTime: at.toISOString() });
  }
  // Google has no "arrive by" for driving: estimate the trip, then check traffic
  // for a departure that early.
  const base = await googleRequest(origin, destination, mode, apiKey);
  const leave = new Date(at.getTime() - base.seconds * 1000);
  if (leave <= new Date()) return base;
  return googleRequest(origin, destination, mode, apiKey, { ...traffic, departureTime: leave.toISOString() });
}

// ---------- main ----------
const inflight = new Map();

async function travelTime(address) {
  const s = await getSettings();
  if (!s.destination) throw new Error("Set a destination in the extension settings");
  const useGoogle = s.provider === "google" && s.googleKey;
  const timing = useGoogle ? resolveTiming(s) : null;
  const timeKey = timing ? `${timing.kind}@${timing.date.toISOString()}` : "now";
  const key = `tt5|${useGoogle ? "g" : "osm"}|${s.mode}|${timeKey}|${s.destination}|${s.region}|${address}`;
  const cached = await cacheGet(key);
  if (cached !== undefined) return cached;
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    let seconds;
    let approx = false;
    if (useGoogle) {
      const r = await routeGoogle(withRegion(stripUnit(address), s.region), s.destination, s.mode, s.googleKey, timing);
      seconds = r.seconds;
      if (r.lat != null) await cacheSet(`pt|${address}`, { lat: r.lat, lon: r.lon, approx: false });
    } else {
      const [from, to] = [await geocodeOSM(address, s.region), await geocodeOSM(s.destination, "")];
      if (!to) throw new Error("Could not find the destination address");
      if (!from) throw new Error("Could not locate this listing's address");
      seconds = await routeOSM(from, to, s.mode);
      approx = !!from.approx;
      await cacheSet(`pt|${address}`, { lat: from.lat, lon: from.lon, approx });
    }
    const result = { seconds, approx };
    await cacheSet(key, result);
    return result;
  })();
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    inflight.delete(key);
  }
}

// Coordinates come from the route lookup when possible (no extra request), else OpenStreetMap.
async function listingPoint(address) {
  const cached = await cacheGet(`pt|${address}`);
  if (cached) return cached;
  const s = await getSettings();
  const pt = await geocodeOSM(address, s.region);
  if (pt) await cacheSet(`pt|${address}`, pt);
  return pt;
}

async function neighbourhood(address) {
  const pt = await listingPoint(address);
  if (!pt) throw new Error("Could not locate this listing's address");
  const s = await getSettings();
  const result = await neighbourhoodScore(pt.lat, pt.lon, s.weights);
  if (result.score == null && result.walk == null) throw new Error("No neighbourhood data for this location");
  return { ...result, approx: !!pt.approx };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "neighbourhood") {
    neighbourhood(msg.address)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }
  if (msg?.type === "travelTime") {
    travelTime(msg.address)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: e.message || String(e) }));
    return true;
  }
  if (msg?.type === "openOptions") {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (msg?.type === "clearCache") {
    memCache = {};
    chrome.storage.local.remove(CACHE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }
});
