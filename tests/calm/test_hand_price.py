"""Keep my hand price: on a single-unit room, a night that was booked and is free again (a cancellation) goes back to "set by you" at the same price,
instead of being brought up to the minimum or dropped. Rooms with 2 or more units keep today's behaviour."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_holiday import mkcfg, inv_of, D, go  # noqa: E402

N = 20


def cfg_room(units):
    cfg = mkcfg(units, mn=160, start=200, mx=300, holiday=False)
    cfg["weekend"]["pct"] = 0
    return cfg


def dec(res):
    return [x for x in res["decisions"] if x["date"] == D(N) and x["currency"] == "GEL"][0]


def set_by_hand(units, hand=150):
    """Day 0: the night shows a price the engine did not write (hand), so it is locked as 'set by you'."""
    cfg = cfg_room(units)
    inv = inv_of(units, hand)
    state = {"X": {D(N): {"GEL": {"last_engine": 200.0}}}}
    res = go(cfg, inv, state, 0, apply=False)
    assert dec(res)["kind"] == "manual"
    return cfg, inv, state


def book(inv, state, cfg, units, day=1):
    inv[D(N)]["avail"] = 0
    res = go(cfg, inv, state, day, apply=False)
    assert "Hand-set price released after a booking." in dec(res)["why"]


def test_a_single_unit_night_booked_and_cancelled_goes_back_to_the_hand_price_not_the_minimum():
    cfg, inv, state = set_by_hand(1, 150)                       # 150 is below the minimum 160
    book(inv, state, cfg, 1)
    inv[D(N)]["avail"] = 1                                       # the booking is cancelled
    res = go(cfg, inv, state, 2, apply=False)
    d = dec(res)
    assert d["kind"] == "manual" and not d["write"] and d["proposed"] == 150
    assert any("set by you" in w.lower() or "hand" in w.lower() for w in d["why"])
    again = go(cfg, inv, state, 3, apply=False)                  # and it stays that way
    assert dec(again)["kind"] == "manual" and not dec(again)["write"]


def test_without_a_cancellation_nothing_changes_for_a_booked_night():
    cfg, inv, state = set_by_hand(1, 150)
    book(inv, state, cfg, 1)
    res = go(cfg, inv, state, 2, apply=False)                    # still booked
    assert dec(res)["kind"] == "hold" and not dec(res)["write"]


def test_a_price_somebody_changed_after_the_booking_is_not_put_back():
    cfg, inv, state = set_by_hand(1, 150)
    book(inv, state, cfg, 1)
    inv[D(N)]["avail"] = 1
    inv[D(N)]["prices"]["GEL"] = 190.0                           # changed by hand again: that is a new hand price, not the old one
    res = go(cfg, inv, state, 2, apply=False)
    assert dec(res)["kind"] == "manual" and dec(res)["proposed"] == 190.0


def test_a_room_with_several_units_keeps_todays_behaviour():
    cfg, inv, state = set_by_hand(3, 150)
    book(inv, state, cfg, 3)
    inv[D(N)]["avail"] = 3
    res = go(cfg, inv, state, 2, apply=False)
    d = dec(res)
    assert d["kind"] != "manual"                                  # the engine takes the night back (brought up to the minimum or moved by the normal rules)
    assert "hand_price" not in state["X"][D(N)]["GEL"]


def test_the_hand_price_is_forgotten_when_the_night_is_given_back_to_the_engine():
    cfg, inv, state = set_by_hand(1, 150)
    book(inv, state, cfg, 1)
    inv[D(N)]["avail"] = 1
    now = go(cfg, inv, state, 2, apply=False)
    assert dec(now)["kind"] == "manual"
    from datetime import datetime, timedelta
    from test_rules import TODAY
    from calm_pricing import run
    res = run({"now": datetime.combine(TODAY + timedelta(days=3), datetime.min.time()) + timedelta(hours=9), "inventory": {"X": {k: v for k, v in inv.items() if k >= D(3)}},
               "reservations": [], "release_manual": [f"X|{D(N)}"]}, cfg, state)
    assert dec(res)["kind"] != "manual"


def test_a_release_given_while_the_night_is_booked_means_the_old_hand_price_is_not_restored_later():
    cfg, inv, state = set_by_hand(1, 150)
    book(inv, state, cfg, 1)
    from datetime import datetime, timedelta
    from test_rules import TODAY
    from calm_pricing import run
    at = lambda d: datetime.combine(TODAY + timedelta(days=d), datetime.min.time()) + timedelta(hours=9)   # noqa: E731
    shown = lambda d: {k: v for k, v in inv.items() if k >= D(d)}                                           # noqa: E731
    run({"now": at(2), "inventory": {"X": shown(2)}, "reservations": [], "release_manual": [f"X|{D(N)}"]}, cfg, state)      # still booked
    inv[D(N)]["avail"] = 1
    res = go(cfg, inv, state, 3, apply=False)
    assert dec(res)["kind"] != "manual"


def test_an_old_hand_price_is_not_brought_back_weeks_later():
    cfg, inv, state = set_by_hand(1, 150)
    book(inv, state, cfg, 1)
    inv[D(N)]["avail"] = 1
    inv[D(N + 5)]["avail"] = 1
    state["X"][D(N)]["GEL"]["hand_price_at"] = "2026-08-01T09:00:00"                  # saved long ago
    res = go(cfg, inv, state, 2, apply=False)
    assert dec(res)["kind"] != "manual"
