"""READ-ONLY dry run: the previous engine (commit in ENGINE_BEFORE) against the current engine on today's real data, all rooms, 3 days of runs (04, 09, 13, 16, 22).
They must give the same writes unless a night was booked and cancelled after a hand-set price (single-unit rooms). Writes NOTHING."""
import json
import os
import subprocess
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import pricing_shadow as ps  # noqa: E402
import pricing_calm_live as live  # noqa: E402

BEFORE = os.environ.get("ENGINE_BEFORE", "HEAD~1")


def main():
    from calm_pricing import run
    from holiday_ranges_change import simulate
    db = ps.init_db()
    repo_config = json.load(open(os.path.join(ROOT, "config.json")))
    rules, settings = ps.load_rules(db, repo_config)
    live_rts = live.live_room_types(rules, settings)
    cfg = ps.build_config(rules, settings, ps.load_events(db))
    cfg["room_types"] = live_rts
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    today = now.date()
    from minihotel_auth import get_session_cookie
    days = max([cfg["window_days"]] + [int(v.get("window_days") or 0) for v in live_rts.values()])
    inv = ps.fetch_inventory(get_session_cookie(), today, days, room_types=list(live_rts))
    reservations, _ = ps.load_reservations(db, today)
    state = ps.load_state(db, prefix=live.STATE_PREFIX)
    src = subprocess.run(["git", "show", f"{BEFORE}:calm_pricing/engine.py"], capture_output=True, text=True, check=True, cwd=ROOT).stdout
    with open(os.path.join(ROOT, "calm_pricing", "_engine_before.py"), "w") as f:
        f.write(src)
    from calm_pricing import _engine_before
    _, a, _ = simulate(_engine_before.run, cfg, inv, reservations, state, today)
    _, b, _ = simulate(run, cfg, inv, reservations, state, today)
    sig = lambda log: sorted((d, h, x["rt"], x["date"], x["currency"], round(float(x["proposed"]), 2)) for d, h, x in log)  # noqa: E731
    held = sum(1 for rt, dates in state.items() if rt != "_meta" for ds, curs in (dates or {}).items() for cur, st in (curs or {}).items() if isinstance(st, dict) and st.get("hand_price") is not None)
    print(f"Previous engine {BEFORE}: {len(a)} writes; current engine: {len(b)} writes; identical: {'YES' if sig(a) == sig(b) else 'NO'}; nights already holding a hand price to restore: {held}")
    print("EQUIV FINISHED")


if __name__ == "__main__":
    main()
