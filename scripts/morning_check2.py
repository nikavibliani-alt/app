"""READ-ONLY: the engine's own record (why, status, target, minimum) for a few nights of today. Prints rooms, dates and prices only."""
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import pricing_shadow as ps  # noqa: E402

NIGHTS = [("XCV_1", "2027-05-28", "GEL"), ("XCV_2", "2027-05-28", "GEL"), ("XCV_1", "2026-11-30", "USD"), ("XCV_2", "2026-11-30", "USD"),
          ("VGL_AP", "2026-11-30", "GEL"), ("ORBE_2", "2026-11-30", "USD"), ("FREEDOM", "2026-12-25", "GEL")]


def main():
    db = ps.init_db()
    day = datetime.now(ps.TBILISI).date().isoformat()
    for rt, ds, cur in NIGHTS:
        dd = ((db.collection("pricing_calm_daily").document(f"{day}_{rt}").get().to_dict() or {}).get("dates") or {})
        r = dd.get(f"{ds}|{cur}") or {}
        print(f"\n{rt} {ds} {cur}: price {r.get('virtual_before')} -> {r.get('new')} | kind {r.get('kind')} status {r.get('status')} target {r.get('target')} min {r.get('min')} max {r.get('max')} free {r.get('avail')}/{r.get('units')} days out {r.get('do')}")
        for line in (r.get("why") or [])[-4:]:
            print("    ", str(line)[:200])
    print("\nCHECK2 FINISHED")


if __name__ == "__main__":
    main()
