"""
READ-ONLY scan since 13 Dec 2026 (the XCV speed, outage and hand-price builds went live at 15:34 on 13 Dec). Writes NOTHING.
Prints counts, rooms, dates and prices only (the logs are public: no guest names, no booking numbers, no keys).

  hands    my hand edits since 13 Dec against the 2 weeks before (29 Nov - 12 Dec), XCV first
  fixes    did the 13 Dec XCV fixes work; New Year untouched; hand prices restored after a cancellation
  results  per room, since 13 Dec against the 2 weeks before; empty nights next 14 days; New Year per room
  health   outages, runs, watchdog, the noon alert, the weekly reports of 14-20 and 21-27 Dec
  status   January-February proposals: applied? ready for 8 Jan?
  currency the "Airbnb paid 2.3x list" check
Choose parts with the SCAN_ONLY environment variable (comma separated), for example SCAN_ONLY=hands,fixes.
"""
import collections
import json
import os
import statistics
import sys
from datetime import date, datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, HERE)

import scan_dec as sd  # noqa: E402
import pricing_shadow as ps  # noqa: E402
import weekly_numbers as wn  # noqa: E402
from calm_pricing import season_of  # noqa: E402
from scan_dec import d_, days, money, fp, bucket, is_hol, is_weekend  # noqa: E402

CUT = "2026-12-13"                    # first day with the 13 Dec builds (live from 15:34)
CUT_TS = "2026-12-13T15:34"
BEFORE0 = "2026-11-29"                # the two weeks before: 29 Nov - 12 Dec
BEFORE1 = "2026-12-12"
sd.DAY0 = BEFORE0                     # the hand-edit and event loaders of scan_dec start here
sd.SINCE_TS = f"{BEFORE0}T00:00"
NY = ("2026-12-28", "2027-01-07")
FX = 2.65


def med(xs):
    return statistics.median(xs) if xs else None


def avg(xs):
    return sum(xs) / len(xs) if xs else None


def ptxt(v):
    return "-" if v is None else f"{v:+.1%}"


def snap_nights(c, rt, day):
    s = c.snapshot(rt, day)
    return (s.get("nights") or {}), (s.get("units") or c.live_rts[rt]["units"])


def latest_snap_day(c, rt):
    for back in range(0, 4):
        dd = (d_(c.today) - timedelta(days=back)).isoformat()
        if c.snapshot(rt, dd).get("nights"):
            return dd
    return None


# ======================================================================================================================
# 1. hand edits
# ======================================================================================================================

def sec_hands(c):
    rows = [r for r in sd.hand_edits(c) if not r["typed_on_page"]]
    nB, nA = len(days(BEFORE0, BEFORE1)), len(days(CUT, c.today))
    A = [r for r in rows if r["edit_day"] >= CUT]
    B = [r for r in rows if r["edit_day"] < CUT]
    print(f"Hand edits = a night-price in MiniHotel that the engine did not write (first day its own record says 'manual'). Typed on the pricing page excluded.")
    print(f"Window A (since 13 Dec): {CUT} to {c.today} = {nA} days.  Window B (2 weeks before): {BEFORE0} to {BEFORE1} = {nB} days.")
    print(f"\nTOTAL: A {len(A)} night-prices ({len(A) / nA:.1f} a day, {len(A) * 7 / nA:.0f} a week)   B {len(B)} ({len(B) / nB:.1f} a day, {len(B) * 7 / nB:.0f} a week)")
    for name, L, n in (("A", A, nA), ("B", B, nB)):
        lo = sum(1 for r in L if r["user"] < r["engine"] - 1e-9)
        hi = sum(1 for r in L if r["user"] > r["engine"] + 1e-9)
        dif = [(r["user"] - r["engine"]) / r["engine"] for r in L if r["engine"]]
        bk = sum(1 for r in L if r["booked"])
        print(f"   {name}: you lower {lo}, higher {hi}; average difference {ptxt(avg(dif))}; booked afterwards {bk} of {len(L)}; passed and not booked {sum(1 for r in L if r['past'] and not r['booked'])}")
    print("\nPER ROOM (edits A per week | B per week | A lower/higher | A booked afterwards):")
    order = ["XCV_1", "XCV_2"] + [rt for rt in sorted(c.live_rts) if rt not in ("XCV_1", "XCV_2")]
    for rt in order:
        a = [r for r in A if r["rt"] == rt]
        b = [r for r in B if r["rt"] == rt]
        print(f"   {rt:8} A {len(a):3d} ({len(a) * 7 / nA:4.1f}/wk)   B {len(b):3d} ({len(b) * 7 / nB:4.1f}/wk)   A lower {sum(1 for r in a if r['user'] < r['engine'] - 1e-9)} / higher {sum(1 for r in a if r['user'] > r['engine'] + 1e-9)}   A booked {sum(1 for r in a if r['booked'])}")
    print(f"\n=== EVERY HAND EDIT SINCE 13 DEC (A), XCV first. Engine = engine's price before the edit; you = your price; d-N = days before arrival when you edited ===")
    for rt in order:
        L = sorted([r for r in A if r["rt"] == rt], key=lambda r: (r["date"], r["cur"]))
        print(f"\n--- {rt}: {len(L)} ---")
        for r in L:
            diff = None if not r["engine"] else (r["user"] - r["engine"]) / r["engine"]
            if r["booked"]:
                bk = f"BOOKED {r['booked'][5:]} (+{(d_(r['booked']) - d_(r['edit_day'])).days}d after the edit)"
            else:
                bk = "NOT booked, night passed" if r["past"] else "not booked yet"
            print(f"   {r['date']} {r['cur']} d-{r['days_before']:<3} seen {r['edit_day'][5:]} | engine {money(r['engine'], r['cur'])} -> you {money(r['user'], r['cur'])} ({fp(diff)}) | {c.season(r['date'])} min {money(r['min'], r['cur'])} | {bk}"
                  + (f" | engine wrote to it afterwards {r['later_writes']}x" if r["later_writes"] else ""))

    print("\n=== WHERE THE ENGINE IS STILL TOO HIGH (your edits since 13 Dec that went LOWER; room, season, days before arrival) ===")
    low = [r for r in A if r["user"] < r["engine"] - 1e-9]
    g = collections.defaultdict(list)
    for r in low:
        g[(r["rt"], c.season(r["date"]), bucket(r["days_before"]))].append(r)
    for k, L in sorted(g.items(), key=lambda kv: -len(kv[1]))[:25]:
        d = [(r["user"] - r["engine"]) / r["engine"] for r in L]
        print(f"   {k[0]:7} {k[1]:10} {k[2]:15} n={len(L):2d} average {ptxt(avg(d))}  booked {sum(1 for r in L if r['booked'])} of {len(L)}  engine at/near its minimum: {sum(1 for r in L if r['min'] and r['engine'] <= r['min'] * 1.05)}")
    for title, keyf in (("by room", lambda r: r["rt"]), ("by season", lambda r: c.season(r["date"])), ("by days before arrival", lambda r: bucket(r["days_before"])),
                        ("by price list", lambda r: r["cur"]), ("A vs B: edits by days before arrival (A)", None)):
        if keyf is None:
            continue
        print(f"   -- A, {title}")
        sd.agg(A, keyf, title)
    print("   -- B (2 weeks before), by days before arrival")
    sd.agg(B, lambda r: bucket(r["days_before"]), "by days before arrival")
    print("   -- B (2 weeks before), by room")
    sd.agg(B, lambda r: r["rt"], "by room")


# ======================================================================================================================
# 2. did the 13 Dec fixes work
# ======================================================================================================================

def drift(c, rt, cur, d0, d1, hi_days=60):
    """Price change on nights that were fully empty on both pictures (not holiday nights, within hi_days of d1)."""
    n0, u = snap_nights(c, rt, d0)
    n1, _ = snap_nights(c, rt, d1)
    out = []
    for ds, x1 in n1.items():
        if ds < d1 or (d_(ds) - d_(d1)).days > hi_days or is_hol(ds):
            continue
        x0 = n0.get(ds)
        if not x0 or not x0.get(cur) or not x1.get(cur) or x0.get("free") != u or x1.get("free") != u:
            continue
        out.append(x1[cur] / x0[cur] - 1)
    return out


def sec_fixes(c):
    print("SETTINGS NOW (price lists: Booking lari, Airbnb dollars; min/start/max by season):")
    for rt in ("XCV_1", "XCV_2"):
        for cur in ("GEL", "USD"):
            by = ((c.cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}
            print(f"   {rt} {cur}: " + " | ".join(f"{s}: {money(v.get('min'), cur)}/{money(v.get('start'), cur)}/{money(v.get('max'), cur)}" for s, v in sorted(by.items())))
    eng = c.db.collection("pricing_config").document("engine_v2").get().to_dict() or {}
    st = eng.get("settings") or {}
    rts = st.get("room_types") or {}
    print("   room settings:", {rt: {k: v for k, v in (rts.get(rt) or {}).items() if k in ("style", "dead_zone_abs", "engine", "window_days")} for rt in ("XCV_1", "XCV_2", "ORBE_2")})
    print("   date rules:", [r for r in (st.get("date_rules") or []) if isinstance(r, dict)])

    c0 = c.today
    end = {rt: latest_snap_day(c, rt) for rt in c.live_rts}
    print(f"\n--- A. DID PRICES MOVE DOWN ON EMPTY NIGHTS? Nights fully empty on both pictures, not holiday nights, within 60 days. 'A' = picture of {BEFORE1} against the newest picture; 'B' = {BEFORE0} against {BEFORE1}.")
    print("    (the two windows cover different dates and seasons, so compare the PER-DAY rate, not the totals)")
    for rt in ["XCV_1", "XCV_2"] + [x for x in sorted(c.live_rts) if x not in ("XCV_1", "XCV_2")]:
        e1 = end[rt]
        for cur in c.live_rts[rt].get("currencies", []):
            if not e1:
                print(f"   {rt} {cur}: no picture")
                continue
            a = drift(c, rt, cur, BEFORE1, e1)
            b = drift(c, rt, cur, BEFORE0, BEFORE1)
            da, db_ = max(1, (d_(e1) - d_(BEFORE1)).days), len(days(BEFORE0, BEFORE1)) - 1
            fa = f"A: {len(a):3d} nights, average {ptxt(avg(a))} in {da} days ({ptxt(avg(a) / da if a else None)} a day), lower {sum(1 for x in a if x < -0.001)}, same {sum(1 for x in a if abs(x) <= 0.001)}, higher {sum(1 for x in a if x > 0.001)}"
            fb = f"B: {len(b):3d} nights, average {ptxt(avg(b))} in {db_} days ({ptxt(avg(b) / db_ if b else None)} a day), lower {sum(1 for x in b if x < -0.001)}, same {sum(1 for x in b if abs(x) <= 0.001)}, higher {sum(1 for x in b if x > 0.001)}"
            print(f"   {rt:7} {cur}  {fa}   ||   {fb}")

    print("\n--- B. PRICE DROPS WRITTEN (kind 'move'), A since 13 Dec 15:34 against B (29 Nov - 13 Dec 15:34); per 7 days; step sizes")
    evs = [e for e in c.events() if e.get("written") and e.get("old") is not None and e.get("new") is not None]
    tsA = [e for e in evs if str(e.get("ts")) >= CUT_TS]
    tsB = [e for e in evs if f"{BEFORE0}T00:00" <= str(e.get("ts")) < CUT_TS]
    nA = (datetime.fromisoformat(f"{c.today}T{c.now:%H:%M}") - datetime.fromisoformat(CUT_TS)).total_seconds() / 86400
    nB = (datetime.fromisoformat(CUT_TS) - datetime.fromisoformat(f"{BEFORE0}T00:00")).total_seconds() / 86400
    for rt in ["XCV_1", "XCV_2"] + [x for x in sorted(c.live_rts) if x not in ("XCV_1", "XCV_2")]:
        def stat(L, n):
            d = [e for e in L if e["rt"] == rt and e.get("kind") == "move" and e["new"] < e["old"]]
            small = [e for e in d if abs(e["new"] - e["old"]) <= (5 if e["currency"] == "GEL" else 1) + 1e-9]
            steps = [(e["new"] - e["old"]) / e["old"] for e in d if e["old"]]
            r_ = [e for e in L if e["rt"] == rt and e.get("kind") == "move" and e["new"] > e["old"]]
            return f"{len(d) / n * 7:5.1f} drops/wk, small steps (<= 5 lari / 1 dollar) {len(small) / n * 7:4.1f}/wk, average step {ptxt(avg(steps))}, raises {len(r_) / n * 7:4.1f}/wk"
        print(f"   {rt:7} A {stat(tsA, nA)}   ||   B {stat(tsB, nB)}")

    print("\n--- C. THREE EXAMPLE NIGHTS (XCV, empty, still ahead; price path since 13 Dec, with the rule and reason) ---")
    stays = c.stays()
    cand = []
    for rt in ("XCV_1", "XCV_2"):
        for cur in ("GEL", "USD"):
            by_night = collections.defaultdict(list)
            for e in tsA:
                if e["rt"] == rt and e["currency"] == cur and e["date"] >= c.today and not is_hol(e["date"]):
                    by_night[e["date"]].append(e)
            for ds, L in by_night.items():
                if any(s["rt"] == rt and s["checkin"] <= ds < s["checkout"] for s in stays):
                    continue
                cand.append((sum(1 for e in L if e["new"] < e["old"]), rt, cur, ds))
    cand.sort(reverse=True)
    shown, seen = 0, set()
    for n, rt, cur, ds in cand:
        if (rt, cur) in seen:
            continue
        seen.add((rt, cur))
        n0, _ = snap_nights(c, rt, BEFORE1)
        start = (n0.get(ds) or {}).get(cur)
        lim = c.limits(rt, cur, ds)
        d_out = (d_(ds) - d_(c.today)).days
        print(f"\n   {rt} {cur} night {ds} ({c.season(ds)}{', Fri/Sat' if is_weekend(ds) else ''}, {d_out} days ahead, min {money(lim.get('min'), cur)} start {money(lim.get('start'), cur)} max {money(lim.get('max'), cur)}); price on {BEFORE1}: {money(start, cur)}; {n} drops since 13 Dec")
        for e in sorted([e for e in c.ev_by_date(ds) if e.get("rt") == rt and e.get("currency") == cur and e.get("written") and str(e.get("ts")) >= CUT_TS], key=lambda e: str(e["ts"])):
            print(f"        {str(e['ts'])[5:16]} {e['old']:g} -> {e['new']:g} {str(e.get('kind')):8} d-{e.get('days_out')} free {e.get('avail')}/{e.get('units')} | {str(e.get('reason'))[:120]}")
        shown += 1
        if shown >= 3:
            break
    if not shown:
        print("   no XCV night with a written change since 13 Dec")
    # a night that did NOT move
    quiet = []
    for rt in ("XCV_1", "XCV_2"):
        e1 = end[rt]
        if not e1:
            continue
        nn, u = snap_nights(c, rt, e1)
        for ds, x in sorted(nn.items()):
            if ds < c.today or (d_(ds) - d_(c.today)).days > 30 or is_hol(ds) or x.get("free") != u:
                continue
            for cur in ("GEL", "USD"):
                if x.get(cur) and not any(e for e in tsA if e["rt"] == rt and e["date"] == ds and e["currency"] == cur):
                    quiet.append((rt, cur, ds, x[cur]))
    print(f"\n   COUNTER-CHECK: empty XCV nights in the next 30 days with NO written change since 13 Dec: {len(quiet)}; first ones: {quiet[:6]}")
    for rt, cur, ds, price in quiet[:3]:
        rec = c.daily(rt, c.today).get(f"{ds}|{cur}") or c.daily(rt, (d_(c.today) - timedelta(days=1)).isoformat()).get(f"{ds}|{cur}") or {}
        lim = c.limits(rt, cur, ds)
        print(f"        {rt} {cur} {ds}: price {money(price, cur)}, status {rec.get('status')}, target {rec.get('target')}, min {money(lim.get('min'), cur)} | why: {' / '.join(str(w) for w in (rec.get('why') or [])[-2:])[:200]}")

    print("\n--- D. NEW YEAR (28 Dec - 7 Jan) UNTOUCHED? Written price changes since 13 Dec 15:34 on those nights, by room ---")
    for rt in ["XCV_1", "XCV_2"] + [x for x in sorted(c.live_rts) if x not in ("XCV_1", "XCV_2")]:
        L = [e for e in tsA if e["rt"] == rt and NY[0] <= e["date"] <= NY[1]]
        kinds = collections.Counter((e.get("kind"), "raise" if e["new"] > e["old"] else "drop") for e in L)
        e1 = end[rt]
        n0, u = snap_nights(c, rt, BEFORE1)
        n1 = snap_nights(c, rt, e1)[0] if e1 else {}
        for cur in c.live_rts[rt].get("currencies", []):
            ch = [(n1[ds][cur] / n0[ds][cur] - 1) for ds in days(max(NY[0], c.today), NY[1]) if ds in n0 and ds in n1 and (n0[ds] or {}).get(cur) and (n1[ds] or {}).get(cur)]
            nz = sum(1 for x in ch if abs(x) > 0.001)
            print(f"   {rt:7} {cur}: price now against {BEFORE1} on still-ahead New Year nights: {len(ch)} nights, {nz} changed, average {ptxt(avg(ch))}"
                  + (f" | written changes since 13 Dec: {dict(kinds)}" if cur == c.live_rts[rt]["currencies"][0] else ""))
    print("   (changes with kind 'own', 'correction', 'arrival', 'tonight' are allowed on New Year nights; 'move' is the engine's ordinary lowering/raising)")

    print("\n--- E. HAND PRICES RESTORED AFTER A CANCELLATION? (single-unit rooms; nights where a hand-set price was released after a booking and then your price came back) ---")
    found, released = [], 0
    for rt in sorted(c.live_rts):
        if c.live_rts[rt]["units"] != 1:
            continue
        recs = {dd: c.daily(rt, dd) for dd in days(BEFORE0, c.today)}
        keys = set()
        for r in recs.values():
            keys |= set(r)
        for key in keys:
            seq = [(dd, recs[dd].get(key) or {}) for dd in sorted(recs) if recs[dd].get(key)]
            rel = [dd for dd, r in seq if any("released after a booking" in str(w) for w in (r.get("why") or []))]
            if rel:
                released += 1
            for rd in rel:
                before = [r for dd, r in seq if dd < rd and r.get("kind") == "manual"]
                after = [(dd, r) for dd, r in seq if dd > rd and r.get("kind") == "manual"]
                if before and after:
                    found.append((rt, key, rd, after[0][0], before[-1].get("new") or before[-1].get("mh"), after[0][1].get("new") or after[0][1].get("mh")))
    print(f"   hand-set nights released after a booking (single-unit rooms, since {BEFORE0}): {released}")
    print(f"   of them set by you again afterwards: {len(found)}")
    for rt, key, rd, ad, p0, p1 in sorted(found)[:15]:
        print(f"      {rt} {key} released {rd[5:]}, set by you again {ad[5:]}: hand price {p0} -> {p1}")
    be = [x.to_dict() or {} for dd in days(CUT, c.today) for x in c.db.collection("pmslog_booking_events").where("day", "==", dd).stream()]
    canc = [e for e in be if e.get("event") == "cancellation" and (c.live_rts.get(e.get("rt")) or {}).get("units") == 1]
    print(f"   cancellations of single-unit rooms since 13 Dec: {len(canc)}; by room {dict(collections.Counter(e.get('rt') for e in canc))}")


# ======================================================================================================================
# 3. results per room
# ======================================================================================================================

def empty14(c, rt, day):
    nn, u = snap_nights(c, rt, day)
    win = days(day, (d_(day) + timedelta(days=13)).isoformat())
    fr = [(nn.get(ds) or {}).get("free") for ds in win if (nn.get(ds) or {}).get("free") is not None]
    if not fr:
        return None
    return {"u": u, "nights": len(fr), "full": sum(1 for x in fr if x == u), "free": sum(fr), "total": u * len(fr)}


def sec_results(c):
    A, B = (CUT, c.today), (BEFORE0, BEFORE1)
    nA, nB = len(days(*A)), len(days(*B))
    res = {k: wn.build(sd.load_period(c, a, b), a, b)["rooms"] for k, (a, b) in (("A", A), ("B", B))}
    print(f"A = {A[0]} to {A[1]} ({nA} days), B = {B[0]} to {B[1]} ({nB} days). 'per week' makes them comparable. Prices: lari; dollar stays converted at the engine's rate (see the currency part: Airbnb needs care).")
    print("\nBOOKINGS MADE / NIGHTS SOLD / AVERAGE SOLD PRICE:")
    tot = collections.Counter()
    for rt in sorted(c.live_rts):
        a, b = res["A"].get(rt, {}), res["B"].get(rt, {})
        print(f"   {rt:8} A: {a.get('bookings_made', 0):3d} bookings ({a.get('bookings_made', 0) * 7 / nA:4.1f}/wk), {a.get('nights_sold', 0):3d} nights ({a.get('nights_sold', 0) * 7 / nA:4.1f}/wk), avg {a.get('avg_sold_price_gel')}"
              f"  ||  B: {b.get('bookings_made', 0):3d} ({b.get('bookings_made', 0) * 7 / nB:4.1f}/wk), {b.get('nights_sold', 0):3d} nights ({b.get('nights_sold', 0) * 7 / nB:4.1f}/wk), avg {b.get('avg_sold_price_gel')}")
        for k in ("bookings_made", "nights_sold"):
            tot[("A", k)] += a.get(k, 0)
            tot[("B", k)] += b.get(k, 0)
    print(f"   TOTAL    A: {tot[('A', 'bookings_made')]} bookings ({tot[('A', 'bookings_made')] * 7 / nA:.1f}/wk), {tot[('A', 'nights_sold')]} nights ({tot[('A', 'nights_sold')] * 7 / nA:.1f}/wk)  ||  B: {tot[('B', 'bookings_made')]} ({tot[('B', 'bookings_made')] * 7 / nB:.1f}/wk), {tot[('B', 'nights_sold')]} nights ({tot[('B', 'nights_sold')] * 7 / nB:.1f}/wk)")
    print("\nEMPTY NIGHTS IN THE NEXT 14 DAYS (from the saved picture of each day; 'fully empty' = every unit free) now, on 13 Dec, on 29 Nov:")
    for rt in sorted(c.live_rts):
        parts = []
        for label, dd in (("now", latest_snap_day(c, rt) or c.today), ("13 Dec", CUT), ("29 Nov", BEFORE0)):
            r = empty14(c, rt, dd)
            parts.append(f"{label}: " + (f"{r['full']} of {r['nights']} fully empty, {r['free']} of {r['total']} unit-nights free ({r['free'] / max(1, r['total']):.0%})" if r else "no picture"))
        print(f"   {rt:8} " + " | ".join(parts))
    print("\nNEW YEAR (28 Dec - 7 Jan) PER ROOM: unit-nights free now and on 13 Dec; bookings made since 13 Dec that cover New Year nights; their average price per night (label currency)")
    stays = c.stays()
    for rt in sorted(c.live_rts):
        u = c.live_rts[rt]["units"]
        now_d = latest_snap_day(c, rt)
        n_now = snap_nights(c, rt, now_d)[0] if now_d else {}
        n_13 = snap_nights(c, rt, CUT)[0]
        win = days(*NY)
        total = u * len(win)
        free_13 = sum((n_13.get(ds) or {}).get("free") or 0 for ds in win if ds in n_13)
        have13 = sum(1 for ds in win if ds in n_13)
        future = [ds for ds in win if ds in n_now]
        free_now = sum((n_now.get(ds) or {}).get("free") or 0 for ds in future)
        past_ny = [ds for ds in win if ds < c.today]
        new_b = [s for s in stays if s["rt"] == rt and s.get("created") and s["created"] >= CUT and s["checkin"] <= NY[1] and s["checkout"] > NY[0]]
        old_b = [s for s in stays if s["rt"] == rt and s.get("created") and s["created"] < CUT and s["checkin"] <= NY[1] and s["checkout"] > NY[0]]
        nn = lambda L: sum(len([ds for ds in win if s["checkin"] <= ds < s["checkout"]]) for s in L)
        pr = collections.defaultdict(list)
        for s in new_b:
            if s.get("per_night"):
                pr[s.get("currency")].append(s["per_night"])
        print(f"   {rt:8} {u} unit(s): on 13 Dec {free_13} of {u * have13} unit-nights free (pictures: {have13} of {len(win)} nights); now {free_now} of {u * len(future)} still-ahead unit-nights free ({len(past_ny)} nights already over)"
              f" | booked before 13 Dec {nn(old_b)} nights, since 13 Dec {len(new_b)} bookings = {nn(new_b)} nights, avg per night " + ", ".join(f"{k}: {avg(v):.0f}" for k, v in pr.items() if v))


# ======================================================================================================================
# 4. health
# ======================================================================================================================

def sec_health(c):
    print("WATCHDOG DAYS since 13 Dec:")
    for dd in days(CUT, c.today):
        s = c.db.collection("pricing_watchdog_days").document(dd).get()
        w = s.to_dict() if s.exists else {}
        print(f"   {dd}: {w.get('status', 'NOT RECORDED')} (last {w.get('last')}) {w.get('reason_counts') or ''} {str(w.get('why') or '')[:230]}")
    runs = sorted([x.to_dict() or {} for x in c.db.collection("pricing_calm_runs").where("day", ">=", CUT).stream()], key=lambda r: str(r["ts"]))
    print(f"\nPRICING RUNS since 13 Dec: {len(runs)}; not ok {sum(1 for r in runs if r.get('ok') is False)}; failed (crashed) {sum(1 for r in runs if r.get('failed'))}; with alerts {sum(1 for r in runs if r.get('alerts'))}; with stopped rooms {sum(1 for r in runs if r.get('stopped_room_types'))}")
    by_day = collections.defaultdict(list)
    for r in runs:
        by_day[r["day"]].append(r)
    gaps = []
    for dd in days(CUT, c.today):
        L = by_day.get(dd, [])
        mains = [r for r in L if r.get("main_run") and r.get("ok") is not False and not r.get("failed")]
        first_main = min((str(r["ts"])[11:16] for r in mains), default=None)
        late = bool(first_main and first_main >= "12:00") or (not first_main and dd < c.today)
        fails = collections.Counter(p for r in L for p in (r.get("failed_portals") or []))
        print(f"   {dd}: {len(L):2d} runs, hours [{','.join(str(r['ts'])[11:13] for r in L)}] | good morning run {first_main or 'NONE'}{'  <-- AFTER NOON OR MISSING' if late else ''} | writes {sum(r.get('writes') or 0 for r in L)}"
              f" | crashed runs {sum(1 for r in L if r.get('failed'))} {[r.get('error') for r in L if r.get('failed')] or ''} | channel push failures {dict(fails) or 'none'}")
        for r in L:
            for a in (r.get("alerts") or [])[:2]:
                print(f"        ALERT {str(r['ts'])[11:16]}: {str(a)[:150]}")
        if L:
            ts = [str(r["ts"]) for r in L]
            gaps.append((dd, min(ts)[11:16], max(ts)[11:16]))
    allts = sorted(str(r["ts"]) for r in runs)
    big = [(allts[i], allts[i + 1], (datetime.fromisoformat(allts[i + 1][:19]) - datetime.fromisoformat(allts[i][:19])).total_seconds() / 3600) for i in range(len(allts) - 1)]
    big = [x for x in big if x[2] >= 7]
    print(f"\nGAPS OF 7 HOURS OR MORE BETWEEN RUNS since 13 Dec: {len(big)}")
    for a, b, h in big:
        print(f"   {a[:16]} -> {b[:16]}  ({h:.1f} h)")
    print("\nTHE MAC HELPER NOW:")
    st = c.db.collection("mac_runner").document("status").get().to_dict() or {}
    print(f"   heartbeat {str(st.get('heartbeatAt'))[:19]} signedIn={st.get('signedIn')} needsSince={str(st.get('needsSince'))[:19]} lastPrices={str((st.get('lastPrices') or {}).get('at'))[:19]} ok={(st.get('lastPrices') or {}).get('ok')}")
    print("\nTHE NOON ALERT (pricing_run_watch/state, written only by the new function):")
    ws = c.db.collection("pricing_run_watch").document("state").get()
    print(f"   {'state exists: ' + json.dumps({k: str(v)[:30] for k, v in (ws.to_dict() or {}).items()}) if ws.exists else 'no state document: the function has never sent or recorded anything'}")
    print("\nWEEKLY REPORTS:")
    docs = [(x.id, x.to_dict() or {}) for x in c.db.collection("pricing_weekly").stream()]
    ids = sorted(i for i, _ in docs)
    print(f"   documents: {ids[-8:]}")
    for i, d in sorted(docs):
        if i < "2026-12-10":
            continue
        print(f"\n   --- {i}: keys {sorted(d)[:30]}")
        for k in ("week_from", "week_to", "from", "to", "checked", "created", "sent", "ts", "model", "problems"):
            if k in d:
                print(f"      {k}: {str(d[k])[:200]}")
        for k, v in d.items():
            if isinstance(v, dict) and k not in ("numbers",):
                print(f"      {k}: dict keys {sorted(v)[:25]}")
            elif isinstance(v, list):
                print(f"      {k}: list of {len(v)}")


# ======================================================================================================================
# 5. status of the January-February proposals
# ======================================================================================================================

def sec_status(c):
    print("RULES NOW (min/start/max by season) for the rooms in the proposals:")
    for rt in ("ORBE_1", "VGL_AP", "XCV_1", "ORBE_2", "VGL_ST", "BIG_APT"):
        for cur in c.live_rts[rt].get("currencies", []):
            by = ((c.cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}
            print(f"   {rt} {cur}: " + " | ".join(f"{s}: {money(v.get('min'), cur)}/{money(v.get('start'), cur)}/{money(v.get('max'), cur)}" for s, v in sorted(by.items())))
    print("\nPROPOSED ON 13 DEC (not applied then): Orbe_1 start USD 35->42, GEL 180->210, GEL high max 280->320; VGL_AP GEL low start 170->150; XCV_1 low min USD 30->28, GEL 120->110.")
    print("\nCHANGES TO THE PRICE RULES SINCE 13 DEC (pricing_changes):")
    docs = sorted((x.to_dict() or {} for x in c.db.collection("pricing_changes").order_by("ts", direction="DESCENDING").limit(120).stream()), key=lambda d: str(d.get("ts")))
    mine = [d for d in docs if str(d.get("ts"))[:10] >= CUT]
    print(f"   {len(mine)} change records since 13 Dec (newest 120 read)")
    for d in mine:
        f = d.get("fields") or {}
        print(f"   {str(d.get('ts'))[:16]} {d.get('type')} by {d.get('by')}: " + "; ".join(f"{k}: {str(v)[:70]}" for k, v in list(f.items())[:6])[:420])
    print("\nSEASONS FOR JANUARY-FEBRUARY NIGHTS (dates from 8 Jan):")
    seas = collections.defaultdict(list)
    for ds in days("2027-01-08", "2027-02-28"):
        seas[c.season(ds)].append(ds)
    for s, L in seas.items():
        print(f"   {s}: {len(L)} nights, {L[0]} ... {L[-1]}")
    print("\nPRICES NOW ON 8 JAN - 28 FEB NIGHTS against the rules (small rooms): nights, median price now, share at the start price (+-1), share below the minimum, share still empty")
    for rt in ("XCV_1", "XCV_2", "ORBE_1", "ORBE_2", "VGL_AP", "VGL_ST", "BIG_APT"):
        e1 = latest_snap_day(c, rt)
        if not e1:
            continue
        nn, u = snap_nights(c, rt, e1)
        for cur in c.live_rts[rt].get("currencies", []):
            for label, a, b in (("8-14 Jan", "2027-01-08", "2027-01-14"), ("15 Jan-28 Feb", "2027-01-15", "2027-02-28")):
                P, atstart, below, empty = [], 0, 0, 0
                for ds in days(a, b):
                    x = nn.get(ds)
                    if not x or not x.get(cur):
                        continue
                    lim = c.limits(rt, cur, ds)
                    P.append(x[cur])
                    atstart += 1 if lim.get("start") and abs(x[cur] - lim["start"]) <= 1 else 0
                    below += 1 if lim.get("min") and x[cur] < lim["min"] - 1e-9 else 0
                    empty += 1 if x.get("free") == u else 0
                if P:
                    print(f"   {rt:7} {cur} {label:14} {len(P):2d} nights, median {med(P):g}, at start {atstart}, below min {below}, fully empty {empty}")


# ======================================================================================================================
# 6. the "Airbnb paid 2.3x list" currency check
# ======================================================================================================================

def sec_currency(c):
    print("Reservations created since 1 Oct: for each channel and each CURRENCY LABEL on the reservation, the value per night (debit / nights) against the dollar list price")
    print("on the booking day (the saved picture; for Booking and Expedia the lari list / 2.65). A ratio near 1 means the debit is really in the labelled currency; near 2.3-2.7 means lari.")
    cal = collections.defaultdict(list)
    cnt = collections.Counter()
    sample_keys = None
    for doc in c.db.collection("reservations").where("creationDate", ">=", "2026-10-01").stream():
        r = doc.to_dict() or {}
        rt = ps.ROOM_CODE_TO_RT.get(r.get("roomCode", ""))
        if not rt or str(r.get("status", "")).upper() not in ps.COUNTED_STATUSES:
            continue
        ci, co, cr = str(r.get("checkin"))[:10], str(r.get("checkout"))[:10], str(r.get("creationDate"))[:10]
        n = (d_(co) - d_(ci)).days
        s = str(r.get("source") or "").lower()
        g = "airbnb" if "airbnb" in s else ("booking" if "booking" in s else ("expedia" if "expedia" in s else "other"))
        label = r.get("currency")
        cnt[(g, label)] += 1
        if g == "airbnb" and sample_keys is None:
            sample_keys = sorted(r.keys())
        if n <= 0 or cr > ci or not r.get("debit"):
            continue
        snap = c.db.collection("pmslog_snapshots").document(f"{cr}_{rt}").get()
        night = (((snap.to_dict() or {}).get("nights") or {}).get(ci) or {}) if snap.exists else {}
        lu = night.get("USD") if g == "airbnb" else (night.get("GEL") / FX if night.get("GEL") else None)
        if lu:
            cal[(g, label)].append(r["debit"] / n / lu)
    print("\nSTAYS BY CHANNEL AND CURRENCY LABEL:", dict(sorted(cnt.items(), key=lambda kv: str(kv[0]))))
    print("RESERVATION FIELD NAMES (one Airbnb stay):", sample_keys)
    print("\nVALUE PER NIGHT / DOLLAR LIST PRICE:")
    for k in sorted(cal, key=str):
        v = cal[k]
        if len(v) >= 3:
            q = statistics.quantiles(v, n=4) if len(v) >= 4 else [min(v), med(v), max(v)]
            print(f"   {k[0]:8} label {str(k[1]):4} n={len(v):3d} median {med(v):.2f}  quartiles {q[0]:.2f} / {q[-1]:.2f}  range {min(v):.2f} - {max(v):.2f}")
    ab = [(k, v) for k, v in cal.items() if k[0] == "airbnb"]
    print("\nHOW THE NUMBERS ARE USED (code): weekly_numbers converts a stay's debit to lari with its currency label: dollars x", wn.FX_DEFAULT.get("USD"), "; a lari label stays as it is.")
    print("   So an Airbnb stay labelled USD whose debit is really lari would be counted about 2.65 times too high; one labelled GEL is counted as it is.")
    # which sources feed the profit pages? (static)
    for name in ("internal-profit-shartava.html", "internal-tuka-tracker.html", "internal-venu-tracker.html", "internal-keti-tracker.html"):
        p = os.path.join(ROOT, name)
        if os.path.exists(p):
            t = open(p, encoding="utf-8").read()
            print(f"   {name}: reads 'reservations' collection: {'reservations' in t}; reads debit: {'debit' in t}; reads firestore at all: {'firestore' in t.lower()}")


# ======================================================================================================================
# 7. follow-ups: pauses in the XCV drops, hand price restore, the quiet dates after New Year, the weekly reports
# ======================================================================================================================

def sec_fixes2(c):
    print("--- WHY DID THE DROPS PAUSE? Every decision (written or held back) for three XCV nights, 16-29 Dec ---")
    for rt, cur, ds in (("XCV_2", "GEL", "2027-01-27"), ("XCV_2", "USD", "2027-01-23"), ("XCV_1", "USD", "2027-01-12")):
        evs = sorted([e for e in c.ev_by_date(ds) if e.get("rt") == rt and e.get("currency") == cur and "2026-12-16" <= str(e.get("ts"))[:10] <= c.today], key=lambda e: str(e["ts"]))
        print(f"\n   {rt} {cur} {ds}: {len(evs)} decisions")
        last_day = None
        for e in evs:
            day = str(e["ts"])[:10]
            print(f"      {str(e['ts'])[5:16]} {'WRITTEN' if e.get('written') else 'held   '} {e.get('old')}->{e.get('new')} {str(e.get('kind')):8} d-{e.get('days_out')} main={e.get('main_run')} | blocked: {str((e.get('blocked') or [''])[0])[:90]} | {str(e.get('reason'))[:100]}")
    print("\n   DAILY RECORD 'why' for XCV_2 GEL 2027-01-27, one line per day:")
    for dd in days("2026-12-16", c.today):
        r = c.daily("XCV_2", dd).get("2027-01-27|GEL") or {}
        if r:
            print(f"      {dd[5:]} kind={r.get('kind')} new={r.get('new')} target={r.get('target')} status={r.get('status')} | {' / '.join(str(w) for w in (r.get('why') or [])[-2:])[:200]}")

    print("\n--- CANCELLATIONS OF SINGLE-UNIT ROOMS SINCE 13 DEC AND WHAT PRICE THE NIGHTS HAD ---")
    be = [x.to_dict() or {} for dd in days(CUT, c.today) for x in c.db.collection("pmslog_booking_events").where("day", "==", dd).stream()]
    for e in sorted([e for e in be if e.get("event") == "cancellation" and (c.live_rts.get(e.get("rt")) or {}).get("units") == 1], key=lambda e: str(e.get("day"))):
        rt, a, b = e["rt"], e.get("checkin"), e.get("checkout")
        print(f"\n   {rt} stay {a} -> {b} ({e.get('nights')} nights), booked on {e.get('booked_on')}, cancellation seen {e.get('day')}, channel {e.get('channel')}, price per night {e.get('price_per_night')} {e.get('currency')}")
        for ds in days(a, (d_(b) - timedelta(days=1)).isoformat())[:3]:
            for cur in c.live_rts[rt].get("currencies", []):
                seq = []
                for dd in days((d_(e.get("booked_on") or a) - timedelta(days=1)).isoformat(), min(c.today, (d_(e["day"]) + timedelta(days=2)).isoformat())):
                    r = c.daily(rt, dd).get(f"{ds}|{cur}")
                    if r:
                        seq.append(f"{dd[5:]}:{r.get('kind')}/{r.get('mh') if r.get('mh') is not None else r.get('new')}")
                print(f"      night {ds} {cur}: " + " ".join(seq[:14]))
        st = c.db.collection("pricing_engine_state").document(f"live_{rt}").get().to_dict() or {}
        data = (st.get("data") or {})
        for ds in days(a, (d_(b) - timedelta(days=1)).isoformat())[:2]:
            for cur, s_ in ((data.get(ds) or {}).items()):
                if isinstance(s_, dict):
                    print(f"      state now {ds} {cur}: manual_until={'yes' if s_.get('manual_until') else 'no'} hand_price={s_.get('hand_price')} manual_price={s_.get('manual_price')}")


def sec_after(c):
    print("THE QUIET DATES AFTER NEW YEAR: nights from 8 Jan to 28 Feb 2027, per room, from the newest saved picture; plus hand edits and bookings that touch them")
    stays = c.stays()
    hand = [r for r in sd.hand_edits(c) if not r["typed_on_page"] and r["edit_day"] >= CUT and r["date"] >= "2027-01-08"]
    for rt in ["XCV_1", "XCV_2"] + [x for x in sorted(c.live_rts) if x not in ("XCV_1", "XCV_2")]:
        e1 = latest_snap_day(c, rt)
        u = c.live_rts[rt]["units"]
        nn = snap_nights(c, rt, e1)[0] if e1 else {}
        for label, a, b in (("8-31 Jan", "2027-01-08", "2027-01-31"), ("1-28 Feb", "2027-02-01", "2027-02-28")):
            win = [ds for ds in days(a, b) if ds in nn]
            if not win:
                continue
            free = sum((nn[ds] or {}).get("free") or 0 for ds in win)
            full = sum(1 for ds in win if (nn[ds] or {}).get("free") == u)
            cur = c.live_rts[rt]["currencies"][0]
            P = [nn[ds][cur] for ds in win if nn[ds].get(cur)]
            mins = [c.limits(rt, cur, ds).get("min") for ds in win if nn[ds].get(cur)]
            atmin = sum(1 for p, m in zip(P, mins) if m and p <= m * 1.03)
            bk = [s for s in stays if s["rt"] == rt and s.get("created") and s["created"] >= CUT and s["checkin"] <= b and s["checkout"] > a]
            nights_bk = sum(len([ds for ds in win if s["checkin"] <= ds < s["checkout"]]) for s in bk)
            h = [r for r in hand if r["rt"] == rt and a <= r["date"] <= b]
            print(f"   {rt:8} {label:8} {len(win):2d} nights, {free} of {u * len(win)} unit-nights free ({free / (u * len(win)):.0%}), fully empty nights {full}; {cur} median {med(P):g}, at/near minimum {atmin}; bookings made since 13 Dec touching them: {len(bk)} ({nights_bk} nights); hand edits since 13 Dec: {len(h)}"
                  + (f" (average {ptxt(avg([(r['user'] - r['engine']) / r['engine'] for r in h if r['engine']]))})" if h else ""))
    print("\n   HAND EDITS ON NIGHTS FROM 8 JAN (since 13 Dec):")
    for r in sorted(hand, key=lambda r: (r["rt"], r["date"], r["cur"])):
        print(f"      {r['rt']:7} {r['date']} {r['cur']} edited {r['edit_day'][5:]} (d-{r['days_before']}): engine {money(r['engine'], r['cur'])} -> you {money(r['user'], r['cur'])} ({fp((r['user'] - r['engine']) / r['engine'] if r['engine'] else None)}) | {c.season(r['date'])} min {money(r['min'], r['cur'])} | {'BOOKED ' + r['booked'][5:] if r['booked'] else 'not booked yet'}")


def sec_weekly(c):
    for wk in ("2026-W51", "2026-W52"):
        snap = c.db.collection("pricing_weekly").document(wk).get()
        d = snap.to_dict() or {}
        rep = d.get("report") or {}
        print(f"\n=== {wk}: {d.get('from')} to {d.get('to')}, saved {str(d.get('ts'))[:19]}; ai calls {d.get('ai_calls')}; whatsapp {str(d.get('whatsapp'))[:160]}")
        print(f"   report keys: {sorted(rep)}")
        for k in ("headline", "headline_by", "headline_note", "check_headline", "checked"):
            if k in rep:
                print(f"   {k}: {str(rep[k])[:600]}")
        for k in ("worked", "didnt", "upgrades", "edited", "removed", "draft_items"):
            v = rep.get(k)
            if isinstance(v, list):
                print(f"   {k}: {len(v)} item(s)")
                for it in v[:14]:
                    print(f"      - {str(it)[:520]}")
            elif v is not None:
                print(f"   {k}: {str(v)[:300]}")
        nums = d.get("numbers") or {}
        print(f"   numbers keys: {sorted(nums)[:30]}")
        allr = nums.get("all") or {}
        print(f"   numbers.all: " + ", ".join(f"{k}={v}" for k, v in list(allr.items())[:40] if not isinstance(v, (dict, list))))
        rooms = nums.get("rooms") or {}
        a, b = d.get("from"), d.get("to")
        again = wn.build(sd.load_period(c, a, b), a, b)
        print(f"   RECOMPUTED NOW vs STORED (bookings made / nights sold / avg sold price per room):")
        for rt in sorted(c.live_rts):
            st_, re_ = rooms.get(rt, {}), again["rooms"].get(rt, {})
            print(f"      {rt:8} stored {st_.get('bookings_made')}/{st_.get('nights_sold')}/{st_.get('avg_sold_price_gel')}   recomputed {re_.get('bookings_made')}/{re_.get('nights_sold')}/{re_.get('avg_sold_price_gel')}")


def sec_currency2(c):
    print("ABSOLUTE NUMBERS BEHIND THE CHECK. Reservations created since 1 Oct, counted statuses. Per room and channel: median value per night (debit / nights) and the lari and dollar list prices on the booking day.")
    rows = collections.defaultdict(list)
    for doc in c.db.collection("reservations").where("creationDate", ">=", "2026-10-01").stream():
        r = doc.to_dict() or {}
        rt = ps.ROOM_CODE_TO_RT.get(r.get("roomCode", ""))
        if not rt or str(r.get("status", "")).upper() not in ps.COUNTED_STATUSES:
            continue
        ci, co, cr = str(r.get("checkin"))[:10], str(r.get("checkout"))[:10], str(r.get("creationDate"))[:10]
        n = (d_(co) - d_(ci)).days
        s_ = str(r.get("source") or "").lower()
        g = "airbnb" if "airbnb" in s_ else ("booking" if "booking" in s_ else ("expedia" if "expedia" in s_ else "other"))
        if n <= 0 or cr > ci or not r.get("debit"):
            continue
        snap = c.db.collection("pmslog_snapshots").document(f"{cr}_{rt}").get()
        night = (((snap.to_dict() or {}).get("nights") or {}).get(ci) or {}) if snap.exists else {}
        rows[(rt, g)].append({"per": r["debit"] / n, "gel": night.get("GEL"), "usd": night.get("USD"), "cr": cr, "n": n, "label": r.get("currency"), "total": r.get("total")})
    for (rt, g), L in sorted(rows.items()):
        if len(L) < 3:
            continue
        gl = [x["gel"] for x in L if x["gel"]]
        ul = [x["usd"] for x in L if x["usd"]]
        pg = [x["per"] / x["gel"] for x in L if x["gel"]]
        pu = [x["per"] / x["usd"] for x in L if x["usd"]]
        print(f"   {rt:7} {g:8} n={len(L):3d} median per night {med([x['per'] for x in L]):7.1f} | lari list median {med(gl) if gl else '-'} | dollar list median {med(ul) if ul else '-'} | per night / lari list {med(pg) if pg else float('nan'):.2f} | per night / dollar list {med(pu) if pu else float('nan'):.2f}")
    print("   (a per-night value of 2.2 times the dollar list but 0.8 times the lari list means the amount is in lari)")
    sample = [x for (rt, g), L in rows.items() if g == "airbnb" for x in L][:3]
    print("   'total' text on three Airbnb reservations (amount only, no names):", [str(x["total"]) for x in sample], "labels:", [x["label"] for x in sample])

    print("\nWHAT THE WEEKLY NUMBERS DO WITH IT: average sold price per room, as now (every stay labelled USD is multiplied by 2.65) against Airbnb counted as lari. Stays created in each window; simple average per stay.")
    stays = c.stays()
    for name, (a, b) in (("A since 13 Dec", (CUT, c.today)), ("B 29 Nov-12 Dec", (BEFORE0, BEFORE1))):
        print(f"   --- {name}")
        for rt in sorted(c.live_rts):
            L = [x for x in stays if x["rt"] == rt and x.get("created") and a <= x["created"] <= b and x.get("per_night")]
            if not L:
                continue
            now_ = [wn._gel(x["per_night"], x.get("currency"), wn.FX_DEFAULT) for x in L]
            fixed = [(x["per_night"] if "airbnb" in str(x.get("source")) else wn._gel(x["per_night"], x.get("currency"), wn.FX_DEFAULT)) for x in L]
            ab = sum(1 for x in L if "airbnb" in str(x.get("source")))
            now_ = [v for v in now_ if v]
            print(f"      {rt:8} {len(L):2d} stays ({ab} Airbnb): average as now {avg(now_):6.0f}   Airbnb counted as lari {avg(fixed):6.0f}   difference {avg(now_) / avg(fixed) - 1:+.0%}")


def sec_orbe2(c):
    print("ORBE_2: seasonal, or did the lower-minimum test hurt? Reservations (counted statuses and cancelled) for the room, by booking week, plus the empty nights now.")
    rows = []
    for doc in c.db.collection("reservations").where("checkin", ">=", "2026-09-01").stream():
        r = doc.to_dict() or {}
        if ps.ROOM_CODE_TO_RT.get(r.get("roomCode", "")) != "ORBE_2":
            continue
        ci, co, cr = str(r.get("checkin"))[:10], str(r.get("checkout"))[:10], str(r.get("creationDate"))[:10]
        n = (d_(co) - d_(ci)).days
        if n <= 0:
            continue
        rows.append({"ci": ci, "co": co, "cr": cr, "n": n, "status": str(r.get("status", "")).upper(), "src": str(r.get("source") or "").lower()[:10]})
    live = [r for r in rows if r["status"] in ps.COUNTED_STATUSES]
    canc = [r for r in rows if r["status"] == "CANCELLED"]
    print(f"   stays since 1 Sep: {len(live)} counted, {len(canc)} cancelled")
    print("   BOOKINGS MADE PER WEEK (week starting Monday): bookings / nights booked / cancelled stays (by their booking week) / average length")
    wk = collections.defaultdict(lambda: [0, 0, 0])
    for r in rows:
        w = (d_(r["cr"]) - timedelta(days=d_(r["cr"]).weekday())).isoformat()
        if r["status"] in ps.COUNTED_STATUSES:
            wk[w][0] += 1
            wk[w][1] += r["n"]
        elif r["status"] == "CANCELLED":
            wk[w][2] += 1
    for w in sorted(wk):
        if w >= "2026-10-05":
            b, nn, cc = wk[w]
            print(f"      {w}: {b} bookings, {nn} nights, {cc} cancelled, average length {nn / b:.1f}" if b else f"      {w}: 0 bookings, {cc} cancelled")
    print("   NIGHTS SOLD (staying) PER WEEK, counted stays, Monday weeks:")
    sold = collections.Counter()
    for r in live:
        for ds in days(r["ci"], (d_(r["co"]) - timedelta(days=1)).isoformat()):
            sold[(d_(ds) - timedelta(days=d_(ds).weekday())).isoformat()] += 1
    print("      " + "  ".join(f"{w[5:]}:{sold[w]}" for w in sorted(sold) if "2026-10-05" <= w <= "2027-03-01"))
    lead = [(d_(r["ci"]) - d_(r["cr"])).days for r in live if r["cr"] >= "2026-11-01"]
    print(f"   LEAD TIME of bookings made since 1 Nov (days between booking and arrival): median {med(lead)}, share 30+ days ahead {sum(1 for x in lead if x >= 30) / max(1, len(lead)):.0%}, share booked within 7 days of arrival {sum(1 for x in lead if x <= 7) / max(1, len(lead)):.0%}")
    print("\n   RULE CHANGES TOUCHING ORBE_2 (pricing_changes):")
    for d in sorted((x.to_dict() or {} for x in c.db.collection("pricing_changes").order_by("ts", direction="DESCENDING").limit(300).stream()), key=lambda d: str(d.get("ts"))):
        f = {k: v for k, v in (d.get("fields") or {}).items() if "ORBE_2" in k}
        if f:
            print(f"      {str(d.get('ts'))[:16]} {d.get('type')}: " + "; ".join(f"{k}: {str(v)[:60]}" for k, v in list(f.items())[:5]))
    print("   MINIMUMS NOW (USD min/start/max):", {s_: (v.get('min'), v.get('start'), v.get('max')) for s_, v in sorted((((c.cfg.get('rules') or {}).get('ORBE_2') or {}).get('USD') or {}).items())})
    e1 = latest_snap_day(c, "ORBE_2")
    nn_, u = snap_nights(c, "ORBE_2", e1)
    print(f"\n   THE NEXT 21 NIGHTS (picture of {e1}): date | free | price | season min/start | engine status and target")
    for ds in days(c.today, (d_(c.today) + timedelta(days=20)).isoformat()):
        x = nn_.get(ds)
        if not x:
            continue
        lim = c.limits("ORBE_2", "USD", ds)
        rec = c.daily("ORBE_2", c.today).get(f"{ds}|USD") or c.daily("ORBE_2", (d_(c.today) - timedelta(days=1)).isoformat()).get(f"{ds}|USD") or {}
        print(f"      {ds} {'free ' if x.get('free') else 'SOLD '} ${x.get('USD')}  {c.season(ds)} min {lim.get('min')} start {lim.get('start')} | {rec.get('status')} target {rec.get('target')} | {' / '.join(str(w) for w in (rec.get('why') or [])[-1:])[:90]}")
    jan = [ds for ds in days("2027-01-08", "2027-01-31") if ds in nn_]
    print(f"   8-31 Jan: {sum(1 for ds in jan if not nn_[ds].get('free'))} of {len(jan)} nights already sold; 1-28 Feb: {sum(1 for ds in days('2027-02-01', '2027-02-28') if ds in nn_ and not nn_[ds].get('free'))} of 28 sold")


SECTIONS = {"hands": ("1. HAND EDITS", sec_hands), "fixes": ("2. DID THE 13 DEC FIXES WORK", sec_fixes), "results": ("3. RESULTS PER ROOM", sec_results),
            "health": ("4. HEALTH", sec_health), "status": ("5. JANUARY-FEBRUARY STATUS", sec_status), "currency": ("6. CURRENCY CHECK", sec_currency),
            "fixes2": ("7a. PAUSES AND CANCELLATIONS", sec_fixes2), "after": ("7b. QUIET DATES AFTER NEW YEAR", sec_after), "weekly": ("7c. WEEKLY REPORTS", sec_weekly),
            "currency2": ("6b. CURRENCY, ABSOLUTE NUMBERS", sec_currency2),
            "orbe2": ("8. ORBE_2", sec_orbe2)}


def main():
    raw = os.environ.get("SCAN_ONLY") or os.environ.get("NIGHTS") or ""          # the manual workflow's "nights" box can carry the part names
    only = [x.strip() for x in raw.split(",") if x.strip() in SECTIONS]
    print(f"READ-ONLY scan since {CUT}: nothing is written anywhere.")
    c = sd.Ctx()
    print(f"Now {c.now:%Y-%m-%d %H:%M} Tbilisi. Live rooms: {sorted(c.live_rts)}.")
    for key, (title, fn) in SECTIONS.items():
        if only and key not in only:
            continue
        sd.section(title, fn, c)
    print("\nSCAN FINISHED")


if __name__ == "__main__":
    main()
