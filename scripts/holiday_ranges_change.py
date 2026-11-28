"""
Holiday dates: only 28 Dec - 7 Jan count as holidays (every year). 20-27 Dec and 7-14 Jan stop being holidays but stay in High season,
so their prices (minimum, start, maximum) do not change; only the holiday rule goes off for them and the normal rules apply.

  python scripts/holiday_ranges_change.py --dry    # shows the old and new lists, checks that every day keeps its season, then runs the engine
                                                   # on today's real data with the old and the new holiday dates (3 mornings, nothing written)
  python scripts/holiday_ranges_change.py          # backs up pricing_config/rules (read back and checked), writes the new lists, marks the history
  python scripts/holiday_ranges_change.py --undo   # puts the old lists back (from the history mark)

Where the lists live: pricing_config/rules.dateOverrides (the holiday dates, each with a season) and pricing_config/rules.seasonRanges
(the season dates). Both are what the pricing page edits; this writes them the same way and adds the same history lines.
The dry run prints rooms, dates, prices and counts only.
"""
import argparse
import copy
import gzip
import json
import os
import sys
from datetime import datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from calm_pricing import seasons as sn  # noqa: E402
from calm_pricing.config import holiday_ranges, season_of as engine_season  # noqa: E402

# The holiday dates after the change. 7 Jan is its own row so that it stays High season (it was High before) and is still a holiday.
NEW_HOLIDAYS = [{"from": "12-28", "to": "01-06", "season": "new_year"}, {"from": "01-07", "to": "01-07", "season": "high"}]
# The two ranges that stop being holidays and are written into the season dates as High instead.
KEEP_HIGH = [("12-20", "12-27"), ("01-07", "01-14")]
# The three ranges that exist today. Anything else in the list means someone changed it: nothing is changed then.
KNOWN_OLD = {("12-28", "01-06", "new_year"), ("12-20", "12-27", "high"), ("01-07", "01-14", "high")}
NAME = "holiday dates 28 Dec - 7 Jan only"


def _list(raw):
    """A saved list of ranges, whether it is a list or an old-style map."""
    if isinstance(raw, dict):
        raw = list(raw.values())
    return [o for o in (raw or []) if isinstance(o, dict) and o.get("from") and o.get("to")]


def effective(ranges: list, overrides: list) -> dict:
    """Season of every day of the year as the engine and the pricing page see it: holiday dates first, then the season dates."""
    cfg = {"seasons": sn.engine_table(ranges), "date_overrides": overrides}
    return {md: engine_season(f"2024-{md}", cfg) for md in sn.ALL_DAYS}


def rebuild(day_season: dict) -> list:
    """Season dates from a day -> season map: one row per run of days, a run may cross New Year. Days without a season stay without one."""
    out = []
    for season in sn.SEASON_NAMES:
        for run in sn.runs([md for md, s in day_season.items() if s == season]):
            out.append({"from": run[0], "to": run[-1], "season": season})
    out.sort(key=lambda r: sn.INDEX[r["from"]])
    return out


def plan(ranges_now: list, overrides_now: list) -> dict:
    """The new lists and the checks. problems empty = safe."""
    problems = []
    got = {(o["from"], o["to"], o.get("season")) for o in overrides_now}
    if got != KNOWN_OLD and got != {(o["from"], o["to"], o["season"]) for o in NEW_HOLIDAYS}:
        problems.append(f"the holiday dates are not the three ranges I expected ({sorted(got)}); nothing is changed.")
    day = {md: None for md in sn.ALL_DAYS}
    for r in ranges_now:
        for md in sn.days_of(r["from"], r["to"]):
            day[md] = r["season"]
    for a, b in KEEP_HIGH:
        for md in sn.days_of(a, b):
            day[md] = "high"
    new_ranges = rebuild(day)
    new_over = copy.deepcopy(NEW_HOLIDAYS)
    before, after = effective(ranges_now, overrides_now), effective(new_ranges, new_over)
    moved = [md for md in sn.ALL_DAYS if before[md] != after[md]]
    if moved:
        problems.append("these days would change season: " + ", ".join(sn.range_text(g) for g in sn.runs(moved)) + "; nothing is changed.")
    if sn.check(new_ranges) != sn.check(ranges_now):
        problems.append("the new season dates have gaps or overlaps the old ones did not: " + "; ".join(sn.check(new_ranges)))
    cfg = {"date_overrides": new_over}
    hol_days = sorted({md for a, b in holiday_ranges(cfg) for md in sn.days_of(a, b)}, key=sn.INDEX.get)
    return {"new_ranges": new_ranges, "new_overrides": new_over, "problems": problems, "holiday_days": hol_days}


def strings(ranges: list) -> list:
    return [f"{r['from']}..{r['to']} {r['season']}" for r in sorted(ranges, key=lambda r: sn.INDEX[r["from"]])]


def current_lists(db, repo_config):
    page = db.collection("pricing_config").document("rules").get().to_dict() or {}
    raw = page.get("seasonRanges")
    if raw is None:                                           # not saved yet: the engines use config.json's table
        ranges = sn.ranges_from_table(repo_config.get("seasons") or [])
        src = "config.json (nothing saved yet)"
    else:
        ranges, bad = sn.parse(raw)
        if bad:
            raise SystemExit(f"STOPPED: the saved season dates are not valid ({bad[:2]}); nothing changed.")
        src = "pricing_config/rules.seasonRanges"
    return page, ranges, _list(page.get("dateOverrides")), src


def simulate(run_fn, cfg, inventory, reservations, state, today, days=3):
    inv, st, log = copy.deepcopy(inventory), copy.deepcopy(state), []
    for d in range(1, days + 1):
        for h in (4, 9, 13, 16, 22):
            at = datetime.combine(today + timedelta(days=d), datetime.min.time()) + timedelta(hours=h, minutes=1)
            res = run_fn({"now": at, "inventory": inv, "reservations": reservations, "shadow": False, "release_manual": [], "own_prices": {}}, cfg, st)
            st = res["state"]
            for w in res["writes"]:
                c = inv.get(w["rt"], {}).get(w["date"])
                if c is not None:
                    c.setdefault("prices", {})[w["currency"]] = w["price"]
            for x in res["decisions"]:
                if x.get("write"):
                    log.append((d, h, x))
            if d == 1 and h == 9:
                first_morning = {(x["rt"], x["date"], x["currency"]): x for x in res["decisions"]}
    return inv, log, first_morning


def dry_run(db, repo_config, p, ranges_now, overrides_now):
    import pricing_shadow as ps
    import pricing_calm_live as live
    from calm_pricing import run
    rules, settings = ps.load_rules(db, repo_config)
    live_rts = live.live_room_types(rules, settings)
    events = ps.load_events(db)
    s_old = dict(settings)
    s_new = {**settings, "seasons": sn.engine_table(p["new_ranges"]), "date_overrides": p["new_overrides"]}
    cfg_old, cfg_new = ps.build_config(rules, s_old, events), ps.build_config(rules, s_new, events)
    for c in (cfg_old, cfg_new):
        c["room_types"] = live_rts
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    today = now.date()
    from minihotel_auth import get_session_cookie
    days = max([cfg_new["window_days"]] + [int(v.get("window_days") or 0) for v in live_rts.values()])
    inventory = ps.fetch_inventory(get_session_cookie(), today, days, room_types=list(live_rts))
    reservations, _ = ps.load_reservations(db, today)
    state = ps.load_state(db, prefix=live.STATE_PREFIX)
    inv_o, log_o, first_o = simulate(run, cfg_old, inventory, reservations, state, today)
    inv_n, log_n, first_n = simulate(run, cfg_new, inventory, reservations, state, today)
    hol_old = {md for a, b in holiday_ranges(cfg_old) for md in sn.days_of(a, b)}
    hol_new = {md for a, b in holiday_ranges(cfg_new) for md in sn.days_of(a, b)}
    print(f"Engine check: holiday days in the old list {len(hol_old)}, in the new list {len(hol_new)}. Now {now:%Y-%m-%d %H:%M}. Three days of runs (04, 09, 13, 16, 22), nothing selling.\n")
    print("20-27 Dec, empty nights, per room (price list: lari, dollars for Orbe_2). Price now -> after 3 days with the OLD list (holiday rule) | the NEW list (normal rules)")
    sym = {"GEL": "₾", "USD": "$"}
    tot = {"o": 0, "n": 0, "nights": 0}
    for rt in sorted(live_rts):
        cur = "GEL" if "GEL" in live_rts[rt].get("currencies", []) else "USD"
        rows = []
        for d in range(0, 8):
            ds = (datetime(2026, 12, 20) + timedelta(days=d)).date().isoformat()
            c = inventory.get(rt, {}).get(ds)
            if not c or not c.get("avail"):
                continue
            now_p = (c.get("prices") or {}).get(cur)
            po, pn = (inv_o[rt][ds].get("prices") or {}).get(cur), (inv_n[rt][ds].get("prices") or {}).get(cur)
            dn = first_n.get((rt, ds, cur)) or {}
            rows.append((ds, c["avail"], now_p, po, pn, dn.get("status"), dn.get("target"), (dn.get("why") or [""])[-1]))
            tot["nights"] += 1
            tot["o"] += (po or 0) - (now_p or 0)
            tot["n"] += (pn or 0) - (now_p or 0)
        if not rows:
            print(f"  {rt}: no empty night")
            continue
        chg_o = sum(1 for r in rows if r[3] != r[2])
        chg_n = sum(1 for r in rows if r[4] != r[2])
        print(f"  {rt} ({live_rts[rt]['units']} units): {len(rows)} empty nights; nights whose price changes in 3 days: old {chg_o}, new {chg_n}")
        for ds, free, now_p, po, pn, st, tg, why in rows:
            print(f"     {ds[5:]}  free {free}/{live_rts[rt]['units']}  {sym[cur]}{now_p:g} -> old {sym[cur]}{po:g} | new {sym[cur]}{pn:g}   (new: status {st}, target {tg if tg is None else round(tg, 1)}; {why[:90]})")
    print(f"\nAll rooms, 20-27 Dec: {tot['nights']} empty nights; sum of price change in 3 days (in each room's own list, lari and dollars mixed): old {tot['o']:+.0f}, new {tot['n']:+.0f}")
    # raises and drops on those nights
    def count(log):
        r = dr = 0
        for _, _, x in log:
            if x["date"][5:] in {md for md in sn.days_of("12-20", "12-27")}:
                if x["proposed"] > x["current"] + 1e-9:
                    r += 1
                else:
                    dr += 1
        return r, dr
    print(f"Price changes written on 20-27 Dec nights over the 3 days: old {count(log_o)[0]} raises / {count(log_o)[1]} drops; new {count(log_n)[0]} raises / {count(log_n)[1]} drops")
    print("\n8-14 Jan (also stops being a holiday, stays High), empty nights per room: nights whose price changes in 3 days, old list vs new list:")
    for rt in sorted(live_rts):
        cur = "GEL" if "GEL" in live_rts[rt].get("currencies", []) else "USD"
        ds_all = [(datetime(2027, 1, 8) + timedelta(days=d)).date().isoformat() for d in range(7)]
        emp = [ds for ds in ds_all if (inventory.get(rt, {}).get(ds) or {}).get("avail")]
        co = sum(1 for ds in emp if (inv_o[rt][ds].get("prices") or {}).get(cur) != (inventory[rt][ds].get("prices") or {}).get(cur))
        cn = sum(1 for ds in emp if (inv_n[rt][ds].get("prices") or {}).get(cur) != (inventory[rt][ds].get("prices") or {}).get(cur))
        print(f"  {rt}: {len(emp)} empty nights, price changes old {co}, new {cn}")
    print("Other dates (everything outside 20-27 Dec and 7-14 Jan): the engine runs are the same with both lists:",
          "yes" if all(first_o[k]["proposed"] == first_n[k]["proposed"] for k in first_o if k[1][5:] not in {md for a, b in KEEP_HIGH for md in sn.days_of(a, b)} and k in first_n) else "NO, differences found")


def main(argv=None, db=None, bucket=None, now=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--undo", action="store_true")
    args = ap.parse_args(argv)
    import pricing_shadow as ps
    now = now or datetime.now(ps.TBILISI).replace(tzinfo=None)
    db = db or ps.init_db()
    marks = [dict(d.to_dict() or {}, _id=d.id) for d in db.collection("pricing_changes").where("type", "==", "holiday_change").stream()]
    marks = [m for m in marks if not (m.get("change") or {}).get("closed")]
    if args.undo:
        return undo(db, marks, args.dry, now)
    repo_config = json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config.json")))
    page, ranges_now, overrides_now, src = current_lists(db, repo_config)
    print(f"Season dates now ({src}), {len(ranges_now)} rows: {strings(ranges_now)}")
    print(f"Holiday dates now ({len(overrides_now)}): {strings(overrides_now)}\n")
    p = plan(ranges_now, overrides_now)
    print(f"Season dates after ({len(p['new_ranges'])} rows): {strings(p['new_ranges'])}")
    print(f"Holiday dates after: {strings(p['new_overrides'])}  = 28 Dec - 7 Jan ({len(p['holiday_days'])} days a year)")
    before, after = effective(ranges_now, overrides_now), effective(p["new_ranges"], p["new_overrides"])
    print(f"Season of every day of the year, before and after: {sum(1 for md in sn.ALL_DAYS if before[md] == after[md])} of {len(sn.ALL_DAYS)} days identical")
    for a, b in [("12-20", "12-27"), ("12-28", "01-07"), ("01-07", "01-14")]:
        print(f"   {sn.range_text(sn.days_of(a, b))}: " + ", ".join(sorted({f'{after[md]}' for md in sn.days_of(a, b)})) + " season after")
    for pr in p["problems"]:
        print("PROBLEM:", pr)
    if p["problems"]:
        print("STOPPED: nothing changed.")
        raise SystemExit(1)
    if (strings(p["new_ranges"]) == strings(ranges_now) and strings(p["new_overrides"]) == strings(overrides_now)) and not args.dry:
        print("Already in place; nothing to change.")
        return {"already": True}
    if args.dry:
        dry_run(db, repo_config, p, ranges_now, overrides_now)
        print("\nDRY: nothing written.")
        return p
    if marks:
        print(f"Already changed on {marks[0]['change'].get('day')}; nothing changed.")
        return {"already": True}
    import pmslog
    if bucket is None:
        bucket, note = pmslog.get_bucket(create=False)
        print("History bucket:", note[:80])
    if bucket is None:
        print("STOPPED: the history bucket cannot be reached, so nothing was backed up and nothing was changed.")
        raise SystemExit(1)
    payload = [{"id": "pricing_config/rules", **json.loads(json.dumps(page, default=str))}]
    path = f"property_id={pmslog.PROPERTY_ID}/backup/holiday_ranges/{now:%Y%m%d-%H%M%S}.jsonl.gz"
    blob = bucket.blob(path)
    blob.upload_from_string(pmslog.jsonl_gz(payload), content_type="application/gzip")
    back = gzip.decompress(blob.download_as_bytes()).decode().strip().splitlines()
    if len(back) != len(payload):
        print("STOPPED: the backup could not be verified, so nothing was changed.")
        raise SystemExit(1)
    print(f"Backed up and verified: {len(back)} document at {path.split('/', 2)[2]}")
    old_ranges_raw, old_over_raw = copy.deepcopy(page.get("seasonRanges")), copy.deepcopy(page.get("dateOverrides"))
    db.collection("pricing_config").document("rules").update({"seasonRanges": p["new_ranges"], "dateOverrides": p["new_overrides"]})
    fresh = db.collection("pricing_config").document("rules").get().to_dict() or {}
    ok = strings(_list(fresh.get("seasonRanges"))) == strings(p["new_ranges"]) and strings(_list(fresh.get("dateOverrides"))) == strings(p["new_overrides"])
    print("Written and read back:", "OK" if ok else "MISMATCH")
    from firebase_admin import firestore
    by = "owner (asked in chat)"
    db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "season_dates", "by": by,
                                          "detail": "Season dates changed: " + ", ".join(strings(p["new_ranges"])),
                                          "fields": {"season_ranges": {"old": strings(ranges_now), "new": strings(p["new_ranges"])}}})
    rf = {}
    for i, o in enumerate(o for o in overrides_now if (o["from"], o["to"], o.get("season")) not in {(n["from"], n["to"], n["season"]) for n in p["new_overrides"]}):
        rf[f"dateOverrides/remove/{i}"] = {"old": f"{o['from']}..{o['to']} {o.get('season')}", "new": None}
    for i, o in enumerate(n for n in p["new_overrides"] if (n["from"], n["to"], n["season"]) not in {(o["from"], o["to"], o.get("season")) for o in overrides_now}):
        rf[f"dateOverrides/add/{i}"] = {"old": None, "new": f"{o['from']}..{o['to']} {o['season']}"}
    db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "holiday_change", "by": by,
                                          "detail": f"Holiday dates: {NAME}. 20-27 Dec and 7-14 Jan stay High season but are no longer holidays.", "fields": rf,
                                          "change": {"name": NAME, "day": now.date().isoformat(), "old_season_ranges": old_ranges_raw, "old_date_overrides": old_over_raw}})
    print("Marked in the history (season dates and holiday dates).")
    return {"ok": ok}


def undo(db, marks, dry, now):
    if not marks:
        print("No holiday-date change found to undo.")
        return {"undone": 0}
    ch = marks[0]["change"]
    print("Undo: put the old season dates and holiday dates back." + (" DRY: nothing written." if dry else ""))
    if not dry:
        upd = {}
        for key, field in (("old_season_ranges", "seasonRanges"), ("old_date_overrides", "dateOverrides")):
            if ch.get(key) is not None:
                upd[field] = ch[key]
        db.collection("pricing_config").document("rules").update(upd)
        db.collection("pricing_changes").document(marks[0]["_id"]).set({"change": {**ch, "closed": now.date().isoformat()}}, merge=True)
    return {"undone": 1}


if __name__ == "__main__":
    main(sys.argv[1:])
