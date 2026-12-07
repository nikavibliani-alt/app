"""live_rates_sync: converts MiniHotel's availability answer and writes live_rates/{room type}; stops without writing when MiniHotel does not answer properly."""
import os
import sys
from datetime import datetime

import pytest
from google.api_core.exceptions import AlreadyExists

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import live_rates_sync as ls  # noqa: E402

NOW = datetime(2026, 12, 7, 9, 30)


class Resp:
    def __init__(self, status=200, data=None, bad_json=False):
        self.status_code, self._data, self._bad = status, data, bad_json

    def json(self):
        if self._bad:
            raise ValueError("not json")
        return self._data


class Doc:
    def __init__(self, store, coll, name):
        self.store, self.coll, self.name = store, coll, name

    def set(self, data):
        self.store.setdefault(self.coll, {})[self.name] = data

    def create(self, data):
        if self.name in self.store.get(self.coll, {}) or (self.coll, self.name) in self.store.get("_existing", set()):
            raise AlreadyExists("exists")
        self.store.setdefault(self.coll, {})[self.name] = data


class Coll:
    def __init__(self, store, name):
        self.store, self.name = store, name

    def document(self, n):
        return Doc(self.store, self.name, n)


class DB:
    def __init__(self, existing=()):
        self.store = {"_existing": set(existing)}

    def collection(self, name):
        return Coll(self.store, name)


ANSWER = [
    {"RoomTypeCode": "ROOMS", "Dates": [
        {"Date": "2026-12-20T00:00:00", "DefaultAvailability": 3, "Availability": None, "Close": False, "CloseOnArrival": True, "CloseOnDeparture": False,
         "MinimumNights": 2, "Rates": [{"PriceList": "EUR", "Price": 50}, {"PriceList": "GEL", "Price": "150.00"}]},
        {"Date": "2026-12-21T00:00:00", "DefaultAvailability": 0, "Availability": None, "Close": True, "CloseOnArrival": False, "CloseOnDeparture": True,
         "MinimumNights": None, "Rates": [{"PriceList": "EUR", "Price": 52}]},
    ]},
    {"RoomTypeCode": "OTHER", "Dates": [{"Date": "2026-12-20T00:00:00", "DefaultAvailability": 1, "Rates": []}]},
]


def run(db, resp, cookie="SECRET=abc", seen=None):
    def get(url, params=None, headers=None, timeout=None):
        if seen is not None:
            seen.update({"url": url, "params": params, "headers": headers})
        return resp
    return ls.main(db=db, get=get, cookie_fn=lambda: cookie, now=NOW)


def test_it_saves_free_units_and_the_lari_rate_per_night(capsys):
    db, seen = DB(), {}
    run(db, Resp(data=ANSWER), seen=seen)
    doc = db.store["live_rates"]["ROOMS"]
    assert doc["source"] == "minihotel_screenA" and "updatedAt" in doc
    assert doc["nights"]["2026-12-20"] == {"free": 3, "rateGel": 150.0, "minNights": 2, "closed": False, "closedArrival": True, "closedDeparture": False}
    assert doc["nights"]["2026-12-21"] == {"free": 0, "rateGel": None, "minNights": None, "closed": True, "closedArrival": False, "closedDeparture": True}
    assert "OTHER" not in db.store["live_rates"]                       # only the four wanted room types
    out = capsys.readouterr().out
    assert "[LIVE_RATES] 1 room types, 2 nights saved" in out
    assert seen["url"] == "https://emea5.hotelpms.cloud/api/ScreenA/Data"
    assert seen["params"] == {"rooms": "ROOMS,MAXELA,BIG_APT,FREEDOM", "dateFrom": "20261207", "dateTo": "20270406"}
    assert seen["headers"]["Cookie"] == "SECRET=abc" and seen["headers"]["Accept"] == "application/json"


def test_booking_deals_is_created_once_and_never_overwritten():
    db = DB()
    run(db, Resp(data=ANSWER))
    deals = db.store["settings"]["booking_deals"]
    assert deals["genius_pct"] == 10 and deals["last_minute"] == {"pct": 16, "max_days_before": 1} and deals["last_checked"] == "2026-12-04"
    assert set(deals["types"]) == {"ROOMS", "MAXELA", "BIG_APT", "FREEDOM"} and deals["types"]["FREEDOM"]["extra_guest_fee_gel"] == 10
    db2 = DB(existing=[("settings", "booking_deals")])
    run(db2, Resp(data=ANSWER))
    assert "settings" not in db2.store                                 # it was there: nothing written to it


@pytest.mark.parametrize("resp", [Resp(status=302), Resp(status=500), Resp(bad_json=True), Resp(data={"error": "x"}), Resp(data=[])])
def test_a_bad_answer_writes_nothing_and_exits_with_code_1(resp, capsys):
    db = DB()
    with pytest.raises(SystemExit) as e:
        run(db, resp)
    assert e.value.code == 1
    assert "live_rates" not in db.store and "settings" not in db.store
    assert "[LIVE_RATES] ERROR" in capsys.readouterr().out


def test_no_cookie_or_password_is_ever_printed(capsys):
    db = DB()
    with pytest.raises(SystemExit):
        run(db, Resp(status=403), cookie="SECRET=abc")
    def boom():
        raise RuntimeError("Login appeared to succeed but no ASP.NET_SessionId in cookies. Cookie string: SECRET=abc; other=xyz")
    with pytest.raises(SystemExit):
        ls.main(db=db, get=lambda *a, **k: Resp(), cookie_fn=boom, now=NOW)
    out = capsys.readouterr().out
    assert "SECRET" not in out and "xyz" not in out and "RuntimeError" in out
