// Shared by the service worker, the content script and the settings page.

// settings.timing: "now" | "depart" | "arrive"; settings.when: "YYYY-MM-DDTHH:MM" (local time)
// Returns null for "now", else { kind, date }. A date that has passed rolls forward
// a week at a time, so "Mon 8:30" keeps meaning "next Monday 8:30".
function resolveTiming(settings, now = new Date()) {
  if (!settings || settings.timing === "now" || !settings.when) return null;
  const date = new Date(settings.when);
  if (isNaN(date)) return null;
  while (date <= now) date.setDate(date.getDate() + 7);
  return { kind: settings.timing, date };
}

function describeTiming(t) {
  if (!t) return "leaving now";
  const when = t.date.toLocaleString(undefined, {
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return `${t.kind === "arrive" ? "arriving by" : "departing"} ${when}`;
}

// Google Maps directions link. With a time, uses Maps' data= parameters
// (6e0 = depart at, 6e1 = arrive by, 8j = local wall-clock time in seconds).
const MAPS_MODE = { drive: 0, bike: 1, walk: 2, transit: 3 };
const MAPS_TRAVELMODE = { drive: "driving", bike: "bicycling", walk: "walking", transit: "transit" };

function mapsUrl(origin, destination, mode, timing) {
  if (!timing || (mode !== "transit" && mode !== "drive")) {
    const p = new URLSearchParams({ api: "1", origin, destination, travelmode: MAPS_TRAVELMODE[mode] || "driving" });
    return `https://www.google.com/maps/dir/?${p}`;
  }
  const d = timing.date;
  const wall = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()) / 1000;
  const kind = timing.kind === "arrive" ? 1 : 0;
  const enc = (s) => encodeURIComponent(s).replace(/%20/g, "+");
  return `https://www.google.com/maps/dir/${enc(origin)}/${enc(destination)}/data=!4m6!4m5!2m3!6e${kind}!7e2!8j${wall}!3e${MAPS_MODE[mode]}`;
}
