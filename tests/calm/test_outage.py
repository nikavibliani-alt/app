"""Outage protection: MiniHotel reads are retried (never writes), a run that fails is saved, the watchdog goes red without a morning run by 12:00, the weekly numbers count failed runs."""
import os
import sys
from datetime import datetime

import pytest
import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_live import http, settings_file, xcv_db, xcv_minihotel, LIVE, NOW  # noqa: E402, F401
from test_watchdog import seeded, run_wd, Posted  # noqa: E402, F401

import pricing_calm_live as live  # noqa: E402
import weekly_numbers as wn  # noqa: E402
from calm_pricing.watchdog import missing_morning_issue, short_issues  # noqa: E402


# ---------------------------------------------------------------- retry of reads
def test_a_read_is_tried_three_times_with_waits_and_then_gives_up():
    waits, calls = [], []

    def flaky():
        calls.append(1)
        if len(calls) < 3:
            raise requests.exceptions.ConnectTimeout("x")
        return "ok"
    assert live.retry_read(flaky, sleep=waits.append) == "ok" and len(calls) == 3 and len(waits) == 2

    calls.clear()

    def dead():
        calls.append(1)
        raise requests.exceptions.ConnectTimeout("down")
    with pytest.raises(requests.exceptions.ConnectTimeout):
        live.retry_read(dead, sleep=lambda s: None)
    assert len(calls) == 3


def test_an_error_that_is_not_a_network_error_is_not_retried():
    calls = []

    def bad():
        calls.append(1)
        raise ValueError("a real bug")
    with pytest.raises(ValueError):
        live.retry_read(bad, sleep=lambda s: None)
    assert len(calls) == 1


def test_a_run_survives_two_failed_logins_and_still_writes(http, settings_file, monkeypatch):
    settings_file(LIVE)
    monkeypatch.setattr(live.time, "sleep", lambda s: None)
    n = []

    def cookie():
        n.append(1)
        if len(n) < 3:
            raise requests.exceptions.ConnectTimeout("login down")
        return "c"
    res = live.main([], db=xcv_db(), get=xcv_minihotel(), cookie_fn=cookie, now=NOW)
    assert len(n) == 3 and res["writes"]


# ---------------------------------------------------------------- failed runs are saved
def test_a_run_that_cannot_reach_minihotel_is_saved_as_failed_and_writes_no_price(http, settings_file, monkeypatch):
    settings_file(LIVE)
    monkeypatch.setattr(live.time, "sleep", lambda s: None)
    db = xcv_db()

    def down():
        raise requests.exceptions.ConnectTimeout("SECRET-cookie-or-url")
    with pytest.raises(requests.exceptions.ConnectTimeout):
        live.main([], db=db, get=xcv_minihotel(), cookie_fn=down, now=NOW)
    runs = list(db.store["pricing_calm_runs"].values())
    assert len(runs) == 1
    r = runs[0]
    assert r["ok"] is False and r["failed"] is True and r["main_run"] is False and r["error"] == "ConnectTimeout" and r["day"] == "2026-10-07"
    assert "SECRET" not in str(r)
    assert not [x for x in http if x[0] == "POST"]


def test_a_dry_run_that_fails_saves_nothing(http, settings_file, monkeypatch):
    settings_file(LIVE)
    monkeypatch.setattr(live.time, "sleep", lambda s: None)
    db = xcv_db()
    with pytest.raises(requests.exceptions.ConnectTimeout):
        live.main(["--dry"], db=db, get=xcv_minihotel(), cookie_fn=lambda: (_ for _ in ()).throw(requests.exceptions.ConnectTimeout("x")), now=NOW)
    assert "pricing_calm_runs" not in db.store


# ---------------------------------------------------------------- watchdog
def run(ts, main=True, ok=True, failed=False):
    return {"ts": ts, "day": ts[:10], "main_run": main, "ok": ok, **({"failed": True} if failed else {})}


def test_no_successful_morning_run_by_noon_is_a_problem():
    at = lambda h: datetime(2026, 12, 11, h, 5)   # noqa: E731
    assert missing_morning_issue([], at(11)) is None                                           # not noon yet
    i = missing_morning_issue([], at(13))
    assert i["code"] == "no_main_run" and "morning" in i["text"]
    assert missing_morning_issue([run("2026-12-11T09:02:00")], at(13)) is None                 # the morning run happened
    assert missing_morning_issue([run("2026-12-11T04:02:00", main=False)], at(13))["code"] == "no_main_run"
    assert missing_morning_issue([run("2026-12-11T09:02:00", main=False, ok=False, failed=True)], at(13))["code"] == "no_main_run"
    assert "morning run" in short_issues({"counts": {"no_main_run": 1}})


def test_the_watchdog_goes_red_and_sends_one_message_when_nothing_ran_by_noon(monkeypatch):
    import scripts.price_watchdog as wd
    db, post = seeded(main_run=False, bad=False), Posted()
    monkeypatch.setattr(wd.live, "live_room_types", lambda rules, settings: {"X": {}})
    monkeypatch.setattr(wd.ps, "load_rules", lambda db_, cfg: ({}, {}))
    now = datetime(2026, 10, 7, 13, 10)
    wd.main([], db=db, post=post, now=now, env={"META_ACCESS_TOKEN": "t", "META_PHONE_NUMBER_ID": "1"})
    doc = db.store["pricing_watchdog"]["latest"]
    assert doc["status"] == "red" and doc["counts"].get("no_main_run") == 1 and len(post.calls) == 1
    wd.main([], db=db, post=post, now=now, env={"META_ACCESS_TOKEN": "t", "META_PHONE_NUMBER_ID": "1"})
    assert len(post.calls) == 1                                                                 # once


def test_the_watchdog_with_no_run_at_all_after_noon_is_red_not_waiting(monkeypatch):
    import scripts.price_watchdog as wd
    from test_shadow_script import FakeDB
    db, post = FakeDB(), Posted()
    db.collection("globals").document("config").set({"ownerPhone": "+995 555 000 111"})
    monkeypatch.setattr(wd.live, "live_room_types", lambda rules, settings: {"X": {}})
    monkeypatch.setattr(wd.ps, "load_rules", lambda db_, cfg: ({}, {}))
    wd.main([], db=db, post=post, now=datetime(2026, 10, 7, 13, 10), env={"META_ACCESS_TOKEN": "t", "META_PHONE_NUMBER_ID": "1"})
    assert db.store["pricing_watchdog"]["latest"]["status"] == "red" and len(post.calls) == 1


# ---------------------------------------------------------------- weekly numbers
def test_the_weekly_numbers_count_failed_runs_apart_and_say_so():
    d = {"price_events": [], "booking_events": [], "stays": [], "limits": None, "room_ids": ["M"], "since": "2026-10-01",
         "runs": [{"day": "2026-10-07", "ok": True}, {"day": "2026-10-07", "ok": False, "failed": True, "error": "ConnectTimeout"}, {"day": "2026-10-08", "ok": False, "failed": True, "error": "HTTPError"}]}
    a = wn.build(d, "2026-10-06", "2026-10-12")["all"]
    assert a["runs"] == 1 and a["runs_failed"] == 2 and a["runs_failed_days"] == ["2026-10-07", "2026-10-08"]
    assert "runs_failed" in wn.GUIDE
    notes = wn.build(d, "2026-10-06", "2026-10-12")["data_notes"]
    assert any("failed" in n and "MiniHotel" in n for n in notes)


def test_a_crashed_run_does_not_hide_the_channel_failure_of_the_run_before_it(monkeypatch):
    import scripts.price_watchdog as wd
    db, post = seeded(bad=False), Posted()
    db.collection("pricing_calm_runs").add({"ts": "2026-10-07T09:30:00", "day": "2026-10-07", "ok": True, "main_run": False, "failed_portals": ["BOOKING"], "stopped_room_types": []})
    db.collection("pricing_calm_runs").add({"ts": "2026-10-07T10:30:00", "day": "2026-10-07", "ok": False, "failed": True, "main_run": False, "error": "ConnectTimeout"})
    monkeypatch.setattr(wd.live, "live_room_types", lambda rules, settings: {"X": {}})
    monkeypatch.setattr(wd.ps, "load_rules", lambda db_, cfg: ({}, {}))
    wd.main(["--no-send"], db=db, post=post, now=datetime(2026, 10, 7, 11, 0), env={})
    counts = db.store["pricing_watchdog"]["latest"]["counts"]
    assert counts.get("channel_failed") == 1                                                               # still reported
    assert db.store["pricing_watchdog"]["latest"]["status"] == "red" and "room_stopped" in counts          # "the last run did not finish"


def test_with_no_run_at_all_the_message_names_only_the_missing_morning_run(monkeypatch):
    import scripts.price_watchdog as wd
    from test_shadow_script import FakeDB
    db, post = FakeDB(), Posted()
    db.collection("globals").document("config").set({"ownerPhone": "+995 555 000 111"})
    monkeypatch.setattr(wd.live, "live_room_types", lambda rules, settings: {"X": {}, "Y": {}})
    monkeypatch.setattr(wd.ps, "load_rules", lambda db_, cfg: ({}, {}))
    wd.main([], db=db, post=post, now=datetime(2026, 10, 7, 13, 10), env={"META_ACCESS_TOKEN": "t", "META_PHONE_NUMBER_ID": "1"})
    assert db.store["pricing_watchdog"]["latest"]["counts"] == {"no_main_run": 1}
