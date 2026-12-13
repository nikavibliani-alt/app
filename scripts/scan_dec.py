"""
READ-ONLY full scan of the pricing engine since 28 Nov 2026. Writes NOTHING (no MiniHotel price, no Firestore document, no channel push).
Prints counts, rooms, dates and prices only (the logs are public: no guest names, no booking numbers, no keys).

  section 1  rules   the 28 Nov raise rules: raises on mostly-free nights, raises outside the morning run, Maxela units, 20-27 Dec, other rule checks
  section 2  hands   hand edits in MiniHotel ("set by you") since 28 Nov, XCV first: engine price vs your price, booked or not, patterns, still locked
  section 3  xcv     XCV_1 and XCV_2: last 14 and next 30 nights, every change with its rule and reason, min/start/max, bookings, New listing
  section 4  results per room since 28 Nov against the 3 weeks before
  section 5  health  watchdog, runs, channel pushes, sync, cancellations
"""
import collections
import json
import os
import sys
from datetime import date, datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import pricing_shadow as ps  # noqa: E402
import pricing_calm_live as live  # noqa: E402
import idea_scorecard as sc  # noqa: E402
import weekly_numbers as wn  # noqa: E402
from calm_pricing import season_of  # noqa: E402

DAY0 = "2026-11-28"                 # the raise rules went live that evening (first run with them: 22:00)
SINCE_TS = "2026-11-28T19:45"
SPECIAL = ("correction", "own", "newlisting", "fill", "reset", "far_reset", "arrival", "tonight")
SYM = {"GEL": "₾", "USD": "$"}
BUCKETS = [(0, 0, "day of arrival"), (1, 3, "1-3 days"), (4, 7, "4-7 days"), (8, 14, "8-14 days"), (15, 30, "15-30 days"), (31, 60, "31-60 days"), (61, 999, "61+ days")]


def d_(s):
    return date.fromisoformat(str(s)[:10])


def days(a, b):
    x, y = d_(a), d_(b)
    return [(x + timedelta(days=k)).isoformat() for k in range((y - x).days + 1)]


def is_hol(ds):
    md = ds[5:]
    return md >= "12-28" or md <= "01-07"


def is_weekend(ds):
    return d_(ds).weekday() in (4, 5)           # Friday and Saturday nights


def bucket(n):
    for a, b, name in BUCKETS:
        if a <= n <= b:
            return name
    return BUCKETS[0][2] if n < 0 else BUCKETS[-1][2]


def money(v, cur):
    return "-" if v is None else (f"{SYM.get(cur, '')}{v:g}")


def pct(a, b):
    return None if not a or b is None else (b - a) / a


def fp(x):
    return "-" if x is None else f"{x:+.0%}"


class Ctx:
    def __init__(self):
        self.db = ps.init_db()
        self.now = datetime.now(ps.TBILISI).replace(tzinfo=None)
        self.today = self.now.date().isoformat()
        repo_config = json.load(open(os.path.join(ROOT, "config.json")))
        self.rules, self.settings = ps.load_rules(self.db, repo_config)
        self.live_rts = live.live_room_types(self.rules, self.settings)
        self.events_cfg = ps.load_events(self.db)
        self.cfg = ps.build_config(self.rules, self.settings, self.events_cfg)
        self._daily, self._ev, self._stays, self._evd = {}, None, None, {}

    def season(self, ds):
        return season_of(ds, self.cfg)

    def limits(self, rt, cur, ds):
        cell = ((((self.cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}).get(self.season(ds)))
        return cell if isinstance(cell, dict) else {}

    def daily(self, rt, day):
        k = (rt, day)
        if k not in self._daily:
            snap = self.db.collection("pricing_calm_daily").document(f"{day}_{rt}").get()
            self._daily[k] = ((snap.to_dict() or {}).get("dates") or {}) if snap.exists else {}
        return self._daily[k]

    def events(self):
        """Every price event from the day before DAY0 to today (written or blocked)."""
        if self._ev is None:
            out = []
            for dd in days((d_(DAY0) - timedelta(days=1)).isoformat(), self.today):
                out += [x.to_dict() or {} for x in self.db.collection("pmslog_price_events").where("day", "==", dd).stream()]
            self._ev = out
        return self._ev

    def ev_by_date(self, ds):
        if ds not in self._evd:
            self._evd[ds] = sorted([x.to_dict() or {} for x in self.db.collection("pmslog_price_events").where("date", "==", ds).stream()], key=lambda e: str(e.get("ts")))
        return self._evd[ds]

    def stays(self):
        if self._stays is None:
            self._stays = sc.priced_stays(self.db, self.today, back_days=120)
        return self._stays

    def snapshot(self, rt, day):
        snap = self.db.collection("pmslog_snapshots").document(f"{day}_{rt}").get()
        return (snap.to_dict() or {}) if snap.exists else {}


def section(name, fn, ctx):
    print("\n" + "#" * 110 + f"\n# {name}\n" + "#" * 110, flush=True)
    try:
        fn(ctx)
    except Exception as e:                                              # one part failing never stops the others
        import traceback
        print(f"(this part stopped: {type(e).__name__}: {str(e)[:200]})")
        print("".join(traceback.format_exc().splitlines(True)[-4:]))


# ====================================================================================================================
# 1. rules
# ====================================================================================================================

def classify_raise(e, event_dates):
    """(category, allowed) for one written raise."""
    kind, ds = e.get("kind"), e["date"]
    units, avail, dout = e.get("units") or 1, e.get("avail") or 0, e.get("days_out")
    if kind in SPECIAL:
        return f"allowed kind: {kind}", True
    if e.get("hol") or is_hol(ds):
        return "holiday night 28 Dec - 7 Jan (rule unchanged)", True
    if ds in event_dates:
        return "event night", True
    if units >= 2 and avail / units < 0.5:
        return "less than half the units free", True
    if units == 1 and dout is not None and dout > 60:
        return "single unit, night more than 60 days out (start price / Fri-Sat bump)", True
    if units == 1:
        return "VIOLATION: single unit, empty, within 60 days", False
    return "VIOLATION: at least half the units free", False


def sec_rules(c):
    ev = [e for e in c.events() if str(e.get("ts", "")) >= SINCE_TS]
    written = [e for e in ev if e.get("written") and e.get("old") is not None and e.get("new") is not None and abs(e["new"] - e["old"]) > 1e-9]
    raises = [e for e in written if e["new"] > e["old"]]
    drops = [e for e in written if e["new"] < e["old"]]
    event_dates = set(c.events_cfg)
    runs = sorted([r for r in (x.to_dict() or {} for x in c.db.collection("pricing_calm_runs").where("day", ">=", DAY0).stream())], key=lambda r: str(r["ts"]))
    print(f"Window: from {SINCE_TS} (first run with the new rules: 22:00 on 28 Nov) to {c.now:%Y-%m-%d %H:%M}. Runs saved: {len(runs)}. Written price changes: {len(written)} ({len(raises)} raises, {len(drops)} drops).")
    print("\n1a. EVERY RAISE, classified")
    cats = collections.Counter()
    bad = []
    for e in raises:
        cat, ok = classify_raise(e, event_dates)
        if ok and not e.get("main_run") and not e.get("kind") in SPECIAL and not (e.get("hol") or is_hol(e["date"])):
            cat, ok = "VIOLATION: raised outside the morning run", False
        cats[cat] += 1
        if not ok:
            bad.append((e, cat))
    for cat, n in cats.most_common():
        print(f"   {n:4d}  {cat}")
    per_day = collections.Counter((e["day"], bool(e.get("main_run"))) for e in raises)
    print("   raises per day (morning run / other runs): " + ", ".join(f"{d[5:]} {per_day[(d, True)]}/{per_day[(d, False)]}" for d in sorted({k[0] for k in per_day})))
    out_morning = [e for e in raises if not e.get("main_run")]
    print(f"\n1b. RAISES OUTSIDE THE MORNING RUN: {len(out_morning)}; by kind: {dict(collections.Counter(e.get('kind') for e in out_morning))}; "
          f"holiday nights among them: {sum(1 for e in out_morning if e.get('hol') or is_hol(e['date']))}")
    print(f"\n1c. RAISES THAT BREAK THE NEW RULES: {len(bad)}")
    for e, cat in sorted(bad, key=lambda x: (x[0]["day"], x[0]["rt"], x[0]["date"]))[:60]:
        why = (c.daily(e["rt"], e["day"]).get(f"{e['date']}|{e['currency']}") or {}).get("why") or []
        print(f"   {e['day']} {str(e['ts'])[11:16]} {e['rt']} {e['date']} {e['currency']} {e['old']:g}->{e['new']:g} kind={e.get('kind')} free={e.get('avail')}/{e.get('units')} days_out={e.get('days_out')} main_run={e.get('main_run')} :: {cat}")
        print(f"        reason: {' / '.join(str(w) for w in why[-3:])[:220]}")
    # raises per room
    byroom = collections.defaultdict(collections.Counter)
    for e in written:
        byroom[e["rt"]]["raise" if e["new"] > e["old"] else "drop"] += 1
    print("\n   written changes per room (raises / drops): " + ", ".join(f"{rt} {byroom[rt]['raise']}/{byroom[rt]['drop']}" for rt in sorted(byroom)))

    print("\n1d. MAXELA UNITS")
    units_seen = collections.Counter(e.get("units") for e in ev if e.get("rt") == "MAXELA")
    print(f"   units recorded on Maxela price events since the change: {dict(units_seen)}; engine setting now: {c.live_rts['MAXELA']['units']}")
    for dd in (DAY0, "2026-11-29", c.today):
        recs = c.daily("MAXELA", dd)
        print(f"   daily record {dd}: units seen {dict(collections.Counter(r.get('units') for r in recs.values()))}")

    print("\n1e. 20-27 DEC (no longer holidays since 28 Nov evening): price on 28 Nov vs now, per room (price list: lari, Orbe_2 dollars)")
    last_day = c.today
    for rt in sorted(c.live_rts):
        cur = "GEL" if "GEL" in c.live_rts[rt].get("currencies", []) else "USD"
        s0, s1 = c.snapshot(rt, DAY0).get("nights") or {}, c.snapshot(rt, last_day).get("nights") or c.snapshot(rt, (d_(last_day) - timedelta(days=1)).isoformat()).get("nights") or {}
        rows, changes = [], []
        for ds in days("2026-12-20", "2026-12-27"):
            a, b = (s0.get(ds) or {}).get(cur), (s1.get(ds) or {}).get(cur)
            free = (s1.get(ds) or {}).get("free")
            if a and b:
                rows.append((ds, a, b, free))
                changes.append(b / a - 1)
        evs = [e for e in written if e["rt"] == rt and e["currency"] == cur and "2026-12-20" <= e["date"] <= "2026-12-27"]
        r_ = sum(1 for e in evs if e["new"] > e["old"])
        if rows:
            print(f"   {rt}: {len(rows)} nights with a price on both days, average change {sum(changes) / len(changes):+.1%} (lowest {min(changes):+.1%}, highest {max(changes):+.1%}); written changes since: {len(evs) - r_} drops, {r_} raises; "
                  f"nights still empty now: {sum(1 for r in rows if (r[3] or 0) > 0)}")
            print("      " + "  ".join(f"{r[0][5:]} {r[1]:g}->{r[2]:g}" for r in rows))
    holiday_flags = 0
    for rt in c.live_rts:
        for dd in days("2026-11-29", c.today):
            for key, r in c.daily(rt, dd).items():
                ds = key.split("|")[0]
                if r.get("hol") and not is_hol(ds):
                    holiday_flags += 1
    print(f"   nights the engine still treated as a holiday outside 28 Dec - 7 Jan, any day since 29 Nov: {holiday_flags} (should be 0)")

    print("\n1f. OTHER RULE CHECKS")
    below = [e for e in written if e.get("kind") in ("move", "fill", "reset", "far_reset") and e.get("min") is not None and e["new"] < e["min"] - 1e-9]
    above = [e for e in written if e.get("kind") in ("move", "fill", "reset", "far_reset") and e.get("max") is not None and e["new"] > e["max"] + 1e-9]
    print(f"   engine writes below the minimum: {len(below)}, above the maximum: {len(above)}")
    for e in (below + above)[:8]:
        print(f"      {e['day']} {e['rt']} {e['date']} {e['currency']} {e['old']:g}->{e['new']:g} min {e.get('min')} max {e.get('max')} kind {e.get('kind')}")
    late_drop = [e for e in drops if not e.get("main_run") and e.get("kind") == "move"]
    print(f"   ordinary drops (kind move) outside the morning run: {len(late_drop)} (small-room last days / arrival-day steps are other kinds)")
    for e in late_drop[:8]:
        print(f"      {e['day']} {str(e['ts'])[11:16]} {e['rt']} {e['date']} {e['currency']} {e['old']:g}->{e['new']:g} days_out {e.get('days_out')} units {e.get('units')}")
    day_move = collections.defaultdict(list)
    for e in written:
        if e.get("kind") == "move":
            day_move[(e["day"], e["rt"], e["date"], e["currency"])].append(e)
    big = []
    for k, lst in day_move.items():
        lst.sort(key=lambda e: str(e["ts"]))
        a, b = lst[0]["old"], lst[-1]["new"]
        if a and (a - b) / a > 0.151 and (lst[0].get("days_out") or 99) > 3:
            big.append((k, a, b))
    print(f"   nights lowered by more than 15% in one day, more than 3 days before arrival: {len(big)}")
    for k, a, b in sorted(big)[:10]:
        print(f"      {k[0]} {k[1]} {k[2]} {k[3]} {a:g}->{b:g} ({(b - a) / a:+.0%})")
    arr = [e for e in written if e.get("kind") == "arrival"]
    print(f"   arrival-day steps written: {len(arr)}; hours: {dict(collections.Counter(str(e['ts'])[11:13] for e in arr))}")
    tonight = [e for e in written if e.get("kind") == "tonight"]
    print(f"   cancellation (tonight/tomorrow) drops written: {len(tonight)}")
    blocked = collections.Counter()
    for e in ev:
        for b in (e.get("blocked") or [])[:1]:
            blocked[str(b)[:70]] += 1
    print("   most common blocked reasons (decision held back by a rule):")
    for t, n in blocked.most_common(8):
        print(f"      {n:5d}  {t}")


# ====================================================================================================================
# 2. hand edits
# ====================================================================================================================

def hand_edits(c):
    """Nights whose price you changed in MiniHotel since 28 Nov: the first day the engine's own record says 'manual'."""
    out = []
    own_by_night = collections.defaultdict(list)
    for e in c.events():
        if e.get("kind") == "own" and e.get("written"):
            own_by_night[(e["rt"], e["date"], e["currency"])].append(e)
    stays = c.stays()
    for rt in sorted(c.live_rts):
        keys = set()
        recs = {dd: c.daily(rt, dd) for dd in days((d_(DAY0) - timedelta(days=1)).isoformat(), c.today)}
        for dd in recs:
            keys |= set(recs[dd].keys())
        for key in sorted(keys):
            ds, cur = key.split("|")
            first = None
            for dd in days(DAY0, c.today):
                r = (recs.get(dd) or {}).get(key)
                prev = (recs.get((d_(dd) - timedelta(days=1)).isoformat()) or {}).get(key)
                if r and r.get("kind") == "manual" and not (prev and prev.get("kind") == "manual"):
                    first = (dd, r, prev)
                    break
            if not first:
                continue
            dd, r, prev = first
            user = r.get("new") if r.get("new") is not None else r.get("mh")
            eng = prev.get("new") if prev else None
            if eng is None:
                continue
            typed = any(abs((o.get("new") or 0) - (user or 0)) < 0.5 and str(o.get("ts", ""))[:10] >= (d_(dd) - timedelta(days=1)).isoformat() for o in own_by_night.get((rt, ds, cur), []))
            cover = [s for s in stays if s["rt"] == rt and s["checkin"] <= ds < s["checkout"] and s.get("created") and s["created"] >= dd]
            booked = min((s["created"] for s in cover), default=None)
            # later records: did the engine write to the night after the edit? did your price change again?
            later_writes = [e for e in c.events() if e["rt"] == rt and e["date"] == ds and e["currency"] == cur and e.get("written") and str(e.get("ts", ""))[:10] > dd and e.get("kind") not in ("own",)]
            reedits = len({(c.daily(rt, d2).get(key) or {}).get("mh") for d2 in days(dd, c.today) if (c.daily(rt, d2).get(key) or {}).get("kind") == "manual"}) - 1
            out.append({"rt": rt, "date": ds, "cur": cur, "edit_day": dd, "days_before": (d_(ds) - d_(dd)).days, "user": user, "engine": eng,
                        "min": r.get("min"), "max": r.get("max"), "status": (prev or {}).get("status"), "target": (prev or {}).get("target"),
                        "typed_on_page": typed, "booked": booked, "past": ds < c.today, "later_writes": len(later_writes), "reedits": max(0, reedits)})
    return out


def agg(rows, keyf, title):
    g = collections.defaultdict(list)
    for r in rows:
        g[keyf(r)].append(r)
    print(f"   {title}")
    for k in sorted(g, key=lambda x: str(x)):
        L = g[k]
        diffs = [(r["user"] - r["engine"]) / r["engine"] for r in L if r["engine"]]
        lower = sum(1 for r in L if r["user"] < r["engine"] - 1e-9)
        higher = sum(1 for r in L if r["user"] > r["engine"] + 1e-9)
        bk = sum(1 for r in L if r["booked"])
        avg = f"{sum(diffs) / len(diffs):+.0%}" if diffs else "-"
        print(f"      {str(k):28} n={len(L):3d}  you lower {lower:3d} / higher {higher:3d}  average {avg}  booked {bk} of {len(L)}")


def sec_hands(c):
    rows = hand_edits(c)
    page = [r for r in rows if r["typed_on_page"]]
    rows = [r for r in rows if not r["typed_on_page"]]
    print(f"Hand edits found since {DAY0} (first day the engine saw a price it did not write): {len(rows)} night-prices in MiniHotel (plus {len(page)} typed on the pricing page, listed separately, not counted below).")
    print("Engine price = the engine's own price at the end of the day before the edit was seen. Your price = the price MiniHotel held. 'booked' = a stay covering the night with a booking date on or after that day.")
    order = ["XCV_1", "XCV_2"] + [rt for rt in sorted(c.live_rts) if rt not in ("XCV_1", "XCV_2")]
    for rt in order:
        L = sorted([r for r in rows if r["rt"] == rt], key=lambda r: (r["date"], r["cur"]))
        print(f"\n--- {rt}: {len(L)} hand-edited night-prices ---")
        for r in L:
            diff = None if not r["engine"] else (r["user"] - r["engine"]) / r["engine"]
            if r["booked"]:
                bk = f"BOOKED {r['booked'][5:]} (+{(d_(r['booked']) - d_(r['edit_day'])).days}d after the edit)"
            else:
                bk = "NOT booked, night passed" if r["past"] else "not booked yet"
            print(f"   {r['date']} {r['cur']} d-{r['days_before']:<3} edit seen {r['edit_day'][5:]} | engine {money(r['engine'], r['cur'])} -> you {money(r['user'], r['cur'])} ({fp(diff)}) | min {money(r['min'], r['cur'])} max {money(r['max'], r['cur'])} | engine status {r['status']} | {bk}"
                  + (f" | you changed it again {r['reedits']}x" if r["reedits"] else "") + (f" | ENGINE WROTE TO IT AFTERWARDS {r['later_writes']}x" if r["later_writes"] else ""))
    if page:
        print(f"\nTyped on the pricing page (own prices): {len(page)} night-prices, by room: {dict(collections.Counter(r['rt'] for r in page))}")
    print("\n=== PATTERN (hand edits only, typed-on-page excluded) ===")
    print(f"   total {len(rows)}; you lower than the engine {sum(1 for r in rows if r['user'] < r['engine'] - 1e-9)}, higher {sum(1 for r in rows if r['user'] > r['engine'] + 1e-9)}, same {sum(1 for r in rows if abs(r['user'] - r['engine']) < 1e-9)}; "
          f"booked afterwards {sum(1 for r in rows if r['booked'])}; passed and never booked {sum(1 for r in rows if r['past'] and not r['booked'])}; engine wrote to a hand-set night afterwards {sum(1 for r in rows if r['later_writes'])}")
    agg(rows, lambda r: r["rt"], "by room")
    agg(rows, lambda r: c.season(r["date"]), "by season of the night")
    agg(rows, lambda r: bucket(r["days_before"]), "by days before arrival when you edited")
    agg(rows, lambda r: "weekend (Fri/Sat)" if is_weekend(r["date"]) else "weekday", "by weekday or weekend night")
    agg(rows, lambda r: r["cur"], "by price list")
    agg(rows, lambda r: ("engine at/near its minimum" if r["min"] and r["engine"] <= r["min"] * 1.05 else "engine well above minimum"), "was the engine already at its minimum?")
    xcv = [r for r in rows if r["rt"].startswith("XCV")]
    if xcv:
        print("   XCV only:")
        agg(xcv, lambda r: bucket(r["days_before"]), "   by days before arrival")
        agg(xcv, lambda r: r["status"], "   by engine status before the edit")
    print("\n=== STILL LOCKED AS 'SET BY YOU' (engine state, nights from today on) ===")
    for rt in order:
        snap = c.db.collection("pricing_engine_state").document(f"live_{rt}").get()
        data = (snap.to_dict() or {}).get("data", {}) if snap.exists else {}
        lock = [(ds, cur, st) for ds, by in data.items() if ds >= c.today for cur, st in (by or {}).items() if isinstance(st, dict) and st.get("manual_until")]
        nights = sorted({ds for ds, _, _ in lock})
        far = sum(1 for ds in nights if (d_(ds) - d_(c.today)).days > 60)
        print(f"   {rt}: {len(nights)} nights ({len(lock)} night-prices) locked; {far} of them more than 60 days out; next 30 days: {sum(1 for ds in nights if (d_(ds) - d_(c.today)).days <= 30)}")
        if rt.startswith("XCV") and lock:
            for ds, cur, st in sorted(lock)[:60]:
                lim = c.limits(rt, cur, ds)
                print(f"        {ds} {cur} locked at {money(st.get('manual_price'), cur)} (days out {(d_(ds) - d_(c.today)).days}, season {c.season(ds)} min {money(lim.get('min'), cur)} start {money(lim.get('start'), cur)} max {money(lim.get('max'), cur)})")


# ====================================================================================================================
# 3. XCV deep dive
# ====================================================================================================================

def sec_xcv(c):
    past = days((d_(c.today) - timedelta(days=14)).isoformat(), (d_(c.today) - timedelta(days=1)).isoformat())
    nxt = days(c.today, (d_(c.today) + timedelta(days=29)).isoformat())
    stays = c.stays()
    print("MIN / START / MAX per season (price lists: Booking lari, Airbnb dollars):")
    for rt in ("XCV_1", "XCV_2"):
        for cur in ("GEL", "USD"):
            by = ((c.cfg.get("rules") or {}).get(rt) or {}).get(cur) or {}
            print(f"   {rt} {cur}: " + " | ".join(f"{s}: {money(v.get('min'), cur)}/{money(v.get('start'), cur)}/{money(v.get('max'), cur)}" for s, v in sorted(by.items())))
    eng = c.db.collection("pricing_config").document("engine_v2").get().to_dict() or {}
    st = eng.get("settings") or {}
    print("\nROOM SETTINGS:", {rt: {k: v for k, v in (st.get("room_types") or {}).get(rt, {}).items() if k in ("style", "engine", "window_days")} for rt in ("XCV_1", "XCV_2")})
    print("DATE RULES NOW:", [r for r in (st.get("date_rules") or []) if isinstance(r, dict)])
    print("NIGHT AIMS NOW:", [a for a in (st.get("night_aims") or []) if isinstance(a, dict) and str(a.get("rt", "")).startswith("XCV")], "| NIGHT PUSHES NOW:", [a for a in (st.get("night_push") or []) if isinstance(a, dict) and str(a.get("rt", "")).startswith("XCV")])
    print("\nNEW LISTING HISTORY (changes to date rules, newest last):")
    for d in sorted((x.to_dict() or {} for x in c.db.collection("pricing_changes").where("type", "==", "engine_edit").stream()), key=lambda x: str(x.get("ts"))):
        fl = {k: v for k, v in (d.get("fields") or {}).items() if "date_rules" in k}
        if fl:
            print(f"   {str(d.get('ts'))[:16]} {d.get('by')}: {fl}")
    nl = [e for e in c.events() if e.get("kind") == "newlisting" and str(e.get("rt", "")).startswith("XCV")]
    print(f"   New-listing price writes for XCV since {DAY0}: {len(nl)}; nights {len({(e['rt'], e['date']) for e in nl})}; first {min([str(e['ts'])[:16] for e in nl] or ['-'])}, last {max([str(e['ts'])[:16] for e in nl] or ['-'])}")

    print("\nBOOKINGS (booking date, nights, price per night):")
    for rt in ("XCV_1", "XCV_2"):
        L = sorted([s for s in stays if s["rt"] == rt and s.get("created") and s["created"] >= "2026-11-14"], key=lambda s: s["created"])
        print(f"   {rt}: {len(L)} bookings made since 14 Nov")
        for s in L:
            n = (d_(s["checkout"]) - d_(s["checkin"])).days
            print(f"      booked {s['created'][5:]} for {s['checkin']} ({n} night{'s' if n != 1 else ''}, {(d_(s['checkin']) - d_(s['created'])).days} days ahead) at {money(s.get('per_night'), s.get('currency'))} per night")

    print("\nPRICE PATH OF EVERY NIGHT (written changes with the rule and reason; HAND = your edit seen by the engine):")
    hand = {(r["rt"], r["date"], r["cur"]): r for r in hand_edits(c)}
    summary = []
    for rt in ("XCV_1", "XCV_2"):
        for label, ndays in (("PAST 14 NIGHTS", past), ("NEXT 30 NIGHTS", nxt)):
            print(f"\n== {rt} {label} ==")
            for ds in ndays:
                for cur in ("USD", "GEL"):
                    evs = [e for e in c.ev_by_date(ds) if e.get("rt") == rt and e.get("currency") == cur]
                    wr = [e for e in evs if e.get("written")]
                    h = hand.get((rt, ds, cur))
                    cur_rec = c.daily(rt, c.today).get(f"{ds}|{cur}") or c.daily(rt, (d_(c.today) - timedelta(days=1)).isoformat()).get(f"{ds}|{cur}") or {}
                    sold = sorted(s["created"] for s in stays if s["rt"] == rt and s["checkin"] <= ds < s["checkout"] and s.get("created"))
                    lim = c.limits(rt, cur, ds)
                    line = f"{ds} {cur} ({c.season(ds)}{', Fri/Sat' if is_weekend(ds) else ''}, min {money(lim.get('min'), cur)} start {money(lim.get('start'), cur)} max {money(lim.get('max'), cur)}) now {money(cur_rec.get('new'), cur)} status {cur_rec.get('status')} target {cur_rec.get('target') if cur_rec.get('target') is None else round(cur_rec.get('target'), 1)}"
                    line += f" | booked {', '.join(x[5:] for x in sold)}" if sold else " | not booked"
                    print("  " + line)
                    for e in wr:
                        print(f"        {str(e['ts'])[5:16]} {e['old']:g}->{e['new']:g} {str(e.get('kind')):9} d-{e.get('days_out')} free {e.get('avail')}/{e.get('units')} | {str(e.get('reason'))[:110]}")
                    if h:
                        print(f"        HAND edit seen {h['edit_day'][5:]}: engine {money(h['engine'], cur)} -> you {money(h['user'], cur)} ({fp(None if not h['engine'] else (h['user'] - h['engine']) / h['engine'])})")
                    summary.append({"rt": rt, "ds": ds, "cur": cur, "writes": len(wr), "hand": bool(h), "booked": bool(sold), "drops": sum(1 for e in wr if e["new"] < e["old"]), "raises": sum(1 for e in wr if e["new"] > e["old"]),
                                    "price": cur_rec.get("new"), "target": cur_rec.get("target"), "min": lim.get("min"), "status": cur_rec.get("status"), "past": ds < c.today})
    print("\n=== XCV SUMMARY ===")
    for rt in ("XCV_1", "XCV_2"):
        for label, past_flag in (("past 14 nights", True), ("next 30 nights", False)):
            L = [s for s in summary if s["rt"] == rt and s["past"] == past_flag]
            nights = {s["ds"] for s in L}
            print(f"   {rt} {label}: {len(nights)} nights; booked {len({s['ds'] for s in L if s['booked']})}; hand-edited {len({s['ds'] for s in L if s['hand']})}; engine drops {sum(s['drops'] for s in L)}, raises {sum(s['raises'] for s in L)}")
    print("\n   NEXT 30 NIGHTS NOW: engine price against its own target and minimum (price above target means the engine is still stepping down)")
    for rt in ("XCV_1", "XCV_2"):
        rows = [s for s in summary if s["rt"] == rt and not s["past"] and s["price"] and s["target"] and not s["booked"]]
        gap = [(s["price"] / s["target"] - 1) for s in rows]
        print(f"   {rt}: {len(rows)} empty night-prices with a target; average price vs target {sum(gap) / len(gap):+.0%}" if gap else f"   {rt}: none")
        print("      " + "  ".join(f"{s['ds'][5:]}{s['cur'][0]} {s['price']:g}/{s['target']:.0f}({s['status'][:4] if s['status'] else '-'})" for s in rows[:60]))
    blocked = collections.Counter()
    kinds = collections.Counter()
    for e in c.events():
        if str(e.get("rt", "")).startswith("XCV") and str(e.get("ts", "")) >= SINCE_TS:
            kinds[(e.get("kind"), bool(e.get("written")))] += 1
            for b in (e.get("blocked") or [])[:1]:
                blocked[str(b)[:80]] += 1
    print(f"\n   XCV decisions since {DAY0} by kind (written?): {dict(kinds)}")
    print("   XCV decisions held back, by reason:")
    for t, n in blocked.most_common(8):
        print(f"      {n:5d}  {t}")


# ====================================================================================================================
# 4. results
# ====================================================================================================================

def load_period(c, wfrom, wto):
    dd = days(wfrom, wto)
    db = c.db

    def by_day(coll):
        out = []
        for d in dd:
            out += [x.to_dict() or {} for x in db.collection(coll).where("day", "==", d).stream()]
        return out
    be = by_day("pmslog_booking_events")
    return {"price_events": by_day("pmslog_price_events"), "booking_events": be, "runs": [], "watchdog_days": {}, "watchdog_why": {}, "owner_tests": [], "new_listing_rules": [],
            "stays": c.stays(), "fx": dict(c.cfg.get("fx") or wn.FX_DEFAULT), "limits": lambda rt, night: None, "cancel_class": wn.changed_cancellations(db, be),
            "season_changes": [], "season_unmarked": [], "scorecard": {}, "twin_results": [], "events": [], "room_ids": sorted((ps.ROOM_TYPES or {}).keys()), "since": wn.first_log_day(db)}


def sec_results(c):
    A = (DAY0, c.today)
    B = ((d_(DAY0) - timedelta(days=21)).isoformat(), (d_(DAY0) - timedelta(days=1)).isoformat())
    nA, nB = len(days(*A)), len(days(*B))
    stays = c.stays()
    res = {}
    for name, (a, b), n in (("A", A, nA), ("B", B, nB)):
        res[name] = wn.build(load_period(c, a, b), a, b)["rooms"]
    print(f"Period A (since the change): {A[0]} to {A[1]} = {nA} days.   Period B (3 weeks before): {B[0]} to {B[1]} = {nB} days.  Counts below are totals; 'per 7 days' makes them comparable.")
    print("\nBOOKINGS MADE / NIGHTS SOLD / AVERAGE SOLD PRICE (lari, dollars converted) / per 7 days:")
    tot = collections.Counter()
    for rt in sorted(c.live_rts):
        a, b = res["A"].get(rt, {}), res["B"].get(rt, {})
        wa, wb = 7 / nA, 7 / nB
        print(f"   {rt:8} A: {a.get('bookings_made', 0):3d} bookings, {a.get('nights_sold', 0):3d} nights, avg {a.get('avg_sold_price_gel')} | per 7 days {a.get('bookings_made', 0) * wa:.1f} bookings, {a.get('nights_sold', 0) * wa:.1f} nights"
              f"   ||  B: {b.get('bookings_made', 0):3d} bookings, {b.get('nights_sold', 0):3d} nights, avg {b.get('avg_sold_price_gel')} | per 7 days {b.get('bookings_made', 0) * wb:.1f} bookings, {b.get('nights_sold', 0) * wb:.1f} nights")
        for k in ("bookings_made", "nights_sold"):
            tot[("A", k)] += a.get(k, 0)
            tot[("B", k)] += b.get(k, 0)
    print(f"   TOTAL    A: {tot[('A', 'bookings_made')]} bookings, {tot[('A', 'nights_sold')]} nights (per 7 days {tot[('A', 'bookings_made')] * 7 / nA:.1f} / {tot[('A', 'nights_sold')] * 7 / nA:.1f})   ||   B: {tot[('B', 'bookings_made')]} bookings, {tot[('B', 'nights_sold')]} nights (per 7 days {tot[('B', 'bookings_made')] * 7 / nB:.1f} / {tot[('B', 'nights_sold')] * 7 / nB:.1f})")
    print("\nSOLD AT / NEAR MINIMUM, drops, raises per room (A || B):")
    for rt in sorted(c.live_rts):
        a, b = res["A"].get(rt, {}), res["B"].get(rt, {})
        print(f"   {rt:8} drops {a.get('price_drops_written')} (nights {a.get('nights_lowered')}) raises {a.get('price_raises_written')}  ||  drops {b.get('price_drops_written')} (nights {b.get('nights_lowered')}) raises {b.get('price_raises_written')}")
    print("\nLAST-3-DAY AND SAME-DAY DROPS, AND HOW MANY NIGHTS SOLD AFTER THEM (A || B):")
    for rt in sorted(c.live_rts):
        a, b = res["A"].get(rt, {}), res["B"].get(rt, {})
        fa = lambda r: f"last-3: {r.get('last3_price_drops')} drops on {r.get('last3_nights_lowered')} nights, {r.get('last3_nights_lowered_then_booked')} booked after | same-day: {r.get('same_day_price_drops')} drops on {r.get('same_day_nights_lowered')} nights, {r.get('same_day_nights_lowered_then_booked')} booked | cancel tonight/tomorrow lowered {r.get('cancelled_tonight_lowered')}/{r.get('cancelled_tomorrow_lowered')}"   # noqa: E731
        print(f"   {rt:8} {fa(a)}\n            B: {fa(b)}")
    print(f"\nEMPTY NIGHTS IN THE NEXT 14 DAYS (from the saved picture of {c.today}; 'fully empty' = every unit free):")
    for rt in sorted(c.live_rts):
        snap = c.snapshot(rt, c.today) or c.snapshot(rt, (d_(c.today) - timedelta(days=1)).isoformat())
        u = snap.get("units") or c.live_rts[rt]["units"]
        nights = snap.get("nights") or {}
        win = days(c.today, (d_(c.today) + timedelta(days=13)).isoformat())
        fr = [(nights.get(ds) or {}).get("free") for ds in win if (nights.get(ds) or {}).get("free") is not None]
        full = sum(1 for x in fr if x == u)
        print(f"   {rt:8} {u} units: fully empty nights {full} of {len(fr)}; free unit-nights {sum(fr)} of {u * len(fr)} ({sum(fr) / max(1, u * len(fr)):.0%} free)")
    print("\nSOLD AFTER THE LAST DAYS: bookings made 0-3 days before arrival (A || B), by room:")
    for rt in sorted(c.live_rts):
        def late(a, b):
            L = [s for s in stays if s["rt"] == rt and s.get("created") and a <= s["created"] <= b]
            return (sum(1 for s in L if (d_(s["checkin"]) - d_(s["created"])).days <= 3), sum(1 for s in L if (d_(s["checkin"]) - d_(s["created"])).days == 0), len(L))
        la, lb = late(*A), late(*B)
        print(f"   {rt:8} A: {la[0]} of {la[2]} bookings within 3 days of arrival ({la[1]} the same day)  ||  B: {lb[0]} of {lb[2]} ({lb[1]} the same day)")


# ====================================================================================================================
# 5. health
# ====================================================================================================================

def sec_health(c):
    print("WATCHDOG DAYS since 28 Nov:")
    for dd in days(DAY0, c.today):
        s = c.db.collection("pricing_watchdog_days").document(dd).get()
        w = s.to_dict() if s.exists else {}
        print(f"   {dd}: {w.get('status', 'NOT RECORDED')} (last {w.get('last')}) {w.get('reason_counts') or ''} {str(w.get('why') or '')[:230]}")
    runs = sorted([x.to_dict() or {} for x in c.db.collection("pricing_calm_runs").where("day", ">=", DAY0).stream()], key=lambda r: str(r["ts"]))
    print(f"\nPRICING RUNS since 28 Nov: {len(runs)}; not ok {sum(1 for r in runs if not r.get('ok'))}; with alerts {sum(1 for r in runs if r.get('alerts'))}; with stopped rooms {sum(1 for r in runs if r.get('stopped_room_types'))}; paused {sum(1 for r in runs if r.get('paused'))}")
    by_day = collections.defaultdict(list)
    for r in runs:
        by_day[r["day"]].append(r)
    for dd in days(DAY0, c.today):
        L = by_day.get(dd, [])
        hrs = ",".join(str(r["ts"])[11:13] for r in L)
        main = sum(1 for r in L if r.get("main_run"))
        fails = collections.Counter(p for r in L for p in (r.get("failed_portals") or []))
        pend = collections.Counter(p for r in L for p in (r.get("pending_portals") or []))
        print(f"   {dd}: {len(L)} runs at hours [{hrs}] main run {main}; writes {sum(r.get('writes') or 0 for r in L)}; channel push failures {dict(fails) or 'none'}; pending after run {dict(pend) or 'none'}")
        for r in L:
            for a in (r.get("alerts") or [])[:2]:
                print(f"        ALERT {str(r['ts'])[11:16]}: {str(a)[:150]}")
    pend = c.db.collection("pricing_config").document("channel_pending").get().to_dict() or {}
    print(f"\nCHANNEL PUSHES STILL PENDING NOW: {sorted(k for k, v in pend.items() if v) if pend else 'none'}")
    print("\nRESERVATION SYNC:")
    last = list(c.db.collection("reservations").order_by("syncedAt", direction="DESCENDING").limit(1).stream())
    if last:
        t = (last[0].to_dict() or {}).get("syncedAt")
        age = (datetime.now(t.tzinfo) - t).total_seconds() / 60 if hasattr(t, "tzinfo") else None
        print(f"   newest syncedAt on any reservation: {age:.0f} minutes ago" if age is not None else f"   newest syncedAt: {t}")
    be = [x.to_dict() or {} for dd in days(DAY0, c.today) for x in c.db.collection("pmslog_booking_events").where("day", "==", dd).stream()]
    canc = [e for e in be if e.get("event") == "cancellation"]
    cc = wn.changed_cancellations(c.db, be)
    kinds = collections.Counter(wn.cancel_kind(e, cc) for e in canc)
    print(f"   cancellation records since 28 Nov: {len(canc)} -> real {kinds['real']}, changed booking {kinds['changed']}, after the stay {kinds['after_stay']}")
    print(f"   booking records since 28 Nov: {sum(1 for e in be if e.get('event') == 'booking')}")
    print("\nTHE GITHUB RUNS (counts by workflow and result) are read separately.")
    print("SCAN FINISHED")


SECTIONS = {"rules": ("1. RULES SINCE 28 NOV", sec_rules), "hands": ("2. HAND EDITS", sec_hands), "xcv": ("3. XCV DEEP DIVE", sec_xcv),
            "results": ("4. RESULTS PER ROOM", sec_results), "health": ("5. HEALTH", sec_health)}


def main(only=None):
    print(f"READ-ONLY scan of the pricing engine since {DAY0}: nothing is written anywhere.")
    c = Ctx()
    print(f"Now {c.now:%Y-%m-%d %H:%M} Tbilisi. Live rooms: {sorted(c.live_rts)}.")
    for key, (title, fn) in SECTIONS.items():
        if only and key not in only:
            continue
        section(title, fn, c)


if __name__ == "__main__":
    main(sys.argv[1:] or None)
