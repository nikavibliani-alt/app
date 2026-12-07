"""
Live rates sync: today's free units and lari rate per night, from MiniHotel's availability screen, into Firestore.

  live_rates/{RoomTypeCode}  (one document per room type, overwritten each run)
      updatedAt: server time, source: "minihotel_screenA",
      nights: {"YYYY-MM-DD": {free, rateGel, minNights, closed, closedArrival, closedDeparture}}   today .. today + 120 days

It reads only. It never writes a price to MiniHotel. settings/booking_deals is created once if it is missing and never overwritten.
If MiniHotel does not answer with 200 and JSON (for example it logged us out) it prints the error, writes nothing and exits with code 1.
The logs are public: only counts and error types are printed, never a cookie, password or guest data.
"""
import base64
import json
import os
import sys
from datetime import datetime, timedelta, timezone

import requests

TBILISI = timezone(timedelta(hours=4))
DATA_ENDPOINT = "https://emea5.hotelpms.cloud/api/ScreenA/Data"
ROOM_TYPES = ["ROOMS", "MAXELA", "BIG_APT", "FREEDOM"]
DAYS_AHEAD = 120
GEL_LIST = "GEL"

# Created once when settings/booking_deals does not exist yet. Never overwritten: the owner edits it afterwards.
BOOKING_DEALS = {
    "genius_pct": 10, "mobile_pct": 10,
    "last_minute": {"pct": 16, "max_days_before": 1},
    "direct_discount_pct": 10,
    "last_checked": "2026-12-04",
    "types": {
        "ROOMS":   {"quote": True, "label": "Triple Room with Private Bathroom", "listing_deal_pct": 5, "extra_guest_fee_gel": 1,  "max_guests": 3},
        "MAXELA":  {"quote": True, "label": "Superior Apartment",                "listing_deal_pct": 5, "extra_guest_fee_gel": 1,  "max_guests": 6},
        "BIG_APT": {"quote": True, "label": "Three-Bedroom Deluxe Apartment",    "listing_deal_pct": 5, "extra_guest_fee_gel": 0,  "max_guests": 10},
        "FREEDOM": {"quote": True, "label": "Studio - Split Level",              "listing_deal_pct": 0, "extra_guest_fee_gel": 10, "max_guests": 3},
    },
}


class SyncError(Exception):
    """Something went wrong that must stop the run before anything is written."""


def safe_text(e: Exception) -> str:
    """An error as a short line without any cookie value (minihotel_auth can put a piece of the cookie into one of its messages)."""
    msg = str(e).split("Cookie string:")[0].strip().replace("\n", " ")
    return f"{type(e).__name__}: {msg[:200]}"


def _int(x):
    try:
        return int(float(x))
    except (TypeError, ValueError):
        return None


def _flag(x) -> bool:
    if isinstance(x, str):
        return x.strip().lower() in ("true", "1", "yes", "y")
    return bool(x)


def _gel_rate(rates):
    for r in rates or []:
        if isinstance(r, dict) and r.get("PriceList") == GEL_LIST:
            try:
                v = float(r.get("Price"))
            except (TypeError, ValueError):
                return None
            return v if v > 0 else None
    return None


def fetch(cookie: str, today, get=requests.get):
    """The raw answer: a list of {RoomTypeCode, Dates: [...]}. Raises SyncError when it is not a 200 with JSON."""
    params = {"rooms": ",".join(ROOM_TYPES), "dateFrom": today.strftime("%Y%m%d"),
              "dateTo": (today + timedelta(days=DAYS_AHEAD)).strftime("%Y%m%d")}
    headers = {"Cookie": cookie, "Accept": "application/json", "X-Requested-With": "XMLHttpRequest", "User-Agent": "Mozilla/5.0"}
    resp = get(DATA_ENDPOINT, params=params, headers=headers, timeout=30)
    if resp.status_code != 200:
        raise SyncError(f"MiniHotel answered with status {resp.status_code}")
    try:
        data = resp.json()
    except ValueError:
        raise SyncError("MiniHotel did not answer with JSON (probably logged out)")
    if not isinstance(data, list):
        raise SyncError("MiniHotel answered with JSON, but not the list of room types that was expected")
    return data


def convert(answer: list) -> dict:
    """{room type: {"YYYY-MM-DD": {free, rateGel, minNights, closed, closedArrival, closedDeparture}}} for the wanted room types."""
    out = {}
    for entry in answer:
        rt = entry.get("RoomTypeCode") if isinstance(entry, dict) else None
        if rt not in ROOM_TYPES:
            continue
        nights = {}
        for d in entry.get("Dates") or []:
            ds = str(d.get("Date") or "").split("T")[0]
            if len(ds) != 10:
                continue
            free = _int(d.get("DefaultAvailability"))
            if free is None:                       # MiniHotel usually leaves Availability empty; used only when DefaultAvailability is missing
                free = _int(d.get("Availability"))
            nights[ds] = {"free": free, "rateGel": _gel_rate(d.get("Rates")), "minNights": _int(d.get("MinimumNights")),
                          "closed": _flag(d.get("Close")), "closedArrival": _flag(d.get("CloseOnArrival")),
                          "closedDeparture": _flag(d.get("CloseOnDeparture"))}
        if nights:
            out[rt] = nights
    return out


def init_db():
    import firebase_admin
    from firebase_admin import credentials, firestore
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT")
    if not raw:
        raise SyncError("FIREBASE_SERVICE_ACCOUNT is not set")
    firebase_admin.initialize_app(credentials.Certificate(json.loads(base64.b64decode(raw))))
    return firestore.client()


def ensure_booking_deals(db):
    """Create settings/booking_deals if it does not exist. Never overwrites: create() refuses when the document is there."""
    from google.api_core.exceptions import AlreadyExists
    try:
        db.collection("settings").document("booking_deals").create(json.loads(json.dumps(BOOKING_DEALS)))
        return True
    except AlreadyExists:
        return False


def main(db=None, get=requests.get, cookie_fn=None, now=None):
    now = now or datetime.now(TBILISI).replace(tzinfo=None)
    today = now.date()
    try:
        if cookie_fn is None:
            from minihotel_auth import get_session_cookie
            cookie_fn = get_session_cookie
        cookie = cookie_fn()
        by_rt = convert(fetch(cookie, today, get=get))
        if not by_rt:
            raise SyncError("the answer held none of the wanted room types")
        missing = [rt for rt in ROOM_TYPES if rt not in by_rt]
        db = db or init_db()
    except SyncError as e:
        print(f"[LIVE_RATES] ERROR: {e}")
        sys.exit(1)
    except Exception as e:                                             # login or network problem: say what kind, never a value
        print(f"[LIVE_RATES] ERROR: {safe_text(e)}")
        sys.exit(1)
    from firebase_admin import firestore
    for rt, nights in by_rt.items():
        db.collection("live_rates").document(rt).set({"updatedAt": firestore.SERVER_TIMESTAMP, "source": "minihotel_screenA", "nights": nights})
    ensure_booking_deals(db)
    if missing:
        print(f"[LIVE_RATES] note: not in the answer: {', '.join(missing)}")
    print(f"[LIVE_RATES] {len(by_rt)} room types, {sum(len(n) for n in by_rt.values())} nights saved")
    return by_rt


if __name__ == "__main__":
    main()
