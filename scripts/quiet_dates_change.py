"""
Quiet dates after New Year (28 Dec - 7 Jan untouched).

  1. "Fill fast" push style for VGL_AP, VGL_ST and BIG_APT, with a "balanced" date rule for 28 Dec 2026 - 7 Jan 2027 so those nights keep their normal style.
  2. January-February rules: Orbe_1 low start USD 35 -> 40 and lari 180 -> 200, Orbe_1 high (8-14 Jan) lari maximum 280 -> 320;
     VGL_AP lari low start 170 -> 150; XCV_1 low minimum USD 30 -> 28 and lari 120 -> 110.

  python scripts/quiet_dates_change.py --dry    # shows every change, then runs the engine on the saved pictures of today with the old and the new settings (7 days of runs, nothing written)
  python scripts/quiet_dates_change.py          # backs up pricing_config/rules and engine_v2 (read back and checked), writes the changes, marks the history
  python scripts/quiet_dates_change.py --undo   # puts every value back (from the history mark)

The dry run rebuilds the price list from the saved nightly pictures (pmslog_snapshots), because GitHub cannot sign in to MiniHotel any more.
Prints rooms, dates and prices only.
"""
import argparse
import collections
import copy
import gzip
import json
import os
import statistics
import sys
from datetime import date, datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import pricing_shadow as ps  # noqa: E402

NAME = "Quiet dates after New Year (Fill fast + Jan-Feb rules)"
TYPE = "quiet_dates_change"
# (room, price list, season, field, new value)
RULES = [("ORBE_1", "USD", "low", "start", 40), ("ORBE_1", "GEL", "low", "start", 200), ("ORBE_1", "GEL", "high", "max", 320),
         ("VGL_AP", "GEL", "low", "start", 150), ("XCV_1", "USD", "low", "min", 28), ("XCV_1", "GEL", "low", "min", 110)]
ROOMS_FILL = ["VGL_AP", "VGL_ST", "BIG_APT"]
NY_RULE = {"from": "2026-12-28", "to": "2027-01-07", "rooms": sorted(ROOMS_FILL), "action": "normal", "note": "No Fill fast over New Year"}
PAGE_KEYS = {"GEL": ("priceRules", "startPrices"), "USD": ("eurRules", "startPricesEur")}      # the pricing page's tables ("eurRules" holds the dollar list)
WORD = {"start": "start", "min": "minimum", "max": "maximum"}
SIM_DAYS = 7


def _rule_of(rules, rt, cur, season):
    return (((rules.get(rt) or {}).get(cur) or {}).get(season)) or {}


def plan(rules: dict, v2: dict) -> list:
    """Every change as a dict: {doc, path, old, new, kind, label}. Nothing that is already in place."""
    ops = []
    for rt, cur, season, field, new in RULES:
        old = _rule_of(rules, rt, cur, season).get(field)
        if old is None or float(old) == float(new):
            continue
        in_v2 = bool((((v2.get("rules") or {}).get(rt) or {}).get(cur) or {}).get(season))
        if in_v2:
            doc, path = "engine_v2", f"rules.{rt}.{cur}.{season}.{field}"
        else:
            rules_key, start_key = PAGE_KEYS[cur]
            doc, path = "rules", (f"{start_key}.{rt}.{season}" if field == "start" else f"{rules_key}.{rt}.{season}.{field}")
        ops.append({"doc": doc, "path": path, "old": old, "new": float(new), "kind": "rule", "label": f"{rt} {cur} {season} {WORD[field]}"})
    rts = ((v2.get("settings") or {}).get("room_types")) or {}
    for rt in ROOMS_FILL:
        old = (rts.get(rt) or {}).get("style")
        if old != "aggressive":
            ops.append({"doc": "engine_v2", "path": f"settings.room_types.{rt}.style", "old": old, "new": "aggressive", "kind": "style", "label": f"{rt} push style"})
    have = (v2.get("settings") or {}).get("date_rules") or []
    have = list(have.values()) if isinstance(have, dict) else list(have)
    if not any(isinstance(r, dict) and r.get("from") == NY_RULE["from"] and r.get("to") == NY_RULE["to"] and r.get("action") == "normal"
               and sorted(r.get("rooms") or []) == NY_RULE["rooms"] for r in have):
        ops.append({"doc": "engine_v2", "path": "settings.date_rules", "old": None, "new": dict(NY_RULE), "kind": "date_rule",
                    "label": "balanced date rule 28 Dec 2026 - 7 Jan 2027 (VGL_AP, VGL_ST, BIG_APT)"})
    return ops


def problems(rules: dict, ops: list) -> list:
    """Messages when a change would break minimum <= start <= maximum for the cell it touches."""
    after = apply_to_rules(rules, ops)
    out = []
    for o in ops:
        if o["kind"] != "rule":
            continue
        rt, cur, season = o["label"].split()[:3]
        c = _rule_of(after, rt, cur, season)
        if not (c.get("min") <= c.get("start") <= c.get("max")):
            out.append(f"{rt} {cur} {season}: after the change minimum {c.get('min'):g}, start {c.get('start'):g}, maximum {c.get('max'):g} are not in order (start must be between them).")
    return out


def get_path(d, path):
    for k in path.split("."):
        d = d.get(k) if isinstance(d, dict) else None
    return d


def apply_to_rules(rules: dict, ops: list) -> dict:
    r2 = copy.deepcopy(rules)
    for o in ops:
        if o["kind"] == "rule":
            rt, cur, season = o["label"].split()[:3]
            field = {"start": "start", "minimum": "min", "maximum": "max"}[o["label"].split()[3]]
            r2[rt][cur][season][field] = o["new"]
    return r2


def apply_to_settings(rules: dict, settings: dict, ops: list):
    """In-memory copies of the loaded rules and settings with the changes applied (for the dry run and the tests)."""
    r2, s2 = apply_to_rules(rules, ops), copy.deepcopy(settings)
    for o in ops:
        parts = o["path"].split(".")
        if o["kind"] == "style":
            s2.setdefault("room_types", {}).setdefault(parts[2], {})[parts[3]] = o["new"]
        elif o["kind"] == "date_rule":
            s2["date_rules"] = list(s2.get("date_rules") or []) + [o["new"]]
    return r2, s2


def inventory_from_snapshots(db, room_types, today: date) -> dict:
    """The engine's input without MiniHotel: the newest saved nightly picture of each room (today's, else one of the 3 days before).
    A night keeps its free units and its lari and dollar price. A room without a picture gets an empty list: nothing is invented."""
    inv = {}
    for rt in room_types:
        inv[rt] = {}
        for back in range(0, 4):
            day = (today - timedelta(days=back)).isoformat()
            snap = db.collection("pmslog_snapshots").document(f"{day}_{rt}").get()
            if not snap.exists:
                continue
            for ds, x in ((snap.to_dict() or {}).get("nights") or {}).items():
                prices = {cur: float(x[cur]) for cur in ("GEL", "USD") if x.get(cur)}
                inv[rt][ds] = {"avail": x.get("free"), "prices": prices}
            break
    return inv


def _med(xs):
    return statistics.median(xs) if xs else None


def dry_run(db, repo_config, ops):
    import pricing_calm_live as live
    from calm_pricing import run
    from holiday_ranges_change import simulate
    rules, settings = ps.load_rules(db, repo_config)
    events = ps.load_events(db)
    r_new, s_new = apply_to_settings(rules, settings, ops)
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    today = now.date()
    live_old, live_new = live.live_room_types(rules, settings), live.live_room_types(r_new, s_new)
    cfg_old, cfg_new = ps.build_config(rules, settings, events), ps.build_config(r_new, s_new, events)
    cfg_old["room_types"], cfg_new["room_types"] = live_old, live_new
    inventory = inventory_from_snapshots(db, list(live_new), today)
    print(f"\nThe price list is rebuilt from the saved pictures: " + ", ".join(f"{rt} {len(v)} nights" for rt, v in sorted(inventory.items())))
    reservations, _ = ps.load_reservations(db, today)
    state = ps.load_state(db, prefix=live.STATE_PREFIX)
    inv_o, log_o, _ = simulate(run, cfg_old, inventory, reservations, state, today, days=SIM_DAYS)
    inv_n, log_n, _ = simulate(run, cfg_new, inventory, reservations, state, today, days=SIM_DAYS)
    changing = {o["label"].split()[0] for o in ops if o["kind"] == "rule"} | set(ROOMS_FILL)
    print(f"\nTHE ENGINE ON TODAY'S PICTURE, {SIM_DAYS} days of runs (5 a day), today's settings against the new settings: writes per room")
    for rt in sorted(live_new):
        a = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_o if x["rt"] == rt}
        b = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_n if x["rt"] == rt}
        same = a == b
        print(f"   {rt:8} writes {len(a):4d} -> {len(b):4d} | identical: {'yes' if same else 'NO'}{'   <-- MUST be identical' if rt not in changing and not same else ''}")
    ny = lambda ds: "2026-12-28" <= ds <= "2027-01-07"   # noqa: E731
    for rt in ROOMS_FILL:
        a = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_o if x["rt"] == rt and ny(x["date"])}
        b = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_n if x["rt"] == rt and ny(x["date"])}
        print(f"   {rt} New Year nights (28 Dec - 7 Jan): writes {len(a)} -> {len(b)} | identical: {'YES' if a == b else 'NO, DIFFERENT'}")
    sym = {"GEL": "₾", "USD": "$"}
    print(f"\n8-31 JANUARY PER ROOM, price list: lari (dollars for Orbe_2). Nights of the room in the picture; price now; after {SIM_DAYS} days with today's settings; after {SIM_DAYS} days with the new settings")
    for rt in sorted(live_new):
        cur = "GEL" if "GEL" in live_new[rt].get("currencies", []) else "USD"
        rows = []
        for k in range(0, 24):
            ds = (date(2027, 1, 8) + timedelta(days=k)).isoformat()
            c = inventory.get(rt, {}).get(ds)
            if not c or not (c.get("prices") or {}).get(cur):
                continue
            rows.append((ds, c["prices"][cur], (inv_o[rt][ds].get("prices") or {}).get(cur), (inv_n[rt][ds].get("prices") or {}).get(cur), c.get("avail")))
        if not rows:
            print(f"   {rt:8} no nights in the picture")
            continue
        moved_old = sum(1 for r in rows if r[2] != r[1])
        moved_new = sum(1 for r in rows if r[3] != r[1])
        differ = sum(1 for r in rows if r[2] != r[3])
        avg = lambda i: sum(r[i] / r[1] - 1 for r in rows if r[1] and r[i]) / max(1, sum(1 for r in rows if r[1] and r[i]))   # noqa: E731
        print(f"   {rt:8} {len(rows):2d} nights | median now {sym[cur]}{_med([r[1] for r in rows]):g} -> today's settings {sym[cur]}{_med([r[2] for r in rows]):g} ({avg(2):+.1%}, {moved_old} nights move) -> new settings {sym[cur]}{_med([r[3] for r in rows]):g} ({avg(3):+.1%}, {moved_new} nights move) | {differ} nights differ between the two")
    print(f"\nNIGHTS THAT MOVE DIFFERENTLY WITH THE NEW SETTINGS, all dates, per room (after {SIM_DAYS} days):")
    for rt in sorted(live_new):
        for cur in live_new[rt].get("currencies", []):
            rows = [(ds, c["prices"].get(cur), (inv_o[rt][ds].get("prices") or {}).get(cur), (inv_n[rt][ds].get("prices") or {}).get(cur)) for ds, c in inventory.get(rt, {}).items()
                    if c.get("prices", {}).get(cur) and not ny(ds)]
            diff = [r for r in rows if r[2] != r[3]]
            if diff:
                up = sum(1 for r in diff if (r[3] or 0) > (r[2] or 0))
                print(f"   {rt:8} {cur}: {len(diff)} of {len(rows)} nights differ ({up} higher, {len(diff) - up} lower); average difference {sum((r[3] - r[2]) / r[2] for r in diff if r[2] and r[3]) / max(1, len(diff)):+.1%}; first dates {', '.join(r[0][5:] for r in sorted(diff)[:6])}")


def main(argv=None, db=None, bucket=None, now=None, no_bucket=False):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--undo", action="store_true")
    args = ap.parse_args(argv)
    now = now or datetime.now(ps.TBILISI).replace(tzinfo=None)
    db = db or ps.init_db()
    marks = [dict(d.to_dict() or {}, _id=d.id) for d in db.collection("pricing_changes").where("type", "==", TYPE).stream()]
    marks = [m for m in marks if not (m.get("change") or {}).get("closed")]
    if args.undo:
        return undo(db, marks, args.dry, now)
    repo_config = json.load(open(os.path.join(ROOT, "config.json")))
    rules, _settings = ps.load_rules(db, repo_config)
    v2 = (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})
    ops = plan(rules, v2)
    print(f"{NAME}: {len(ops)} change(s) to make.")
    for o in ops:
        print(f"   {o['label']}: {o['old']!r} -> {o['new']!r}   [{o['doc']}.{o['path']}]")
    if not ops:
        print("Nothing to change.")
        return {"ops": []}
    bad = problems(rules, ops)
    for b in bad:
        print("STOPPED:", b)
    if bad:
        raise SystemExit(1)
    if args.dry:
        dry_run(db, repo_config, ops)
        print("\nDRY: nothing written.")
        return {"ops": ops}
    if marks:
        print(f"Already changed on {marks[0]['change'].get('day')}; nothing changed.")
        return {"already": True}
    import pmslog
    if bucket is None and not no_bucket:
        bucket, note = pmslog.get_bucket(create=False)
        print("History bucket:", note[:80])
    if bucket is None:
        print("STOPPED: the history bucket cannot be reached, so nothing was backed up and nothing was changed.")
        raise SystemExit(1)
    docs = {n: (db.collection("pricing_config").document(n).get().to_dict() or {}) for n in ("rules", "engine_v2")}
    payload = [{"id": f"pricing_config/{n}", **json.loads(json.dumps(d, default=str))} for n, d in docs.items()]
    path = f"property_id={pmslog.PROPERTY_ID}/backup/quiet_dates/{now:%Y%m%d-%H%M%S}.jsonl.gz"
    blob = bucket.blob(path)
    blob.upload_from_string(pmslog.jsonl_gz(payload), content_type="application/gzip")
    back = gzip.decompress(blob.download_as_bytes()).decode().strip().splitlines()
    if len(back) != len(payload):
        print("STOPPED: the backup could not be verified, so nothing was changed.")
        raise SystemExit(1)
    print(f"Backed up and verified: {len(back)} documents at {path.split('/', 2)[2]}")
    by_doc, rule_ops = {}, [o for o in ops if o["kind"] == "date_rule"]
    for o in ops:
        if o["kind"] != "date_rule":
            by_doc.setdefault(o["doc"], {})[o["path"]] = o["new"]
    for name, fields in by_doc.items():
        db.collection("pricing_config").document(name).update(fields)
    for o in rule_ops:                                  # a date rule: read the list again, add the rule, write the list back
        cur = (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})
        lst = ((cur.get("settings") or {}).get("date_rules")) or []
        lst = list(lst.values()) if isinstance(lst, dict) else list(lst)
        if o["new"] not in lst:
            lst.append(o["new"])
        db.collection("pricing_config").document("engine_v2").update({"settings.date_rules": lst})
    fresh = {n: (db.collection("pricing_config").document(n).get().to_dict() or {}) for n in ("rules", "engine_v2")}
    ok = all((get_path(fresh[o["doc"]], o["path"]) == o["new"]) for o in ops if o["kind"] != "date_rule") and \
        all(o["new"] in (((fresh["engine_v2"].get("settings") or {}).get("date_rules")) or []) for o in rule_ops)
    print("Written and read back:", "OK" if ok else "MISMATCH")
    from firebase_admin import firestore
    by = "owner (asked in chat)"
    key = lambda o: f"{o['doc']}/{o['path']}".replace(".", "/")   # noqa: E731
    rule = [o for o in ops if o["kind"] == "rule"]
    rest = [o for o in ops if o["kind"] != "rule"]
    if rule:
        db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "rules_edit", "by": by, "detail": "January-February rules: " + ", ".join(f"{o['label']} {o['old']:g} -> {o['new']:g}" for o in rule),
                                              "fields": {key(o): {"old": o["old"], "new": o["new"]} for o in rule}})
    if rest:
        db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "engine_edit", "by": by, "detail": "Quiet dates: " + ", ".join(o["label"] for o in rest),
                                              "fields": {key(o): {"old": o["old"], "new": o["new"]} for o in rest}})
    db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": TYPE, "by": by, "detail": NAME,
                                          "change": {"name": NAME, "day": now.date().isoformat(), "ops": ops}})
    print("Marked in the history.")
    return {"ok": ok, "ops": ops}


def undo(db, marks, dry, now):
    if not marks:
        print("No quiet-dates change found to undo.")
        return {"undone": 0}
    ops = marks[0]["change"]["ops"]
    print(f"Undo: put back {len(ops)} value(s)." + (" DRY: nothing written." if dry else ""))
    if not dry:
        from firebase_admin import firestore
        by_doc, rule_ops = {}, [o for o in ops if o["kind"] == "date_rule"]
        for o in ops:
            if o["kind"] != "date_rule":
                by_doc.setdefault(o["doc"], {})[o["path"]] = firestore.DELETE_FIELD if o["old"] is None else o["old"]
        for name, fields in by_doc.items():
            db.collection("pricing_config").document(name).update(fields)
        for o in rule_ops:
            cur = (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})
            lst = list(((cur.get("settings") or {}).get("date_rules")) or [])
            db.collection("pricing_config").document("engine_v2").update({"settings.date_rules": [r for r in lst if r != o["new"]]})
        db.collection("pricing_changes").document(marks[0]["_id"]).set({"change": {**marks[0]["change"], "closed": now.date().isoformat()}}, merge=True)
    return {"undone": len(ops)}


if __name__ == "__main__":
    main(sys.argv[1:])
