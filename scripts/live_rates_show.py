"""READ-ONLY: show what live_rates_sync saved: free units and lari rate per night of one room type for a date range, and when it was saved.
Prints room, dates, free units and rates only."""
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import pricing_shadow as ps  # noqa: E402


def main(room="ROOMS", frm="2026-12-20", to="2026-12-23"):
    db = ps.init_db()
    snap = db.collection("live_rates").document(room).get()
    if not snap.exists:
        print(f"live_rates/{room}: no document")
        return
    d = snap.to_dict() or {}
    nights = d.get("nights") or {}
    upd = d.get("updatedAt")
    age = (datetime.now(upd.tzinfo) - upd).total_seconds() / 60 if upd is not None and hasattr(upd, "tzinfo") else None
    print(f"live_rates/{room}: source {d.get('source')}, saved {age:.0f} minutes ago, {len(nights)} nights ({min(nights)} to {max(nights)})" if nights and age is not None else f"live_rates/{room}: {len(nights)} nights")
    for ds in sorted(nights):
        if frm <= ds <= to:
            n = nights[ds]
            print(f"  {ds}  free {n.get('free')}  rateGel {n.get('rateGel')}  minNights {n.get('minNights')}  closed {n.get('closed')}  closedArrival {n.get('closedArrival')}  closedDeparture {n.get('closedDeparture')}")
    print("other room types saved:", sorted(x.id for x in db.collection("live_rates").stream()))
    deals = db.collection("settings").document("booking_deals").get()
    print("settings/booking_deals:", "exists" if deals.exists else "MISSING", "| keys:", sorted((deals.to_dict() or {}).keys()) if deals.exists else "-")


if __name__ == "__main__":
    main()
