"""READ-ONLY: why the engine's price does not move on empty nights 4-30 days out in single-unit rooms (the last reason of each day, from the engine's own daily record),
and the day-by-day path of a few XCV nights. Writes nothing. Prints rooms, dates, prices and counts only."""
import collections
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scan_dec as s  # noqa: E402


def norm(t):
    t = re.sub(r"[$₾]\s?\d[\d.,]*|\d[\d.,]*\s?₾", "#", str(t))
    t = re.sub(r"\d[\d.,]*", "#", t)
    return t[:110]


def main():
    c = s.Ctx()
    print(f"READ-ONLY follow-up 3. Now {c.now:%Y-%m-%d %H:%M} Tbilisi.")
    print("\n== A. WHY THE PRICE DID NOT MOVE: empty nights 4-30 days out, one record per night per day, 1-13 Dec (last run of each day) ==")
    for rt in sorted(c.live_rts):
        cur = "GEL" if "GEL" in c.live_rts[rt].get("currencies", []) else "USD"
        hist, total, above = collections.Counter(), 0, 0
        for dd in s.days("2026-12-01", "2026-12-13"):
            for key, r in c.daily(rt, dd).items():
                if not key.endswith("|" + cur) or (r.get("avail") or 0) < 1 or r.get("do") is None or not (4 <= r["do"] <= 30):
                    continue
                total += 1
                if r.get("kind") == "manual":
                    hist["(hand-set, locked)"] += 1
                    continue
                if r.get("kind") in ("move", "correction", "tonight", "arrival", "far_reset", "fill", "reset", "newlisting", "own"):
                    hist["(price was changed that day)"] += 1
                    continue
                hist[norm((r.get("why") or [""])[-1])] += 1
                tgt, price = r.get("target"), r.get("new")
                if tgt and price and price > tgt * 1.03:
                    above += 1
        print(f"\n   {rt} ({c.live_rts[rt]['units']} unit{'s' if c.live_rts[rt]['units'] > 1 else ''}), {cur}: {total} night-days; held with the price more than 3% above its own target: {above}")
        for t, n in hist.most_common(7):
            print(f"      {n:5d} ({n / max(1, total):.0%})  {t}")

    print("\n== B. DAY BY DAY: a few XCV nights (days out, price after the last run of the day, status, target, kind, last reasons) ==")
    for rt, ds, cur in (("XCV_1", "2026-12-13", "USD"), ("XCV_1", "2026-12-20", "GEL"), ("XCV_2", "2026-12-16", "GEL"), ("XCV_2", "2026-12-20", "USD")):
        print(f"\n   {rt} {ds} {cur}")
        for dd in s.days(s.d_(ds).replace(day=1).isoformat() if False else "2026-11-14", c.today):
            r = c.daily(rt, dd).get(f"{ds}|{cur}")
            if not r or dd > ds:
                continue
            why = [str(w) for w in (r.get("why") or [])[-2:]]
            print(f"      {dd[5:]} d-{r.get('do'):<3} price {r.get('new')} status {r.get('status')} target {None if r.get('target') is None else round(r['target'], 1)} kind {r.get('kind')} | {' / '.join(why)[:200]}")
    print("FOLLOW-UP 3 FINISHED")


if __name__ == "__main__":
    main()
