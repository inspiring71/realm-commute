"""Live progress of the data downloads (fetch_osm.py and geocode_childcare.py).

Usage:  python3 tools/progress.py <raw_dir> [seconds]
Refreshes every 20 seconds by default. Press Ctrl+C to stop. Only reads files, so it's safe to run anytime.
"""
import json
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path

RAW = Path(sys.argv[1])
EVERY = int(sys.argv[2]) if len(sys.argv) > 2 else 20
OSM_STEPS = ["grocery", "convenience", "restaurant", "cafe", "shop", "bank", "park", "school", "culture", "retail"]
STALL_AFTER = 300  # seconds without a file update before warning


def bar(done, total, width=30):
    frac = done / total if total else 0
    fill = round(frac * width)
    return f"[{'█' * fill}{'░' * (width - fill)}] {frac * 100:5.1f}%"


def ago(seconds):
    seconds = int(seconds)
    return f"{seconds // 60} min {seconds % 60:02d} s" if seconds >= 60 else f"{seconds} s"


def count(path):
    try:
        return len(json.loads(path.read_text()))
    except (OSError, ValueError):
        return None


def scope():
    """Licence numbers the geocoder is working on (written by geocode_childcare.py when it starts)."""
    try:
        return set(json.loads((RAW / "childcare_todo.json").read_text()))
    except (OSError, ValueError):
        return None


def osm_section(now):
    lines = ["OpenStreetMap places (fetch_osm.py)"]
    done = [s for s in OSM_STEPS if (RAW / f"osm_{s}.json").exists()]
    lines.append(f"  {bar(len(done), len(OSM_STEPS))}  {len(done)}/{len(OSM_STEPS)} categories")
    for s in OSM_STEPS:
        f = RAW / f"osm_{s}.json"
        if f.exists():
            lines.append(f"  ✓ {s:<12} {count(f):>7,} places")
    if len(done) == len(OSM_STEPS):
        lines.append("  Finished.")
    else:
        current = next(s for s in OSM_STEPS if s not in done)
        last = max((RAW / f"osm_{s}.json").stat().st_mtime for s in done) if done else None
        since = f", {ago(now - last)} since the last category" if last else ""
        lines.append(f"  … {current:<12} downloading{since}")
        if last and now - last > 15 * 60:
            lines.append("  ⚠ Over 15 minutes on one category: Overpass may be busy, or the script stopped.")
    return lines


history = []  # (file save time, count) each time the geocoder saved progress


def daycare_section(now, total=None):
    lines = ["Daycare locations (geocode_childcare.py)"]
    f = RAW / "childcare_points.json"
    if not f.exists():
        return lines + ["  Not started yet."]
    try:
        data = json.loads(f.read_text())
    except ValueError:
        return lines + ["  (file is being written, retrying next refresh)"]
    todo = scope()
    if todo is not None:
        data = {k: v for k, v in data.items() if k in todo}
        total = len(todo)
    tried = len(data)
    school = sum(1 for v in data.values() if v and v[2] == "school")
    osm = sum(1 for v in data.values() if v and v[2] == "osm")
    failed = tried - school - osm
    saved = f.stat().st_mtime
    if not history or history[-1][1] != tried:
        history.append((saved, tried))
    while len(history) > 2 and saved - history[0][0] > 900:  # rate over the last ~15 minutes of saves
        history.pop(0)

    lines.append(f"  {bar(tried, total or tried)}  {tried:,}/{total:,} centres" if total else f"  {tried:,} centres processed")
    lines.append(f"  matched to a school address {school:,} · geocoded {osm:,} · not found {failed:,}"
                 + (f" ({100 * failed / tried:.0f}%)" if tried else ""))
    age = now - f.stat().st_mtime
    if total and tried >= total:
        lines.append("  Finished.")
    elif age > STALL_AFTER:
        lines.append(f"  ⚠ No progress saved for {ago(age)}: the script may have stopped (re-run it to resume).")
    else:
        (t0, n0), (t1, n1) = history[0], history[-1]
        if len(history) >= 2 and t1 > t0:
            rate = (n1 - n0) / (t1 - t0)
            msg = f"  {rate * 60:.0f} centres/min"
            if total:
                eta = datetime.now() + timedelta(seconds=(total - tried) / rate)
                msg += f" · about {ago((total - tried) / rate)} left (done around {eta:%H:%M})"
            lines.append(msg)
        else:
            lines.append("  Measuring speed… (needs two saves; the geocoder saves every 50 centres, about once a minute)")
    return lines


def main():
    try:
        while True:
            now = time.time()
            out = [f"Download progress · {datetime.now():%H:%M:%S} · refreshes every {EVERY} s (Ctrl+C to stop)", ""]
            out += osm_section(now) + [""] + daycare_section(now)
            print("\033[2J\033[H" + "\n".join(out), flush=True)
            time.sleep(EVERY)
    except KeyboardInterrupt:
        print()


if __name__ == "__main__":
    main()
