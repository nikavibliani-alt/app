"""Holiday dates only 28 Dec - 7 Jan; 20-27 Dec and 7-14 Jan stay High season (scripts/holiday_ranges_change.py)."""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import holiday_ranges_change as h  # noqa: E402
from calm_pricing import seasons as sn  # noqa: E402
from calm_pricing.config import holiday_ranges, is_holiday, season_of  # noqa: E402

CONFIG = json.load(open(os.path.join(ROOT, "config.json")))
OLD_OVER = [{"from": "12-28", "to": "01-06", "season": "new_year"}, {"from": "12-20", "to": "12-27", "season": "high"}, {"from": "01-07", "to": "01-14", "season": "high"}]


def _plan():
    return h.plan(sn.ranges_from_table(CONFIG["seasons"]), OLD_OVER)


def test_no_day_changes_season_and_nothing_is_flagged():
    p = _plan()
    assert p["problems"] == []
    before = h.effective(sn.ranges_from_table(CONFIG["seasons"]), OLD_OVER)
    after = h.effective(p["new_ranges"], p["new_overrides"])
    assert before == after
    assert sn.check(p["new_ranges"]) == sn.check(sn.ranges_from_table(CONFIG["seasons"])) == []     # every day exactly one season


def test_holidays_are_only_28_dec_to_7_jan():
    p = _plan()
    cfg = {"date_overrides": p["new_overrides"], "seasons": sn.engine_table(p["new_ranges"])}
    days = {md for a, b in holiday_ranges(cfg) for md in sn.days_of(a, b)}
    assert days == set(sn.days_of("12-28", "12-31")) | set(sn.days_of("01-01", "01-07"))
    assert len(days) == 11
    for md in sn.days_of("12-20", "12-27") + sn.days_of("01-08", "01-14"):
        assert not is_holiday(f"2026-{md}" if md[:2] == "12" else f"2027-{md}", cfg), md
    for md in ["12-28", "12-31", "01-01", "01-06", "01-07"]:
        assert is_holiday(f"2026-{md}", cfg), md


def test_the_dates_that_stop_being_holidays_are_high_season_in_the_season_dates():
    p = _plan()
    cfg = {"date_overrides": p["new_overrides"], "seasons": sn.engine_table(p["new_ranges"])}
    for md in sn.days_of("12-20", "12-27") + sn.days_of("01-07", "01-14"):
        assert season_of(f"2026-{md}", cfg) == "high", md
        assert sn.season_of(md, p["new_ranges"]) == "high", md             # High in the season dates themselves, not only through a holiday row
    for md in sn.days_of("12-28", "01-06"):
        assert season_of(f"2026-{md}", cfg) == "new_year", md
    assert sn.season_of("12-19", p["new_ranges"]) == "xmas_low" and sn.season_of("01-15", p["new_ranges"]) == "low"


def test_it_is_safe_to_run_twice_and_refuses_when_the_list_is_not_what_was_expected():
    p = _plan()
    again = h.plan(p["new_ranges"], p["new_overrides"])
    assert again["problems"] == [] and h.strings(again["new_ranges"]) == h.strings(p["new_ranges"]) and again["new_overrides"] == p["new_overrides"]
    odd = h.plan(sn.ranges_from_table(CONFIG["seasons"]), OLD_OVER + [{"from": "05-01", "to": "05-03", "season": "peak"}])
    assert odd["problems"] and "expected" in odd["problems"][0]
