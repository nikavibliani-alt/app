"""XCV prices and speed: a per-room dead zone that is not used on holiday nights, and Fill fast kept off the New Year dates by a "balanced" date rule."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_holiday import mkcfg, inv_of, D, go, HOL  # noqa: E402

# single unit, empty, 20 days out: status far_behind, target 184 (start 200); the global dead zone is 10 lari
PRICE = 192


def dec(res, k):
    return [x for x in res["decisions"] if x["date"] == D(k) and x["currency"] == "GEL"][0]


def room_cfg(dz=None, holiday=False, style=None, rules=None):
    cfg = mkcfg(1, mn=100, start=200, mx=300, holiday=holiday, rules=rules)
    cfg["weekend"]["pct"] = 0
    if dz is not None:
        cfg["room_types"]["X"]["dead_zone_abs"] = dz
    if style:
        cfg["room_types"]["X"]["style"] = style
    return cfg


def test_without_a_room_setting_the_global_dead_zone_holds_a_gap_of_8_lari():
    res = go(room_cfg(), inv_of(1, PRICE), {}, 0, apply=False)
    d = dec(res, 20)
    assert not d["write"] and d["why"][-1] == "Already close to the target: no change."


def test_a_room_dead_zone_of_5_lari_lets_the_same_gap_move():
    res = go(room_cfg(dz={"GEL": 5}), inv_of(1, PRICE), {}, 0, apply=False)
    d = dec(res, 20)
    assert d["write"] and d["proposed"] < PRICE and d["proposed"] >= 184


def test_the_room_dead_zone_is_not_used_on_holiday_nights():
    cfg = room_cfg(dz={"GEL": 5}, holiday=True)          # the holiday range of the test covers days 14..54
    res = go(cfg, inv_of(1, PRICE), {}, 0, apply=False)
    d = dec(res, 20)
    assert not d["write"]                                  # holiday nights keep today's behaviour


def test_a_currency_without_a_room_value_keeps_the_global_dead_zone():
    res = go(room_cfg(dz={"USD": 1}), inv_of(1, PRICE), {}, 0, apply=False)
    assert not dec(res, 20)["write"]


def test_bad_room_dead_zone_values_are_ignored_not_fatal():
    for bad in ("x", {"GEL": "x"}, {"GEL": -3}, {"GEL": 0}, [5]):
        cfg = room_cfg(dz=bad)
        res = go(cfg, inv_of(1, PRICE), {}, 0, apply=False)
        assert not dec(res, 20)["write"], bad                # an unusable value never makes the engine move more


def test_the_room_dead_zone_helper_clamps_and_ignores_bad_values():
    from calm_pricing.engine import _room_dead_zone
    assert _room_dead_zone({"dead_zone_abs": {"GEL": 5, "USD": 1}}, "GEL", None) == 5 and _room_dead_zone({"dead_zone_abs": {"GEL": 5, "USD": 1}}, "USD", None) == 1
    assert _room_dead_zone({"dead_zone_abs": {"GEL": 500}}, "GEL", None) == 50           # never wider than 50
    assert _room_dead_zone({"dead_zone_abs": {"GEL": 5}}, "GEL", "holiday") is None      # not on holiday or hold nights
    assert _room_dead_zone({"dead_zone_abs": {"GEL": 5}}, "GEL", "hold") is None
    for bad in (None, "x", [5], {"GEL": "x"}, {"GEL": -3}, {"GEL": 0}, {"USD": 1}):
        assert _room_dead_zone({"dead_zone_abs": bad}, "GEL", None) is None, bad
    assert _room_dead_zone({}, "GEL", None) is None


def test_fill_fast_is_off_on_the_dates_of_a_balanced_date_rule():
    """The room is on Fill fast; a 'normal' date rule for the New Year dates puts those nights back on the balanced style (no code, same rule the page offers)."""
    rule = [{"from": D(10), "to": D(30), "rooms": ["X"], "action": "normal"}]
    on = go(room_cfg(style="aggressive"), inv_of(1, 200), {}, 0, apply=False)
    off = go(room_cfg(style="aggressive", rules=rule), inv_of(1, 200), {}, 0, apply=False)
    assert dec(on, 20)["style"] == "aggressive" and dec(off, 20)["style"] == "normal"
    assert dec(on, 40)["style"] == dec(off, 40)["style"] == "aggressive"          # outside the rule's dates nothing changes
    assert dec(on, 20)["target"] < dec(off, 20)["target"]                         # Fill fast aims lower than balanced


def test_the_live_runner_passes_the_room_dead_zone_on_to_the_engine():
    import pricing_calm_live as live
    rules = {"XCV_1": {"GEL": {"mid": {"min": 1, "start": 2, "max": 3}}}}
    settings = {"room_types": {"XCV_1": {"engine": "live", "style": "aggressive", "dead_zone_abs": {"GEL": 5, "USD": 1}, "something_else": 1}}}
    got = live.live_room_types(rules, settings)["XCV_1"]
    assert got["dead_zone_abs"] == {"GEL": 5, "USD": 1} and got["style"] == "aggressive" and "something_else" not in got


def test_fill_fast_is_never_used_on_holiday_nights_and_a_room_dead_zone_never_widens():
    cfg = room_cfg(style="aggressive", holiday=True)
    res = go(cfg, inv_of(1, 200), {}, 0, apply=False)
    assert dec(res, 20)["style"] == "normal"                       # holiday night: balanced although the room is on Fill fast
    from calm_pricing.engine import _dead_zone_abs
    assert _dead_zone_abs(5, 10) == 5 and _dead_zone_abs(40, 10) == 10 and _dead_zone_abs(None, 10) == 10
