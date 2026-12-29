import importlib.util
import json
import os
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
spec = importlib.util.spec_from_file_location("weekly_review", os.path.join(ROOT, "scripts", "weekly_review.py"))
wr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wr)

import weekly_ai as ai  # noqa: E402
import weekly_numbers as wn  # noqa: E402
from test_pmslog import DB  # noqa: E402

FROM, TO = "2026-10-06", "2026-10-12"


def ev(rt, date, day, old, new, kind="move", days_out=10, written=True, **kw):
    return {"rt": rt, "date": date, "day": day, "old": old, "new": new, "kind": kind, "days_out": days_out, "written": written, "min": 100, "max": 200, **kw}


def sample():
    pe = [ev("M", "2026-10-20", "2026-10-07", 150, 140), ev("M", "2026-10-21", "2026-10-08", 140, 150), ev("M", "2026-10-22", "2026-10-09", 120, 100),
          ev("M", "2026-10-13", "2026-10-12", 130, 110, days_out=1, kind="move"),
          ev("M", "2026-10-12", "2026-10-12", 160, 100, kind="tonight", days_out=0),
          ev("M", "2026-10-13", "2026-10-12", 160, 130, kind="tonight", days_out=1),
          ev("M", "2026-10-30", "2026-10-10", 150, 150, written=False, blocked=["Protected by your date rule", "kept by hold"]),
          ev("M", "2026-09-01", "2026-09-01", 1, 2)]                                                   # last week: not counted
    stays = [{"rt": "M", "checkin": "2026-10-12", "checkout": "2026-10-13", "created": "2026-10-12", "per_night": 100.0, "currency": "GEL"},
             {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-15", "created": "2026-10-12", "per_night": 130.0, "currency": "GEL"},
             {"rt": "M", "checkin": "2026-10-01", "checkout": "2026-10-03", "created": "2026-09-20", "per_night": 90.0, "currency": "GEL"}]
    return {"price_events": pe, "booking_events": [{"rt": "M", "day": "2026-10-09", "event": "cancellation"}, {"rt": "M", "day": "2026-10-10", "event": "booking"},
                                                                                                      {"rt": "M", "day": "2026-10-12", "event": "cancellation"}],
            "runs": [{"day": "2026-10-07", "failed_portals": ["EXPEDIA"]}, {"day": "2026-10-08", "failed_portals": []}, {"day": "2026-10-09", "urgent": True, "stopped_room_types": ["M"]}],
            "watchdog_days": {"2026-10-07": "red", "2026-10-08": "green"}, "stays": stays, "limits": lambda rt, n: (150, 100, 200),
            "scorecard": {"finished": 14, "right": 9, "wrong": 3, "unclear": 2, "tracking": 1}, "twin_results": [{"status": "final", "diff_pct": -10}, {"status": "final", "diff_pct": 20}],
            "events": [{"status": "approved", "date": "2026-10-20"}, {"status": "pending", "date": "2026-12-01"}], "room_ids": ["M", "N"], "since": "2026-10-09"}


def test_numbers_count_the_week_only_and_are_exact():
    n = wn.build(sample(), FROM, TO)
    m = n["rooms"]["M"]
    assert n["property_id"] == "maxela" and n["week"] == {"from": FROM, "to": TO, "key": "2026-W42"}
    assert m["price_raises_written"] == 1 and m["price_drops_written"] == 5      # 140->150 up; 150->140, 120->100, 130->110, 160->100, 160->130 down
    assert m["nights_lowered"] == 4                                              # 20, 22 Oct and 13 and 12 Oct (13 Oct twice)
    assert m["nights_hit_min"] == 2 and m["nights_hit_max"] == 0         # 100 on 22 Oct and on 12 Oct
    assert m["last3_price_drops"] == 1 and m["last3_nights_lowered"] == 1 and m["last3_nights_lowered_then_booked"] == 1   # 13 Oct dropped to 110 on 12 Oct and was booked that day
    assert (m["cancelled_tonight_lowered"], m["cancelled_tonight_lowered_then_booked"], m["cancelled_tomorrow_lowered"], m["cancelled_tomorrow_lowered_then_booked"]) == (1, 1, 1, 1)
    assert m["held_back_by_protect"] == 1 and m["held_back_by_hold"] == 0 and m["held_back_other"] == 0     # one decision with two messages counts once
    assert "price_up" not in m and "price_down" not in m and "last3_drops" not in m and "blocked_other" not in m
    assert m["bookings"] == 1 and m["cancellations"] == 1 and m["bookings_made"] == 2 and m["nights_sold"] == 3
    assert m["avg_sold_price_gel"] == 120 and m["avg_start_gel"] == 150 and m["avg_min_gel"] == 100 and m["avg_max_gel"] == 200
    assert m["sold_at_or_near_min"] == 1 and m["sold_at_or_near_max"] == 0
    a = n["all"]
    assert a["runs"] == 3 and a["urgent_runs"] == 1 and a["channel_push_failures"] == {"EXPEDIA": 1} and a["runs_with_stopped_rooms"] == 1
    assert a["watchdog_red_days"] == 1 and a["watchdog_days_recorded"] == 2
    assert a["ideas"] == {"finished": 14, "right": 9, "wrong": 3, "unclear": 2, "tracking": 1}
    assert a["twin"]["finished"] == 2 and a["twin"]["avg_difference_pct"] == 5
    assert a["events"] == {"saved": 2, "approved": 1, "in_the_next_14_days": 1}
    assert n["rooms"]["N"]["nights_sold"] == 0 and any("watchdog result was recorded for 2 of 7" in x for x in n["data_notes"])


def test_thin_data_is_said_not_hidden():
    n = wn.build({"room_ids": ["M"], "since": "2026-10-12"}, FROM, TO)
    notes = " ".join(n["data_notes"])
    assert "only exists since 2026-10-12" in notes and "No idea has finished" in notes and "No bookings were made" in notes


def test_number_check_catches_numbers_that_are_not_in_the_data():
    n = wn.build(sample(), FROM, TO)
    assert wn.unsupported_numbers("Prices went down 5 times and up 1 time on 12 Oct 2026; 120 ₾ on average; last 3 days", n) == []
    assert wn.unsupported_numbers("Prices went down 17 times and the average was 333 ₾", n) == ["17", "333"]


class Fake:
    """A fake Claude client: each call returns the next scripted reply."""
    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = []
        self.messages = self

    def create(self, **kw):
        self.calls.append(kw)

        class B:
            text = json.dumps(self.replies.pop(0))

        class M:
            content = [B()]
        return M()


def draft():
    return {"headline": "A quiet week with 5 price drops.",
            "worked": [{"text": "Cancellation drops tonight sold: 1 of 1.", "refs": ["rooms.M.cancelled_tonight_lowered_then_booked"]},
                       {"text": "Prices rose 77 times, a record.", "refs": ["rooms.M.price_raises_written"]}],
            "didnt": [{"text": "The Expedia push failed 1 time.", "refs": ["all.channel_push_failures.EXPEDIA"]}],
            "upgrades": [{"text": "Check why Expedia failed (1 failure).", "refs": ["all.channel_push_failures"]},
                         {"text": "Invented claim without numbers about the future.", "refs": []}]}


def test_checker_removes_unsupported_claims_and_the_number_check_backs_it_up():
    n = wn.build(sample(), FROM, TO)
    check = {"headline": {"verdict": "yes"}, "items": [
        {"id": "worked.0", "verdict": "yes"}, {"id": "worked.1", "verdict": "yes"},                    # checker wrongly says yes to 77: the number check removes it
        {"id": "didnt.0", "verdict": "yes"}, {"id": "upgrades.0", "verdict": "partly", "fixed_text": "Check why Expedia failed."},
        {"id": "upgrades.1", "verdict": "no", "note": "made up"}]}
    out = ai.apply_check(n, draft(), check)
    assert [i["text"] for i in out["worked"]] == ["Cancellation drops tonight sold: 1 of 1."]
    assert out["didnt"][0]["text"] == "The Expedia push failed 1 time."
    assert [i["text"] for i in out["upgrades"]] == ["Check why Expedia failed."] and out["edited"] == 1
    assert {r["id"] for r in out["removed"]} == {"worked.1", "upgrades.1"}
    assert "77" in [r for r in out["removed"] if r["id"] == "worked.1"][0]["why"]
    assert out["headline"] == "A quiet week with 5 price drops."


def test_no_checker_answer_means_nothing_is_trusted():
    n = wn.build(sample(), FROM, TO)
    out = ai.apply_check(n, draft(), None)
    assert out["worked"] == out["didnt"] == out["upgrades"] == [] and len(out["removed"]) == 5
    assert out["headline_by"] == "numbers" and "did not run" in out["headline_note"] and "2 bookings made" in out["headline"]


def test_two_separate_calls_and_failures_never_crash():
    n = wn.build(sample(), FROM, TO)
    a, c = Fake(draft()), Fake({"headline": {"verdict": "yes"}, "items": [{"id": "worked.0", "verdict": "yes"}]})
    out = ai.review(n, "key", a, c)
    assert len(a.calls) == 1 and len(c.calls) == 1 and a is not c and out["checked"] and len(out["worked"]) == 1
    assert "NUMBERS" in c.calls[0]["messages"][0]["content"] and "REPORT" in c.calls[0]["messages"][0]["content"]
    assert "NUMBERS" in a.calls[0]["messages"][0]["content"] and "REPORT" not in a.calls[0]["messages"][0]["content"]

    class Boom:
        messages = None

        def __init__(self):
            self.messages = self

        def create(self, **kw):
            raise RuntimeError("down")
    assert ai.review(n, "k", Boom(), Boom())["worked"] == []
    out = ai.review(n, "k", Fake(draft()), Boom())
    assert out["checked"] is False and out["error"].startswith("checker failed") and out["worked"] == []


def test_runner_saves_one_report_per_week_and_sends_one_whatsapp(monkeypatch):
    db = DB()
    for e in sample()["price_events"][:3]:
        db.collection("pmslog_price_events").document(f"{e['day']}_{e['date']}").set({**e, "property_id": "maxela"})
    sent = []
    now = datetime(2026, 10, 12, 21, 0)
    monkeypatch.setattr(wn, "load", lambda db, now: (sample(), FROM, TO))
    kw = dict(db=db, now=now, send=lambda to, msg: (sent.append(msg), True)[1], env={"ANTHROPIC_API_KEY": "k"})
    r = wr.main([], analyst_client=Fake(draft()), checker_client=Fake({"headline": {"verdict": "yes"}, "items": [{"id": "worked.0", "verdict": "yes"}]}), **kw)
    doc = db.store["pricing_weekly"]["2026-W42"]
    assert doc["property_id"] == "maxela" and doc["ai_calls"] == 2 and doc["report"]["checked"] and doc["whatsapp"]
    assert sent == ["Weekly pricing report is ready. https://app.maxelaapartments.com/pricing-v2.html#/weekly"]
    wr.main([], analyst_client=Fake(draft()), checker_client=Fake({"headline": {"verdict": "yes"}, "items": []}), **kw)
    assert len(sent) == 1                                                            # same week: no second message
    d = wr.main(["--dry"], **kw)
    assert "numbers" in d
    wr.main(["--no-send"], db=DB(), now=now, send=lambda *a: sent.append("x"), env={"ANTHROPIC_API_KEY": "k"}, analyst_client=Fake(draft()), checker_client=Fake({"headline": {"verdict": "yes"}, "items": []}))
    assert len(sent) == 1


def test_the_log_start_is_found_from_the_data_not_guessed():
    db = DB()
    for i, day in enumerate(("2026-10-13", "2026-10-13", "2026-10-15")):
        db.collection("pmslog_booking_events").document(f"e{i}").set({"day": day})
    assert wn.first_log_day(db) == "2026-10-13"
    assert wn.first_log_day(DB()) == wn.LOG_START


def test_season_date_changes_are_part_of_the_weekly_numbers():
    d = sample()
    d["season_changes"] = [{"day": "2026-10-09", "old": ["12-01..12-23 xmas_low"], "new": ["12-01..12-19 mid"]}, {"day": "2026-09-01", "old": [], "new": []}]
    a = wn.build(d, FROM, TO)["all"]["season_date_changes"]
    assert a["count"] == 1 and a["list"][0]["day"] == "2026-10-09" and a["list"][0]["new"] == ["12-01..12-19 mid"]
    assert wn.build(sample(), FROM, TO)["all"]["season_date_changes"] == {"count": 0, "list": []}


def test_unmarked_season_days_are_mentioned_in_the_weekly_numbers():
    d = sample()
    d["season_unmarked"] = ["03-03", "03-04", "03-05"]
    n = wn.build(d, FROM, TO)
    assert n["all"]["season_unmarked"] == {"count": 3, "text": "3 days unmarked: 3-5 Mar"}
    assert any("3 days unmarked: 3-5 Mar. They use Mid prices until you mark them." in x for x in n["data_notes"])
    assert wn.build(sample(), FROM, TO)["all"]["season_unmarked"]["count"] == 0
    assert wn.unsupported_numbers("3 days are unmarked: 3-5 Mar", n) == []


def test_every_number_has_a_plain_meaning_and_the_analyst_is_told_to_use_it():
    n = wn.build(sample(), FROM, TO)
    for k in ("price_drops_written", "last3_nights_lowered_then_booked", "held_back_other", "cancellations", "cancellations_after_stay"):
        assert k in n["guide"] and len(n["guide"][k]) > 40
    assert "NOT a number of nights" in n["guide"]["price_drops_written"] and "BOOKED AFTER" in n["guide"]["last3_nights_lowered_then_booked"]
    assert "does NOT mean nights are closed" in n["guide"]["held_back_other"]
    for key in {k for r in n["rooms"].values() for k in r} - {"bookings"}:
        assert key in n["guide"] or key.startswith("avg_") or key.startswith("sold_at") or key in ("price_raises_written",), f"{key} has no plain meaning"
    assert "guide" in ai.ANALYST_SYSTEM and "never a number of nights" in ai.ANALYST_SYSTEM and "lowered, then booked" in ai.ANALYST_SYSTEM
    assert "guide" in ai.CHECKER_SYSTEM


def test_the_header_says_the_truth_about_the_checker():
    n = wn.build(sample(), FROM, TO)
    ran_rejected = ai.apply_check(n, draft(), {"headline": {"verdict": "no"}, "items": []})
    assert ran_rejected["checked"] is True and ran_rejected["headline_by"] == "numbers"
    assert "The checker ran" in ran_rejected["headline_note"] and "did not run" not in ran_rejected["headline_note"]
    assert "could not be confirmed" not in ran_rejected["headline"] and "bookings made" in ran_rejected["headline"]
    bad_num = ai.apply_check(n, {**draft(), "headline": "A record 99 price drops."}, {"headline": {"verdict": "yes"}, "items": []})
    assert "99" in bad_num["headline_note"] and bad_num["headline_by"] == "numbers"
    good = ai.apply_check(n, draft(), {"headline": {"verdict": "yes"}, "items": []})
    assert good["headline"] == "A quiet week with 5 price drops." and good["headline_by"] == "analyst" and good["headline_note"] == ""
    fixed = ai.apply_check(n, draft(), {"headline": {"verdict": "partly", "fixed_text": "A quiet week."}, "items": []})
    assert fixed["headline"] == "A quiet week." and fixed["headline_by"] == "checker"


def test_only_real_cancellations_are_counted():
    d = sample()
    d["booking_events"] = [
        {"rt": "M", "day": "2026-10-10", "event": "cancellation", "ref": "a", "checkin": "2026-10-20"},      # real: cancelled before check-in
        {"rt": "M", "day": "2026-10-10", "event": "cancellation", "ref": "b", "checkin": "2026-10-05"},      # the stay was already over: freed nothing
        {"rt": "M", "day": "2026-10-11", "event": "cancellation", "ref": "c", "checkin": "2026-10-25"},      # a change of the same booking
        {"rt": "M", "day": "2026-10-12", "event": "cancellation", "ref": "d", "checkin": "2026-10-12"},      # cancelled on the check-in day: tonight is freed, real
    ]
    d["cancel_class"] = {"c": "changed"}
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert (m["cancellations"], m["cancellations_changed"], m["cancellations_after_stay"]) == (2, 1, 1)
    assert wn.cancel_kind({"checkin": "2026-10-05", "day": "2026-10-10", "ref": "x"}, {"x": "changed"}) == "after_stay"


def test_changed_cancellations_are_found_from_the_reservations(monkeypatch):
    import pmslog
    db = DB()
    def put(did, **r):
        db.collection("reservations").document(did).set({"status": "OK2", "creationDate": "2026-10-10", **r})
    put("100_001", bookingId="100", reservationNumber="100_001", firstName="A", lastName="B", status="CANCELLED")
    put("100_002", bookingId="100", reservationNumber="100_002", firstName="A", lastName="B")                      # same booking, new line
    put("200_001", bookingId="200", reservationNumber="200_001", firstName="C", lastName="D", status="CANCELLED")
    put("300_001", bookingId="300", reservationNumber="300_001", firstName="E", lastName="F", status="CANCELLED")
    put("301_001", bookingId="301", reservationNumber="301_001", firstName="E", lastName="F", creationDate="2026-10-11")  # same guest booked again next day
    refs = {x: pmslog.ref_hash(x) for x in ("100_001", "200_001", "300_001")}
    events = [{"event": "cancellation", "ref": refs[x], "day": "2026-10-10"} for x in refs]
    got = wn.changed_cancellations(db, events)
    assert got == {refs["100_001"]: "changed", refs["300_001"]: "changed"}


def test_a_rerun_by_hand_without_sending_keeps_the_record_of_the_message_already_sent():
    db = DB()
    db.collection("pricing_weekly").document("2026-W42").set({"whatsapp": "2026-10-12T21:00:00"})
    n = wn.build(sample(), FROM, TO)
    data = (sample(), FROM, TO)
    import weekly_numbers
    orig = weekly_numbers.load
    weekly_numbers.load = lambda db_, now_: data
    try:
        wr.main(["--no-send"], db=db, now=datetime(2026, 10, 12, 22, 0), analyst_client=Fake(draft()), checker_client=Fake({"headline": {"verdict": "yes"}, "items": []}), env={"ANTHROPIC_API_KEY": "k"})
    finally:
        weekly_numbers.load = orig
    assert db.store["pricing_weekly"]["2026-W42"]["whatsapp"] == "2026-10-12T21:00:00"


def test_stays_paid_in_dollars_are_converted_to_lari_for_the_average_sold_price():
    d = sample()
    d["stays"] = [{"rt": "M", "checkin": "2026-10-12", "checkout": "2026-10-13", "created": "2026-10-12", "per_night": 40.0, "currency": "USD"},
                  {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-15", "created": "2026-10-12", "per_night": 130.0, "currency": "GEL"},
                  {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-14", "created": "2026-10-12", "per_night": 50.0, "currency": "XYZ"},      # unknown currency: not guessed
                  {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-14", "created": "2026-10-12", "per_night": None, "currency": "USD"}]    # no price: not counted
    d["fx"] = {"USD": 2.5}
    n = wn.build(d, FROM, TO)
    m = n["rooms"]["M"]
    assert m["avg_sold_price_gel"] == round((100 + 130 + 130) / 3)               # 40 USD = 100 lari; the 130-lari stay has 2 nights
    assert m["bookings_made"] == 4
    assert "1 dollar = 2.5 lari" in n["all"]["fx_note"] and any("1 dollar = 2.5 lari" in x for x in n["data_notes"])
    assert n["totals"]["avg_sold_price_gel"] == m["avg_sold_price_gel"]


def test_totals_and_the_week_number_are_data_so_a_headline_with_them_is_not_flagged():
    n = wn.build(sample(), FROM, TO)
    assert n["totals"]["bookings_made"] == sum(r.get("bookings_made") or 0 for r in n["rooms"].values()) == 2
    text = "Week 42: 2 bookings made (3 nights) and 1 real cancellation."
    assert wn.unsupported_numbers(text, n) == []
    assert wn.unsupported_numbers("Week 42: 987 bookings made.", n) == ["987"]       # a number that is nowhere in the data is still caught


def test_a_cut_off_answer_is_tried_once_more_with_a_longer_limit():
    answers = ['{"headline": "x", "worked": [', json.dumps({"headline": "ok", "worked": [], "didnt": [], "upgrades": []})]

    class C:
        def __init__(self):
            self.calls, self.messages = [], self

        def create(self, **kw):
            self.calls.append(kw["max_tokens"])

            class B:
                text = answers[len(self.calls) - 1] if False else None
            b = type("B", (), {"text": answers[len(self.calls) - 1]})
            return type("M", (), {"content": [b()]})()
    c = C()
    out = ai._call(c, "sys", "payload")
    assert out["headline"] == "ok" and c.calls == [8192, 12000]


def test_same_day_drops_have_their_own_line_and_are_not_mixed_into_the_last_3_day_drops():
    d = sample()
    d["price_events"] += [ev("M", "2026-10-12", "2026-10-12", 140, 100, kind="arrival", days_out=0),            # the 17:00 step, the night was booked that day (stay created 12 Oct)
                          ev("M", "2026-10-10", "2026-10-10", 150, 125, kind="arrival", days_out=0),            # an arrival-day drop on a night nobody booked
                          ev("M", "2026-10-10", "2026-10-10", 125, 100, kind="arrival", days_out=0)]
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert (m["same_day_price_drops"], m["same_day_nights_lowered"], m["same_day_nights_lowered_then_booked"]) == (3, 2, 1)
    assert m["last3_price_drops"] == 1 and m["last3_nights_lowered"] == 1                                     # unchanged: arrival-day drops are not counted there
    assert "same_day_price_drops" in wn.GUIDE and "same_day_nights_lowered_then_booked" in wn.GUIDE


def test_held_back_by_the_morning_only_rule_is_counted_apart_and_called_normal():
    d = sample()
    d["price_events"] += [ev("M", "2026-10-20", "2026-10-10", 150, 150, written=False, blocked=["Only the morning run may lower prices."]),
                          ev("M", "2026-10-21", "2026-10-10", 150, 150, written=False, blocked=["Only the morning run may lower prices."]),
                          ev("M", "2026-10-22", "2026-10-10", 150, 150, written=False, blocked=["Limit: at most -15% in 24 hours."])]
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert (m["held_back_morning_only"], m["held_back_other"]) == (2, 1)
    assert "NORMAL" in wn.GUIDE["held_back_morning_only"]


def test_the_reason_of_each_red_watchdog_day_travels_in_the_numbers():
    d = sample()
    d["watchdog_why"] = {"2026-10-07": "4 moves bigger than the rules allow"}
    d["watchdog_days"] = {"2026-10-07": "red", "2026-10-08": "red", "2026-10-09": "green"}
    a = wn.build(d, FROM, TO)["all"]
    assert a["watchdog_red_day_reasons"] == [{"day": "2026-10-07", "why": "4 moves bigger than the rules allow"},
                                             {"day": "2026-10-08", "why": "no reason was stored for this day"}]


def test_the_analyst_and_the_checker_are_told_what_is_normal():
    for text in (ai.ANALYST_SYSTEM, ai.CHECKER_SYSTEM):
        assert "morning-only" in text and "week number" in text
    assert "tonight and tomorrow" in ai.ANALYST_SYSTEM and "REAL problems" in ai.ANALYST_SYSTEM


# ---------------------------------------------------------------- Build 5: the checker's answer cannot break, sold prices are judged after the discounts
class ToolFake:
    """A fake Claude client that answers through the forced structured reply (a tool_use block), like the real one does."""
    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = []
        self.messages = self

    def create(self, **kw):
        self.calls.append(kw)
        data = self.replies.pop(0)

        class B:
            type = "tool_use"
            input = data

        class M:
            content = [B()]
        return M()


def test_the_checker_and_the_analyst_answer_through_a_forced_structured_reply():
    n = wn.build(sample(), FROM, TO)
    rep = {"headline": "5 price drops.", "worked": [], "didnt": [], "upgrades": []}
    a = ToolFake(rep)
    assert ai.analyst(n, "k", a) == rep
    assert a.calls[0]["tool_choice"] == {"type": "tool", "name": "submit"} and a.calls[0]["tools"][0]["name"] == "submit"
    check = {"headline": {"verdict": "yes", "fixed_text": ""}, "items": []}
    c = ToolFake(check)
    assert ai.checker(n, rep, "k", c) == check
    assert c.calls[0]["tools"][0]["input_schema"]["properties"]["items"]["type"] == "array"


def test_a_structured_reply_is_used_even_when_the_text_would_not_be_valid_json():
    class Odd:
        messages = None

        def __init__(self):
            self.messages = self

        def create(self, **kw):
            class T:
                type = "text"
                text = 'Here is the check: {"headline": {"verdict": "yes" "fixed_text": ""}} oops'

            class U:
                type = "tool_use"
                input = {"headline": {"verdict": "yes", "fixed_text": ""}, "items": []}
            return type("M", (), {"content": [T(), U()]})()
    assert ai.checker(wn.build(sample(), FROM, TO), {"headline": "x"}, "k", Odd())["headline"]["verdict"] == "yes"


def test_a_sold_price_below_the_list_minimum_is_normal_it_is_judged_after_the_discounts():
    d = sample()
    d["deals"] = {"genius_pct": 10, "mobile_pct": 10, "last_minute_pct": 16, "last_minute_days": 1}            # stacked: 1 - 0.9 * 0.9 * 0.84 = 32% off at most
    d["stays"] = [{"rt": "M", "checkin": "2026-10-12", "checkout": "2026-10-13", "created": "2026-10-12", "per_night": 80.0, "currency": "GEL"},        # 20% under the list minimum 100: discounts explain it
                  {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-14", "created": "2026-10-12", "per_night": 50.0, "currency": "GEL"}]        # 50% under: not explained
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert m["sold_below_list_min"] == 2 and m["sold_below_floor_after_deals"] == 1 and m["avg_floor_after_deals_gel"] == 68
    assert "sold_below_floor_after_deals" in wn.GUIDE and "sold_below_list_min" in wn.GUIDE
    assert "below the list minimum" in ai.ANALYST_SYSTEM and "sold_below_floor_after_deals" in ai.ANALYST_SYSTEM and "sold_below_floor_after_deals" in ai.CHECKER_SYSTEM


def test_without_the_deals_the_floor_is_the_list_minimum():
    m = wn.build(sample(), FROM, TO)["rooms"]["M"]
    assert m["sold_below_floor_after_deals"] == m["sold_below_list_min"]


def test_the_discount_floor_is_for_booking_stays_and_last_minute_only_when_booked_late():
    d = sample()
    d["deals"] = {"genius_pct": 10, "mobile_pct": 10, "last_minute_pct": 16, "last_minute_days": 1}
    st = lambda created, src, price, ci="2026-10-13", co="2026-10-14": {"rt": "M", "checkin": ci, "checkout": co, "created": created, "per_night": price, "currency": "GEL", "source": src}   # noqa: E731
    d["stays"] = [st("2026-10-12", "booking", 70.0),      # booked a day ahead on Booking: floor 68, 70 is fine
                  st("2026-10-07", "booking", 70.0, "2026-10-20", "2026-10-21"),      # booked 13 days ahead: no last-minute discount, floor 81: below
                  st("2026-10-12", "", 70.0),             # unknown channel: treated like Booking (floor 68): fine
                  st("2026-10-12", "direct", 70.0)]       # direct: no discounts, floor 100: below
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert m["sold_below_floor_after_deals"] == 2


def test_a_structured_reply_cut_off_at_the_limit_is_tried_again_longer():
    n = wn.build(sample(), FROM, TO)
    full = {"headline": {"verdict": "yes", "fixed_text": ""}, "items": []}

    class Cut:
        def __init__(self):
            self.messages, self.calls = self, 0

        def create(self, **kw):
            self.calls += 1

            class B:
                type = "tool_use"
                input = {"headline": {"verdict": "yes", "fixed_text": ""}} if self.calls == 1 else full
            return type("M", (), {"content": [B()], "stop_reason": "max_tokens" if self.calls == 1 else "tool_use"})()
    c = Cut()
    assert ai.checker(n, {"headline": "x"}, "k", c) == full and c.calls == 2


# ---- Airbnb amounts: MiniHotel stores them in lari (the host payout) although the reservation says USD ----

def airbnb_stay(price, created="2026-10-12", ci="2026-10-13", co="2026-10-14", cur="USD"):
    return {"rt": "M", "checkin": ci, "checkout": co, "created": created, "per_night": price, "currency": cur, "source": "airbnb"}


def test_an_airbnb_amount_is_lari_even_when_the_reservation_says_usd():
    assert wn._gel(100.0, "USD", {"USD": 2.5}, "airbnb") == 100.0
    assert wn._gel(100.0, "USD", {"USD": 2.5}, "airbnb.com") == 100.0
    assert wn._gel(40.0, "USD", {"USD": 2.5}, "booking") == 100.0                 # other channels: dollars, converted as before
    assert wn._gel(40.0, "USD", {"USD": 2.5}) == 100.0                              # no channel given: as before
    assert wn._gel(None, "USD", {"USD": 2.5}, "airbnb") is None


def test_the_average_sold_price_does_not_convert_airbnb_stays_a_second_time():
    d = sample()
    d["fx"] = {"USD": 2.5}
    d["stays"] = [airbnb_stay(80.0),                                                                                                                      # 80 lari
                  {"rt": "M", "checkin": "2026-10-13", "checkout": "2026-10-14", "created": "2026-10-12", "per_night": 40.0, "currency": "USD", "source": "booking"}]   # 40 dollars = 100 lari
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert m["avg_sold_price_gel"] == 90
    n = wn.build(d, FROM, TO)
    assert "Airbnb" in n["all"]["fx_note"] and "lari" in n["all"]["fx_note"]
    assert "Airbnb" in wn.GUIDE["avg_sold_price_gel"]


def test_the_owner_test_averages_use_the_same_rule():
    d = sample()
    d["fx"] = {"USD": 2.5}
    d["owner_tests"] = [{"name": "t", "room": "M", "from": "2026-10-05", "to": "2026-10-12", "change": "x"}]
    d["stays"] = [airbnb_stay(80.0, created="2026-10-07"), airbnb_stay(120.0, created="2026-10-01")]
    t = wn.build(d, FROM, TO)["all"]["owner_tests"][0]
    assert t["since_start"]["avg_price_gel"] == 80 and t["before"]["avg_price_gel"] == 120


def test_an_airbnb_stay_is_judged_against_the_airbnb_dollar_list_not_the_lari_list():
    d = sample()
    d["limits_usd"] = lambda rt, n: (120, 90, 200)          # the Airbnb list in lari: minimum 90
    d["stays"] = [airbnb_stay(75.0),     # payout 75 lari: the floor is 90 x 0.80 = 72, so fine (and it is under the LARI list minimum 100, which does not apply)
                  airbnb_stay(50.0)]     # well under 72
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert m["sold_below_floor_after_deals"] == 1
    assert m["avg_floor_after_deals_gel"] == 72


def test_an_airbnb_stay_without_a_dollar_list_is_counted_but_not_judged():
    d = sample()
    d["stays"] = [airbnb_stay(10.0)]
    m = wn.build(d, FROM, TO)["rooms"]["M"]
    assert m["bookings_made"] == 1 and m["avg_sold_price_gel"] == 10
    assert m["sold_below_list_min"] == 0 and m["sold_below_floor_after_deals"] == 0


def test_without_an_ai_key_no_report_is_saved_and_the_week_stays_open(monkeypatch):
    """The Mac has no Claude key. It used to save a 'could not be made' report, which counted as done and kept the real one from being made."""
    db = DB()
    monkeypatch.setattr(wn, "load", lambda db, now: (sample(), FROM, TO))
    sent = []
    with __import__("pytest").raises(SystemExit) as e:
        wr.main([], db=db, now=datetime(2026, 10, 12, 21, 0), send=lambda to, m: sent.append(m), env={})
    assert "no AI key" in str(e.value)
    assert not db.store.get("pricing_weekly") and sent == []
    d = wr.main(["--dry"], db=db, now=datetime(2026, 10, 12, 21, 0), env={})            # the numbers-only look still works without a key
    assert "numbers" in d
