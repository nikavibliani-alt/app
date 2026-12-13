"""READ-ONLY: are XCV_2 (0 bookings after 56 cuts) and Big apartment (0 after 11) actually bookable? Compared with XCV_1 and Orbe_2, which do get bookings.
Reads MiniHotel's availability screen for the next 30 nights (open/closed, minimum stay, arrival/departure closing, every field it has, every price list),
the room list, the reservations of those rooms (blocks, other statuses), where the bookings come from (channel), and whether our last prices are what MiniHotel holds.
Writes NOTHING. Prints rooms, dates, prices and counts only (no guest names, no booking numbers, no cookie)."""
import collections
import os
import sys
from datetime import datetime, timedelta

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import pricing_shadow as ps  # noqa: E402

RTS = ["XCV_2", "BIG_APT", "XCV_1", "ORBE_2"]          # the first two are the question; the other two do get bookings
KNOWN = {"Date", "Availability", "DefaultAvailability", "MinimumNights", "Close", "CloseOnArrival", "CloseOnDeparture", "Rates"}
LIST_OF = {"GEL": "GEL", "USD": "EUR"}                   # our currency -> MiniHotel price list (Booking lari, Airbnb dollars)


def main():
    print("READ-ONLY: nothing is written to MiniHotel, Firestore or any channel.\n")
    with ps.ReadOnlyGuard():
        db = ps.init_db()
        now = datetime.now(ps.TBILISI).replace(tzinfo=None)
        today = now.date()
        from minihotel_auth import get_session_cookie
        cookie = get_session_cookie()
        hdr = {"Cookie": cookie, "Accept": "application/json, text/plain, */*", "X-Requested-With": "XMLHttpRequest", "User-Agent": "Mozilla/5.0"}
        end = today + timedelta(days=30)
        resp = requests.get(ps.DATA_ENDPOINT, params={"rooms": ",".join(RTS), "dateFrom": today.strftime("%Y%m%d"), "dateTo": end.strftime("%Y%m%d")}, headers=hdr, timeout=60)
        print(f"A. MiniHotel availability screen: HTTP {resp.status_code}")
        data = resp.json() if resp.status_code == 200 else []
        by = {e.get("RoomTypeCode"): e for e in data}
        e0 = data[0] if data else {}
        print("   entry fields:", sorted(e0.keys()))
        d0 = (e0.get("Dates") or [{}])[0]
        print("   night fields:", sorted(d0.keys()))
        print("   price-list fields:", sorted(((d0.get("Rates") or [{}])[0]).keys()))
        print("   fields we do not use anywhere (anything beyond date, availability, min nights, close flags, rates):", sorted(set(d0.keys()) - KNOWN) or "none")

        summ = {}
        for rt in RTS:
            e = by.get(rt)
            if not e:
                print(f"\n   {rt}: NOT IN THE ANSWER")
                continue
            nights = e.get("Dates") or []
            lists = collections.Counter()
            miss = {"GEL": 0, "EUR": 0}
            mins, extras = collections.Counter(), collections.Counter()
            n_close = n_arr = n_dep = n_zero = n_open = 0
            for d in nights:
                names = {str(r.get("PriceList")): r.get("Price") for r in d.get("Rates") or []}
                for n in names:
                    lists[n] += 1
                for pl in miss:
                    if not names.get(pl):
                        miss[pl] += 1
                mins[d.get("MinimumNights")] += 1
                av = d.get("Availability") if d.get("Availability") is not None else d.get("DefaultAvailability")
                n_close += bool(d.get("Close"))
                n_arr += bool(d.get("CloseOnArrival"))
                n_dep += bool(d.get("CloseOnDeparture"))
                n_zero += (av == 0)
                n_open += (av not in (0, None) and not d.get("Close"))
                for k in set(d.keys()) - KNOWN:
                    if d.get(k) not in (None, False, 0, "", []):
                        extras[k] += 1
            summ[rt] = {"nights": len(nights)}
            print(f"\n   {rt}: {len(nights)} nights asked | fully booked {n_zero} | CLOSED {n_close} | closed to arrival {n_arr} | closed to departure {n_dep} | open and free {n_open}")
            print(f"      minimum stay (nights: how many of the {len(nights)}): {dict(sorted(mins.items(), key=lambda x: str(x[0])))}")
            print(f"      price lists seen: {dict(lists)} | nights without a lari price {miss['GEL']}, without a dollar (EUR list) price {miss['EUR']}")
            print(f"      other fields that carry a value: {dict(extras) or 'none'}")
        for rt in ("XCV_2", "BIG_APT"):
            e = by.get(rt) or {}
            print(f"\n   NIGHT BY NIGHT, {rt} (A = availability, D = default availability):")
            for d in e.get("Dates") or []:
                names = {str(r.get("PriceList")): r.get("Price") for r in d.get("Rates") or []}
                extra = {k: d[k] for k in set(d.keys()) - KNOWN if d.get(k) not in (None, False, 0, "", [])}
                print(f"      {str(d.get('Date'))[:10]} A={d.get('Availability')} D={d.get('DefaultAvailability')} min={d.get('MinimumNights')} close={d.get('Close')} arr={d.get('CloseOnArrival')} dep={d.get('CloseOnDeparture')} prices={names}" + (f" extra={extra}" if extra else ""))

        # ---- B. rooms and reservations (blocks, other statuses) -----------------------------------
        a, b = (today - timedelta(days=1)).isoformat(), (today + timedelta(days=35)).isoformat()
        rr = requests.get("https://emea5.hotelpms.cloud/api/Reservations", params={"FromDate": f"{a}T20:00:00.000Z", "ToDate": f"{b}T20:00:00.000Z"}, headers=hdr, timeout=60)
        print(f"\nB. MiniHotel room list and reservations: HTTP {rr.status_code}")
        if rr.status_code == 200:
            j = rr.json()
            rooms = [x for x in j.get("rooms") or [] if x.get("type") in RTS]
            print("   rooms of these types (number, type, housekeeping status):", [(x.get("number"), x.get("type"), x.get("status")) for x in rooms])
            nums = {x.get("number"): x.get("type") for x in rooms}
            res = [x for x in j.get("reservations") or [] if x.get("roomNumber") in nums]
            for rt in RTS:
                mine = [x for x in res if nums.get(x.get("roomNumber")) == rt]
                print(f"   {rt}: reservations touching the next 35 days: {len(mine)}; by status {dict(collections.Counter(str(x.get('status')) for x in mine))}; by channel {dict(collections.Counter(str(x.get('source')).lower() for x in mine))}")
                odd = [x for x in mine if str(x.get("status")).upper() not in ("OK", "OK2")]
                for x in odd[:10]:
                    print(f"      not a normal booking: {rt} {x.get('checkIn')}-{x.get('checkOut')} status {x.get('status')} ({x.get('statusDescription')}) channel {str(x.get('source')).lower()}")

        # ---- C. where bookings come from, per month ------------------------------------------------
        print("\nC. Confirmed bookings by the month they were MADE, and by channel (all of Firestore reservations):")
        stays = []
        for doc in db.collection("reservations").where("checkin", ">=", "2026-07-01").stream():
            r = doc.to_dict() or {}
            if str(r.get("status", "")).upper() not in ps.COUNTED_STATUSES:
                continue
            rt = ps.ROOM_CODE_TO_RT.get(r.get("roomCode", ""))
            if rt in RTS:
                stays.append((rt, str(r.get("creationDate") or "")[:7], str(r.get("source") or "").lower() or "?", str(r.get("checkin"))[:10]))
        for rt in RTS:
            mine = [s for s in stays if s[0] == rt]
            print(f"   {rt}: bookings made per month {dict(sorted(collections.Counter(s[1] for s in mine).items()))} | by channel {dict(collections.Counter(s[2] for s in mine))}")

        # ---- D. our prices against what MiniHotel holds, and what was pushed ------------------------
        print("\nD. Are our last prices what MiniHotel holds? (engine's last record against the availability screen, next 30 nights)")
        for rt in ("XCV_2", "BIG_APT"):
            e = by.get(rt) or {}
            rec = db.collection("pricing_calm_daily").document(f"{today.isoformat()}_{rt}").get().to_dict() or {}
            dates = rec.get("dates") or {}
            same = diff = nodata = 0
            shown = []
            for d in e.get("Dates") or []:
                ds = str(d.get("Date"))[:10]
                names = {str(r.get("PriceList")): r.get("Price") for r in d.get("Rates") or []}
                for cur, pl in LIST_OF.items():
                    r = dates.get(f"{ds}|{cur}")
                    mh = names.get(pl)
                    if not r or mh in (None, "") or r.get("new") is None:
                        nodata += 1
                        continue
                    if abs(float(mh) - float(r["new"])) < 0.5:
                        same += 1
                    else:
                        diff += 1
                        if len(shown) < 8:
                            shown.append(f"{ds} {cur}: MiniHotel {float(mh):g}, engine {float(r['new']):g} ({r.get('kind')})")
            print(f"   {rt}: same {same}, different {diff}, no record {nodata}" + (f"; examples: {'; '.join(shown)}" if shown else ""))
        ev = []
        for dd in [(today - timedelta(days=k)).isoformat() for k in range(0, 14)]:
            ev += [x.to_dict() or {} for x in db.collection("pmslog_price_events").where("day", "==", dd).stream()]
        for rt in ("XCV_2", "BIG_APT", "XCV_1"):
            w = [x for x in ev if x.get("rt") == rt and x.get("written")]
            ch = collections.Counter(tuple(x.get("channels") or []) for x in w)
            print(f"   {rt}: written price changes in the last 14 days {len(w)}; channels pushed after them {dict(ch)}; last written {max([str(x.get('ts')) for x in w] or ['-'])[:16]}")
        pend = db.collection("pricing_config").document("channel_pending").get().to_dict() or {}
        print(f"   channel pushes still pending: {sorted(k for k, v in pend.items() if v) or 'none'}")
    print("BOOKABLE PROBE FINISHED")


if __name__ == "__main__":
    main()
