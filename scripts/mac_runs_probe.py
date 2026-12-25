"""READ-ONLY look at what the MacBook helper and the pricing engine have recorded since a day (default 2026-12-23).
Prints times (Tbilisi), results and counts only. Never prints guest names: a helper summary is shown only when it is plain
lower-case text with digits (so it cannot hold a name), otherwise it says [hidden]. Writes nothing."""
import collections
import os
import re
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pricing_shadow as ps  # noqa: E402

SAFE_TEXT = re.compile(r"^[0-9a-z ,.:;()/+%\-]{0,140}$")


def when(v):
    """A Firestore time, a datetime or an ISO text -> 'YYYY-MM-DD HH:MM' in Tbilisi (naive texts are taken as Tbilisi already)."""
    if v is None:
        return "-"
    if hasattr(v, "astimezone"):
        return v.astimezone(timezone(timedelta(hours=4))).strftime("%Y-%m-%d %H:%M")
    return str(v)[:16].replace("T", " ")


def safe(text):
    text = str(text or "")
    return text if SAFE_TEXT.match(text) else f"[hidden, {len(text)} characters]"


def show_run(title, r):
    if not isinstance(r, dict):
        print(f"  {title}: none recorded")
        return
    print(f"  {title}: {when(r.get('at'))} ok={r.get('ok')} summary: {safe(r.get('summary'))} | differences: {len(r.get('differences') or [])}")


def main(since="2026-12-23"):
    db = ps.init_db()
    now = datetime.now(ps.TBILISI).replace(tzinfo=None)
    print(f"READ-ONLY look at the Mac helper and the pricing records. Now {now:%Y-%m-%d %H:%M} Tbilisi. Since {since}.\n")

    st = (db.collection("mac_runner").document("status").get().to_dict() or {})
    print("mac_runner/status")
    print(f"  keys: {sorted(st)}")
    print(f"  heartbeat: {when(st.get('heartbeatAt'))} | running={st.get('running')} | signedIn={st.get('signedIn')} | addonSeen={st.get('addonSeen')} | needsReason={st.get('needsReason')}")
    for key, title in (("lastRun", "last run from the button"), ("lastAuto", "last automatic check"), ("lastPrices", "last price run")):
        show_run(title, st.get(key))
    for k in sorted(st):
        if k not in ("heartbeatAt", "running", "signedIn", "addonSeen", "needsReason", "lastRun", "lastAuto", "lastPrices", "handledRequestAt"):
            v = st[k]
            print(f"  other field {k}: {type(v).__name__}" + (f" at {when(v.get('at'))}" if isinstance(v, dict) and v.get("at") else ""))
    ctl = (db.collection("mac_runner").document("control").get().to_dict() or {})
    print(f"mac_runner/control: auto={ctl.get('auto')} runRequestedAt={when(ctl.get('runRequestedAt'))} handledRequestAt={when(st.get('handledRequestAt'))}")
    al = (db.collection("mac_runner").document("alert").get().to_dict() or {})
    print(f"mac_runner/alert: reason={al.get('reason')} at={when(al.get('at'))}")
    others = [d.id for d in db.collection("mac_runner").stream()]
    print(f"mac_runner documents: {sorted(others)}\n")

    runs = sorted((r.to_dict() for r in db.collection("pricing_calm_runs").where("day", ">=", since).stream()), key=lambda r: str(r.get("ts")))
    print(f"pricing_calm_runs since {since}: {len(runs)} saved runs")
    for r in runs:
        print(f"  {str(r.get('ts'))[:16].replace('T', ' ')} ok={r.get('ok')} main_run={r.get('main_run')} writes={r.get('writes')} failed={r.get('failed')} "
              f"error={r.get('error')} urgent={r.get('urgent')} paused={r.get('paused')} stopped={len(r.get('stopped_room_types') or [])}")
    print()

    evs = collections.Counter()
    last_ev = {}
    for e in db.collection("pmslog_price_events").where("day", ">=", since).where("written", "==", True).stream():
        d = e.to_dict()
        evs[d.get("day")] += 1
        last_ev[d.get("day")] = max(last_ev.get(d.get("day"), ""), str(d.get("ts") or d.get("at") or ""))
    print("price writes saved in pmslog_price_events, per day:", dict(sorted(evs.items())) or "none")
    print("  latest event time per day:", {k: v[:16] for k, v in sorted(last_ev.items())} or "none")

    wd = (db.collection("pricing_watchdog").document("latest").get().to_dict() or {})
    print(f"\npricing_watchdog/latest: day={wd.get('day')} status={wd.get('status')} ts={str(wd.get('ts'))[:16]} counts={wd.get('counts')}")
    for d in db.collection("live_rates").stream():
        x = d.to_dict() or {}
        stamps = {k: when(v) for k, v in x.items() if k.lower().endswith(("at", "ts", "time")) and not isinstance(v, (dict, list))}
        print(f"live_rates/{d.id}: {stamps}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
