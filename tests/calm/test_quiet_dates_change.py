"""The quiet-dates change script: Fill fast for VGL_AP, VGL_ST and BIG_APT outside New Year, the January-February rule changes
(Orbe_1 low start and 8-14 Jan lari max, VGL_AP lari low start, XCV_1 low minimums), with backup, history mark and undo."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "scripts"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import quiet_dates_change as t  # noqa: E402
import pricing_shadow as ps  # noqa: E402
from test_orbe2_test import DB as _DB, Bucket, Coll as _Coll, Doc as _Doc, _set  # noqa: E402
from firebase_admin import firestore as _fs  # noqa: E402


class Doc(_Doc):
    """The stand-in database, but it also understands Firestore's 'delete this field' marker (the undo uses it for a setting that was not there)."""
    def update(self, fields):
        d = self.store.setdefault(self.coll, {}).setdefault(self.id, {})
        for k, v in fields.items():
            if v is _fs.DELETE_FIELD:
                cur = d
                parts = k.split(".")
                for p in parts[:-1]:
                    cur = cur.get(p, {})
                cur.pop(parts[-1], None)
            else:
                _set(d, k, v)


class Coll(_Coll):
    def document(self, id_):
        return Doc(self.store, self.name, id_)


class DB(_DB):
    def collection(self, name):
        return Coll(self.store, name)


def cells(mn, st, mx):
    return {s: {"min": mn, "max": mx} for s in ps.SEASONS}, {s: st for s in ps.SEASONS}


def seeded(vgl_ap_in_v2=False):
    """The rules as they are on the live site (29 Dec): Orbe_1 low 160/180/250 lari and 30/35/70 dollars, high max 280; VGL_AP low lari 120/170/220; XCV_1 low 120/160/190 and 30/35/50."""
    db = DB()
    page = {"priceRules": {}, "startPrices": {}, "eurRules": {}, "startPricesEur": {}}

    def put(rt, cur, mn, st, mx):
        rules_key, start_key = ("priceRules", "startPrices") if cur == "GEL" else ("eurRules", "startPricesEur")
        r, s = cells(mn, st, mx)
        page[rules_key][rt] = r
        page[start_key][rt] = s

    put("ORBE_1", "GEL", 160, 180, 250)
    put("ORBE_1", "USD", 30, 35, 70)
    page["priceRules"]["ORBE_1"]["high"]["max"] = 280
    put("XCV_1", "GEL", 120, 160, 190)
    put("XCV_1", "USD", 30, 35, 50)
    put("VGL_AP", "GEL", 120, 170, 220)
    put("VGL_ST", "GEL", 100, 150, 190)
    put("BIG_APT", "GEL", 300, 400, 750)
    v2 = {"settings": {"room_types": {rt: {"engine": "live"} for rt in ("ORBE_1", "XCV_1", "VGL_AP", "VGL_ST", "BIG_APT", "ORBE_2")},
                       "date_rules": [{"from": "2026-12-28", "to": "2027-01-07", "rooms": ["XCV_1", "XCV_2"], "action": "normal", "note": "No Fill fast over New Year"}]}}
    v2["settings"]["room_types"]["XCV_1"]["style"] = "aggressive"
    if vgl_ap_in_v2:                                    # a room whose rules live in engine_v2 instead of on the pricing page
        v2["rules"] = {"VGL_AP": {"GEL": {s: {"min": 120, "start": 170, "max": 220} for s in ps.SEASONS}}}
        page["priceRules"].pop("VGL_AP")
        page["startPrices"].pop("VGL_AP")
    db.collection("pricing_config").document("rules").set(page)
    db.collection("pricing_config").document("engine_v2").set(v2)
    return db


def eff(db):
    import json
    repo = json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "config.json")))
    return ps.load_rules(db, repo)[0], (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})


def test_the_plan_has_exactly_the_requested_rule_changes():
    rules, v2 = eff(seeded())
    got = {o["label"]: (o["old"], o["new"]) for o in t.plan(rules, v2) if o["kind"] == "rule"}
    assert got == {
        "ORBE_1 USD low start": (35, 40), "ORBE_1 GEL low start": (180, 200), "ORBE_1 GEL high maximum": (280, 320),
        "VGL_AP GEL low start": (170, 150), "XCV_1 USD low minimum": (30, 28), "XCV_1 GEL low minimum": (120, 110),
    }


def test_no_other_season_room_or_field_is_touched():
    rules, v2 = eff(seeded())
    for o in t.plan(rules, v2):
        if o["kind"] != "rule":
            continue
        parts = o["path"].split(".")
        assert o["label"].split()[0] in ("ORBE_1", "VGL_AP", "XCV_1")
        assert "low" in parts or (o["label"] == "ORBE_1 GEL high maximum" and "high" in parts)


def test_fill_fast_for_three_rooms_only_and_one_date_rule_for_new_year():
    rules, v2 = eff(seeded())
    ops = t.plan(rules, v2)
    styles = {o["label"]: (o["old"], o["new"]) for o in ops if o["kind"] == "style"}
    assert styles == {"VGL_AP push style": (None, "aggressive"), "VGL_ST push style": (None, "aggressive"), "BIG_APT push style": (None, "aggressive")}
    rule = [o for o in ops if o["kind"] == "date_rule"]
    assert len(rule) == 1
    r = rule[0]["new"]
    assert (r["from"], r["to"], r["action"], sorted(r["rooms"])) == ("2026-12-28", "2027-01-07", "normal", ["BIG_APT", "VGL_AP", "VGL_ST"])
    assert not any(o["kind"] in ("dead_zone",) for o in ops)                                  # no dead zone change was asked for
    assert not any(o["label"].startswith(("ORBE_1", "ORBE_2", "XCV")) and o["kind"] == "style" for o in ops)


def test_rules_that_live_in_engine_v2_are_changed_there():
    rules, v2 = eff(seeded(vgl_ap_in_v2=True))
    op = [o for o in t.plan(rules, v2) if o["label"] == "VGL_AP GEL low start"][0]
    assert op["doc"] == "engine_v2" and op["path"] == "rules.VGL_AP.GEL.low.start" and (op["old"], op["new"]) == (170, 150)


def test_values_already_in_place_are_skipped():
    db = seeded()
    db.collection("pricing_config").document("rules").update({"startPricesEur.ORBE_1.low": 40.0, "priceRules.XCV_1.low.min": 110.0})
    rules, v2 = eff(db)
    labels = [o["label"] for o in t.plan(rules, v2) if o["kind"] == "rule"]
    assert "ORBE_1 USD low start" not in labels and "XCV_1 GEL low minimum" not in labels and len(labels) == 4


def test_a_change_that_breaks_min_start_max_order_is_refused():
    db = seeded()
    db.collection("pricing_config").document("rules").update({"priceRules.ORBE_1.low.max": 190.0})        # the new start 200 would be above the maximum 190
    rules, v2 = eff(db)
    ops = t.plan(rules, v2)
    problems = t.problems(rules, ops)
    assert any("ORBE_1 GEL low" in p and "start" in p for p in problems)
    assert t.problems(*[eff(seeded())[0], t.plan(*eff(seeded()))]) == []


def test_the_existing_xcv_new_year_rule_is_left_alone_and_the_new_rule_is_not_added_twice():
    db, bucket = seeded(), Bucket()
    t.main([], db=db, bucket=bucket)
    rules_list = db.store["pricing_config"]["engine_v2"]["settings"]["date_rules"]
    assert len(rules_list) == 2 and rules_list[0]["rooms"] == ["XCV_1", "XCV_2"]
    t.main([], db=db, bucket=bucket)
    assert len(db.store["pricing_config"]["engine_v2"]["settings"]["date_rules"]) == 2


def test_the_live_run_backs_up_writes_only_these_fields_marks_the_history_and_is_not_repeated():
    db, bucket = seeded(), Bucket()
    res = t.main([], db=db, bucket=bucket)
    page, v2 = db.store["pricing_config"]["rules"], db.store["pricing_config"]["engine_v2"]
    assert page["startPricesEur"]["ORBE_1"]["low"] == 40 and page["startPrices"]["ORBE_1"]["low"] == 200 and page["priceRules"]["ORBE_1"]["high"]["max"] == 320
    assert page["startPrices"]["VGL_AP"]["low"] == 150 and page["eurRules"]["XCV_1"]["low"]["min"] == 28 and page["priceRules"]["XCV_1"]["low"]["min"] == 110
    # untouched: other seasons, other fields, other rooms
    assert page["startPrices"]["ORBE_1"]["mid"] == 180 and page["startPricesEur"]["ORBE_1"]["high"] == 35 and page["priceRules"]["ORBE_1"]["low"]["max"] == 250
    assert page["priceRules"]["ORBE_1"]["mid"]["max"] == 250 and page["priceRules"]["XCV_1"]["high"]["min"] == 120 and page["startPrices"]["VGL_ST"]["low"] == 150
    rts = v2["settings"]["room_types"]
    assert all(rts[rt]["style"] == "aggressive" for rt in ("VGL_AP", "VGL_ST", "BIG_APT")) and "style" not in rts["ORBE_1"] and "style" not in rts["ORBE_2"]
    assert rts["XCV_1"]["style"] == "aggressive" and rts["BIG_APT"]["engine"] == "live"
    assert len(bucket.files) == 1 and res["ok"]
    assert sorted(x["type"] for x in db.store["pricing_changes"].values()) == ["engine_edit", "quiet_dates_change", "rules_edit"]
    assert t.main([], db=db, bucket=bucket) == {"ops": []}
    assert len(bucket.files) == 1 and len(db.store["pricing_changes"]) == 3
    assert t.plan(*eff(db)) == []


def test_the_run_stops_and_changes_nothing_when_the_backup_cannot_be_made():
    db = seeded()
    before = {k: dict(v) for k, v in db.store["pricing_config"].items()}
    try:
        t.main([], db=db, bucket=None, no_bucket=True)
    except SystemExit:
        pass
    assert db.store["pricing_config"]["rules"] == before["rules"] and db.store["pricing_config"]["engine_v2"] == before["engine_v2"]


def test_undo_puts_every_value_back_and_removes_only_the_new_rule():
    db, bucket = seeded(), Bucket()
    t.main([], db=db, bucket=bucket)
    out = t.main(["--undo"], db=db)
    assert out["undone"] >= 10
    page, v2 = db.store["pricing_config"]["rules"], db.store["pricing_config"]["engine_v2"]
    assert page["startPricesEur"]["ORBE_1"]["low"] == 35 and page["startPrices"]["ORBE_1"]["low"] == 180 and page["priceRules"]["ORBE_1"]["high"]["max"] == 280
    assert page["startPrices"]["VGL_AP"]["low"] == 170 and page["eurRules"]["XCV_1"]["low"]["min"] == 30 and page["priceRules"]["XCV_1"]["low"]["min"] == 120
    rts = v2["settings"]["room_types"]
    assert "style" not in rts["VGL_AP"] and "style" not in rts["BIG_APT"] and rts["XCV_1"]["style"] == "aggressive"
    assert len(v2["settings"]["date_rules"]) == 1 and v2["settings"]["date_rules"][0]["rooms"] == ["XCV_1", "XCV_2"]
    assert t.main(["--undo"], db=db) == {"undone": 0}


def test_the_dry_run_inventory_is_rebuilt_from_the_saved_pictures():
    db = seeded()
    db.collection("pmslog_snapshots").document("2026-12-29_VGL_AP").set({"nights": {"2026-12-29": {"GEL": 180, "USD": 50, "free": 2}, "2027-01-10": {"GEL": 175, "USD": None, "free": 0}}})
    inv = t.inventory_from_snapshots(db, ["VGL_AP", "VGL_ST"], __import__("datetime").date(2026, 12, 29))
    assert inv["VGL_AP"]["2027-01-10"] == {"avail": 0, "prices": {"GEL": 175.0}}
    assert inv["VGL_AP"]["2026-12-29"] == {"avail": 2, "prices": {"GEL": 180.0, "USD": 50.0}}
    assert inv["VGL_ST"] == {}                                                                           # no picture: nothing invented
