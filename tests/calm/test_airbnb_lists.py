"""The Airbnb price lists: every push writes the SAME number to MiniHotel's "EUR" list and its "*ALL" list (GEL stays apart for Booking and Expedia),
and the live runner reads both lists, sets *ALL equal to EUR where they differ (never on hand-set nights, never 28 Dec - 7 Jan), and reads them back after the push."""
import json
import os
import sys
from datetime import date, datetime, timedelta

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_live import http, settings_file, xcv_db, LIVE, TODAY, NOW  # noqa: E402,F401
import pricing_calm_live as live  # noqa: E402

D = date(2026, 12, 29)


def w(rt, ds, cur, price, kind="move"):
    return {"rt": rt, "date": ds, "currency": cur, "price": price, "kind": kind}


def lists_of(payload):
    """{(rt, date): {list name: price}} from a payload."""
    return {(e["roomTypeCode"], d["Date"]): {r["PriceList"]: r["Price"] for r in d["Rates"]} for e in payload for d in e["Dates"]}


# ---- the payload ---------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind", ["move", "correction", "fill", "reset", "far_reset", "arrival", "tonight", "own", "newlisting"])
def test_every_kind_of_dollar_write_puts_the_same_number_in_eur_and_all(kind):
    got = lists_of(live.build_payload([w("XCV_1", "2027-01-20", "USD", 37.0, kind), w("XCV_1", "2027-01-20", "GEL", 110.0, kind)]))
    assert got[("XCV_1", "2027-01-20")] == {"GEL": 110.0, "EUR": 37.0, "*ALL": 37.0}


def test_a_lari_write_leaves_both_airbnb_lists_alone_and_a_dollar_write_leaves_lari_alone():
    got = lists_of(live.build_payload([w("MAXELA", "2027-01-20", "GEL", 190.0), w("ORBE_2", "2027-01-20", "USD", 52.0)]))
    assert got[("MAXELA", "2027-01-20")] == {"GEL": 190.0}
    assert got[("ORBE_2", "2027-01-20")] == {"EUR": 52.0, "*ALL": 52.0}


def test_the_same_night_twice_gives_one_number_in_both_lists_the_last_one():
    p = live.build_payload([w("XCV_1", "2027-01-20", "USD", 40.0), w("XCV_1", "2027-01-20", "USD", 38.0, "correction"), w("XCV_1", "2027-01-20", "GEL", 120.0), w("XCV_1", "2027-01-20", "GEL", 115.0)])
    rates = p[0]["Dates"][0]["Rates"]
    assert sorted((r["PriceList"], r["Price"]) for r in rates) == [("*ALL", 38.0), ("EUR", 38.0), ("GEL", 115.0)]      # one entry per list, no conflict


# ---- reading both lists --------------------------------------------------------------------------------------------------

def fake_get(rows):
    """rows: {rt: {date: [rates]}} -> a get() like MiniHotel's."""
    def get(url, params=None, headers=None, timeout=None):
        out = [{"RoomTypeCode": rt, "Dates": [{"Date": f"{ds}T00:00:00", "Rates": rates} for ds, rates in dates.items()]} for rt, dates in rows.items()]

        class R:
            def raise_for_status(self):
                pass

            def json(self):
                return out
        return R()
    return get


def test_the_lists_are_read_as_eur_and_all_and_other_lists_are_ignored():
    get = fake_get({"XCV_1": {"2027-01-20": [{"PriceList": "GEL", "Price": 110}, {"PriceList": "EUR", "Price": 37}, {"PriceList": "*ALL", "Price": 38}, {"PriceList": "WUBD", "Price": 0}],
                              "2027-01-21": [{"PriceList": "EUR", "Price": 36}],
                              "2027-01-22": []},
                    "ROOMS": {"2027-01-20": [{"PriceList": "EUR", "Price": 1}]}})
    got = live.read_airbnb_lists("c", D, 90, ["XCV_1"], get=get)
    assert got == {"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}, "2027-01-21": {"EUR": 36.0, "ALL": None}, "2027-01-22": {"EUR": None, "ALL": None}}}


# ---- the hand price wins in either field ------------------------------------------------------------------------------------

LIVE_RTS = {"XCV_1": {"currencies": ["GEL", "USD"]}, "ORBE_2": {"currencies": ["USD"]}, "MAXELA": {"currencies": ["GEL"]}}
N = ("XCV_1", "2027-01-20")


def mirror(lists, writes=(), refs=None, only=None, today=D):
    return live.airbnb_mirror(lists, list(writes), refs if refs is not None else {}, LIVE_RTS, today, only)


def test_usd_changed_by_hand_while_eur_still_equals_the_last_push_the_usd_number_goes_to_both():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 45.0}}}, refs={N: 37.0})
    assert m == [{"rt": "XCV_1", "date": "2027-01-20", "currency": "USD", "price": 45.0, "kind": "hand_adopt", "inventory": 45.0}]
    assert rep["XCV_1"]["adopted_all"] == 1 and rep["XCV_1"]["differ"] == 1 and rep["XCV_1"]["both_changed"] == 0


def test_eur_changed_by_hand_while_all_still_equals_the_last_push_the_eur_number_goes_to_both():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 37.0}}}, refs={N: 37.0})
    assert m == [{"rt": "XCV_1", "date": "2027-01-20", "currency": "USD", "price": 45.0, "kind": "mirror"}]
    assert rep["XCV_1"]["copied_eur"] == 1 and rep["XCV_1"]["adopted_all"] == 0


def test_both_changed_and_different_leaves_both_and_names_the_night():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 47.0}}}, refs={N: 37.0})
    assert m == [] and rep["XCV_1"]["both_changed"] == 1
    assert rep["_both_changed"] == [{"rt": "XCV_1", "date": "2027-01-20", "eur": 45.0, "all": 47.0, "last_push": 37.0}]


def test_without_a_known_last_push_nobody_can_tell_which_field_is_yours_so_nothing_is_touched():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 47.0}}}, refs={})
    assert m == [] and rep["XCV_1"]["no_last_push"] == 1


def test_the_reference_is_the_engines_last_push_or_for_a_set_by_you_night_the_hand_price():
    state = {"XCV_1": {"2027-01-20": {"USD": {"last_engine": 41.0}},
                       "2027-01-21": {"USD": {"last_engine": 41.0, "manual_until": "forever", "manual_price": 44.0}},
                       "2027-01-22": {"GEL": {"last_engine": 120.0}}, "2027-01-23": {"USD": {}}},
             "MAXELA": {"2027-01-20": {"USD": {"last_engine": 9.0}}}}
    refs = live.usd_refs(state, ["XCV_1"])
    assert refs == {("XCV_1", "2027-01-20"): 41.0, ("XCV_1", "2027-01-21"): 44.0}


def test_a_set_by_you_night_follows_the_same_rule_with_the_hand_price_as_reference():
    refs = {N: 44.0}                                                              # the engine holds your price 44
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 44.0, "ALL": 50.0}}}, refs=refs)     # you changed USD to 50: it wins
    assert [(x["price"], x["kind"]) for x in m] == [(50.0, "hand_adopt")]
    m2, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 52.0, "ALL": 44.0}}}, refs=refs)    # you changed EUR to 52: it wins
    assert [(x["price"], x["kind"]) for x in m2] == [(52.0, "mirror")]


def test_a_difference_under_half_a_dollar_is_the_same_number():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 37.2}}}, refs={N: 37.0})
    assert m == []


def test_a_night_the_engine_writes_in_this_run_is_covered_by_its_own_write():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}}}, writes=[w("XCV_1", "2027-01-20", "USD", 35.0)], refs={N: 37.0})
    assert m == [] and rep["XCV_1"]["with_engine_write"] == 1


def test_28_dec_to_7_jan_is_never_touched_but_the_days_next_to_it_are():
    nights = {ds: {"EUR": 50.0, "ALL": 51.0} for ds in ("2026-12-27", "2026-12-28", "2027-01-01", "2027-01-07", "2027-01-08")}
    refs = {("XCV_1", ds): 50.0 for ds in nights}                                  # every one would be adopted
    m, rep = mirror({"XCV_1": nights}, refs=refs, today=date(2026, 12, 20))
    assert sorted(x["date"] for x in m) == ["2026-12-27", "2027-01-08"] and rep["XCV_1"]["new_year"] == 3
    m2, _ = mirror({"XCV_1": {"2028-01-03": {"EUR": 50.0, "ALL": 51.0}}}, refs={("XCV_1", "2028-01-03"): 50.0}, today=date(2027, 12, 1))
    assert m2 == []                                                                                                   # every year, not only this one


def test_past_nights_rooms_without_an_airbnb_list_and_missing_values_are_left_alone():
    lists = {"XCV_1": {"2027-01-31": {"EUR": 1.0, "ALL": 2.0}, "2027-02-03": {"EUR": 40.0, "ALL": None}, "2027-02-04": {"EUR": None, "ALL": 40.0}, "2027-02-01": {"EUR": 10.0, "ALL": 12.0}},
             "MAXELA": {"2027-02-03": {"EUR": 40.0, "ALL": 50.0}}}
    refs = {("XCV_1", "2027-01-31"): 2.0, ("XCV_1", "2027-02-01"): 12.0}
    m, rep = mirror(lists, refs=refs, today=date(2027, 2, 1))
    assert [x["date"] for x in m] == ["2027-02-01"]                                           # today counts, yesterday does not
    assert rep["XCV_1"]["no_value"] == 2 and "MAXELA" not in rep


def test_a_cancellation_run_only_looks_at_its_own_nights():
    lists = {"XCV_1": {"2027-02-01": {"EUR": 40.0, "ALL": 41.0}, "2027-02-02": {"EUR": 40.0, "ALL": 41.0}}}
    refs = {("XCV_1", "2027-02-01"): 41.0, ("XCV_1", "2027-02-02"): 41.0}
    m, _ = mirror(lists, refs=refs, only={"rooms": ["XCV_1"], "dates": ["2027-02-02"]})
    assert [x["date"] for x in m] == ["2027-02-02"]


def test_one_run_copies_at_most_300_nights_and_takes_over_at_most_60_hand_prices_and_says_so():
    mk = lambda n: {(date(2027, 2, 1) + timedelta(days=i)).isoformat(): {"EUR": 40.0, "ALL": 45.0} for i in range(n)}   # noqa: E731
    lists = {"XCV_1": mk(120), "ORBE_2": mk(300)}
    refs = {(rt, ds): 45.0 for rt in lists for ds in lists[rt]}                    # EUR changed by hand everywhere: copies
    m, rep = mirror(lists, refs=refs)
    assert len(m) == 300 and rep["_capped"] is True
    refs2 = {(rt, ds): 40.0 for rt in lists for ds in lists[rt]}                   # USD changed by hand everywhere: hand prices taken over
    m2, rep2 = mirror(lists, refs=refs2)
    assert len(m2) == 60 and rep2["_adopt_capped"] is True and rep2["XCV_1"]["adopt_skipped"] + rep2["ORBE_2"]["adopt_skipped"] == 360


# ---- the live run ----------------------------------------------------------------------------------------------------------

def stateful_minihotel(sent, price_gel=110, price_eur=42, all_diff=None, eur_diff=None, fail_second_read=False):
    """A MiniHotel that remembers what was written to it, so the read-back after the push shows the real result. all_diff: {date: *ALL price} before the run."""
    reads = {"n": 0}
    state = {}                                                              # (rt, date) -> {list: price}

    def get(url, params=None, headers=None, timeout=None):
        reads["n"] += 1
        if fail_second_read and reads["n"] >= 2:
            raise RuntimeError("MiniHotel did not answer")
        for m, u, body in sent:                                             # apply every write seen so far (once)
            if m == "POST" and u.endswith("/api/ScreenA") and id(body) not in state.setdefault("_applied", set()):
                state["_applied"].add(id(body))
                for e in body:
                    for d in e["Dates"]:
                        cell = state.setdefault((e["roomTypeCode"], d["Date"]), {})
                        for r in d["Rates"]:
                            cell[r["PriceList"]] = r["Price"]
        out = []
        for rt in params["rooms"].split(","):
            dates = []
            for i in range(91):
                ds = (TODAY + timedelta(days=i)).isoformat()
                cell = {"GEL": price_gel, "EUR": (eur_diff or {}).get(ds, price_eur), "*ALL": (all_diff or {}).get(ds, price_eur)}
                cell.update({k: v for k, v in state.get((rt, ds), {}).items()})
                dates.append({"Date": ds + "T00:00:00", "Availability": "", "DefaultAvailability": 1, "Rates": [{"PriceList": k, "Price": v} for k, v in cell.items()]})
            out.append({"RoomTypeCode": rt, "Dates": dates})

        class R:
            def raise_for_status(self):
                pass

            def json(self):
                return out
        return R()
    get.reads = reads
    return get


def quiet_nights(settings_file, http_):
    """Nights where the engine itself writes nothing with prices at the start price: found by a dry run on matching lists."""
    settings_file(LIVE)
    res = live.main(["--dry"], db=xcv_db(), get=stateful_minihotel(http_), cookie_fn=lambda: "c", now=NOW)
    busy = {(x["rt"], x["date"]) for x in res["writes"] if x["currency"] == "USD"}
    return [(TODAY + timedelta(days=i)).isoformat() for i in range(10, 90) if ("XCV_1", (TODAY + timedelta(days=i)).isoformat()) not in busy]


def seed_last_push(db, nights, price=42.0, **extra):
    """The engine's memory: what it last pushed (and, if given, other marks) for these nights of XCV_1 in the dollar list."""
    db.collection("pricing_engine_state").document("live_XCV_1").set({"data": {n: {"USD": {"last_engine": price, **extra}} for n in nights}})


def night_cell(posts, night):
    got = lists_of(posts[0])
    return got.get(("XCV_1", night + "T00:00:00")) or got.get(("XCV_1", night))


def test_usd_changed_by_hand_goes_into_eur_too_and_the_night_is_marked_set_by_you(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [night])
    res = live.main([], db=db, get=stateful_minihotel(http, all_diff={night: 47}), cookie_fn=lambda: "c", now=NOW)
    posts = [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    cell = night_cell(posts, night)
    assert cell.get("EUR") == 47 and cell.get("*ALL") == 47 and "GEL" not in cell          # your USD number in both lists; lari not touched
    st = db.store["pricing_engine_state"]["live_XCV_1"]["data"][night]["USD"]
    assert st["manual_until"] and st["manual_price"] == 47                                 # set by you
    assert any("AIRBNB" in u for m, u, b in http if "SendPrices" in u)
    rep = next(iter(db.store["pricing_calm_runs"].values()))["airbnb_lists"]
    assert rep["rooms"]["XCV_1"]["adopted_all"] == 1 and rep["after"]["differ"] == 0 and rep["after"]["example"]["eur"] == rep["after"]["example"]["all"] == 47
    assert res["sent"]


def test_eur_changed_by_hand_goes_into_all_too(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [night])
    live.main([], db=db, get=stateful_minihotel(http, eur_diff={night: 45}), cookie_fn=lambda: "c", now=NOW)
    posts = [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    cell = night_cell(posts, night)
    assert cell.get("EUR") == 45 and cell.get("*ALL") == 45
    assert db.store["pricing_engine_state"]["live_XCV_1"]["data"][night]["USD"]["manual_until"]       # the engine marks a hand-changed EUR as set by you
    rep = next(iter(db.store["pricing_calm_runs"].values()))["airbnb_lists"]
    assert rep["rooms"]["XCV_1"]["copied_eur"] == 1 and rep["after"]["differ"] == 0


def test_both_changed_and_different_leaves_both_lists_and_is_named_in_the_run_record(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [night])
    live.main([], db=db, get=stateful_minihotel(http, eur_diff={night: 45}, all_diff={night: 47}), cookie_fn=lambda: "c", now=NOW)
    for body in [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]:
        assert ("XCV_1", night + "T00:00:00") not in lists_of(body) and ("XCV_1", night) not in lists_of(body)
    rep = next(iter(db.store["pricing_calm_runs"].values()))["airbnb_lists"]
    assert rep["rooms"]["XCV_1"]["both_changed"] == 1
    assert {"rt": "XCV_1", "date": night, "eur": 45.0, "all": 47.0, "last_push": 42.0} in rep["both_changed"]


def test_with_no_known_last_push_nothing_is_touched(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    live.main([], db=db, get=stateful_minihotel(http, all_diff={night: 47}), cookie_fn=lambda: "c", now=NOW)
    for body in [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]:
        assert ("XCV_1", night + "T00:00:00") not in lists_of(body) and ("XCV_1", night) not in lists_of(body)


def test_all_the_nights_the_engine_writes_end_with_the_same_number_in_both_lists(http, settings_file):
    settings_file(LIVE)
    db = xcv_db()
    live.main([], db=db, get=stateful_minihotel(http, price_gel=200, price_eur=60), cookie_fn=lambda: "c", now=NOW)
    for body in [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]:
        for cell in lists_of(body).values():
            if "EUR" in cell or "*ALL" in cell:
                assert cell.get("EUR") == cell.get("*ALL")
    run = next(iter(db.store["pricing_calm_runs"].values()))
    assert run["airbnb_lists"]["after"]["differ"] == 0


def test_new_year_nights_with_different_lists_are_left_exactly_as_they_are(http, settings_file):
    quiet = quiet_nights(settings_file, http)
    ny = [d for d in quiet if "2026-12-28" <= d <= "2027-01-06"]
    if not ny:
        pytest.skip("no quiet New Year night in this window")
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [ny[0]])
    get = stateful_minihotel(http, all_diff={ny[0]: 99})
    live.main([], db=db, get=get, cookie_fn=lambda: "c", now=NOW)
    for body in [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]:
        assert ("XCV_1", ny[0] + "T00:00:00") not in lists_of(body) and ("XCV_1", ny[0]) not in lists_of(body)
    run = next(iter(db.store["pricing_calm_runs"].values()))
    assert run["airbnb_lists"]["rooms"]["XCV_1"]["new_year"] >= 1


def test_a_dry_run_shows_what_would_be_set_and_writes_nothing(http, settings_file):
    quiet = quiet_nights(settings_file, http)
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [quiet[2]])
    before = json.dumps({k: v for k, v in db.store.items() if k != "pricing_engine_state"}, sort_keys=True, default=str)
    marks_before = json.dumps(db.store["pricing_engine_state"]["live_XCV_1"]["data"][quiet[2]], sort_keys=True)
    res = live.main(["--dry"], db=db, get=stateful_minihotel(http, all_diff={quiet[2]: 47}), cookie_fn=lambda: "c", now=NOW)
    assert not [h for h in http if h[0] == "POST"]
    assert any(x.get("kind") == "hand_adopt" for x in res["mirror"])
    assert json.dumps({k: v for k, v in db.store.items() if k != "pricing_engine_state"}, sort_keys=True, default=str) == before     # nothing saved (the fake hands out its stored state object itself, so that one is judged on the night's marks)
    assert json.loads(marks_before) == {"USD": {"last_engine": 42.0}}          # (in a dry run the engine marks the night in memory only; nothing is saved)


def test_paused_sets_nothing(http, settings_file):
    quiet = quiet_nights(settings_file, http)
    settings_file(LIVE)
    db = xcv_db()
    db.collection("pricing_config").document("control").set({"paused": True})
    seed_last_push(db, [quiet[2]])
    live.main([], db=db, get=stateful_minihotel(http, all_diff={quiet[2]: 47}), cookie_fn=lambda: "c", now=NOW)
    assert not [h for h in http if h[0] == "POST"]


def test_when_the_second_read_fails_the_run_still_writes_prices_and_says_so(http, settings_file):
    settings_file(LIVE)
    db = xcv_db()
    res = live.main([], db=db, get=stateful_minihotel(http, price_gel=200, price_eur=60, fail_second_read=True), cookie_fn=lambda: "c", now=NOW)
    assert res["sent"] and [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    run = next(iter(db.store["pricing_calm_runs"].values()))
    assert "could not be read" in run["airbnb_lists"]["note"]


def test_a_usd_hand_price_also_wins_on_a_night_the_engine_would_have_written_this_run(http, settings_file):
    """EUR 60 is above the maximum, so the engine writes every night. You set *ALL to 47 on one night: that night keeps your 47 in both lists, the engine's number does not win."""
    settings_file(LIVE)
    db = xcv_db()
    night = (TODAY + timedelta(days=20)).isoformat()
    seed_last_push(db, [night], price=60.0)
    res = live.main([], db=db, get=stateful_minihotel(http, price_gel=200, price_eur=60, all_diff={night: 47}), cookie_fn=lambda: "c", now=NOW)
    posts = [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    cell = night_cell(posts, night)
    assert cell.get("EUR") == 47 and cell.get("*ALL") == 47                              # your number, in both lists
    other = night_cell(posts, (TODAY + timedelta(days=21)).isoformat())
    assert other.get("EUR") == other.get("*ALL") and other.get("EUR") != 47               # the other nights follow the engine, in both lists
    st = db.store["pricing_engine_state"]["live_XCV_1"]["data"][night]["USD"]
    assert st["manual_until"] and st["manual_price"] == 47
    assert res["sent"]


# ---- rounding noise: a difference of 1 or less from the last push is NOT a hand change -------------------------------------------

def test_a_difference_of_one_in_all_alone_sets_both_lists_to_the_engines_number_without_marking_the_night():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}}}, refs={N: 37.0})
    assert m == [{"rt": "XCV_1", "date": "2027-01-20", "currency": "USD", "price": 37.0, "kind": "noise_fix"}]      # no "hand_adopt", no inventory change: EUR is already the engine's
    assert rep["XCV_1"]["noise_fixed"] == 1 and rep["XCV_1"]["adopted_all"] == 0


def test_a_difference_of_one_in_eur_shows_the_engine_its_own_number_so_the_night_is_not_set_by_you():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 38.0, "ALL": 37.0}}}, refs={N: 37.0})
    assert m == [{"rt": "XCV_1", "date": "2027-01-20", "currency": "USD", "price": 37.0, "kind": "noise_fix", "inventory": 37.0}]
    assert rep["XCV_1"]["noise_fixed"] == 1 and rep["XCV_1"]["copied_eur"] == 0


def test_both_lists_one_dollar_off_together_are_also_set_back_to_the_engines_number():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 38.0, "ALL": 38.0}}}, refs={N: 37.0})
    assert [(x["price"], x["kind"]) for x in m] == [(37.0, "noise_fix")]


def test_one_dollar_either_way_and_fractions_under_two_are_noise():
    for e, a in ((36.0, 37.0), (37.0, 36.0), (38.5, 37.0), (37.0, 38.9), (36.2, 38.8)):
        m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": e, "ALL": a}}}, refs={N: 37.0})
        assert [x["kind"] for x in m] == ["noise_fix"], (e, a)


def test_exactly_two_dollars_is_your_hand_price_in_either_field():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 39.0}}}, refs={N: 37.0})
    assert [(x["price"], x["kind"]) for x in m] == [(39.0, "hand_adopt")]
    m2, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 35.0, "ALL": 37.0}}}, refs={N: 37.0})
    assert [(x["price"], x["kind"]) for x in m2] == [(35.0, "mirror")]


def test_a_hand_price_wins_over_a_noisy_other_field():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 38.0, "ALL": 45.0}}}, refs={N: 37.0})         # you set USD 45; EUR is one off
    assert [(x["price"], x["kind"], x.get("inventory")) for x in m] == [(45.0, "hand_adopt", 45.0)]
    m2, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 38.0}}}, refs={N: 37.0})        # you set EUR 45; USD is one off
    assert [(x["price"], x["kind"]) for x in m2] == [(45.0, "mirror")]


def test_two_hand_prices_one_dollar_apart_are_left_as_they_are_and_named():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 46.0}}}, refs={N: 37.0})
    assert m == [] and rep["XCV_1"]["both_changed"] == 1


def test_noise_is_never_fixed_on_28_dec_to_7_jan_or_on_past_nights():
    nights = {ds: {"EUR": 51.0, "ALL": 50.0} for ds in ("2026-12-27", "2026-12-28", "2027-01-07", "2027-01-08")}
    refs = {("XCV_1", ds): 50.0 for ds in nights}
    m, _ = mirror({"XCV_1": nights}, refs=refs, today=date(2026, 12, 28))
    assert [(x["date"], x["kind"]) for x in m] == [("2027-01-08", "noise_fix")]                                  # 27 Dec is past, 28 Dec - 7 Jan untouched
    m2, rep2 = mirror({"XCV_1": nights}, refs=refs, today=date(2026, 12, 20))
    assert sorted(x["date"] for x in m2) == ["2026-12-27", "2027-01-08"] and rep2["XCV_1"]["new_year"] == 2


def test_without_a_known_last_push_even_a_one_dollar_difference_is_left_alone():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}}}, refs={})
    assert m == [] and rep["XCV_1"]["no_last_push"] == 1


def test_a_set_by_you_night_uses_the_hand_price_as_reference_for_noise_too():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 45.0, "ALL": 46.0}}}, refs={N: 45.0})           # your price 45 (held); USD drifted to 46
    assert [(x["price"], x["kind"]) for x in m] == [(45.0, "noise_fix")]


def test_the_live_run_fixes_one_dollar_noise_in_eur_without_marking_the_night(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [night])
    live.main([], db=db, get=stateful_minihotel(http, eur_diff={night: 43}), cookie_fn=lambda: "c", now=NOW)      # EUR 43, the engine pushed 42, *ALL 42
    posts = [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    cell = night_cell(posts, night)
    assert cell.get("EUR") == 42 and cell.get("*ALL") == 42                                  # both lists at the engine's number
    st = db.store["pricing_engine_state"]["live_XCV_1"]["data"][night]["USD"]
    assert not st.get("manual_until")                                                        # not set by you
    rep = next(iter(db.store["pricing_calm_runs"].values()))["airbnb_lists"]
    assert rep["rooms"]["XCV_1"]["noise_fixed"] == 1 and rep["after"]["differ"] == 0


def test_the_live_run_fixes_one_dollar_noise_in_all_without_marking_the_night(http, settings_file):
    night = quiet_nights(settings_file, http)[3]
    settings_file(LIVE)
    db = xcv_db()
    seed_last_push(db, [night])
    live.main([], db=db, get=stateful_minihotel(http, all_diff={night: 43}), cookie_fn=lambda: "c", now=NOW)
    cell = night_cell([b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")], night)
    assert cell.get("EUR") == 42 and cell.get("*ALL") == 42
    assert not db.store["pricing_engine_state"]["live_XCV_1"]["data"][night]["USD"].get("manual_until")
