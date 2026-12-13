"""READ-ONLY. Does MiniHotel still hold last January-February (2026) reservations, and what is in a reservation record that could tell the price per night?
Prints room types, dates, counts and money fields only (no guest names, no booking numbers)."""
import collections
import os
import statistics
import sys
from datetime import date, datetime, timedelta

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import pricing_shadow as ps  # noqa: E402

SMALL = ["XCV_1", "XCV_2", "ORBE_1", "ORBE_2", "VGL_AP", "VGL_ST", "BIG_APT"]


def pdate(s):
    s = str(s or "")
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) == 8 and s.isdigit() else s[:10]


def main():
    print("READ-ONLY: nothing is written anywhere.")
    with ps.ReadOnlyGuard():
        from minihotel_auth import get_session_cookie
        hdr = {"Cookie": get_session_cookie(), "Accept": "application/json", "User-Agent": "Mozilla/5.0"}
        for label, a, b in (("Jan-Feb 2026", "2025-12-31", "2026-03-01"), ("Nov 2026 (control, recent)", "2026-11-20", "2026-12-05")):
            r = requests.get("https://emea5.hotelpms.cloud/api/Reservations", params={"FromDate": f"{a}T20:00:00.000Z", "ToDate": f"{b}T20:00:00.000Z"}, headers=hdr, timeout=90)
            print(f"\n{label}: HTTP {r.status_code}")
            if r.status_code != 200:
                continue
            j = r.json()
            res, rooms = j.get("reservations") or [], j.get("rooms") or []
            print(f"   reservations {len(res)}; rooms listed {len(rooms)}")
            type_of = {x.get("number"): x.get("type") for x in rooms}
            by_type = collections.Counter(type_of.get(x.get("roomNumber"), "?") for x in res)
            print("   by room type:", dict(by_type))
            if res and label.startswith("Nov"):
                x = res[0]
                print("   record fields:", sorted(x.keys()))
                print("   balance fields:", sorted((x.get("balance") or {}).keys()))
                shown = 0
                for x in res:
                    if type_of.get(x.get("roomNumber")) in ("ORBE_2", "XCV_1", "BIG_APT") and str(x.get("status")).startswith("OK") and shown < 6:
                        ci, co = pdate(x.get("checkIn")), pdate(x.get("checkOut"))
                        n = (date.fromisoformat(co) - date.fromisoformat(ci)).days
                        bal = x.get("balance") or {}
                        nums = {k: v for k, v in x.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
                        print(f"   {type_of.get(x.get('roomNumber'))} {ci}..{co} ({n} nights) source={str(x.get('source')).lower()} balance={ {k: bal.get(k) for k in ('currency', 'debit', 'credit')} } per night from debit={round(bal.get('debit', 0) / n, 2) if n else None} other numeric fields={nums}")
                        shown += 1
            if res and label.startswith("Jan"):
                print(f"   sample record fields: {sorted(res[0].keys())}")
                for rt in SMALL:
                    mine = [x for x in res if type_of.get(x.get("roomNumber")) == rt and str(x.get("status")).startswith("OK")]
                    per = {"GEL": [], "USD": [], "EUR": []}
                    nights = 0
                    for x in mine:
                        ci, co = pdate(x.get("checkIn")), pdate(x.get("checkOut"))
                        n = (date.fromisoformat(co) - date.fromisoformat(ci)).days
                        nights += max(n, 0)
                        bal = x.get("balance") or {}
                        if n > 0 and bal.get("debit"):
                            per.setdefault(bal.get("currency") or "?", []).append(bal["debit"] / n)
                    print(f"   {rt}: {len(mine)} confirmed stays touching 31 Dec - 1 Mar, {nights} nights; paid per night " + (", ".join(f"{c}: n={len(v)} median {statistics.median(v):.0f}" for c, v in per.items() if v) or "-"))
    print("HISTORY PROBE FINISHED")


if __name__ == "__main__":
    main()
