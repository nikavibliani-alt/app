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


# ---- setting *ALL equal to EUR -------------------------------------------------------------------------------------------

LIVE_RTS = {"XCV_1": {"currencies": ["GEL", "USD"]}, "ORBE_2": {"currencies": ["USD"]}, "MAXELA": {"currencies": ["GEL"]}}


def mirror(lists, writes=(), state=None, only=None, today=D):
    return live.airbnb_mirror(lists, list(writes), state or {}, LIVE_RTS, today, only)


def test_a_night_where_all_differs_from_eur_gets_eur_in_both_lists():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}, "2027-01-21": {"EUR": 40.0, "ALL": 40.0}}})
    assert m == [{"rt": "XCV_1", "date": "2027-01-20", "currency": "USD", "price": 37.0, "kind": "mirror"}]
    assert rep["XCV_1"]["checked"] == 2 and rep["XCV_1"]["differ"] == 1 and rep["XCV_1"]["mirrored"] == 1


def test_a_difference_under_half_a_dollar_is_the_same_number():
    m, _ = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 37.2}}})
    assert m == []


def test_a_night_the_engine_writes_in_this_run_is_covered_by_its_own_write():
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}}}, writes=[w("XCV_1", "2027-01-20", "USD", 35.0)])
    assert m == [] and rep["XCV_1"]["with_engine_write"] == 1


def test_a_hand_set_night_is_never_touched():
    state = {"XCV_1": {"2027-01-20": {"USD": {"manual_until": "forever", "manual_price": 37.0}}}}
    m, rep = mirror({"XCV_1": {"2027-01-20": {"EUR": 37.0, "ALL": 38.0}}}, state=state)
    assert m == [] and rep["XCV_1"]["hand_set"] == 1 and rep["XCV_1"]["differ"] == 1 and rep["XCV_1"]["mirrored"] == 0


def test_28_dec_to_7_jan_is_never_touched_but_the_days_next_to_it_are():
    nights = {ds: {"EUR": 50.0, "ALL": 51.0} for ds in ("2026-12-27", "2026-12-28", "2027-01-01", "2027-01-07", "2027-01-08")}
    m, rep = mirror({"XCV_1": nights}, today=date(2026, 12, 20))
    assert sorted(x["date"] for x in m) == ["2026-12-27", "2027-01-08"] and rep["XCV_1"]["new_year"] == 3
    m2, _ = mirror({"XCV_1": {"2028-01-03": {"EUR": 50.0, "ALL": 51.0}}}, today=date(2027, 12, 1))
    assert m2 == []                                                                                                   # every year, not only this one


def test_past_nights_rooms_without_an_airbnb_list_and_missing_values_are_left_alone():
    lists = {"XCV_1": {"2027-01-31": {"EUR": 1.0, "ALL": 2.0}, "2027-02-03": {"EUR": 40.0, "ALL": None}, "2027-02-04": {"EUR": None, "ALL": 40.0}, "2027-02-01": {"EUR": 10.0, "ALL": 12.0}},
             "MAXELA": {"2027-02-03": {"EUR": 40.0, "ALL": 50.0}}}
    m, rep = mirror(lists, today=date(2027, 2, 1))
    assert [x["date"] for x in m] == ["2027-02-01"]                                           # today counts, yesterday does not
    assert rep["XCV_1"]["no_value"] == 2 and "MAXELA" not in rep


def test_a_cancellation_run_only_looks_at_its_own_nights():
    lists = {"XCV_1": {"2027-02-01": {"EUR": 40.0, "ALL": 41.0}, "2027-02-02": {"EUR": 40.0, "ALL": 41.0}}}
    m, _ = mirror(lists, only={"rooms": ["XCV_1"], "dates": ["2027-02-02"]})
    assert [x["date"] for x in m] == ["2027-02-02"]


def test_one_run_sets_at_most_300_nights_and_says_so():
    lists = {"XCV_1": {(date(2027, 2, 1) + timedelta(days=i)).isoformat(): {"EUR": 40.0, "ALL": 41.0} for i in range(120)},
             "ORBE_2": {(date(2027, 2, 1) + timedelta(days=i)).isoformat(): {"EUR": 40.0, "ALL": 41.0} for i in range(300)}}
    m, rep = mirror(lists)
    assert len(m) == 300 and rep["_capped"] is True


# ---- the live run ----------------------------------------------------------------------------------------------------------

def stateful_minihotel(sent, price_gel=110, price_eur=42, all_diff=None, fail_second_read=False):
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
                cell = {"GEL": price_gel, "EUR": price_eur, "*ALL": (all_diff or {}).get(ds, price_eur)}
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


def test_the_live_run_sets_all_equal_to_eur_pushes_airbnb_and_reads_both_back(http, settings_file):
    quiet = quiet_nights(settings_file, http)
    night = quiet[3]
    settings_file(LIVE)
    db = xcv_db()
    get = stateful_minihotel(http, all_diff={night: 43})
    res = live.main([], db=db, get=get, cookie_fn=lambda: "c", now=NOW)
    posts = [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    assert len(posts) == 1
    got = lists_of(posts[0])
    cell = got[("XCV_1", night + "T00:00:00")] if (("XCV_1", night + "T00:00:00") in got) else got[("XCV_1", night)]
    assert cell.get("EUR") == 42 and cell.get("*ALL") == 42 and "GEL" not in cell                  # EUR number in both lists, lari not touched
    assert any(u.endswith("Portal=AIRBNB") or "AIRBNB" in u for m, u, b in http if "SendPrices" in u)
    run = next(iter(db.store["pricing_calm_runs"].values()))
    rep = run["airbnb_lists"]
    assert rep["rooms"]["XCV_1"]["mirrored"] >= 1
    assert rep["after"]["differ"] == 0 and rep["after"]["example"]["eur"] == rep["after"]["example"]["all"]
    assert res["sent"]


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
    before = json.dumps(db.store, sort_keys=True, default=str)
    res = live.main(["--dry"], db=db, get=stateful_minihotel(http, all_diff={quiet[2]: 47}), cookie_fn=lambda: "c", now=NOW)
    assert not [h for h in http if h[0] == "POST"]
    assert any(x.get("kind") == "mirror" for x in res["mirror"]) and json.dumps(db.store, sort_keys=True, default=str) == before


def test_paused_sets_nothing(http, settings_file):
    quiet = quiet_nights(settings_file, http)
    settings_file(LIVE)
    db = xcv_db()
    db.collection("pricing_config").document("control").set({"paused": True})
    live.main([], db=db, get=stateful_minihotel(http, all_diff={quiet[2]: 47}), cookie_fn=lambda: "c", now=NOW)
    assert not [h for h in http if h[0] == "POST"]


def test_when_the_second_read_fails_the_run_still_writes_prices_and_says_so(http, settings_file):
    settings_file(LIVE)
    db = xcv_db()
    res = live.main([], db=db, get=stateful_minihotel(http, price_gel=200, price_eur=60, fail_second_read=True), cookie_fn=lambda: "c", now=NOW)
    assert res["sent"] and [b for m, u, b in http if m == "POST" and u.endswith("/api/ScreenA")]
    run = next(iter(db.store["pricing_calm_runs"].values()))
    assert "could not be read" in run["airbnb_lists"]["note"]
