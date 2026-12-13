"""READ-ONLY. January-February for the small rooms: what guests paid last year (MiniHotel history, 31 Dec 2025 - 1 Mar 2026), by channel, how full each room was,
set against the minimum/start/maximum now for the same dates. A booking's value per night is not the list price (Booking stays pay about the lari list after Booking's
discounts; Airbnb stays pay more than the dollar list), so each channel is first calibrated on this autumn's stays: value per night / list price on the booking day.
Writes NOTHING. Prints rooms, dates, prices and counts only."""
import collections
import json
import os
import statistics
import sys
from datetime import date, datetime, timedelta

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import pricing_shadow as ps  # noqa: E402
import pricing_calm_live as live  # noqa: E402
from calm_pricing import season_of  # noqa: E402

ROOMS = ["XCV_1", "XCV_2", "ORBE_1", "ORBE_2", "VGL_AP", "VGL_ST", "BIG_APT"]
FX = 2.65
WINS = (("8-14 Jan", "2026-01-08", "2026-01-14", "2027-01-10"), ("15 Jan-28 Feb", "2026-01-15", "2026-02-28", "2027-01-20"))


def d_(s):
    return date.fromisoformat(str(s)[:10])


def pdate(s):
    s = str(s or "")
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) == 8 and s.isdigit() else s[:10]


def days(a, b):
    return [(d_(a) + timedelta(days=k)).isoformat() for k in range((d_(b) - d_(a)).days + 1)]


def group(src):
    s = str(src or "").lower()
    return "airbnb" if "airbnb" in s else ("booking" if "booking" in s else ("expedia" if "expedia" in s else "other"))


def med(xs):
    return statistics.median(xs) if xs else None


def main():
    print("READ-ONLY: nothing is written anywhere.")
    db = ps.init_db()
    repo_config = json.load(open(os.path.join(ROOT, "config.json")))
    rules, settings = ps.load_rules(db, repo_config)
    live_rts = live.live_room_types(rules, settings)
    cfg = ps.build_config(rules, settings, {})
    # ---- calibration from this autumn
    cal = collections.defaultdict(list)
    for doc in db.collection("reservations").where("creationDate", ">=", "2026-11-01").stream():
        r = doc.to_dict() or {}
        rt = ps.ROOM_CODE_TO_RT.get(r.get("roomCode", ""))
        if rt not in ROOMS or str(r.get("status", "")).upper() not in ps.COUNTED_STATUSES:
            continue
        ci, co, cr = str(r.get("checkin"))[:10], str(r.get("checkout"))[:10], str(r.get("creationDate"))[:10]
        n = (d_(co) - d_(ci)).days
        if n <= 0 or cr > ci or not r.get("debit"):
            continue
        g = group(r.get("source"))
        snap = db.collection("pmslog_snapshots").document(f"{cr}_{rt}").get()
        night = (((snap.to_dict() or {}).get("nights") or {}).get(ci) or {}) if snap.exists else {}
        list_usd = night.get("USD") if g == "airbnb" else (night.get("GEL") / FX if night.get("GEL") else None)
        if list_usd:
            cal[(rt, g)].append(r["debit"] / n / list_usd)
    print("\nCALIBRATION, this autumn (value per night / list price on the booking day, list in dollars; Booking and Expedia against the lari list at 2.65):")
    for k in sorted(cal):
        if len(cal[k]) >= 3:
            print(f"   {k[0]:7} {k[1]:8} n={len(cal[k]):2d} median {med(cal[k]):.2f} (range {min(cal[k]):.2f}-{max(cal[k]):.2f})")
    allcal = collections.defaultdict(list)
    for (rt, g), v in cal.items():
        allcal[g] += v
    print("   all small rooms together:", {g: f"{med(v):.2f} (n={len(v)})" for g, v in allcal.items() if len(v) >= 3})

    # ---- last year from MiniHotel
    from minihotel_auth import get_session_cookie
    with ps.ReadOnlyGuard():
        hdr = {"Cookie": get_session_cookie(), "Accept": "application/json", "User-Agent": "Mozilla/5.0"}
        r = requests.get("https://emea5.hotelpms.cloud/api/Reservations", params={"FromDate": "2025-12-31T20:00:00.000Z", "ToDate": "2026-03-01T20:00:00.000Z"}, headers=hdr, timeout=90)
    j = r.json()
    type_of = {x.get("number"): x.get("type") for x in j.get("rooms") or []}
    last = [x for x in j.get("reservations") or [] if str(x.get("status")).upper() in ("OK", "OK2")]
    print(f"\nLAST JANUARY-FEBRUARY (MiniHotel history): {len(last)} confirmed stays touching 31 Dec - 1 Mar")
    for rt in ROOMS:
        u = live_rts[rt]["units"]
        mine = [x for x in last if type_of.get(x.get("roomNumber")) == rt]
        print(f"\n-- {rt} ({u} unit{'s' if u > 1 else ''}): {len(mine)} stays last Jan-Feb" + ("  (the room did not exist then)" if not mine else ""))
        for label, a, b, probe in WINS:
            nights = 0
            by_g = collections.defaultdict(list)
            for x in mine:
                ci, co = pdate(x.get("checkIn")), pdate(x.get("checkOut"))
                n = (d_(co) - d_(ci)).days
                if n <= 0:
                    continue
                inside = [dd for dd in days(max(ci, a), min((d_(co) - timedelta(days=1)).isoformat(), b))] if ci <= b and co > a else []
                nights += len(inside)
                debit = (x.get("balance") or {}).get("debit")
                if inside and debit:
                    by_g[group(x.get("source"))] += [debit / n] * len(inside)
            ndays = len(days(a, b))
            season = season_of(probe, cfg)
            lists = {}
            for cur in live_rts[rt].get("currencies", []):
                cell = (((cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}).get(season) or {}
                lists[cur] = cell
            now_txt = " ; ".join(f"{cur} {c.get('min')}/{c.get('start')}/{c.get('max')}" for cur, c in lists.items())
            parts = []
            for g, xs in sorted(by_g.items()):
                c = med(cal.get((rt, g), [])) if len(cal.get((rt, g), [])) >= 3 else med(allcal.get(g, [])) if len(allcal.get(g, [])) >= 3 else None
                listeq = (med(xs) / c) if c else None
                txt = f"{g}: {len(xs)} nights, paid median ${med(xs):.0f}"
                if listeq:
                    if g == "airbnb":
                        txt += f" -> about ${listeq:.0f} list (x{c:.2f})"
                    else:
                        txt += f" -> about {listeq * FX:.0f} lari list (x{c:.2f})"
                parts.append(txt)
            print(f"   {label:13} {nights:3d} nights sold of {u * ndays} ({nights / (u * ndays):.0%}) | {' | '.join(parts) or 'nothing sold'} | now ({season}) min/start/max {now_txt}")
    print("\nJAN-FEB COMPARE FINISHED")


if __name__ == "__main__":
    main()
