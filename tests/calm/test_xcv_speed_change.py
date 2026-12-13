"""The XCV prices-and-speed change script: lower-only minimums, Fill fast for XCV_1 and XCV_2 except New Year, a smaller dead zone, with backup, history mark and undo."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "scripts"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import xcv_speed_change as t  # noqa: E402
import pricing_shadow as ps  # noqa: E402
from test_orbe2_test import DB, Bucket  # noqa: E402


def seeded():
    db = DB()
    mins = {s: {"min": 35, "max": 60} for s in ps.SEASONS}
    page = {"priceRules": {"XCV_2": {s: {"min": 180, "max": 260} for s in ps.SEASONS}, "XCV_1": {s: {"min": 120, "max": 250} for s in ps.SEASONS}},
            "startPrices": {"XCV_2": {s: 210 for s in ps.SEASONS}, "XCV_1": {s: 200 for s in ps.SEASONS}},
            "eurRules": {"XCV_1": mins, "XCV_2": {s: {"min": 40, "max": 70} for s in ps.SEASONS}},
            "startPricesEur": {"XCV_1": {s: 45 for s in ps.SEASONS}, "XCV_2": {s: 50 for s in ps.SEASONS}}}
    db.collection("pricing_config").document("rules").set(page)
    db.collection("pricing_config").document("engine_v2").set({"settings": {"room_types": {"XCV_1": {"engine": "live", "style": "normal"}, "XCV_2": {"engine": "live"}, "ORBE_2": {"engine": "live"}}, "date_rules": []}})
    return db


def eff(db):
    import json
    repo = json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "config.json")))
    return ps.load_rules(db, repo)[0], (db.collection("pricing_config").document("engine_v2").get().to_dict() or {})


def test_the_plan_lowers_exactly_three_minimums_and_never_raises_one():
    db = seeded()
    rules, v2 = eff(db)
    ops = t.plan(rules, v2)
    mins = {o["label"]: (o["old"], o["new"]) for o in ops if o["kind"] == "minimum"}
    assert mins == {"XCV_1 USD xmas_low minimum": (35, 28), "XCV_1 USD high minimum": (35, 32), "XCV_2 GEL high minimum": (180, 165)}
    low = seeded()
    low.collection("pricing_config").document("rules").update({"eurRules.XCV_1.xmas_low.min": 20.0, "priceRules.XCV_2.high.min": 150.0})
    rules, v2 = eff(low)
    labels = [o["label"] for o in t.plan(rules, v2) if o["kind"] == "minimum"]
    assert labels == ["XCV_1 USD high minimum"]                      # a minimum already below the new value is left alone


def test_the_plan_never_touches_new_year_minimums_or_other_seasons():
    rules, v2 = eff(seeded())
    for o in t.plan(rules, v2):
        if o["kind"] == "minimum":
            assert o["path"].split(".")[-2] in ("xmas_low", "high")


def test_the_plan_sets_fill_fast_for_two_rooms_dead_zone_for_three_and_one_new_year_rule():
    rules, v2 = eff(seeded())
    ops = t.plan(rules, v2)
    assert sorted(o["label"] for o in ops if o["kind"] == "style") == ["XCV_1 push style", "XCV_2 push style"] and all(o["new"] == "aggressive" for o in ops if o["kind"] == "style")
    assert sorted(o["label"] for o in ops if o["kind"] == "dead_zone") == ["ORBE_2 dead zone", "XCV_1 dead zone", "XCV_2 dead zone"]
    rule = [o for o in ops if o["kind"] == "date_rule"][0]["new"]
    assert (rule["from"], rule["to"], rule["action"], rule["rooms"]) == ("2026-12-28", "2027-01-07", "normal", ["XCV_1", "XCV_2"])
    assert not any("ORBE_2" in o["label"] and o["kind"] == "style" for o in ops)          # Orbe_2 gets no Fill fast


def test_the_live_run_backs_up_writes_only_these_fields_marks_the_history_and_is_not_repeated():
    db, bucket = seeded(), Bucket()
    res = t.main([], db=db, bucket=bucket)
    page, v2 = db.store["pricing_config"]["rules"], db.store["pricing_config"]["engine_v2"]
    assert page["eurRules"]["XCV_1"]["xmas_low"]["min"] == 28 and page["eurRules"]["XCV_1"]["high"]["min"] == 32 and page["priceRules"]["XCV_2"]["high"]["min"] == 165
    assert page["eurRules"]["XCV_1"]["new_year"]["min"] == 35 and page["eurRules"]["XCV_1"]["mid"]["min"] == 35                      # other seasons untouched
    assert page["priceRules"]["XCV_2"]["new_year"]["min"] == 180 and page["eurRules"]["XCV_2"]["high"]["min"] == 40
    rts = v2["settings"]["room_types"]
    assert rts["XCV_1"]["style"] == "aggressive" and rts["XCV_2"]["style"] == "aggressive" and "style" not in rts["ORBE_2"]
    assert rts["XCV_1"]["dead_zone_abs"] == {"GEL": 5, "USD": 1} and rts["ORBE_2"]["dead_zone_abs"] == {"GEL": 5, "USD": 1}
    assert rts["XCV_1"]["engine"] == "live" and rts["XCV_1"]["dead_zone_abs"] == {"GEL": 5, "USD": 1}
    assert v2["settings"]["date_rules"] == [t.NY_RULE]
    assert len(bucket.files) == 1 and res["ok"]
    types = sorted(x["type"] for x in db.store["pricing_changes"].values())
    assert types == ["engine_edit", "rules_edit", "xcv_speed_change"]
    assert t.main([], db=db, bucket=bucket) == {"ops": []}                                                                         # run again: nothing to do, nothing written twice
    assert len(bucket.files) == 1 and len(db.store["pricing_changes"]) == 3
    assert t.plan(*eff(db)) == []                                                                                                   # nothing left to do


def test_undo_puts_every_value_back_and_removes_the_new_year_rule():
    db, bucket = seeded(), Bucket()
    t.main([], db=db, bucket=bucket)
    out = t.main(["--undo"], db=db)
    assert out["undone"] >= 5
    page, v2 = db.store["pricing_config"]["rules"], db.store["pricing_config"]["engine_v2"]
    assert page["eurRules"]["XCV_1"]["xmas_low"]["min"] == 35 and page["priceRules"]["XCV_2"]["high"]["min"] == 180
    assert v2["settings"]["room_types"]["XCV_1"]["style"] == "normal" and v2["settings"]["date_rules"] == []
    assert t.main(["--undo"], db=db) == {"undone": 0}
