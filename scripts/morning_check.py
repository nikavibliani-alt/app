"""READ-ONLY check of the first run after 09:00 (default: today, Tbilisi): did the new raise rules hold, did anything odd happen, what do the holiday dates read now.
Prints counts, rooms, dates and prices only. Writes nothing."""
import collections
import json
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pricing_shadow as ps  # noqa: E402

HOLIDAY_MD = ("12-28", "01-07")           # 28 Dec - 7 Jan
SPECIAL = ("correction", "own", "newlisting", "fill", "reset", "far_reset", "arrival", "tonight")


def is_hol(date_str):
    md = date_str[5:]
    return md >= "12-28" or md <= "01-07"


def main(day=None):
    db = ps.init_db()
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    day = day or now.date().isoformat()
    print(f"READ-ONLY morning check for {day}. Now {now:%Y-%m-%d %H:%M} Tbilisi.\n")

    # ---- runs
    runs = sorted([r.to_dict() for r in db.collection("pricing_calm_runs").where("day", "==", day).stream()], key=lambda r: r["ts"])
    print(f"Runs saved today: {len(runs)}")
    for r in runs:
        print(f"  {str(r['ts'])[11:16]} ok={r.get('ok')} main_run={r.get('main_run')} writes={r.get('writes')} corrections={r.get('corrections')} stopped={r.get('stopped_room_types') or 'none'} alerts={len(r.get('alerts') or [])} failed_portals={r.get('failed_portals') or 'none'}")
        for a in (r.get("alerts") or [])[:3]:
            print("      alert:", str(a)[:140])
    morning = [r for r in runs if r.get("main_run")]
    print(f"Morning (main) run found: {'yes, ' + str(morning[0]['ts'])[11:16] if morning else 'NO'}\n")

    # ---- price events
    evs = [x.to_dict() for x in db.collection("pmslog_price_events").where("day", "==", day).where("written", "==", True).stream()]
    ch = [e for e in evs if e.get("old") is not None and e.get("new") is not None and abs(e["new"] - e["old"]) > 1e-9]
    raises = [e for e in ch if e["new"] > e["old"]]
    drops = [e for e in ch if e["new"] < e["old"]]
    print(f"Written price changes today: {len(ch)} ({len(raises)} raises, {len(drops)} drops)")
    by_room = collections.defaultdict(collections.Counter)
    for e in ch:
        by_room[e["rt"]]["raise" if e["new"] > e["old"] else "drop"] += 1
    for rt in sorted(by_room):
        print(f"   {rt}: raises {by_room[rt]['raise']}, drops {by_room[rt]['drop']}")
    bad = []
    for e in raises:
        free_share = (e.get("avail") or 0) / max(1, e.get("units") or 1)
        reason = None
        if e.get("kind") in SPECIAL:
            reason = f"allowed kind {e.get('kind')}"
        elif is_hol(e["date"]):
            reason = "holiday night 28 Dec - 7 Jan"
        elif free_share < 0.5:
            reason = "less than half free"
        elif not e.get("main_run"):
            reason = None
        print(f"   RAISE {e['rt']} {e['date']} {e['currency']} {e['old']:g}->{e['new']:g} kind={e.get('kind')} free={e.get('avail')}/{e.get('units')} days_out={e.get('days_out')} main_run={e.get('main_run')} -> {reason or 'NOT EXPLAINED'}")
        if reason is None:
            bad.append(e)
        elif not e.get("main_run") and not is_hol(e["date"]) and e.get("kind") not in SPECIAL:
            bad.append(e)
    print(f"Raises that break the new rules: {len(bad)}\n")
    drops_outside = [e for e in raises if not e.get("main_run")]
    print(f"Raises outside the morning run: {len(drops_outside)} (allowed only for holiday nights, minimum fixes, own prices, New listing)")

    # ---- drop sizes
    big = [e for e in drops if e["old"] and (e["old"] - e["new"]) / e["old"] > 0.151 and e.get("kind") not in SPECIAL]
    mx = max([((e["old"] - e["new"]) / e["old"]) for e in drops if e["old"]] or [0])
    print(f"Biggest single drop today: {mx:.1%}; ordinary drops above 15%: {len(big)}")
    for e in big[:8]:
        print(f"   {e['rt']} {e['date']} {e['currency']} {e['old']:g}->{e['new']:g} kind={e.get('kind')}")

    # ---- the dates that stopped being holidays
    def span(md, a, b):
        return a <= md <= b
    print("\nNights 20-27 Dec and 8-14 Jan (no longer holidays): changes today per room")
    for rt in sorted({e["rt"] for e in ch} | {"BIG_APT", "MAXELA"}):
        sel = [e for e in ch if e["rt"] == rt and (span(e["date"][5:], "12-20", "12-27") or span(e["date"][5:], "01-08", "01-14"))]
        r_ = sum(1 for e in sel if e["new"] > e["old"])
        if sel:
            avg = sum((e["new"] - e["old"]) / e["old"] for e in sel) / len(sel)
            print(f"   {rt}: {len(sel)} nights changed, {r_} raises, average {avg:+.1%}")
    # holiday flag in the engine's own record
    stale = 0
    held = 0
    for rt in ["BIG_APT", "FREEDOM", "MAXELA", "ORBE_1", "ORBE_2", "ROOMS", "VGL_AP", "VGL_ST", "XCV_1", "XCV_2"]:
        dd = ((db.collection("pricing_calm_daily").document(f"{day}_{rt}").get().to_dict() or {}).get("dates") or {})
        for key, r in dd.items():
            ds = key.split("|")[0]
            if r.get("hol"):
                if is_hol(ds):
                    held += 1
                else:
                    stale += 1
    print(f"Nights the engine still treats as a holiday: {held} (all inside 28 Dec - 7 Jan); outside that range: {stale} (should be 0)")

    # ---- Maxela
    dd = ((db.collection("pricing_calm_daily").document(f"{day}_MAXELA").get().to_dict() or {}).get("dates") or {})
    st = collections.Counter(r.get("status") for k, r in dd.items() if k.endswith("|GEL") and (r.get("avail") or 0) > 0 and (r.get("do") or 99) <= 30)
    print(f"\nMaxela (6 units), empty nights in the next 30 days, status at the last run: {dict(st)}")

    # ---- watchdog
    w = db.collection("pricing_watchdog_days").document(day).get()
    wd = w.to_dict() if w.exists else {}
    print(f"Watchdog today: status={wd.get('status')} last={wd.get('last')} reasons={wd.get('reason_counts') or {}}")
    for line in (wd.get("why") or [])[:5]:
        print("   ", str(line)[:160])

    # ---- the lists
    page = db.collection("pricing_config").document("rules").get().to_dict() or {}
    ov = page.get("dateOverrides")
    ov = list(ov.values()) if isinstance(ov, dict) else (ov or [])
    print("\nHoliday dates saved:", sorted(f"{o['from']}..{o['to']} {o.get('season')}" for o in ov))
    print("Season dates saved:", [f"{r['from']}..{r['to']} {r['season']}" for r in (page.get("seasonRanges") or [])])
    print("MORNING CHECK FINISHED")


if __name__ == "__main__":
    main()
