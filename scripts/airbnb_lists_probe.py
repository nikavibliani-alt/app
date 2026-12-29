"""READ-ONLY check of what the engine pushed to MiniHotel's Airbnb price lists (EUR and *ALL) in the last runs. Writes NOTHING.
Prints rooms, dates and prices only. MiniHotel itself cannot be read from GitHub any more, so the *ALL list is never seen here:
this shows (A) what each recent run wrote per room, (B) whether any night was written twice in one run with different numbers (the one way a single
payload could give EUR and *ALL different numbers), (C) where the EUR list, as saved after the run, no longer holds the number the engine pushed."""
import collections
import os
import sys
from datetime import date, datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pricing_shadow as ps  # noqa: E402

DAYS_BACK = 8


def main():
    db = ps.init_db()
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    today = now.date()
    days = [(today - timedelta(days=k)).isoformat() for k in range(DAYS_BACK, -1, -1)]
    print(f"READ-ONLY: nothing is written. Now {now:%Y-%m-%d %H:%M} Tbilisi. Events of {days[0]} to {days[-1]}.\n")
    ev = []
    for d in days:
        ev += [x.to_dict() or {} for x in db.collection("pmslog_price_events").where("day", "==", d).stream()]
    wr = [e for e in ev if e.get("written") and e.get("old") is not None and e.get("new") is not None]
    runs = sorted({str(e.get("ts")) for e in wr})[-12:]
    print("A. THE LAST 12 RUNS THAT WROTE PRICES: per run, written night-prices per price list (GEL = Booking/Expedia; USD = the Airbnb lists EUR and *ALL, written together)")
    for ts in runs:
        L = [e for e in wr if str(e.get("ts")) == ts]
        gel, usd = [e for e in L if e["currency"] == "GEL"], [e for e in L if e["currency"] == "USD"]
        rooms = collections.Counter(e["rt"] for e in usd)
        print(f"   {ts[:16]}  main={any(e.get('main_run') for e in L)}  GEL {len(gel):3d}  USD {len(usd):3d}  kinds {dict(collections.Counter(e.get('kind') for e in usd))}  Airbnb rooms {dict(sorted(rooms.items()))}")
    print("\n   Per Airbnb room, all runs above together: USD night-prices written / GEL night-prices written / nights written in USD but not GEL / in GEL but not USD")
    for rt in sorted({e["rt"] for e in wr}):
        u = {e["date"] for e in wr if e["rt"] == rt and e["currency"] == "USD" and str(e["ts"]) in runs}
        g = {e["date"] for e in wr if e["rt"] == rt and e["currency"] == "GEL" and str(e["ts"]) in runs}
        nu = sum(1 for e in wr if e["rt"] == rt and e["currency"] == "USD" and str(e["ts"]) in runs)
        ng = sum(1 for e in wr if e["rt"] == rt and e["currency"] == "GEL" and str(e["ts"]) in runs)
        print(f"      {rt:8} USD {nu:4d} | GEL {ng:4d} | only USD {len(u - g):3d} nights | only GEL {len(g - u):3d} nights")

    print("\nB. SAME NIGHT AND PRICE LIST WRITTEN MORE THAN ONCE IN ONE RUN (a payload with two numbers for one night could leave EUR and *ALL different)")
    seen = collections.defaultdict(list)
    for e in wr:
        seen[(str(e["ts"]), e["rt"], e["date"], e["currency"])].append(e["new"])
    dup = {k: v for k, v in seen.items() if len(v) > 1}
    diff = {k: v for k, v in dup.items() if len(set(v)) > 1}
    print(f"   {len(dup)} cases of the same night written twice in one run; {len(diff)} of them with two different numbers")
    for k, v in list(diff.items())[:10]:
        print(f"      {k[0][:16]} {k[1]} {k[2]} {k[3]}: {v}")

    print("\nC. DOES THE EUR LIST STILL HOLD WHAT THE ENGINE LAST PUSHED? (newest saved picture against the engine's latest USD write per night, nights from today on)")
    last = {}
    for e in sorted(wr, key=lambda e: str(e["ts"])):
        if e["currency"] == "USD" and e["date"] >= today.isoformat():
            last[(e["rt"], e["date"])] = e
    rooms = sorted({k[0] for k in last})
    for rt in rooms:
        snap = None
        for back in range(0, 3):
            s = db.collection("pmslog_snapshots").document(f"{(today - timedelta(days=back)).isoformat()}_{rt}").get()
            if s.exists:
                snap = (s.to_dict() or {}).get("nights") or {}
                snap_day = (today - timedelta(days=back)).isoformat()
                break
        if snap is None:
            print(f"   {rt:8} no saved picture")
            continue
        daily = {}
        for back in range(0, 2):
            d = (today - timedelta(days=back)).isoformat()
            x = db.collection("pricing_calm_daily").document(f"{d}_{rt}").get()
            if x.exists:
                daily = (x.to_dict() or {}).get("dates") or {}
                break
        ok = hand = other = 0
        ex = []
        for (r_, ds), e in last.items():
            if r_ != rt:
                continue
            have = (snap.get(ds) or {}).get("USD")
            if have is None:
                continue
            if abs(have - e["new"]) < 0.5:
                ok += 1
            else:
                kind = (daily.get(f"{ds}|USD") or {}).get("kind")
                if kind == "manual":
                    hand += 1
                else:
                    other += 1
                    if len(ex) < 3:
                        ex.append(f"{ds}: pushed {e['new']:g} ({str(e['ts'])[5:16]}, {e.get('kind')}) now {have:g}")
        print(f"   {rt:8} {ok + hand + other:3d} nights checked (picture of {snap_day}): same as pushed {ok}; different and 'set by you' {hand}; different and not hand-set {other}" + (f"  e.g. {'; '.join(ex)}" if ex else ""))
    print("\nD. THE NEWEST RUNS' OWN CHECK OF THE TWO AIRBNB LISTS (saved by the runner since 29 Dec: per room counts, and after the push one real EUR / *ALL pair per room)")
    st = db.collection("mac_runner").document("status").get().to_dict() or {}
    print(f"   Mac helper code version: {st.get('codeVersion')}; last price run {str((st.get('lastPrices') or {}).get('at'))[:19]} (UTC)")
    runs = sorted((x.to_dict() or {} for x in db.collection("pricing_calm_runs").where("day", ">=", (today - timedelta(days=2)).isoformat()).stream()), key=lambda r: str(r.get("ts")))
    with_check = [r for r in runs if r.get("airbnb_lists")]
    print(f"   runs in the last 3 days: {len(runs)}; with the new check: {len(with_check)}")
    for r in with_check[-4:]:
        a = r["airbnb_lists"]
        rooms = a.get("rooms") or {}
        tot = lambda k: sum(x.get(k, 0) for x in rooms.values())   # noqa: E731
        print(f"   {str(r.get('ts'))[:16]} main={r.get('main_run')} urgent={r.get('urgent')} | differ {tot('differ')}: your USD price copied into EUR and the night set by you {tot('adopted_all')}, your EUR price copied into *ALL {tot('copied_eur')}, "
              f"changed in both and different (left as they are) {tot('both_changed')}, no last push known {tot('no_last_push')}, 28 Dec-7 Jan left {tot('new_year')} | capped {a.get('capped')} / hand prices capped {a.get('adopt_capped')} | note: {a.get('note')}")
        for rt, x in sorted(rooms.items()):
            print(f"        {rt:8} checked {x.get('checked')} differ {x.get('differ')} USD-to-EUR {x.get('adopted_all')} EUR-to-*ALL {x.get('copied_eur')} both-changed {x.get('both_changed')} (engine wrote {x.get('with_engine_write')}, missing value {x.get('no_value')})")
        for x in (a.get("both_changed") or [])[:10]:
            print(f"        BOTH CHANGED, LEFT AS THEY ARE: {x}")
        af = a.get("after") or {}
        print(f"      READ BACK AFTER THE PUSH: {af.get('checked')} night(s) checked, {af.get('differ')} still differ {af.get('note') or ''}")
        for rt, x in sorted((af.get('examples') or {}).items()):
            print(f"        {rt:8} {x.get('date')}: EUR {x.get('eur')}  *ALL {x.get('all')}")
        for x in (af.get('differ_nights') or [])[:5]:
            print(f"        STILL DIFFERENT {x}")
    plus_one(db, today, wr)
    print("\nNote: the *ALL list is not in the saved pictures (they keep only GEL and the EUR list), so a difference between EUR and *ALL cannot be seen from here.")
    return 0


def plus_one(db, today, wr):
    """E. WHY DOES THE EUR LIST COME BACK +1? Read only. Compares the saved nightly pictures (EUR list) with what the engine pushed and with the lari price."""
    rooms = sorted({e["rt"] for e in wr if e["currency"] == "USD"})
    days = [(today - timedelta(days=k)).isoformat() for k in range(DAYS_BACK, -1, -1)]
    pics = {}
    for rt in rooms:
        for d in days:
            x = db.collection("pmslog_snapshots").document(f"{d}_{rt}").get()
            if x.exists:
                dd = x.to_dict() or {}
                pics[(rt, d)] = (str(dd.get("ts") or f"{d}T23:59")[:19], dd.get("nights") or {})
    print(f"\nE. WHY DOES THE EUR LIST COME BACK +1? Saved pictures found: {len(pics)} (one per room and day: the start of the day's last run). Writes of the last {DAYS_BACK} days: {len(wr)}.")
    after = collections.Counter()
    by_day, by_kind, by_gel_same, by_room = collections.defaultdict(collections.Counter), collections.defaultdict(collections.Counter), collections.defaultdict(collections.Counter), collections.defaultdict(collections.Counter)
    spont = collections.Counter()
    ex = []
    bucket = lambda d: "same" if abs(d) < 0.5 else ("+1" if abs(d - 1) < 0.5 else ("-1" if abs(d + 1) < 0.5 else ("+2 or more" if d > 0 else "-2 or less")))   # noqa: E731
    for rt in rooms:
        for i in range(len(days) - 1):
            a, b = pics.get((rt, days[i])), pics.get((rt, days[i + 1]))
            if not a or not b:
                continue
            t0, t1 = a[0], b[0]
            usd = collections.defaultdict(list)
            gel = collections.defaultdict(list)
            for e in wr:
                if e["rt"] == rt and t0 <= str(e["ts"])[:19] < t1:
                    (usd if e["currency"] == "USD" else gel)[e["date"]].append(e)
            for ds, cell0 in a[1].items():
                if ds < days[i + 1]:
                    continue
                n0, n1 = (cell0 or {}).get("USD"), ((b[1].get(ds) or {}).get("USD"))
                if n1 is None:
                    continue
                if usd.get(ds):
                    last = sorted(usd[ds], key=lambda e: str(e["ts"]))[-1]
                    d = n1 - last["new"]
                    k = bucket(d)
                    after[k] += 1
                    pday = str(last["ts"])[:10]
                    by_day[pday][k] += 1
                    by_kind[str(last.get("kind"))][k] += 1
                    same_run_gel = any(str(g["ts"]) == str(last["ts"]) for g in gel.get(ds, []))
                    by_gel_same["GEL written in the same run" if same_run_gel else "USD alone"][k] += 1
                    by_room[rt][k] += 1
                    if k == "+1" and len(ex) < 8:
                        g1 = (b[1].get(ds) or {}).get("GEL")
                        ex.append(f"{rt} {ds}: pushed {last['new']:g} ({str(last['ts'])[5:16]} {last.get('kind')}), picture {n1:g}, lari in the picture {g1}")
                elif n0 is not None:
                    k = bucket(n1 - n0)
                    spont[("lari written meanwhile" if gel.get(ds) else "nothing written", k)] += 1
    tot = sum(after.values())
    print(f"   E1. NIGHTS WRITTEN IN USD, picture of the next day against the last number pushed: {tot} nights")
    print("       overall: " + ", ".join(f"{k} {v} ({v / max(1, tot):.0%})" for k, v in sorted(after.items())))
    for title, grp in (("by the day of the push", by_day), ("by kind of write", by_kind), ("lari written in the same run?", by_gel_same), ("by room", by_room)):
        print(f"       {title}:")
        for k in sorted(grp):
            n = sum(grp[k].values())
            print(f"          {str(k):32} n={n:4d}  " + ", ".join(f"{kk} {grp[k][kk]}" for kk in ('same', '+1', '-1', '+2 or more', '-2 or less') if grp[k][kk]))
    print("       examples of +1:")
    for x in ex:
        print("          " + x)
    print("   E2. NIGHTS WITH NO WRITE IN USD BETWEEN TWO PICTURES: did the EUR list change by itself?")
    for src in ("nothing written", "lari written meanwhile"):
        n = sum(v for (a_, b_), v in spont.items() if a_ == src)
        print(f"       {src:24} n={n:5d}  " + ", ".join(f"{b_} {v}" for (a_, b_), v in sorted(spont.items()) if a_ == src and v))
    # E3: is the EUR number a rounding of the lari number? (newest picture, nights from today on)
    print("   E3. IS THE EUR NUMBER DERIVED FROM THE LARI NUMBER? newest picture: share of nights where USD equals the lari price / 2.65 rounded, rounded up, rounded down")
    for rt in rooms:
        last_pic = next((pics[(rt, d)] for d in reversed(days) if (rt, d) in pics), None)
        if not last_pic:
            continue
        r = {"round": 0, "ceil": 0, "floor": 0}
        n = 0
        for ds, c in last_pic[1].items():
            if ds < today.isoformat() or not c.get("GEL") or not c.get("USD"):
                continue
            n += 1
            q = c["GEL"] / 2.65
            r["round"] += abs(c["USD"] - round(q)) < 0.5
            r["ceil"] += abs(c["USD"] - (int(q) + (0 if q == int(q) else 1))) < 0.5
            r["floor"] += abs(c["USD"] - int(q)) < 0.5
        print(f"       {rt:8} {n:3d} nights: USD = GEL/2.65 rounded {r['round'] / max(1, n):.0%}, up {r['ceil'] / max(1, n):.0%}, down {r['floor'] / max(1, n):.0%}")

    print("   E4. THE EARLIER CHECK (C), DONE WITH THE PICTURE'S OWN TIME: for each room's newest picture, only writes made BEFORE the picture are compared with it")
    for rt in rooms:
        key = next(((rt, d) for d in reversed(days) if (rt, d) in pics), None)
        if not key:
            continue
        t_pic, nights = pics[key]
        last = {}
        after_pic = 0
        for e in sorted(wr, key=lambda e: str(e["ts"])):
            if e["rt"] == rt and e["currency"] == "USD" and e["date"] >= key[1]:
                if str(e["ts"])[:19] < t_pic:
                    last[e["date"]] = e
                else:
                    after_pic += 1
        cnt = collections.Counter()
        for ds, e in last.items():
            v = (nights.get(ds) or {}).get("USD")
            if v is not None:
                cnt[bucket(v - e["new"])] += 1
        print(f"       {rt:8} picture {t_pic} ({key[1]}): {sum(cnt.values())} nights written before it: " + ", ".join(f"{k} {v}" for k, v in sorted(cnt.items())) + f" | writes after the picture (not comparable): {after_pic}")
    print("   E5. PICTURE TIMES (XCV_1): " + ", ".join(f"{d[5:]} {pics[('XCV_1', d)][0][5:16]}" for d in days if ("XCV_1", d) in pics))


if __name__ == "__main__":
    sys.exit(main())
