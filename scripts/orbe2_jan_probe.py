"""READ-ONLY. (5) Orbe_2 minimum test (-10%, 21 Nov - 12 Dec): bookings, nights, price and income before against during, with Orbe_1 beside it as a comparison.
(4) January-February for the small rooms (XCV, Orbe, VGL, Big apartment): what guests paid last Jan-Feb, how full the room was, against the minimum/start/maximum now
for the same dates; and how much of the paid price per night is more than the list price (fees/extras), so the two can be compared fairly.
Writes NOTHING. Prints rooms, dates, prices and counts only (no guest names, no booking numbers)."""
import collections
import json
import os
import statistics
import sys
from datetime import date, datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import pricing_shadow as ps  # noqa: E402
import pricing_calm_live as live  # noqa: E402
import idea_scorecard as sc  # noqa: E402
import weekly_numbers as wn  # noqa: E402
from calm_pricing import season_of  # noqa: E402

FX = {"USD": 2.65, "EUR": 2.95}


def d_(s):
    return date.fromisoformat(str(s)[:10])


def days(a, b):
    x, y = d_(a), d_(b)
    return [(x + timedelta(days=k)).isoformat() for k in range((y - x).days + 1)]


def gel(p, cur):
    return p if cur == "GEL" else (p * FX.get(cur, 0) if FX.get(cur) else None)


def q(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def block(stays, rt, a, b, units):
    """Bookings MADE in a..b (booking date) and the nights they hold, price per night in lari, plus nights actually occupied inside a..b."""
    made = [s for s in stays if s["rt"] == rt and s.get("created") and a <= s["created"] <= b]
    nights = sum((d_(s["checkout"]) - d_(s["checkin"])).days for s in made)
    prices = [x for x in (gel(s["per_night"], s.get("currency") or "GEL") for s in made if s.get("per_night")) if x]
    income = sum(x * (d_(s["checkout"]) - d_(s["checkin"])).days for x, s in ((gel(s["per_night"], s.get("currency") or "GEL"), s) for s in made if s.get("per_night")) if x)
    occ = 0
    for s in stays:
        if s["rt"] != rt:
            continue
        for n in days(max(s["checkin"], a), min((d_(s["checkout"]) - timedelta(days=1)).isoformat(), b)) if s["checkin"] <= b and s["checkout"] > a else []:
            occ += 1
    ndays = len(days(a, b))
    return {"days": ndays, "bookings": len(made), "per7": round(len(made) / ndays * 7, 1), "nights_booked": nights, "avg_gel": round(sum(prices) / len(prices)) if prices else None,
            "income_gel": round(income), "occupied_nights": occ, "occupancy": round(occ / (units * ndays), 2)}


def main():
    db = ps.init_db()
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    today = now.date().isoformat()
    repo_config = json.load(open(os.path.join(ROOT, "config.json")))
    rules, settings = ps.load_rules(db, repo_config)
    live_rts = live.live_room_types(rules, settings)
    cfg = ps.build_config(rules, settings, {})
    stays = sc.priced_stays(db, today, back_days=460)
    print(f"READ-ONLY. Now {now:%Y-%m-%d %H:%M}. Stays loaded (confirmed): {len(stays)}; first check-in in the data {min(s['checkin'] for s in stays)}.\n")

    print("=" * 100 + "\n(5) ORBE_2 MINIMUM TEST\n" + "=" * 100)
    tests = [x.to_dict() or {} for x in db.collection("pricing_changes").where("type", "==", "owner_test").stream()]
    t2 = [t for t in tests if (t.get("test") or {}).get("room") == "ORBE_2"]
    for t in t2:
        tt = t["test"]
        print(f"Mark in the history: {tt.get('name')} | {tt.get('from')} to {tt.get('to')} | closed: {tt.get('closed')} | paths changed: {len(tt.get('paths') or {})}")
        for k, (o, n) in sorted((tt.get("paths") or {}).items())[:20]:
            print(f"   {k}: {o:g} -> {n:g}")
    start = (t2[0]["test"]["from"] if t2 else "2026-11-21")
    end = (t2[0]["test"]["to"] if t2 else "2026-12-12")
    b_from, b_to = (d_(start) - timedelta(days=21)).isoformat(), (d_(start) - timedelta(days=1)).isoformat()
    print(f"\nBefore: {b_from} to {b_to} (21 days)   During: {start} to {end} ({len(days(start, end))} days). 'Bookings' = made in that period; 'occupied' = nights guests actually slept in the period.")
    for rt in ("ORBE_2", "ORBE_1"):
        u = live_rts[rt]["units"]
        a, b = block(stays, rt, b_from, b_to, u), block(stays, rt, start, end, u)
        print(f"   {rt} ({u} unit{'s' if u > 1 else ''}):")
        print(f"      before : {a['bookings']} bookings ({a['per7']} a week), {a['nights_booked']} nights booked, average {a['avg_gel']} lari a night, income booked {a['income_gel']} lari, occupied {a['occupied_nights']} nights ({a['occupancy']:.0%})")
        print(f"      during : {b['bookings']} bookings ({b['per7']} a week), {b['nights_booked']} nights booked, average {b['avg_gel']} lari a night, income booked {b['income_gel']} lari, occupied {b['occupied_nights']} nights ({b['occupancy']:.0%})")
    # engine price level on the room in the two periods (written prices)
    for rt in ("ORBE_2",):
        for label, (a, b) in (("before", (b_from, b_to)), ("during", (start, end))):
            ev = []
            for dd in days(a, b):
                ev += [x.to_dict() or {} for x in db.collection("pmslog_price_events").where("day", "==", dd).where("rt", "==", rt).where("written", "==", True).stream()]
            drops = sum(1 for e in ev if e.get("new") is not None and e.get("old") is not None and e["new"] < e["old"])
            at_min = len({e["date"] for e in ev if e.get("min") is not None and e["new"] is not None and e["new"] <= e["min"] + 1e-9})
            print(f"   {rt} {label}: {len(ev)} written price changes, {drops} drops, {at_min} different nights written at the minimum")

    print("\n" + "=" * 100 + "\n(4) JANUARY-FEBRUARY, small rooms: last year against the settings now\n" + "=" * 100)
    # calibration: paid per night against the list price on the booking day (stays made 1 Nov - today)
    print("Paid per night against the list price on the day it was booked (stays booked since 1 Nov; 1.00 = paid the list price):")
    calib = {}
    for rt in ("XCV_1", "XCV_2", "ORBE_1", "ORBE_2", "VGL_AP", "VGL_ST", "BIG_APT"):
        for cur in ("GEL", "USD"):
            ratios = []
            for s in stays:
                if s["rt"] != rt or not s.get("created") or s["created"] < "2026-11-01" or (s.get("currency") or "GEL") != cur or not s.get("per_night") or s["created"] > s["checkin"]:
                    continue
                snap = db.collection("pmslog_snapshots").document(f"{s['created']}_{rt}").get()
                if not snap.exists:
                    continue
                list_p = (((snap.to_dict() or {}).get("nights") or {}).get(s["checkin"]) or {}).get(cur)
                if list_p:
                    ratios.append(s["per_night"] / list_p)
            if len(ratios) >= 3:
                calib[(rt, cur)] = statistics.median(ratios)
                print(f"   {rt} {cur}: median {statistics.median(ratios):.2f} (from {len(ratios)} stays, range {min(ratios):.2f}-{max(ratios):.2f})")
    print("\nLast year's check-ins 8 Jan - 28 Feb 2026, by room. 'paid' = booking value / nights, in the stay's own currency. 'now' = min/start/max for those dates today (high season for 8-14 Jan, low for 15 Jan - 28 Feb).")
    wins = (("8-14 Jan", "2026-01-08", "2026-01-14", "2027-01-10"), ("15 Jan-28 Feb", "2026-01-15", "2026-02-28", "2027-01-20"))
    for rt in ("XCV_1", "XCV_2", "ORBE_1", "ORBE_2", "VGL_AP", "VGL_ST", "BIG_APT"):
        u = live_rts[rt]["units"]
        mine = [s for s in stays if s["rt"] == rt]
        print(f"\n-- {rt} ({u} unit{'s' if u > 1 else ''}), stays in the data with a check-in in 2025-12-01 .. 2026-03-01: {sum(1 for s in mine if '2025-12-01' <= s['checkin'] <= '2026-03-01')}; all-time first check-in {min([s['checkin'] for s in mine] or ['-'])}")
        for label, a, b, probe_night in wins:
            nights = collections.Counter()
            paid = {"GEL": [], "USD": [], "EUR": []}
            ns = 0
            for s in mine:
                if s["checkout"] <= a or s["checkin"] > b:
                    continue
                ns += 1
                for n in days(max(s["checkin"], a), min((d_(s["checkout"]) - timedelta(days=1)).isoformat(), b)):
                    nights[n] += 1
                    if s.get("per_night"):
                        paid.setdefault(s.get("currency") or "GEL", []).append(s["per_night"])
            ndays = len(days(a, b))
            season = season_of(probe_night, cfg)
            now_txt = []
            for cur in live_rts[rt].get("currencies", []):
                cell = (((cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}).get(season) or {}
                now_txt.append(f"{cur} {cell.get('min')}/{cell.get('start')}/{cell.get('max')}")
            ptxt = []
            for cur, xs in paid.items():
                if xs:
                    cal = calib.get((rt, cur))
                    ptxt.append(f"{cur}: n={len(xs)} median {statistics.median(xs):.0f} (p25 {q(xs, .25):.0f}, p75 {q(xs, .75):.0f})" + (f", about {statistics.median(xs) / cal:.0f} at list price (paid/list {cal:.2f})" if cal else ""))
            print(f"   {label:13} {ns:2d} stays, {sum(nights.values()):3d} nights sold of {u * ndays} ({sum(nights.values()) / (u * ndays):.0%}) | paid {' | '.join(ptxt) or 'nothing'} | now ({season}) min/start/max {' ; '.join(now_txt)}")
    print("\nJAN-FEB PROBE FINISHED")


if __name__ == "__main__":
    main()
