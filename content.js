// Adds a travel-time tag and a neighbourhood-score tag to REALM listing cards and listing pages.

// Listing links: /view/listings/... in the app, /view/listing/... in shared client portals.
const LISTING_LINK = 'a[href*="/view/listings/"], a[href*="/view/listing/"]';
const MODE_ICON = { drive: "🚗", transit: "🚆", walk: "🚶", bike: "🚲" };

const SETTING_DEFAULTS = {
  enabled: true, mode: "drive", destination: "", provider: "free", googleKey: "",
  region: "ON, Canada", timing: "now", when: "", showScore: true, showWalk: true,
};
const PART_LABEL = { income: "Income", schools: "Schools", safety: "Safety", walk: "Walk", shopping: "Shopping", daycare: "Daycare" };
let settings = { ...SETTING_DEFAULTS };

function usesTime() {
  return settings.provider === "google" && settings.googleKey && (settings.mode === "drive" || settings.mode === "transit");
}

function routeLink(address) {
  const origin = /\b(ON|Ontario|Canada)\b/i.test(address) || !settings.region ? address : `${address}, ${settings.region}`;
  return mapsUrl(origin, settings.destination, settings.mode, usesTime() ? resolveTiming(settings) : null);
}

function fmt(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

function setBadge(badge, state, text, title) {
  badge.dataset.state = state;
  badge.textContent = text;
  badge.title = title || "";
}

async function ask(msg) {
  try {
    return await chrome.runtime.sendMessage(msg);
  } catch (e) {
    return { error: e.message };
  }
}

// Returns the child of `host` with class `cls`, creating it (via `create`) if missing.
function ensure(host, cls, create) {
  let el = host.querySelector(`:scope > .${cls}`);
  if (!el) {
    el = create();
    el.addEventListener("click", onTagClick, true);
  }
  return el;
}

function onTagClick(e) {
  const tag = e.currentTarget;
  e.preventDefault();
  e.stopPropagation();
  if (tag.dataset.state === "setup") {
    chrome.runtime.sendMessage({ type: "openOptions" });
  } else if (tag.dataset.kind === "commute") {
    window.open(routeLink(tag.dataset.address), "_blank", "noopener");
  } else if (tag.title && matchMedia("(hover: none)").matches) {
    showSheet(tag.title); // touch screens have no hover, so a tap shows the breakdown
  }
  // With a mouse, score tags do nothing on click (hover shows the breakdown) so they don't open the listing.
}

function showSheet(text) {
  document.querySelector(".rct-sheet")?.remove();
  const sheet = document.createElement("div");
  sheet.className = "rct-sheet";
  const box = document.createElement("div");
  box.className = "rct-sheet-box";
  box.textContent = text;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  box.appendChild(close);
  sheet.appendChild(box);
  sheet.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.target === sheet || e.target === close) sheet.remove();
  });
  document.body.appendChild(sheet);
}

// ---------- commute ----------
async function fillCommute(tag, address, { long = false } = {}) {
  tag.dataset.kind = "commute";
  if (!settings.destination) {
    tag.dataset.address = "__setup__";
    setBadge(tag, "setup", long ? "📍 Set your address to see the commute time" : "📍 Set your address",
      "Click to open REALM Commute Time settings");
    return;
  }
  tag.dataset.address = address;
  const icon = MODE_ICON[settings.mode] || "";
  const timing = usesTime() ? resolveTiming(settings) : null;
  const suffix = long ? ` to ${settings.destination}${timing ? `, ${describeTiming(timing)}` : ""}` : "";
  setBadge(tag, "loading", `${icon} …`, `Calculating travel time to ${settings.destination}`);

  const res = await ask({ type: "travelTime", address });
  if (tag.dataset.address !== address) return; // element was reused for another listing meanwhile
  if (res?.seconds != null) {
    const approx = res.approx ? "~" : "";
    const note = res.approx ? " (approximate: exact address not found on the map)" : "";
    const when = timing ? `, ${describeTiming(timing)}` : "";
    setBadge(tag, "ok", `${icon} ${approx}${fmt(res.seconds)}${suffix}`,
      `${address} → ${settings.destination}${when}${note}\nClick to open the route in Google Maps`);
  } else {
    setBadge(tag, "error", `${icon} ?${long ? ` ${res?.error || ""}` : ""}`,
      `${res?.error || "Unknown error"}\nClick to open the route in Google Maps`);
  }
}

// ---------- neighbourhood score ----------
function band(score) {
  return score >= 70 ? "high" : score >= 40 ? "mid" : "low";
}

const km = (x) => (x == null ? "none nearby" : x < 1 ? `${Math.round(x * 1000)} m` : `${x.toFixed(1)} km`);

function walkLabel(s) {
  return s >= 90 ? "very walkable, daily errands on foot" : s >= 70 ? "walkable, most errands on foot"
    : s >= 50 ? "somewhat walkable" : s >= 25 ? "car-dependent, most errands need a car" : "car-dependent, almost everything needs a car";
}

function walkDetails(r) {
  const w = r.parts.walk;
  const lines = [`Walkability ${w.s}/100: ${walkLabel(w.s)}`];
  for (const n of Object.values(w.near)) lines.push(`• ${n.label}: ${n.within800} within 800 m (nearest ${km(n.nearest)})`);
  if (w.streets) {
    const grid = w.streets.perKm2 >= 80 ? "well-connected grid" : w.streets.perKm2 >= 40 ? "partly connected streets" : "sparse, winding streets";
    lines.push(`• streets: ${w.streets.perKm2} intersections/km², ${grid} (walks ≈ ${w.streets.detour.toFixed(1)}× straight-line)`);
  }
  lines.push("Distances are straight-line; the score stretches them for the street layout. Places within a 5-minute walk");
  lines.push("count fully, less with distance, none past 2.4 km. Data: OpenStreetMap, Ontario Road Network.");
  return lines.join("\n");
}

function partLine(k, p) {
  const s = Math.round(p.s);
  switch (k) {
    case "income": return `Income ${s}: median household $${Math.round(p.value).toLocaleString()} (${p.area})`;
    case "schools": return `Schools ${s}: ${p.list.map((x) => `${x.name} ${Math.round(x.s)}`).join(", ")}`;
    case "safety": return `Safety ${s}: ${p.name} (Toronto Police 2023–25, ranked within Toronto)`;
    case "walk": return `Walk ${s}: ${walkLabel(p.s)}`;
    case "shopping": return `Shopping ${s}: nearest plaza ${p.plaza?.name || "(unnamed)"} ${km(p.plaza?.km)}, major mall ${p.mall?.name || "(unnamed)"} ${km(p.mall?.km)}`;
    case "daycare": return `Daycare ${s}: nearest licensed centre ${km(p.nearest)}, ${p.within} within 1.5 km`;
  }
  return "";
}

const MISSING = {
  income: "no census data", schools: "none within 3–6 km with EQAO results", safety: "no open crime data (Toronto only)",
  walk: "outside the covered area (GTA + 50 km)", shopping: "outside the covered area (GTA + 50 km)", daycare: "outside the covered area (GTA + 50 km)",
};

function scoreDetails(r) {
  const p = r.parts;
  const total = Object.entries(r.weights).reduce((a, [k, w]) => a + (p[k] && w > 0 ? w : 0), 0);
  const lines = [`Neighbourhood score ${r.score}/100 (higher is better)`];
  if (r.approx) lines.push("Approximate: the exact address wasn't found, so the street or town was used.");
  for (const [k, w] of Object.entries(r.weights)) {
    if (w <= 0) continue;
    if (p[k]) lines.push(`• [${Math.round((100 * w) / total)}%] ${partLine(k, p[k])}`);
    else lines.push(`• ${PART_LABEL[k]}: ${MISSING[k]}, so not counted`);
  }
  lines.push("Income, schools and safety are ranked against GTA neighbourhoods (50 ≈ average); walk, shopping and daycare are distance-based.");
  lines.push("Change the weights in the settings.");
  return lines.join("\n");
}

function scoreParts(r) {
  return Object.entries(r.weights)
    .filter(([k, w]) => w > 0 && r.parts[k])
    .map(([k]) => `${PART_LABEL[k]} ${Math.round(r.parts[k].s)}`)
    .join(" · ");
}

// Fills the score tag and/or walkability tag from one lookup.
async function fillScores(score, walk, address, { long = false } = {}) {
  for (const t of [score, walk]) {
    if (!t) continue;
    t.dataset.address = address;
    setBadge(t, "loading", t === score ? "🏘 …" : "👣 …", "Calculating…");
  }
  const res = await ask({ type: "neighbourhood", address });
  const approx = res?.approx ? "~" : "";
  if (score && score.dataset.address === address) {
    score.dataset.kind = "score";
    if (res?.score != null) {
      setBadge(score, "ok", long ? `🏘 Neighbourhood ${approx}${res.score}/100 · ${scoreParts(res)}` : `🏘 ${approx}${res.score}`, scoreDetails(res));
      score.dataset.band = band(res.score);
    } else {
      setBadge(score, "error", "🏘 ?", res?.error || "No data for this location");
      delete score.dataset.band;
    }
  }
  if (walk && walk.dataset.address === address) {
    walk.dataset.kind = "walk";
    if (res?.walk != null) {
      setBadge(walk, "ok", long ? `👣 Walkability ${approx}${res.walk}/100 · ${walkLabel(res.walk)}` : `👣 ${approx}${res.walk}`, walkDetails(res));
      walk.dataset.band = band(res.walk);
    } else {
      setBadge(walk, "error", "👣 ?", res?.error || "Outside the covered area (GTA + 50 km)");
      delete walk.dataset.band;
    }
  }
}

// Commute first, so the scores can reuse the coordinates the route lookup found.
async function fillAll(commute, score, walk, address, opts) {
  const commuteStale = commute.dataset.address !== (settings.destination ? address : "__setup__");
  if (commuteStale) await fillCommute(commute, address, opts);
  const s = score && score.dataset.address !== address ? score : null;
  const w = walk && walk.dataset.address !== address ? walk : null;
  if (s || w) await fillScores(s, w, address, opts);
}

// Creates/removes an optional tag right after `prev` inside `parent`.
function optionalTag(parent, cls, on, prev, baseCls) {
  let el = parent.querySelector(`:scope > .${cls}`);
  if (!on) {
    el?.remove();
    return null;
  }
  return ensure(parent, cls, () => {
    const n = document.createElement("div");
    n.className = `${baseCls} ${cls}`;
    prev.after(n);
    return n;
  });
}

// ---------- listing cards ----------
function findCards() {
  const cards = new Map();
  for (const a of document.querySelectorAll(LISTING_LINK)) {
    const text = a.textContent.trim();
    if (!text || a.querySelector("img, .image-gallery")) continue; // want the text (address) link
    const card = a.closest(".responsive-card") || a.closest(".chakra-linkbox")?.parentElement?.parentElement;
    if (!card || cards.has(card)) continue;
    cards.set(card, text);
  }
  return cards;
}

function photoContainer(card) {
  const gallery = card.querySelector(".image-gallery");
  if (gallery) return gallery.closest(LISTING_LINK) || gallery;
  const img = card.querySelector("img");
  return img ? img.parentElement : null;
}

function processCard(card, address) {
  const host = photoContainer(card);
  if (!host) return;
  const hs = getComputedStyle(host);
  if (hs.position === "static") host.style.position = "relative";
  // Safari places absolute children of an inline link (holding block content) at the link's
  // empty first line, off the left edge of the screen. A block box puts them on the photo.
  if (hs.display === "inline") host.style.display = "block";
  let stack = host.querySelector(":scope > .rct-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "rct-stack";
    host.appendChild(stack);
  }
  const commute = ensure(stack, "rct-commute", () => {
    const el = document.createElement("div");
    el.className = "rct-badge rct-commute";
    stack.prepend(el);
    return el;
  });
  const score = optionalTag(stack, "rct-score", settings.showScore, commute, "rct-badge");
  const walk = optionalTag(stack, "rct-walk", settings.showWalk, score || commute, "rct-badge");
  fillAll(commute, score, walk, address);
}

// ---------- listing detail page (/view/listings/... or a portal's /view/listing/...) ----------
function detailAddress(block) {
  // Header layout: <h1>street, city</h1><h3>municipality, community, region, province postal</h3>.
  // Phone overlay in shared portals: <div class="st-addr">street</div><div>city, province, postal</div>.
  const st = block.querySelector(".st-addr");
  const h1 = block.querySelector("h1");
  const title = (h1 || st)?.textContent.trim() || "";
  const street = title.split(",")[0].trim();
  if (!/^\S*\d/.test(street)) return null; // no street number: not an address
  const lineEl = h1 ? block.querySelector("h3") : st?.nextElementSibling;
  const line = (lineEl?.textContent || "").replace(/\s+/g, " ").trim();
  // header line looks like "King, Nobleton, York, Ontario L0G 1N0": municipality, community, region, province + postal
  const parts = line.split(",").map((p) => p.trim()).filter(Boolean);
  const postal = line.match(/[A-Z]\d[A-Z] ?\d[A-Z]\d/i)?.[0] || "";
  const town = h1 ? (parts.length >= 3 ? parts[1] : parts[0] || title.split(",")[1]?.trim() || "") : parts[0] || "";
  return [street, town, `ON ${postal}`.trim()].filter(Boolean).join(", ");
}

function processDetail() {
  if (!/\/view\/listings?\//.test(location.pathname)) return;
  // The page has more than one address block (one is hidden, depending on screen size): use one that shows.
  const blocks = [...document.querySelectorAll("div.addr")];
  const block = blocks.find((b) => b.getClientRects().length && detailAddress(b)) || blocks[0];
  const note = (s) => { if (typeof RCT_DIAG !== "undefined") RCT_DIAG.lastDetail = s; };
  if (!block) return note("no address block");
  const address = detailAddress(block);
  if (!address) return note("no street number in the title");
  note(`using block ${blocks.indexOf(block) + 1} of ${blocks.length}, address ${address}`);
  // On a phone the address shows in an overlay at the bottom of the photo, which has no room
  // for more lines: put them in their own box just below the photo instead.
  const photo = block.closest(".photo-container");
  let host = block;
  if (photo) {
    host = photo.nextElementSibling?.classList.contains("rct-detail-box") ? photo.nextElementSibling : null;
    if (!host) {
      host = document.createElement("div");
      host.className = "rct-detail-box";
      photo.after(host);
    }
  }
  const anchor = host === block ? block.querySelector(":scope > h3") || block.querySelector(":scope > h1") : null;
  const commute = ensure(host, "rct-detail-commute", () => {
    const el = document.createElement("div");
    el.className = "rct-detail rct-detail-commute";
    if (anchor) anchor.after(el);
    else host.prepend(el);
    return el;
  });
  const score = optionalTag(host, "rct-detail-score", settings.showScore, commute, "rct-detail");
  const walk = optionalTag(host, "rct-detail-walk", settings.showWalk, score || commute, "rct-detail");
  fillAll(commute, score, walk, address, { long: true });
}

// ---------- page watching ----------
function scan() {
  if (!settings.enabled) return;
  for (const [card, address] of findCards()) processCard(card, address);
  processDetail();
}

function removeAll() {
  document.querySelectorAll(".rct-stack, .rct-badge, .rct-detail, .rct-detail-box").forEach((b) => b.remove());
}

let scanTimer = null;
const observer = new MutationObserver((muts) => {
  const isOurs = (el) => ["rct-stack", "rct-badge", "rct-detail", "rct-detail-box", "rct-sheet", "rct-ui"].some((c) => el?.classList?.contains(c));
  const ours = (n) => isOurs(n) || isOurs(n.parentElement);
  if (muts.every((m) => m.addedNodes.length && [...m.addedNodes].every(ours))) return;
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scan, 300);
});

async function init() {
  settings = await chrome.storage.sync.get(SETTING_DEFAULTS);
  scan();
  observer.observe(document.body, { childList: true, subtree: true });
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync") return;
  settings = await chrome.storage.sync.get(SETTING_DEFAULTS);
  removeAll();
  scan();
});

init();
