"""
XCV prices and speed, New Year (28 Dec - 7 Jan) untouched.

  1. Minimums, lower only: XCV_1 Airbnb ($) Early December 35 -> 28 and High 35 -> 32; XCV_2 Booking (lari) High 180 -> 165. A minimum is never raised here.
  2. "Fill fast" push style for XCV_1 and XCV_2, with a "balanced" date rule for 28 Dec 2026 - 7 Jan 2027 so those nights keep their normal style.
  3. A smaller dead zone (5 lari / 1 dollar) for XCV_1, XCV_2 and Orbe_2 on ordinary nights (the engine ignores it on holiday and hold nights).

  python scripts/xcv_speed_change.py --dry    # shows every change, then runs the engine on today's real data with the old and the new settings (3 days of runs, nothing written)
  python scripts/xcv_speed_change.py          # backs up pricing_config/rules and engine_v2 (read back and checked), writes the changes, marks the history
  python scripts/xcv_speed_change.py --undo   # puts every value back (from the history mark)

Prints rooms, dates and prices only.
"""
import argparse
import copy
import gzip
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import pricing_shadow as ps  # noqa: E402

NAME = "XCV prices and speed (New Year untouched)"
MINS = [("XCV_1", "USD", "xmas_low", 28), ("XCV_1", "USD", "high", 32), ("XCV_2", "GEL", "high", 165)]        # lower only
ROOMS_FILL = ["XCV_1", "XCV_2"]
ROOMS_DZ = ["XCV_1", "XCV_2", "ORBE_2"]
DZ = {"GEL": 5, "USD": 1}
NY_RULE = {"from": "2026-12-28", "to": "2027-01-07", "rooms": ["XCV_1", "XCV_2"], "action": "normal", "note": "No Fill fast over New Year"}
KEYS = {"GEL": "priceRules", "USD": "eurRules"}                      # the pricing page's tables ("eurRules" holds the dollar list)
BEFORE = os.environ.get("ENGINE_BEFORE", "a7d955c")


def plan(rules: dict, v2: dict) -> list:
    """Every change as a dict: {doc, path, old, new, kind, label}. Nothing that is already in place, and no minimum is ever raised."""
    ops = []
    for rt, cur, season, new in MINS:
        old = ((rules.get(rt) or {}).get(cur) or {}).get(season, {}).get("min")
        if old is None or new >= old:
            continue
        in_v2 = bool((((v2.get("rules") or {}).get(rt) or {}).get(cur) or {}).get(season))
        doc, path = ("engine_v2", f"rules.{rt}.{cur}.{season}.min") if in_v2 else ("rules", f"{KEYS[cur]}.{rt}.{season}.min")
        ops.append({"doc": doc, "path": path, "old": old, "new": float(new), "kind": "minimum", "label": f"{rt} {cur} {season} minimum"})
    rts = ((v2.get("settings") or {}).get("room_types")) or {}
    for rt in ROOMS_FILL:
        old = (rts.get(rt) or {}).get("style")
        if old != "aggressive":
            ops.append({"doc": "engine_v2", "path": f"settings.room_types.{rt}.style", "old": old, "new": "aggressive", "kind": "style", "label": f"{rt} push style"})
    for rt in ROOMS_DZ:
        old = (rts.get(rt) or {}).get("dead_zone_abs")
        if old != DZ:
            ops.append({"doc": "engine_v2", "path": f"settings.room_types.{rt}.dead_zone_abs", "old": old, "new": dict(DZ), "kind": "dead_zone", "label": f"{rt} dead zone"})
    have = (v2.get("settings") or {}).get("date_rules") or []
    have = list(have.values()) if isinstance(have, dict) else list(have)
    if not any(r.get("from") == NY_RULE["from"] and r.get("to") == NY_RULE["to"] and r.get("action") == "normal" and sorted(r.get("rooms") or []) == sorted(NY_RULE["rooms"]) for r in have if isinstance(r, dict)):
        ops.append({"doc": "engine_v2", "path": "settings.date_rules", "old": None, "new": dict(NY_RULE), "kind": "date_rule", "label": "balanced date rule 28 Dec 2026 - 7 Jan 2027 (XCV_1, XCV_2)"})
    return ops


def get_path(d, path):
    for k in path.split("."):
        d = d.get(k) if isinstance(d, dict) else None
    return d


def apply_to_settings(rules: dict, settings: dict, ops: list):
    """In-memory copies of the loaded rules and settings with the changes applied (for the dry run and the tests)."""
    r2, s2 = copy.deepcopy(rules), copy.deepcopy(settings)
    for o in ops:
        parts = o["path"].split(".")
        if o["kind"] == "minimum":
            rt, cur, season = (parts[1], parts[2], parts[3]) if o["doc"] == "engine_v2" else (parts[1], {"priceRules": "GEL", "eurRules": "USD"}[parts[0]], parts[2])
            r2[rt][cur][season]["min"] = o["new"]
        elif o["kind"] in ("style", "dead_zone"):
            s2.setdefault("room_types", {}).setdefault(parts[2], {})[parts[3]] = o["new"]
        elif o["kind"] == "date_rule":
            s2["date_rules"] = list(s2.get("date_rules") or []) + [o["new"]]
    return r2, s2


def sig(log):
    return sorted((d, h, x["rt"], x["date"], x["currency"], round(float(x["proposed"]), 2)) for d, h, x in log)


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
    from minihotel_auth import get_session_cookie
    days = max([cfg_new["window_days"]] + [int(v.get("window_days") or 0) for v in live_new.values()])
    inventory = ps.fetch_inventory(get_session_cookie(), today, days, room_types=list(live_new))
    reservations, _ = ps.load_reservations(db, today)
    state = ps.load_state(db, prefix=live.STATE_PREFIX)
    # 1. the code alone: the previous engine against the new engine, both with today's settings, every room
    src = subprocess.run(["git", "show", f"{BEFORE}:calm_pricing/engine.py"], capture_output=True, text=True, check=True, cwd=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))).stdout
    with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "calm_pricing", "_engine_before.py"), "w") as f:
        f.write(src)
    from calm_pricing import _engine_before
    inv_a, log_a, _ = simulate(_engine_before.run, cfg_old, inventory, reservations, state, today)
    inv_b, log_b, first_b = simulate(run, cfg_old, inventory, reservations, state, today)
    print(f"\nCODE ONLY (previous engine {BEFORE} against the new engine, today's settings, all rooms, 3 days of runs): "
          f"{len(log_a)} writes against {len(log_b)} writes; identical: {'YES' if sig(log_a) == sig(log_b) else 'NO, DIFFERENT'}")
    # 2. the settings: new engine with today's settings against the new settings
    inv_c, log_c, first_c = simulate(run, cfg_new, inventory, reservations, state, today)
    changed_rooms = collections_counter()
    per_room = {}
    for rt in sorted(live_new):
        a = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_b if x["rt"] == rt}
        b = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_c if x["rt"] == rt}
        per_room[rt] = (len(a), len(b), a == b)
    print("\nSETTINGS (today's settings against the new ones), writes in 3 days of runs, per room; rooms that must not change are marked:")
    for rt, (na, nb, same) in per_room.items():
        must_same = rt not in set(ROOMS_FILL) | set(ROOMS_DZ)
        print(f"   {rt:8} writes {na} -> {nb} | identical: {'yes' if same else 'NO'}{'   <-- MUST be identical' if must_same and not same else ''}")
    ny = lambda ds: "2026-12-28" <= ds <= "2027-01-07"   # noqa: E731
    for rt in ROOMS_FILL:
        a = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_b if x["rt"] == rt and ny(x["date"])}
        b = {(d, h, x["date"], x["currency"]): round(float(x["proposed"]), 2) for d, h, x in log_c if x["rt"] == rt and ny(x["date"])}
        print(f"   {rt} New Year nights (28 Dec - 7 Jan): writes {len(a)} -> {len(b)} | identical: {'YES' if a == b else 'NO, DIFFERENT'}")
    sym = {"GEL": "₾", "USD": "$"}
    for rt in ROOMS_DZ:
        cur = "GEL" if "GEL" in live_new[rt].get("currencies", []) else "USD"
        rows = []
        for k in range(0, 31):
            ds = (today + timedelta(days=k)).isoformat()
            c = inventory.get(rt, {}).get(ds)
            if not c or not c.get("avail") or ny(ds):
                continue
            now_p = (c.get("prices") or {}).get(cur)
            po, pn = (inv_b[rt][ds].get("prices") or {}).get(cur), (inv_c[rt][ds].get("prices") or {}).get(cur)
            n0 = first_c.get((rt, ds, cur)) or {}
            rows.append((ds, now_p, po, pn, n0.get("status"), n0.get("target"), n0.get("style")))
        chg = sum(1 for r in rows if r[2] != r[3])
        avg = lambda i: sum((r[i] / r[1] - 1) for r in rows if r[1] and r[i]) / max(1, sum(1 for r in rows if r[1] and r[i]))   # noqa: E731
        print(f"\n   {rt}: {len(rows)} empty nights in the next 30 days (New Year excluded); price after 3 days differs on {chg}; average change today's settings {avg(2):+.1%}, new settings {avg(3):+.1%}")
        for ds, now_p, po, pn, st, tg, style in rows[:30]:
            if po != pn:
                print(f"      {ds[5:]} {sym[cur]}{now_p:g} -> today's settings {sym[cur]}{po:g} | new {sym[cur]}{pn:g}  (new: {style}, status {st}, target {tg if tg is None else round(tg, 1)})")


def collections_counter():
    import collections
    return collections.Counter()


def main(argv=None, db=None, bucket=None, now=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--undo", action="store_true")
    args = ap.parse_args(argv)
    now = now or datetime.now(ps.TBILISI).replace(tzinfo=None)
    db = db or ps.init_db()
    marks = [dict(d.to_dict() or {}, _id=d.id) for d in db.collection("pricing_changes").where("type", "==", "xcv_speed_change").stream()]
    marks = [m for m in marks if not (m.get("change") or {}).get("closed")]
    if args.undo:
        return undo(db, marks, args.dry, now)
    repo_config = json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config.json")))
    rules, _settings = ps.load_rules(db, repo_config)
    v2 = (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})
    ops = plan(rules, v2)
    print(f"{NAME}: {len(ops)} change(s) to make.")
    for o in ops:
        print(f"   {o['label']}: {o['old']!r} -> {o['new']!r}   [{o['doc']}.{o['path']}]")
    if not ops:
        print("Nothing to change.")
        return {"ops": []}
    if args.dry:
        dry_run(db, repo_config, ops)
        print("\nDRY: nothing written.")
        return {"ops": ops}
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
    docs = {n: (db.collection("pricing_config").document(n).get().to_dict() or {}) for n in ("rules", "engine_v2")}
    payload = [{"id": f"pricing_config/{n}", **json.loads(json.dumps(d, default=str))} for n, d in docs.items()]
    path = f"property_id={pmslog.PROPERTY_ID}/backup/xcv_speed/{now:%Y%m%d-%H%M%S}.jsonl.gz"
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
    mins = [o for o in ops if o["kind"] == "minimum"]
    rest = [o for o in ops if o["kind"] != "minimum"]
    if mins:
        db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "rules_edit", "by": by, "detail": "Minimums lowered: " + ", ".join(f"{o['label']} {o['old']:g} -> {o['new']:g}" for o in mins),
                                              "fields": {key(o): {"old": o["old"], "new": o["new"]} for o in mins}})
    if rest:
        db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "engine_edit", "by": by, "detail": "XCV speed: " + ", ".join(o["label"] for o in rest),
                                              "fields": {key(o): {"old": o["old"], "new": o["new"]} for o in rest}})
    db.collection("pricing_changes").add({"ts": firestore.SERVER_TIMESTAMP, "type": "xcv_speed_change", "by": by, "detail": NAME,
                                          "change": {"name": NAME, "day": now.date().isoformat(), "ops": ops}})
    print("Marked in the history.")
    return {"ok": ok, "ops": ops}


def undo(db, marks, dry, now):
    if not marks:
        print("No XCV speed change found to undo.")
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
