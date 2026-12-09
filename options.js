const DEFAULTS = {
  destination: "",
  mode: "drive",
  provider: "free",
  googleKey: "",
  region: "ON, Canada",
  enabled: true,
  timing: "now",
  when: "",
  showScore: true,
  showWalk: true,
  weights: { income: 5, schools: 3, safety: 2, walk: 2, shopping: 1, daycare: 1 },
};

const WEIGHT_INFO = [
  ["income", "Income", "Median household income of the census tract, ranked against the GTA (Statistics Canada 2021 Census)."],
  ["schools", "Schools", "EQAO results of the nearest elementary and high schools, ranked against the GTA."],
  ["safety", "Safety", "Toronto Police crime rates 2023–25, ranked within Toronto. Toronto only."],
  ["walk", "Walkability", "Grocery, restaurants, shops, cafés, parks and more within walking distance (OpenStreetMap)."],
  ["shopping", "Shopping", "Distance to the nearest plaza (full marks within 600 m) and major mall (within 2 km)."],
  ["daycare", "Daycare", "Distance to the nearest licensed child care centre, and how many are within 1.5 km."],
];

function renderWeights(weights) {
  $("weights").innerHTML = "";
  for (const [key, label, desc] of WEIGHT_INFO) {
    const row = document.createElement("div");
    row.className = "weight";
    row.innerHTML = `<b>${label}</b><input type="range" min="0" max="10" step="1" id="w_${key}" aria-label="${label} weight">
      <span class="val" id="wv_${key}"></span><span class="pct" id="wp_${key}"></span><div class="desc">${desc}</div>`;
    $("weights").appendChild(row);
    $(`w_${key}`).value = weights[key] ?? 0;
    $(`w_${key}`).addEventListener("input", syncWeights);
  }
  syncWeights();
}

function readWeights() {
  return Object.fromEntries(WEIGHT_INFO.map(([k]) => [k, Number($(`w_${k}`).value)]));
}

function syncWeights() {
  const w = readWeights();
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  for (const [k] of WEIGHT_INFO) {
    $(`wv_${k}`).textContent = w[k];
    $(`wp_${k}`).textContent = total ? `${Math.round((100 * w[k]) / total)}%` : "–";
  }
}

function defaultWhen() {
  // Next weekday at 8:30 AM.
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T08:30`;
}

function syncTiming() {
  const timing = $("timing").value;
  const google = $("provider").value === "google";
  const mode = $("mode").value;
  $("when").hidden = timing === "now";
  if (timing !== "now" && !$("when").value) $("when").value = defaultWhen();

  const t = resolveTiming({ timing, when: $("when").value });
  const rolled = t && new Date($("when").value) <= new Date();
  $("whenPreview").textContent = t
    ? `Routes are calculated ${describeTiming(t)}.` + (rolled ? " (That date has passed, so the same weekday and time next week is used.)" : "")
    : "";

  let note = "";
  if (timing !== "now") {
    if (!google) note = "OpenStreetMap ignores the time: choose Google Maps to route at a specific time.";
    else if (mode === "walk" || mode === "bike") note = "Walking and cycling times don't depend on the time of day.";
    else if (mode === "drive" && timing === "arrive") note = "Driving \"arrive by\" is estimated: the trip is timed, then checked against traffic for leaving that much earlier. Uses 2 Google requests per listing.";
    else if (mode === "drive") note = "Driving at a set time includes predicted traffic, which Google bills at a higher rate.";
  }
  $("whenNote").textContent = note;
}

const $ = (id) => document.getElementById(id);
let statusTimer = null;
const status = (t, isError = false) => {
  clearTimeout(statusTimer);
  $("status").textContent = t;
  $("status").className = isError ? "error" : "";
  if (!isError) statusTimer = setTimeout(() => ($("status").textContent = ""), 4000);
};

// Transit routing is only available through Google; OpenStreetMap has no free transit router.
function syncProvider() {
  const google = $("provider").value === "google";
  $("googleBox").hidden = !google;
  const transit = $("mode").querySelector('option[value="transit"]');
  transit.disabled = !google;
  if (!google && $("mode").value === "transit") {
    $("mode").value = "drive";
    $("modeNote").textContent = "Transit isn't available with OpenStreetMap, so mode was switched to Driving. Choose Google Maps to use transit.";
  } else {
    $("modeNote").textContent = "";
  }
}

chrome.storage.sync.get(DEFAULTS).then((s) => {
  $("destination").value = s.destination;
  $("mode").value = s.mode;
  $("provider").value = s.provider;
  $("googleKey").value = s.googleKey;
  $("region").value = s.region;
  $("enabled").checked = s.enabled;
  $("showScore").checked = s.showScore;
  $("showWalk").checked = s.showWalk;
  renderWeights({ ...DEFAULTS.weights, ...s.weights });
  $("timing").value = s.timing;
  $("when").value = s.when;
  syncProvider();
  syncTiming();
});

$("provider").addEventListener("change", () => { syncProvider(); syncTiming(); });
$("mode").addEventListener("change", syncTiming);
$("timing").addEventListener("change", syncTiming);
$("when").addEventListener("input", syncTiming);

$("save").addEventListener("click", async () => {
  const s = {
    destination: $("destination").value.trim(),
    mode: $("mode").value,
    provider: $("provider").value,
    googleKey: $("googleKey").value.trim(),
    region: $("region").value.trim(),
    enabled: $("enabled").checked,
    showScore: $("showScore").checked,
    showWalk: $("showWalk").checked,
    weights: readWeights(),
    timing: $("timing").value,
    when: $("when").value,
  };
  if (s.timing !== "now" && !s.when) {
    status("Pick a date and time, or choose Leave now.", true);
    return;
  }
  if (s.showScore && !Object.values(s.weights).some((w) => w > 0)) {
    status("Give at least one part of the neighbourhood score a weight above 0.", true);
    return;
  }
  await chrome.storage.sync.set(s);
  if (!s.destination) {
    status("Saved, but enter your address to see travel times.", true);
  } else if (s.provider === "google" && !s.googleKey) {
    status("Saved, but add a Google API key (or switch to OpenStreetMap) to see travel times.", true);
  } else {
    status("Saved. Open REALM tabs update automatically.");
  }
});

$("resetWeights").addEventListener("click", () => renderWeights(DEFAULTS.weights));

$("clear").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "clearCache" });
  status("Cache cleared.");
});
