"""READ-ONLY follow-up of scan_dec: settings changed since 28 Nov, hand edits with a stricter booked check, the engine writing to hand-set nights, XCV_2 on 11 Dec,
the outage days, weekly reports. Writes nothing. Prints rooms, dates, prices and counts only."""
import collections
import os
import sys
from datetime import timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scan_dec as s  # noqa: E402

DAY0 = s.DAY0


def main():
    c = s.Ctx()
    print(f"READ-ONLY follow-up. Now {c.now:%Y-%m-%d %H:%M} Tbilisi.")

    print("\n== A. SETTINGS AND RULE CHANGES MADE SINCE 27 NOV (pricing_changes: type, who, what) ==")
    rows = []
    for d in c.db.collection("pricing_changes").stream():
        x = d.to_dict() or {}
        ts = x.get("ts")
        t = ts.isoformat() if hasattr(ts, "isoformat") else str(ts or "")
        if t[:10] >= "2026-11-27":
            rows.append((t, x))
    for t, x in sorted(rows, key=lambda r: r[0]):
        keys = sorted((x.get("fields") or {}).keys())
        print(f"   {t[:16]} {str(x.get('type')):15} by {str(x.get('by'))[:22]:22} {str(x.get('detail'))[:150]} | fields {len(keys)}: {', '.join(k[:50] for k in keys[:4])}")
    print(f"   total changes: {len(rows)}; by type: {dict(collections.Counter(x.get('type') for _, x in rows))}")

    print("\n== B. HAND EDITS, STRICTER 'BOOKED' CHECK ==")
    edits = [r for r in s.hand_edits(c) if not r["typed_on_page"]]
    stays = c.stays()
    cat = collections.defaultdict(collections.Counter)
    xcv_rows = []
    for r in edits:
        cover = [x for x in stays if x["rt"] == r["rt"] and x["checkin"] <= r["date"] < x["checkout"] and x.get("created")]
        before = [x for x in cover if x["created"] < r["edit_day"]]
        real = [x for x in cover if x["created"] >= r["edit_day"] and x["created"] <= x["checkin"]]
        late = [x for x in cover if x["created"] >= r["edit_day"] and x["created"] > x["checkin"]]
        k = "booked after the edit, before arrival" if real else ("stay entered after its check-in day" if late else ("already booked before the edit" if before else ("passed, never booked" if r["past"] else "still open")))
        cat[r["rt"]][k] += 1
        below = r["min"] is not None and r["user"] < r["min"] - 1e-9
        at = r["min"] is not None and abs(r["user"] - r["min"]) < 1e-9
        cat[r["rt"]]["_below_min" if below else ("_at_min" if at else "_above_min")] += 1
        if r["rt"].startswith("XCV"):
            xcv_rows.append((r, k, below))
    for rt in sorted(cat):
        print(f"   {rt:8} {dict(cat[rt])}")
    print("   XCV hand prices against the season minimum:")
    for rt in ("XCV_1", "XCV_2"):
        L = [(r, k, b) for r, k, b in xcv_rows if r["rt"] == rt]
        print(f"      {rt}: {len(L)} edits; below the engine minimum {sum(1 for _, _, b in L if b)}; at the minimum {sum(1 for r, _, b in L if r['min'] is not None and abs(r['user'] - r['min']) < 1e-9)}; above {sum(1 for r, _, b in L if not b and r['min'] is not None and r['user'] > r['min'] + 1e-9)}")
        avgbelow = [(r['min'] - r['user']) / r['min'] for r, _, b in L if b and r['min']]
        print(f"         average gap below the minimum when below: {sum(avgbelow) / len(avgbelow):.0%}" if avgbelow else "         none below")

    print("\n== C. THE ENGINE WRITING TO A HAND-SET NIGHT AFTER THE EDIT (should only happen after a booking released it) ==")
    n = 0
    for r in edits:
        if not r["later_writes"]:
            continue
        evs = [e for e in c.ev_by_date(r["date"]) if e["rt"] == r["rt"] and e["currency"] == r["cur"] and e.get("written") and str(e.get("ts", ""))[:10] > r["edit_day"] and e.get("kind") != "own"]
        for e in evs:
            n += 1
            print(f"   {r['rt']} {r['date']} {r['cur']} edit seen {r['edit_day'][5:]}: engine wrote {str(e['ts'])[5:16]} {e['old']:g}->{e['new']:g} kind={e.get('kind')} free={e.get('avail')}/{e.get('units')} | {str(e.get('reason'))[:90]}")
    print(f"   total engine writes on hand-set nights after the edit: {n}")

    print("\n== D. XCV_2 2026-12-11 (arrival day): the engine record, day by day ==")
    for cur in ("USD", "GEL"):
        for dd in s.days("2026-12-08", "2026-12-12"):
            r = c.daily("XCV_2", dd).get(f"2026-12-11|{cur}")
            if r:
                print(f"   {dd} {cur}: kind={r.get('kind')} mh={r.get('mh')} new={r.get('new')} avail={r.get('avail')} status={r.get('status')} | {' / '.join(str(w) for w in (r.get('why') or [])[-3:])[:230]}")
        st = (c.db.collection("pricing_engine_state").document("live_XCV_2").get().to_dict() or {}).get("data", {}).get("2026-12-11", {}).get(cur, {})
        print(f"   state now {cur}: { {k: v for k, v in st.items() if k in ('manual_until', 'manual_price', 'avail_at_manual', 'last_engine')} }")
    for e in sorted([e for e in c.ev_by_date("2026-12-11") if e["rt"] == "XCV_2"], key=lambda e: str(e["ts"])):
        if str(e.get("ts", ""))[:10] >= "2026-12-08":
            print(f"   event {str(e['ts'])[5:16]} {e['currency']} {e.get('old')}->{e.get('new')} kind={e.get('kind')} written={e.get('written')} free={e.get('avail')}/{e.get('units')} blocked={e.get('blocked')} | {str(e.get('reason'))[:80]}")

    print("\n== E. THE OUTAGE (10-11 Dec) AND WHAT WATCHED IT ==")
    for dd in ("2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"):
        w = c.db.collection("pricing_watchdog_days").document(dd).get().to_dict() or {}
        doc = c.db.collection("pricing_watchdog").document("status").get().to_dict() if dd == "2026-12-11" else None
        print(f"   watchdog day {dd}: status={w.get('status')} last={w.get('last')} issues={str(w.get('issues'))[:160]} why={str(w.get('why'))[:160]}")
    runs = sorted([x.to_dict() or {} for dd in ("2026-12-10", "2026-12-11") for x in c.db.collection("pricing_calm_runs").where("day", "==", dd).stream()], key=lambda r: str(r["ts"]))
    print("   saved pricing runs on 10-11 Dec:", [(str(r["ts"])[5:16], "main" if r.get("main_run") else "-", r.get("writes")) for r in runs])
    snaps = {dd: c.db.collection("pmslog_snapshots").document(f"{dd}_XCV_1").get().exists for dd in s.days("2026-12-08", "2026-12-13")}
    print("   daily picture saved for XCV_1:", snaps)
    exps = {dd: c.db.collection("pmslog_exports").document(dd).get().exists for dd in s.days("2026-12-05", "2026-12-12")}
    print("   history export saved per day:", exps)

    print("\n== F. WEEKLY REPORTS ==")
    try:
        import weekly_show
        weekly_show.main()
    except Exception as e:
        print(f"   (weekly_show stopped: {type(e).__name__}: {str(e)[:150]})")
    print("FOLLOW-UP FINISHED")


if __name__ == "__main__":
    main()
