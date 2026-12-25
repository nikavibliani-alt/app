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
KNOWN = set(
    "prices price changed run ok no failed could not reach minihotel sign signed in out reservations reservation sync synced checked nothing new updated bookings booking nights night changes change difference differences mac offline chrome again error needs human check live rates rate written urgent cancellation cancellations pressed button automatic slot of to the and for room rooms stayed same guest staying on cleaning list page opened tab login logged session expired retry retrying waiting started finished done skipped late catch up catchup missed".split())


KNOWN_RUN_KEYS = {"ts", "day", "ok", "main_run", "writes", "failed", "error", "urgent", "paused", "stopped_room_types", "alerts", "failed_portals", "pending_portals"}


def when(v):
    """A Firestore time, a datetime or an ISO text -> 'YYYY-MM-DD HH:MM' in Tbilisi (naive texts are taken as Tbilisi already)."""
    if v is None:
        return "-"
    if hasattr(v, "astimezone"):
        return v.astimezone(timezone(timedelta(hours=4))).strftime("%Y-%m-%d %H:%M")
    return str(v)[:16].replace("T", " ")


def safe(text):
    """Numbers and plain known words are shown; any other word (it could be a guest name) becomes _."""
    text = str(text or "")
    if SAFE_TEXT.match(text):
        return text
    return " ".join(w if (re.fullmatch(r"[0-9:.,/%()+-]+", w) or w.strip(".,:;()").lower() in KNOWN) else "_" for w in text.split())


def show_run(title, r):
    if not isinstance(r, dict):
        print(f"  {title}: none recorded")
        return
    extra = {k: (when(v) if hasattr(v, "astimezone") else (safe(v) if isinstance(v, (str, int, float, bool)) or v is None else type(v).__name__))
             for k, v in r.items() if k not in ("at", "ok", "summary", "differences")}
    print(f"  {title}: {when(r.get('at'))} ok={r.get('ok')} summary: {safe(r.get('summary'))} | differences: {len(r.get('differences') or [])} | other fields: {extra}")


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
            print(f"  other field {k}: " + (when(v) if hasattr(v, "astimezone") else (safe(v) if isinstance(v, (str, int, float, bool)) or v is None else type(v).__name__)))
    ctl = (db.collection("mac_runner").document("control").get().to_dict() or {})
    print(f"mac_runner/control: auto={ctl.get('auto')} runRequestedAt={when(ctl.get('runRequestedAt'))} handledRequestAt={when(st.get('handledRequestAt'))}")
    al = (db.collection("mac_runner").document("alert").get().to_dict() or {})
    print(f"mac_runner/alert: reason={al.get('reason')} at={when(al.get('at'))}")
    others = [d.id for d in db.collection("mac_runner").stream()]
    print(f"mac_runner documents: {sorted(others)}\n")

    runs = sorted((r.to_dict() for r in db.collection("pricing_calm_runs").where("day", ">=", since).stream()), key=lambda r: str(r.get("ts")))
    print(f"pricing_calm_runs since {since}: {len(runs)} saved runs")
    print("  all field names:", sorted({k for r in runs for k in r}))
    for r in runs:
        print(f"  {str(r.get('ts'))[:16].replace('T', ' ')} ok={r.get('ok')} main_run={r.get('main_run')} writes={r.get('writes')} failed={r.get('failed')} "
              f"error={r.get('error')} urgent={r.get('urgent')} paused={r.get('paused')} stopped={len(r.get('stopped_room_types') or [])} "
              f"extra={ {k: safe(v) for k, v in r.items() if k not in KNOWN_RUN_KEYS and isinstance(v, (str, bool, int, float)) and len(str(v)) <= 40} }")
    print()

    print("price writes saved in pmslog_price_events, per day (written only):")
    day = datetime.fromisoformat(since).date()
    while day <= now.date():
        evs = []
        for e in db.collection("pmslog_price_events").where("day", "==", day.isoformat()).stream():
            d = e.to_dict()
            if d.get("written"):
                evs.append(d)
        nights = {(d.get("rt"), d.get("date")) for d in evs}
        same = sum(1 for d in evs if d.get("old") is not None and d.get("new") is not None and abs(d["new"] - d["old"]) < 1e-9)
        by_cur = collections.Counter(d.get("currency") for d in evs)
        both = collections.Counter(d.get("currency") for d in evs)
        night_cur = collections.defaultdict(set)
        for d in evs:
            night_cur[(d.get("rt"), d.get("date"))].add(d.get("currency"))
        two = sum(1 for v in night_cur.values() if len(v) > 1)
        latest = max((str(d.get("ts") or d.get("at") or "") for d in evs), default="")
        same_ev = [d for d in evs if d.get("old") is not None and d.get("new") is not None and abs(d["new"] - d["old"]) < 1e-9]
        print(f"    same-price writes by kind: {dict(collections.Counter(d.get('kind') for d in same_ev))} | by room: {dict(collections.Counter(d.get('rt') for d in same_ev))} "
              f"| by currency: {dict(collections.Counter(d.get('currency') for d in same_ev))} | by main_run: {dict(collections.Counter(d.get('main_run') for d in same_ev))}")
        print(f"    their dates: {sorted({str(d.get('date')) for d in same_ev})[:6]} ... {sorted({str(d.get('date')) for d in same_ev})[-3:]}")
        print(f"  {day}: {len(evs)} writes | {len(nights)} different room-nights | {two} room-nights with more than one currency | "
              f"{same} writes where the price did not change | by currency {dict(by_cur)} | latest {latest[:16].replace('T', ' ') or '-'}")
        day += timedelta(days=1)

    wd = (db.collection("pricing_watchdog").document("latest").get().to_dict() or {})
    print(f"\npricing_watchdog/latest: day={wd.get('day')} status={wd.get('status')} ts={str(wd.get('ts'))[:16]} counts={wd.get('counts')}")
    for d in db.collection("live_rates").stream():
        x = d.to_dict() or {}
        stamps = {k: when(v) for k, v in x.items() if k.lower().endswith(("at", "ts", "time")) and not isinstance(v, (dict, list))}
        print(f"live_rates/{d.id}: {stamps}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
