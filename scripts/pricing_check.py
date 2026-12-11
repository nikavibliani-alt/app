#!/usr/bin/env python3
"""
Read-only pricing diagnostics, run from GitHub Actions (pricing_check.yml).

NEVER WRITES. Firestore: .get() / .stream() only. MiniHotel: GET endpoints plus
the login form POST. Any other non-GET request to a MiniHotel host raises.

The repo and its Actions logs are public, so this prints summary numbers only:
no guest names, phones, emails or reservation numbers.
"""
import argparse
import base64
import json
import os
import re
import signal
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import requests

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

TBILISI = ZoneInfo("Asia/Tbilisi")
MH_HOSTS = ("minihotelpms.com", "minihotel.cloud", "hotelpms.cloud")
LOGIN_URL = "https://login.minihotel.cloud/login.aspx"
DATA_URL = "https://emea5.hotelpms.cloud/api/ScreenA/Data"
RES_URL = "https://emea5.hotelpms.cloud/api/Reservations"
KNOWN_ROOM_TYPES = ["ROOMS", "MAXELA", "BIG_APT", "FREEDOM", "ORBE_1", "ORBE_2"]
EXTRA_ROOM_TYPES = ["VGL_ST", "VGL_AP", "XCV_1", "XCV_2"]


# ---------------------------------------------------------------------------
# Write guard
# ---------------------------------------------------------------------------

BLOCKED = []  # attempted non-GET requests to MiniHotel (always stays empty in a clean run)
_orig_request = requests.Session.request


def _guarded_request(self, method, url, *args, **kwargs):
    m = str(method).upper()
    host = (re.sub(r"^https?://", "", str(url)).split("/")[0]).lower()
    if any(host == h or host.endswith("." + h) for h in MH_HOSTS):
        is_login_post = m == "POST" and str(url).split("?")[0].lower() == LOGIN_URL
        if m not in ("GET", "HEAD") and not is_login_post:
            BLOCKED.append(f"{m} {host}")
            raise RuntimeError(f"BLOCKED non-GET request to MiniHotel host: {m} {host}")
    return _orig_request(self, method, url, *args, **kwargs)


requests.Session.request = _guarded_request


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def hdr(t):
    print(f"\n{'=' * 70}\n{t}\n{'=' * 70}")


def pct(n, d):
    return f"{(100.0 * n / d):.0f}%" if d else "n/a"


def init_firestore():
    import firebase_admin
    from firebase_admin import credentials, firestore
    sa = os.environ.get("FIREBASE_SERVICE_ACCOUNT")
    if not sa:
        raise SystemExit("FIREBASE_SERVICE_ACCOUNT not set")
    cred = credentials.Certificate(json.loads(base64.b64decode(sa).decode()))
    if not firebase_admin._apps:
        firebase_admin.initialize_app(cred)
    return firestore.client()


def to_tbilisi(ts):
    if ts is None:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts.astimezone(TBILISI)


def mh_session():
    """Own login (no cookie values printed). Returns a requests.Session."""
    from bs4 import BeautifulSoup
    s = requests.Session()
    s.headers["User-Agent"] = "Mozilla/5.0"
    r = s.get(LOGIN_URL, timeout=30)
    soup = BeautifulSoup(r.text, "html.parser")

    def f(i):
        t = soup.find("input", {"id": i})
        return t["value"] if t and t.get("value") else ""

    resp = s.post(LOGIN_URL, data={
        "LoginButton": "Login", "__EVENTARGUMENT": "",
        "__VIEWSTATE": f("__VIEWSTATE"),
        "__VIEWSTATEGENERATOR": f("__VIEWSTATEGENERATOR"),
        "__EVENTVALIDATION": f("__EVENTVALIDATION"),
        "txt_hotel_code": os.environ.get("MINIHOTEL_HOTEL", ""),
        "txt_username": os.environ.get("MINIHOTEL_USER", ""),
        "txt_password": os.environ.get("MINIHOTEL_PASS", ""),
        "hdd_language": "en", "txt_agent_username": "", "txt_agent_password": "",
    }, allow_redirects=True, timeout=30)
    if "login" in resp.url.lower() or "dashboard" not in resp.url.lower():
        raise RuntimeError("MiniHotel login failed")
    return s


def mh_cookie_header():
    """Same cookie string pricing_engine.py uses for the ScreenA host."""
    from minihotel_auth import get_session_cookie
    return get_session_cookie()


# ---------------------------------------------------------------------------
# 3a. pricing_config/rules
# ---------------------------------------------------------------------------

def check_rules(db):
    hdr("A. pricing_config/rules")
    snap = db.collection("pricing_config").document("rules").get()
    if not snap.exists:
        print("pricing_config/rules does not exist")
        return
    d = snap.to_dict() or {}
    print("top-level keys:", sorted(d.keys()))

    def block(label, start_key, rules_key):
        start = d.get(start_key) or {}
        rules = d.get(rules_key) or {}
        print(f"\n-- {label}: {start_key} + {rules_key}")
        flags = []
        rts = sorted(set(start) | set(rules))
        print("room types:", rts)
        for rt in rts:
            seasons = sorted(set((start.get(rt) or {})) | set((rules.get(rt) or {})))
            for s in seasons:
                st = (start.get(rt) or {}).get(s)
                rr = (rules.get(rt) or {}).get(s) or {}
                mn, mx = rr.get("min"), rr.get("max")
                line = f"  {rt:9} {s:12} min={mn} start={st} max={mx}"
                problems = []
                try:
                    if st and mx is not None and mx < st * 1.15:
                        problems.append("max < start+15%")
                    if st and mn is not None and mn > st * 0.85:
                        problems.append("min > start-15%")
                    if st and mn is not None and mn > st:
                        problems.append("min > start")
                    if st and mx is not None and st > mx:
                        problems.append("start > max")
                except TypeError:
                    problems.append("non-numeric value")
                if st is None:
                    problems.append("no start price")
                print(line + ("   <-- " + "; ".join(problems) if problems else ""))
                if problems:
                    flags.append((rt, s, problems))
        print(f"flagged rows: {len(flags)}")
        return rts

    gel = block("GEL", "startPrices", "priceRules")
    eur = block("EUR", "startPricesEur", "eurRules")
    print("\nRules present under these exact names?")
    for name in ["VGL_ST", "VGL_AP", "XCV_1", "XCV_2"]:
        print(f"  {name}: GEL={'yes' if name in gel else 'no'}  EUR={'yes' if name in eur else 'no'}")
    print("\nother keys:", {k: (type(v).__name__) for k, v in d.items()
                            if k not in ("startPrices", "priceRules", "startPricesEur", "eurRules")})


# ---------------------------------------------------------------------------
# 3b. pricing_changes last 14 days
# ---------------------------------------------------------------------------

def check_changes(db):
    hdr("B. pricing_changes, last 14 days")
    cutoff = datetime.now(timezone.utc) - timedelta(days=14)
    docs = list(db.collection("pricing_changes").where("ts", ">=", cutoff).stream())
    print(f"documents: {len(docs)}")
    types = Counter()
    events = defaultdict(list)  # (prop, date, cur) -> [(ts, old, new)]
    for doc in docs:
        x = doc.to_dict() or {}
        types[x.get("type")] += 1
        ts = x.get("ts")
        if ts is None:
            continue
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        for c in x.get("changes") or []:
            try:
                events[(c["property"], c["date"], c.get("currency", "gel"))].append(
                    (ts, float(c["old"]), float(c["new"])))
            except (KeyError, TypeError, ValueError):
                pass
    print("doc types:", dict(types))
    print("NOTE: each run stores at most its 50 biggest changes, so counts are a floor.")
    if not events:
        print("no per-date changes found")
        return

    # per property: changes per (date, tbilisi day)
    per_prop_day = defaultdict(lambda: defaultdict(int))     # prop -> (date,day,cur) -> n
    biggest = defaultdict(lambda: (0.0, None))               # prop -> (pct, key)
    dud_total = 0
    scored = []
    for key, evs in events.items():
        prop, date, cur = key
        evs.sort()
        by_day = defaultdict(list)
        for ts, old, new in evs:
            day = to_tbilisi(ts).date().isoformat()
            per_prop_day[prop][(date, day, cur)] += 1
            by_day[day].append((old, new))
        swing = 0.0
        for day, lst in by_day.items():
            first_old, last_new = lst[0][0], lst[-1][1]
            if first_old:
                mv = abs(last_new - first_old) / first_old * 100
                swing = max(swing, mv)
                if mv > biggest[prop][0]:
                    biggest[prop] = (mv, key)
        # down-up-down inside 48h
        signs = [(ts, 1 if new > old else -1 if new < old else 0) for ts, old, new in evs]
        signs = [s for s in signs if s[1] != 0]
        dud = 0
        for i in range(len(signs) - 2):
            a, b, c = signs[i], signs[i + 1], signs[i + 2]
            if a[1] == -1 and b[1] == 1 and c[1] == -1 and (c[0] - a[0]) <= timedelta(hours=48):
                dud += 1
        if dud:
            dud_total += 1
        scored.append((dud, swing, len(evs), key))

    print("\nPer room type: changes per date per day (avg / max), biggest one-day move")
    for prop in sorted(per_prop_day):
        counts = list(per_prop_day[prop].values())
        mv, key = biggest[prop]
        print(f"  {prop:9} avg={sum(counts) / len(counts):.2f} max={max(counts)} "
              f"(date-days={len(counts)})  biggest one-day move={mv:.1f}%"
              + (f" on {key[1]} {key[2]}" if key else ""))
    print(f"\nDates (property+date+currency) with a down-up-down inside 48h: {dud_total} "
          f"of {len(events)}")
    scored.sort(key=lambda t: (t[0], t[1], t[2]), reverse=True)
    print("10 worst dates (down-up-down patterns, biggest one-day swing %, changes in 14d):")
    for dud, swing, n, (prop, date, cur) in scored[:10]:
        print(f"  {prop:9} {date} {cur}: DUD={dud} swing={swing:.1f}% changes={n}")


# ---------------------------------------------------------------------------
# 3c. pricing_log last 7 days
# ---------------------------------------------------------------------------

def check_log(db):
    hdr("C. pricing_log, last 7 days (Tbilisi time)")
    cutoff = datetime.now(timezone.utc) - timedelta(days=7)
    docs = list(db.collection("pricing_log").where("timestamp", ">=", cutoff).stream())
    print(f"runs: {len(docs)}")
    runs = []
    for doc in docs:
        x = doc.to_dict() or {}
        t = to_tbilisi(x.get("timestamp"))
        if t:
            runs.append((t, x))
    runs.sort(key=lambda r: r[0])
    by_day = defaultdict(list)
    for t, x in runs:
        by_day[t.date().isoformat()].append((t, x))
    for day in sorted(by_day):
        lst = by_day[day]
        errs = sum(1 for _, x in lst if x.get("error"))
        print(f"\n{day}: {len(lst)} runs, {errs} with errors, "
              f"{sum(int(x.get('changes_count') or 0) for _, x in lst)} changes total")
        for t, x in lst:
            print(f"   {t.strftime('%H:%M')}  trigger={x.get('trigger')} dry={x.get('dry_run')} "
                  f"changes={x.get('changes_count')}" + (f"  ERROR: {str(x['error'])[:80]}" if x.get("error") else ""))
    sched = [t for t, x in runs if x.get("trigger") == "scheduled"]
    print(f"\ntriggers: {dict(Counter(x.get('trigger') for _, x in runs))}")
    if sched:
        hours = Counter(t.strftime("%H") for t in sched)
        minutes = Counter(t.strftime("%M") for t in sched)
        print("scheduled runs by Tbilisi hour:", dict(sorted(hours.items())))
        print("most common minutes past the hour:", minutes.most_common(5))
        times = Counter(t.strftime("%H:%M") for t in sched)
        print("most common run times (HH:MM):", times.most_common(12))


# ---------------------------------------------------------------------------
# 3d. reservations
# ---------------------------------------------------------------------------

def group_of(code):
    c = (code or "").lower()
    if re.fullmatch(r"[067]-\d+", c):
        return "Shartava"
    if re.fullmatch(r"tab-\d+", c):
        return "Freedom"
    if re.fullmatch(r"orb-\d+", c):
        return "Orbeliani"
    if c.startswith("vgl-"):
        return "VGL"
    if c.startswith("xcv"):
        return "XCV"
    return None


BUCKETS = [("<0", None, -1), ("0-3", 0, 3), ("4-7", 4, 7), ("8-14", 8, 14),
           ("15-30", 15, 30), ("31-60", 31, 60), ("61+", 61, 10 ** 6)]


def bucket(days):
    for name, lo, hi in BUCKETS:
        if lo is None:
            if days < 0:
                return name
        elif lo <= days <= hi:
            return name


def check_reservations(db):
    hdr("D. reservations")
    # select() limits what is read; no names/phones/emails are ever fetched
    q = db.collection("reservations").select(["status", "creationDate", "checkin", "roomCode"])
    status_counts, other_status = Counter(), Counter()
    no_creation = Counter()
    rows = []  # (group, room, lead, checkin, creation)
    total = 0
    exists_73 = Counter()
    for doc in q.stream():
        x = doc.to_dict() or {}
        total += 1
        st = str(x.get("status") or "").upper()
        key = st if st in ("OK", "OK2", "CL", "WL") else "other"
        status_counts[key] += 1
        if key == "other":
            other_status[st or "(empty)"] += 1
        cd = x.get("creationDate")
        if not cd:
            no_creation[key] += 1
        if x.get("roomCode") == "7-3":
            exists_73[st or "(empty)"] += 1
        if key in ("OK", "OK2") and cd and x.get("checkin"):
            try:
                ci = datetime.strptime(str(x["checkin"])[:10], "%Y-%m-%d").date()
                cr = datetime.strptime(str(cd)[:10], "%Y-%m-%d").date()
            except ValueError:
                continue
            rows.append((group_of(x.get("roomCode")), x.get("roomCode") or "(none)", (ci - cr).days, ci, cr))
    print(f"total reservation docs: {total}")
    print("by status:", dict(status_counts), "| other raw:", dict(other_status))
    print("no creationDate by status:", dict(no_creation),
          f"(total {sum(no_creation.values())})")
    print(f"OK/OK2 with creationDate and checkin: {len(rows)}")
    if rows:
        print(f"creationDate range: {min(r[4] for r in rows)} -> {max(r[4] for r in rows)}")
        print(f"checkin range:      {min(r[3] for r in rows)} -> {max(r[3] for r in rows)}")

    ungrouped = Counter(r[1] for r in rows if r[0] is None)
    print("roomCodes not in Shartava/Freedom/Orbeliani/VGL/XCV groups:",
          dict(ungrouped) if ungrouped else "none")
    xcv = Counter(r[1] for r in rows if r[0] == "XCV")
    print("XCV codes seen:", dict(xcv) if xcv else "none")

    print("\nShare booked N days before arrival (OK/OK2 with creationDate):")
    names = [b[0] for b in BUCKETS]
    print(f"  {'group':10} {'n':>6}  " + "  ".join(f"{n:>6}" for n in names))
    for g in ["Shartava", "Freedom", "Orbeliani", "VGL", "XCV", None]:
        sel = [r for r in rows if r[0] == g]
        if not sel:
            continue
        c = Counter(bucket(r[2]) for r in sel)
        print(f"  {(g or 'other'):10} {len(sel):>6}  " + "  ".join(f"{pct(c[n], len(sel)):>6}" for n in names))
        gr = [r[4] for r in sel]
        print(f"  {'':10} data goes back to creationDate {min(gr)}, checkin {min(r[3] for r in sel)}")
    print(f"\nReservations for room 7-3 (any status): {sum(exists_73.values())} {dict(exists_73)}")


# ---------------------------------------------------------------------------
# 3e. ScreenA
# ---------------------------------------------------------------------------

def check_screen_a():
    hdr("E. MiniHotel /api/ScreenA/Data")
    cookie = mh_cookie_header()
    headers = {"Cookie": cookie, "Accept": "application/json, text/plain, */*",
               "X-Requested-With": "XMLHttpRequest", "User-Agent": "Mozilla/5.0"}
    today = datetime.now(TBILISI).date()
    # same date format pricing_engine.py uses: YYYYMMDD
    d_from, d_to = today.strftime("%Y%m%d"), (today + timedelta(days=90)).strftime("%Y%m%d")

    def fetch(rooms):
        params = {"dateFrom": d_from, "dateTo": d_to}
        if rooms:
            params["rooms"] = ",".join(rooms)
        r = requests.get(DATA_URL, params=params, headers=headers, timeout=60)
        return r.status_code, (r.json() if r.status_code == 200 else None)

    code, data = fetch(None)
    print(f"call without rooms param: HTTP {code}, entries={len(data) if isinstance(data, list) else 'n/a'}")
    src = "all (no rooms param)"
    if not isinstance(data, list) or not data:
        code, data = fetch(KNOWN_ROOM_TYPES)
        src = "the 6 types pricing_engine.py uses"
        print(f"call with the 6 known types: HTTP {code}, entries={len(data) if isinstance(data, list) else 'n/a'}")
        data = data if isinstance(data, list) else []
        # probe the other names one by one (a bad name may make the whole call fail)
        for name in EXTRA_ROOM_TYPES:
            c, extra = fetch([name])
            n = len(extra) if isinstance(extra, list) else "n/a"
            print(f"probe {name}: HTTP {c}, entries={n}")
            if isinstance(extra, list):
                data += [e for e in extra if e.get("RoomTypeCode") not in {x.get("RoomTypeCode") for x in data}]
    if not data:
        print("no data returned")
        return
    print("room-type source:", src)
    first = data[0]
    print("entry keys:", sorted(first.keys()))
    dates0 = first.get("Dates") or []
    if dates0:
        print("date keys:", sorted(dates0[0].keys()))
        rates0 = dates0[0].get("Rates") or []
        if rates0:
            print("rate keys:", sorted(rates0[0].keys()))
    codes = [e.get("RoomTypeCode") for e in data]
    print("room types returned:", codes)
    missing = [n for n in EXTRA_ROOM_TYPES if n not in codes]
    print("not returned among VGL_ST/VGL_AP/XCV_1/XCV_2:", missing or "none")

    next3 = {(today + timedelta(days=i)).isoformat() for i in range(3)}
    for e in data:
        rt = e.get("RoomTypeCode")
        ds = e.get("Dates") or []
        print(f"\n-- {rt}  (days returned: {len(ds)})")
        pl_names = set()
        for d in ds:
            for r in d.get("Rates") or []:
                pl_names.add(r.get("PriceList"))
        print("   PriceList names (90 days):", sorted(str(n) for n in pl_names))
        print("   any *ALL price list:", any(str(n).upper().endswith("ALL") for n in pl_names))
        for d in ds:
            ds_ = str(d.get("Date", "")).split("T")[0]
            if ds_ in next3:
                prices = {r.get("PriceList"): r.get("Price") for r in d.get("Rates") or []}
                print(f"   {ds_}: Avail={d.get('Availability')} Default={d.get('DefaultAvailability')} "
                      f"MinNights={d.get('MinimumNights')} Closed={d.get('Close')} prices={prices}")
        full = []
        for d in ds:
            av = d.get("Availability")
            eff = av if av is not None else d.get("DefaultAvailability")
            if eff == 0:
                full.append(f"{str(d.get('Date')).split('T')[0]}(A={av},D={d.get('DefaultAvailability')})")
        print(f"   fully booked dates next 90 days: {len(full)}")
        if full:
            print("     " + ", ".join(full))


# ---------------------------------------------------------------------------
# 3f. Reservations API, October 2025
# ---------------------------------------------------------------------------

def check_res_api():
    hdr("F. MiniHotel Reservations API, October 2025 (counts only)")
    s = mh_session()
    url = f"{RES_URL}?FromDate=2025-09-30T20:00:00.000Z&ToDate=2025-10-31T20:00:00.000Z"
    r = s.get(url, headers={"Accept": "application/json", "Content-Type": "application/json"}, timeout=90)
    print(f"HTTP {r.status_code}")
    if r.status_code != 200:
        return
    data = r.json()
    res = data.get("reservations", []) or []
    print(f"reservations returned: {len(res)}; rooms returned: {len(data.get('rooms', []) or [])}")
    if not res:
        return
    print("reservation keys:", sorted(res[0].keys()))

    def has(k):
        return sum(1 for x in res if x.get(k))

    for k in ("creationDate", "checkIn", "checkOut", "roomNumber", "status"):
        print(f"  with {k}: {has(k)}")
    print("  status counts:", dict(Counter(str(x.get("status")) for x in res)))
    cis = sorted(x["checkIn"] for x in res if x.get("checkIn"))
    cos = sorted(x["checkOut"] for x in res if x.get("checkOut"))
    crs = sorted(x["creationDate"] for x in res if x.get("creationDate"))
    if cis:
        print(f"  checkIn range: {cis[0]} -> {cis[-1]}")
    if cos:
        print(f"  checkOut range: {cos[0]} -> {cos[-1]}")
    if crs:
        print(f"  creationDate range: {crs[0]} -> {crs[-1]}")
    oct_in = sum(1 for c in cis if c.startswith("202510"))
    print(f"  checkIn inside October 2025: {oct_in}")


# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# --check dryrun: prove pricing_engine.py --report writes nothing
# ---------------------------------------------------------------------------

DRYRUN_COLLECTIONS = ["pricing_events", "pricing_outcomes", "pricing_locks", "pricing_log",
                      "pricing_proposals", "pricing_changes", "pricing_snapshots"]


def count_docs(db):
    out = {}
    for name in DRYRUN_COLLECTIONS:
        out[name] = sum(1 for _ in db.collection(name).select([]).stream())
    return out


def check_dryrun():
    hdr("DRY RUN PROOF: python pricing_engine.py --report (no --apply)")
    for k in ("ANTHROPIC_API_KEY", "SENDGRID_KEY", "SERPAPI_KEY"):
        print(f"  {k} present in environment: {'yes' if os.environ.get(k) else 'no'}")
    db = init_firestore()
    before = count_docs(db)
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    # -u + faulthandler: if the engine hangs we get a stack trace instead of silence
    p = subprocess.Popen([sys.executable, "-u", "-X", "faulthandler", "pricing_engine.py", "--report"],
                         cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    timed_out = False
    try:
        out, err = p.communicate(timeout=300)
    except subprocess.TimeoutExpired:
        timed_out = True
        p.send_signal(signal.SIGABRT)  # faulthandler prints all thread stacks to stderr
        try:
            out, err = p.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
    after = count_docs(db)

    class proc:  # keep the names used below
        returncode = -1 if timed_out else p.returncode
    if timed_out:
        print("\nENGINE TIMED OUT after 300 s. Last output lines:")
        print("\n".join(l for l in out.splitlines() if not l.startswith("R | "))[-1500:])
        print("\nstack at the time of the hang (stderr tail):")
        print(err[-2500:])

    print(f"\nengine exit code: {proc.returncode}")
    print(f"{'collection':20} {'before':>8} {'after':>8}")
    equal = True
    for name in DRYRUN_COLLECTIONS:
        flag = "" if before[name] == after[name] else "   <-- CHANGED"
        equal &= before[name] == after[name]
        print(f"{name:20} {before[name]:>8} {after[name]:>8}{flag}")
    print("\nRESULT:", "PASS, all counts equal" if equal else "FAIL, a count changed")

    blocked = [l for l in (out + err).splitlines() if "WRITE BLOCKED" in l or "Write guard blocked" in l]
    print(f"write attempts blocked by the engine's own guard: {len(blocked)}")
    for l in blocked[:5]:
        print("  ", l[:160])
    for l in out.splitlines():
        if l.startswith(("DRY RUN", "TOTAL:", "Skipping event scan")):
            print(l[:160])

    rows = [l for l in out.splitlines() if l.startswith("R | ")]
    print(f"\nreport rows: {len(rows)}")
    for rt in ("MAXELA", "BIG_APT"):
        sel = [l for l in rows if l.split(" | ")[1] == rt]
        print(f"\nfirst 15 rows for {rt} (of {len(sel)}): room | date | days | cur GEL | new GEL | cur EUR | new EUR | reason")
        for l in sel[:15]:
            print("  " + l[4:][:200])
    if proc.returncode != 0:
        print("\nengine stderr (tail):")
        print("\n".join(err.splitlines()[-15:])[:1500])
    if not equal or proc.returncode != 0:
        sys.exit(1)

# ---------------------------------------------------------------------------
# --check shadow: run the calm engine in print-only mode
# ---------------------------------------------------------------------------
SHADOW_BANDS = [("0-3", 0, 3), ("4-7", 4, 7), ("8-14", 8, 14), ("15-30", 15, 30), ("31-60", 31, 60), ("61-90", 61, 10 ** 6)]
SHADOW_STATUSES = ["far_behind", "behind", "on_track", "ahead", "far_ahead"]


def _band(days):
    for name, lo, hi in SHADOW_BANDS:
        if lo <= days <= hi:
            return name
    return None


def shadow_summary(result, cfg):
    """Per room type and currency: up/down/same, bands, demand status, 5 biggest down moves.
    'Change' = the new engine's price after this run versus the price now in MiniHotel."""
    hdr("SHADOW SUMMARY (new engine price vs the price now in MiniHotel; nothing saved)")
    print("Fully booked = no free unit. 'not priced' = no min/start/max set, or no price in MiniHotel.")
    print("Demand status counts leave out fully booked dates.")
    groups = defaultdict(list)
    for d in result["decisions"]:
        groups[(d["rt"], d["currency"])].append(d)
    for (rt, cur) in sorted(groups):
        decs = groups[(rt, cur)]
        up, down, same, full, unpriced = [], [], [], 0, 0
        band = {b[0]: {"up": 0, "down": 0, "same": 0, **{st: 0 for st in SHADOW_STATUSES}} for b in SHADOW_BANDS}
        for d in decs:
            b = _band(d["days_out"])
            if d["avail"] == 0:
                full += 1
                continue
            if d["min"] is None or d["mh_price"] <= 0:
                unpriced += 1
                continue
            change = (d["proposed"] - d["mh_price"]) / d["mh_price"] * 100
            kind = "up" if d["proposed"] > d["mh_price"] else "down" if d["proposed"] < d["mh_price"] else "same"
            {"up": up, "down": down, "same": same}[kind].append(change)
            if b:
                band[b][kind] += 1
                if d["status"] in SHADOW_STATUSES:
                    band[b][d["status"]] += 1

        def avg(l):
            return f"{sum(l) / len(l):+.1f}%" if l else "n/a"
        print(f"\n=== {rt} {cur} ===  dates {len(decs)}")
        print(f"  up {len(up)} (avg {avg(up)}) | down {len(down)} (avg {avg(down)}) | same {len(same)} | "
              f"fully booked {full} | not priced {unpriced}")
        print(f"  {'days':6} {'up':>4} {'down':>5} {'same':>5} | " + " ".join(f"{st:>10}" for st in SHADOW_STATUSES))
        for name, _, _ in SHADOW_BANDS:
            r = band[name]
            print(f"  {name:6} {r['up']:>4} {r['down']:>5} {r['same']:>5} | " + " ".join(f"{r[st]:>10}" for st in SHADOW_STATUSES))
        downs = [d for d in decs if d["avail"] != 0 and d["min"] is not None and d["mh_price"] > 0 and d["proposed"] < d["mh_price"]]
        downs.sort(key=lambda d: (d["proposed"] - d["mh_price"]) / d["mh_price"])
        if downs:
            print("  5 biggest down moves: date | days | MiniHotel | new | target | min | start | max | demand | last reasons")
            for d in downs[:5]:
                start = ((cfg.get("rules") or {}).get(rt, {}).get(cur, {}).get(d["season"]) or {}).get("start")
                tgt = d["target"]
                pct = (d["proposed"] - d["mh_price"]) / d["mh_price"] * 100
                print(f"    {d['date']} | {d['days_out']} | {d['mh_price']:g} | {d['proposed']:g} ({pct:+.1f}%) | "
                      f"{'-' if tgt is None else format(tgt, 'g')} | {d['min']:g} | {'-' if start is None else format(start, 'g')} | "
                      f"{d['max']:g} | {d['status']} | {' / '.join(d['why'][-3:])[:230]}")
        else:
            print("  no down moves")


def check_shadow():
    hdr("SHADOW CHECK: pricing_shadow.py --print (calculates and prints, saves nothing)")
    import pricing_shadow
    captured = {}
    _orig_build = pricing_shadow.build_config

    def _capture(*a, **k):  # keep the engine's config to read the start prices (no extra reads)
        captured["cfg"] = _orig_build(*a, **k)
        return captured["cfg"]
    pricing_shadow.build_config = _capture
    result = pricing_shadow.main(["--print"])
    print(f"\nMiniHotel writes produced by the shadow engine: {len(result['writes'])}")
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    print("Nothing was sent to MiniHotel and nothing was saved (--print).")
    shadow_summary(result, captured.get("cfg") or {})
    if result["writes"] or BLOCKED:
        sys.exit(1)

# ---------------------------------------------------------------------------
# --check live: the calm engine's live job in dry mode (writes and saves nothing)
# ---------------------------------------------------------------------------
LIVE_RTS = ["XCV_1", "XCV_2", "VGL_ST", "VGL_AP"]
LIVE_SEASONS = ["low", "mid", "high", "peak", "new_year", "xmas_low"]


def live_report(result):
    """Plain report for the live room types: price boxes per season, first-run changes, examples."""
    hdr("LIVE REPORT: XCV and VGL (first run, nothing sent)")
    db = init_firestore()
    page = db.collection("pricing_config").document("rules").get().to_dict() or {}

    def num(x):
        try:
            v = float(x)
        except (TypeError, ValueError):
            return None
        return v if v > 0 else None

    def cell(table, rt, s):
        row = (table or {}).get(rt) if isinstance(table, dict) else None
        c = row.get(s) if isinstance(row, dict) else None
        return c

    cards = [("Booking GEL", "startPrices", "priceRules"), ("Airbnb EUR list", "startPricesEur", "eurRules")]
    for rt in LIVE_RTS:
        print(f"\n=== {rt} ===")
        for label, sk, rk in cards:
            complete, problems = [], []
            for s in LIVE_SEASONS:
                st = num(cell(page.get(sk), rt, s))
                r = cell(page.get(rk), rt, s)
                r = r if isinstance(r, dict) else {}
                mn, mx = num(r.get("min")), num(r.get("max"))
                missing = [n for n, v in (("minimum", mn), ("start", st), ("maximum", mx)) if not v]
                if missing:
                    problems.append(f"{s}: missing {', '.join(missing)}" if len(missing) < 3 else f"{s}: all empty")
                elif not (mn <= st <= mx):
                    problems.append(f"{s}: not in order ({mn:g}/{st:g}/{mx:g})")
                else:
                    complete.append(s)
            print(f"  {label}: complete seasons: {', '.join(complete) or 'none'}")
            if problems:
                print(f"    incomplete: {'; '.join(problems)}")
        decs = [d for d in result.get("decisions", []) if d["rt"] == rt]
        if not decs:
            print("  not calculated (no usable prices, or a safety stop)")
            continue
        last_date = max(d["date"] for d in decs)
        ahead = (datetime.strptime(last_date, "%Y-%m-%d").date() - datetime.now(TBILISI).date()).days
        print(f"  Covers {ahead} days ahead (up to {last_date})")
        full_dates = {d["date"] for d in decs if d["avail"] == 0}
        noprice = {d["date"] for d in decs if d["avail"] != 0 and any("No current price" in w for w in d["why"])}
        norules = {d["date"] for d in decs if d["avail"] != 0 and any("No minimum/start/maximum" in w or "not in order" in w for w in d["why"])}
        moved = [d for d in decs if d["kind"] in ("move", "correction") and d["proposed"] != d["current"]]
        stopped = [d for d in decs if d["kind"] == "stopped"]
        dates_moved = sorted({d["date"] for d in moved})
        by_cur = {c: sum(1 for d in moved if d["currency"] == c) for c in ("GEL", "USD")}
        print(f"  Dates seen {len({d['date'] for d in decs})} | fully booked {len(full_dates)}"
              f" | left alone, MiniHotel has no price {len(noprice)}"
              + (f" (first {sorted(noprice)[0]}, last {sorted(noprice)[-1]})" if noprice else "")
              + f" | left alone, season prices incomplete {len(norules)}"
              + (f" (first {sorted(norules)[0]}, last {sorted(norules)[-1]})" if norules else ""))
        print(f"  Would change on the first run: {len(dates_moved)} dates "
              f"(Booking GEL prices {by_cur['GEL']}, Airbnb EUR list prices {by_cur['USD']})"
              + (f" | held back by a safety stop: {len(stopped)}" if stopped else ""))
        by_date = defaultdict(dict)
        for d in decs:
            by_date[d["date"]][d["currency"]] = d
        shown = 0
        for ds in dates_moved:
            if shown >= 5:
                break
            parts = []
            for cur, label in (("GEL", "Booking GEL"), ("USD", "Airbnb EUR")):
                d = by_date[ds].get(cur)
                if d is None:
                    continue
                parts.append(f"{label} {d['mh_price']:g} -> {d['proposed']:g}")
            print(f"    {ds}: " + " | ".join(parts))
            shown += 1
        if not dates_moved:
            print("    no examples: nothing would change")
        fills = sorted({d["date"] for d in decs if d.get("fill") and d["kind"] in ("fill", "move")})
        fill_cur = {c: sum(1 for d in decs if d.get("fill") and d["kind"] in ("fill", "move") and d["currency"] == c) for c in ("GEL", "USD")}
        print(f"  Empty dates it would fill with a first price: {len(fills)} dates "
              f"(Booking GEL {fill_cur['GEL']}, Airbnb EUR list {fill_cur['USD']})"
              + (f" | first {fills[0]}, last {fills[-1]}" if fills else ""))
        print("  Check dates (MiniHotel today -> new price, Booking GEL | Airbnb EUR list):")
        for ds in ("2026-12-10", "2026-12-22", "2026-12-31", "2027-01-03", "2027-01-10", "2027-02-20"):
            cells = by_date.get(ds)
            if not cells:
                print(f"    {ds}: not covered by this run")
                continue
            parts = []
            for cur, label in (("GEL", "GEL"), ("USD", "EUR")):
                d = cells.get(cur)
                if d is None:
                    continue
                if d["avail"] == 0:
                    parts.append(f"{label} fully booked, left alone")
                    continue
                now_p = f"{d['mh_price']:g}" if d["mh_price"] > 0 else "empty"
                if d["kind"] == "stopped":
                    parts.append(f"{label} {now_p} -> held back by a safety stop")
                elif d["kind"] == "protected":
                    parts.append(f"{label} {now_p} -> protected, left alone")
                elif d["min"] is None:
                    parts.append(f"{label} {now_p} -> left alone ({d['why'][-1] if d['why'] else 'no usable prices'})")
                else:
                    tag = " (first price)" if d.get("fill") and d["kind"] in ("fill", "move") else ""
                    parts.append(f"{label} {now_p} -> {d['proposed']:g}{tag}")
            print(f"    {ds}: " + " | ".join(parts))
    print(f"\nRun ok: {result.get('ok')} | stopped room types: {result.get('stopped_room_types') or 'none'} | main run: {result.get('main_run')}")
    for a in (result.get("alerts") or [])[:10]:
        print("  ALERT:", a)
    for w in (result.get("warnings") or [])[:10]:
        print("  note:", w)


def check_live():
    hdr("LIVE CHECK: pricing_calm_live.py --dry (calculates and prints; writes nothing, saves nothing)")
    import pricing_calm_live
    result = pricing_calm_live.main(["--dry"])
    far = [d for d in result.get("decisions", []) if d["kind"] == "far_reset"]
    print(f"\nFAR DATES (61+ days) that would go straight to their target: {len(far)} price entries on "
          f"{len({(d['rt'], d['date']) for d in far})} dates")
    for rt in sorted({d["rt"] for d in far}):
        mine = [d for d in far if d["rt"] == rt]
        print(f"  {rt}: {len(mine)} price entries, dates {min(d['date'] for d in mine)} .. {max(d['date'] for d in mine)}")
    for d in sorted(far, key=lambda d: (d["rt"], d["date"], d["currency"]))[:40]:
        print(f"    {d['rt']} {d['date']} {'Booking GEL' if d['currency'] == 'GEL' else 'Airbnb EUR list'}: "
              f"{d['current']:g} -> {d['proposed']:g}  (target {d.get('base_target'):g}, min {d['min']:g}, max {d['max']:g})")
    print(f"\nPrice changes it would send (not sent): {len(result.get('writes') or [])}")
    print(f"Sent to MiniHotel: {bool(result.get('sent'))}")
    live_report(result)
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if result.get("sent") or BLOCKED:
        sys.exit(1)

# ---------------------------------------------------------------------------
# --check moveold: the six old rooms on the new engine, dry run (nothing sent, nothing saved)
# ---------------------------------------------------------------------------

def moveold_report(result, rules, settings, repo_cfg, FS_ROOMS):
    """Plain report per room. Pure function of the dry-run result so it can be tested."""
    import pricing_engine
    import pricing_calm_live as live
    import pricing_shadow as ps
    matrix = pricing_engine.CHANNEL_MATRIX
    old_portals = {rt: [p for p, k in (("BOOKING", "booking"), ("EXPEDIA", "expedia"), ("AIRBNB", "airbnb")) if m.get(k)]
                   for rt, m in matrix.items()}
    live_rts = live.live_room_types(rules, settings)
    decs = result.get("decisions", [])
    stopped = set(result.get("stopped_room_types") or [])
    checks = {}
    pct = lambda a, b: (b - a) / a * 100 if a else 0.0
    would_portals = set()
    todo = []
    for rt in KNOWN_ROOM_TYPES:
        info = live_rts.get(rt)
        print(f"\n=== {rt} ===")
        if not info:
            print("  NOT LIVE in the new engine (or no complete minimum/start/maximum): it would be priced by nobody.")
            checks[f"{rt} is live"] = False
            continue
        fs = FS_ROOMS.get(rt) or {}
        diff = {k: fs[k] for k in ("engine", "style", "window_days", "portals") if k in fs}
        print(f"  settings used in this dry run: engine {info.get('status')}, style {info.get('style', 'normal')}, {info.get('window_days', 90)} days ahead, "
              f"channels {'+'.join(info.get('portals') or live.DEFAULT_PORTALS)}"
              + (f" | saved on the pricing page (wins over the file): {json.dumps(diff)}" if diff else " | from calm_settings.json"))
        want = {"engine": "live", "style": "normal", "window_days": 90}
        wrong = {k: diff[k] for k in want if k in diff and diff[k] != want[k]}
        if wrong:
            todo.append(f"{rt}: Firestore says {json.dumps(wrong)}; it must be {json.dumps({k: want[k] for k in wrong})}")
        mine = [d for d in decs if d["rt"] == rt]
        free = {d["date"] for d in mine if d["avail"] > 0}
        applied = [d for d in mine if d["kind"] in ("move", "correction", "fill", "reset", "far_reset")]
        halted = [d for d in mine if d["kind"] == "stopped"]
        change_rows = [(d, d["proposed"]) for d in applied] + [(d, d.get("rejected")) for d in halted if d.get("rejected") is not None]
        firsts = [(d, p) for d, p in change_rows if not d["current"] or d["current"] <= 0]        # no price in MiniHotel yet
        existing = [(d, p) for d, p in change_rows if d["current"] and d["current"] > 0]
        dates_change = {d["date"] for d, _ in change_rows}
        by_cur = Counter(d["currency"] for d, _ in change_rows)
        print(f"  dates read: {len({d['date'] for d in mine})} | free: {len(free)} | dates that change in the first run: {len(dates_change)} "
              f"(Booking GEL {by_cur.get('GEL', 0)}, Airbnb {by_cur.get('USD', 0)})")
        print(f"  of those price entries: {len(existing)} change a price that is in MiniHotel now, {len(firsts)} are first prices for dates that have none")
        if rt in stopped or halted:
            print(f"  STOPPED by a safety check: {len(halted)} calculated changes were NOT applied (the numbers below are what it wanted to do).")
        for cur, label in (("GEL", "Booking GEL"), ("USD", "Airbnb")):
            rows = [(d, p) for d, p in existing if d["currency"] == cur]
            if rows:
                avg = sum(pct(d["current"], p) for d, p in rows) / len(rows)
                print(f"  {label}: {len(rows)} existing prices change, average {avg:+.1f}%, lowered {sum(1 for d, p in rows if p < d['current'])}, raised {sum(1 for d, p in rows if p > d['current'])}")
        per_date = defaultdict(dict)
        for d, p in existing:
            per_date[d["date"]][d["currency"]] = (d["current"], p)
        top = sorted(per_date.items(), key=lambda kv: -max(abs(pct(a, b)) for a, b in kv[1].values()))[:10]
        if top:
            print("  10 biggest changes of existing prices (date | Booking GEL old -> new | Airbnb old -> new):")
            for ds, v in top:
                g = f"{v['GEL'][0]:.0f} -> {v['GEL'][1]:.0f} ({pct(*v['GEL']):+.0f}%)" if "GEL" in v else "-"
                a = f"{v['USD'][0]:.0f} -> {v['USD'][1]:.0f} ({pct(*v['USD']):+.0f}%)" if "USD" in v else "-"
                print(f"    {ds} | {g:22} | {a}")
        if dates_change:
            would_portals |= set(live.portals_for(info, rt))
        # the price lists it writes must be the ones the old engine wrote
        cur_expected = set()
        if matrix[rt].get("booking") or matrix[rt].get("expedia"):
            cur_expected.add("GEL")
        if matrix[rt].get("airbnb"):
            cur_expected.add("USD")
        seen_cur = {d["currency"] for d in mine}
        checks[f"{rt}: price lists = old engine's ({'+'.join(sorted(cur_expected))})"] = seen_cur <= cur_expected and bool(seen_cur)
        checks[f"{rt}: channels = old engine's ({'+'.join(old_portals[rt])})"] = live.portals_for(info, rt) == old_portals[rt]
        checks[f"{rt}: live, style normal, 90 days"] = info.get("status") == "live" and info.get("style", "normal") == "normal" and info.get("window_days", 90) == 90
    print("\n" + "=" * 70)
    print("CHANNEL PUSH")
    print("=" * 70)
    portals = result.get("portals") or []
    print(f"  Pushed after the write in this run: {', '.join(portals) if portals else 'nothing'}")
    print(f"  Would push if no room were stopped: {', '.join(p for p in live.VALID_PORTALS if p in would_portals) or 'nothing'}")
    exp_rooms = [rt for rt in KNOWN_ROOM_TYPES if "EXPEDIA" in old_portals[rt]]
    print(f"  EXPEDIA is pushed for: {', '.join(exp_rooms)} (same rooms as the old engine)")
    wr = result.get("writes") or []
    print(f"  Price writes in this run (after safety stops): {len(wr)} on room types {sorted({w['rt'] for w in wr}) or 'none'}")
    print("\n" + "=" * 70)
    print("STOPPED / ALERTS")
    print("=" * 70)
    print(f"  Room types stopped by a safety check: {sorted(stopped) or 'none'}")
    for a in result.get("alerts", [])[:20]:
        print("  ALERT:", a)
    for w in result.get("warnings", [])[:20]:
        print("  note:", w)
    print("\n" + "=" * 70)
    print("BEFORE GOING LIVE")
    print("=" * 70)
    if todo:
        print("  Values saved in Firestore (pricing page) win over calm_settings.json. They differ from what you asked for:")
        for t in todo:
            print("   TODO", t)
        print("  (This dry run used the values you asked for: live, normal, 90 days. Live would use the Firestore values until they are changed.)")
    else:
        print("  Nothing: Firestore has no saved values that differ from live, normal, 90 days.")
    checks["old engine room list is empty"] = pricing_engine.ROOM_TYPES == []
    checks["OLD_ENGINE_RTS is empty"] = not ps.OLD_ENGINE_RTS
    checks["no room type is on both engines"] = not (set(pricing_engine.ROOM_TYPES) & set(live_rts))
    print()
    for name, okv in checks.items():
        print(f"  CHECK {'OK  ' if okv else 'FAIL'} {name}")
    return checks


def holiday_table(decs, rts, first="2026-12-20", last="2027-01-14"):
    """Old price (MiniHotel now) and new price (first run) for each room and each night from `first` to `last`.
    Pure function of the dry-run decisions. Returns {"outside": number of nights outside the holiday band}."""
    pct = lambda a, b: (b - a) / a * 100 if a else 0.0
    outside = 0
    by_rt = defaultdict(lambda: defaultdict(dict))
    for d in decs:
        if first <= d["date"] <= last:
            by_rt[d["rt"]][d["date"]][d["currency"]] = d
    for rt in rts:
        rows = by_rt.get(rt) or {}
        print(f"\n=== {rt}: {first} to {last} (old = MiniHotel now, new = after the first run) ===")
        if not rows:
            print("  no nights read for these dates")
            continue
        shown = 0
        for ds in sorted(rows):
            cells, tag, band = [], "  ", ""
            for cur, label in (("GEL", "Booking GEL"), ("USD", "Airbnb")):
                d = rows[ds].get(cur)
                if not d:
                    continue
                old = d["current"] if d["current"] and d["current"] > 0 else None
                new = d.get("proposed") if d["kind"] != "stopped" else d.get("rejected", d.get("proposed"))
                if d["avail"] <= 0:
                    cells.append(f"{label} booked")
                    continue
                cells.append(f"{label} " + (f"{old:.0f} -> {new:.0f} ({pct(old, new):+.0f}%)" if old is not None and new is not None
                                           else (f"none -> {new:.0f} (first price)" if new is not None else "-")))
                h = d.get("holiday")
                if h:
                    tag = "H "
                    if h.get("window") and new is not None and d["kind"] != "correction":
                        lo, hi = h.get("lo"), h.get("hi")
                        if (lo is not None and new < lo - 1) or (hi is not None and new > hi + 1):
                            outside += 1
                            band += " OUTSIDE BAND"
                        elif cur == "GEL":
                            band = f" [{h['window']} window, anchor {h['anchor']:.0f}, band {lo:.0f}-{(str(round(hi)) if hi is not None else 'no upper limit')}]"
            shown += 1
            print(f"  {ds} {tag}| " + " | ".join(cells) + band)
    print(f"\nH = holiday date or date rule. Nights outside the holiday band: {outside}")
    return {"outside": outside}


def check_secrets():
    """Names only. Never prints a value."""
    hdr("SECRETS AND SETTINGS (names only)")
    for n in ("META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "FIREBASE_SERVICE_ACCOUNT", "MINIHOTEL_HOTEL"):
        print(f"  {n}: {'set' if os.environ.get(n) else 'MISSING'}")
    db = init_firestore()
    snap = db.collection("globals").document("config").get()
    phone = "".join(c for c in str((snap.to_dict() or {}).get("ownerPhone") or "") if c.isdigit()) if snap.exists else ""
    print(f"  globals/config.ownerPhone: {'set (%d digits)' % len(phone) if phone else 'MISSING'}")


def check_meta_token():
    """Asks Meta whether the Meta token held by this workflow is valid. Read-only: no message is sent and
    the token is never printed (see meta_token_check.py). Fails the run if the token is not valid."""
    hdr("META TOKEN (asks Meta, sends no message)")
    from meta_token_check import report  # scripts/ is on sys.path when run as: python scripts/pricing_check.py
    lines, ok = report(os.environ.get("META_ACCESS_TOKEN", ""), os.environ.get("META_PHONE_NUMBER_ID", ""))
    for line in lines:
        print("  " + line)
    if not ok:
        sys.exit(1)


def check_urgent_events():
    """Read-only. Cancellation (urgent) runs and the event scanner's saved events, last 14 days. No guest data."""
    hdr("URGENT RUNS AND EVENTS (read only)")
    db = init_firestore()
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=14)
    print("\n1. pricing_log, last 14 days, by trigger")
    by = Counter()
    canc = []
    for d in db.collection("pricing_log").stream():
        x = d.to_dict() or {}
        ts = x.get("timestamp")
        if not ts or getattr(ts, "tzinfo", None) is None and False:
            continue
        try:
            if ts < cutoff:
                continue
        except TypeError:
            continue
        by[x.get("trigger", "?")] += 1
        if x.get("trigger") == "cancellation":
            canc.append((ts, x.get("message", ""), bool(x.get("error"))))
    print("  ", dict(by) or "no entries")
    for ts, m, e in sorted(canc):
        print(f"   cancellation run {ts:%Y-%m-%d %H:%M} UTC: {m}{' (error)' if e else ''}")
    print("\n2. pricing_changes type urgent_run, last 14 days")
    n = 0
    for d in db.collection("pricing_changes").where("type", "==", "urgent_run").stream():
        x = d.to_dict() or {}
        ts = x.get("ts")
        try:
            if ts and ts >= cutoff:
                n += 1
                print(f"   {ts:%Y-%m-%d %H:%M}: {x.get('detail')}")
        except TypeError:
            pass
    print("   total", n)
    print("\n3. reservations cancelled in the last 14 days (counts only)")
    tot = near = 0
    today_s = now.date().isoformat()
    for d in db.collection("reservations").where("status", "==", "CANCELLED").stream():
        x = d.to_dict() or {}
        ts = x.get("syncedAt")
        try:
            if ts and ts >= cutoff:
                tot += 1
                if str(x.get("checkin", "")) >= today_s:
                    near += 1
        except TypeError:
            pass
    print(f"   marked cancelled by the sync in 14 days: {tot} (still in the future: {near})")
    print("\n4. pricing_events (the event scanner)")
    ev = Counter()
    rows = []
    for d in db.collection("pricing_events").stream():
        x = d.to_dict() or {}
        if d.id == "last_scan":
            print(f"   last_scan: {x}")
            continue
        ev[(x.get("status"), x.get("source", "manual"))] += 1
        rows.append((str(x.get("date") or d.id.replace("event_", "")), x.get("status"), x.get("label", "")[:50], x.get("multiplier"), str(x.get("found_at", ""))[:10]))
    print("   by (status, source):", dict(ev) or "none")
    for r in sorted(rows)[-25:]:
        print("   ", r)


def check_serpapi():
    """Read-only. Asks SerpAPI how many searches are left (this call does not use a search). Never prints the key."""
    hdr("SERPAPI ACCOUNT (names and numbers only)")
    key = os.environ.get("SERPAPI_KEY", "")
    print("  SERPAPI_KEY:", "set" if key else "MISSING")
    if not key:
        return
    import requests as rq
    try:
        r = rq.get("https://serpapi.com/account", params={"api_key": key}, timeout=20)
        print("  HTTP", r.status_code)
        j = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        for k in ("account_status", "plan_name", "searches_per_month", "this_month_usage", "plan_searches_left", "extra_credits", "total_searches_left", "this_hour_searches", "account_rate_limit_per_hour"):
            if k in j:
                print(f"   {k}: {j[k]}")
        if j.get("error"):
            print("   error:", str(j["error"])[:120])
    except Exception as e:  # noqa: BLE001
        print("  could not ask SerpAPI:", type(e).__name__)


def check_serpapi_probe():
    """Read-only (uses 2 SerpAPI searches). Shows what SerpAPI answers to the scanner's request. Never prints the key."""
    hdr("SERPAPI PROBE (the scanner's request, and the same with a location)")
    key = os.environ.get("SERPAPI_KEY", "")
    if not key:
        print("  SERPAPI_KEY: MISSING")
        return
    import requests as rq
    q = f"concerts in Tbilisi Georgia {datetime.now().year}"
    for label, extra in (("as the scanner sends it", {}), ("with location Tbilisi", {"location": "Tbilisi, Georgia"}), ("with gl=ge", {"gl": "ge"})):
        params = {"engine": "google_events", "q": q, "hl": "en", "api_key": key, **extra}
        try:
            r = rq.get("https://serpapi.com/search.json", params=params, timeout=30)
            body = r.text.replace(key, "***")
            try:
                j = r.json()
            except ValueError:
                j = {}
            print(f"  [{label}] HTTP {r.status_code} | events_results: {len(j.get('events_results', []) or [])} | error: {str(j.get('error', ''))[:200]} | body start: {body[:160]!r}")
        except Exception as e:  # noqa: BLE001
            print(f"  [{label}] request failed: {type(e).__name__}")


def check_eventscan():
    """Read-only: the event scanner as the pricing run runs it, but nothing is saved (dry run). Uses about 10 SerpAPI searches."""
    hdr("EVENT SCANNER, DRY RUN (nothing saved)")
    import event_scanner as es
    print("  Search words:", es.search_queries())
    print("  Key set:", bool(es.SERP_API_KEY))
    found = es.scan_and_update(dry_run=True)
    print(f"  Events found: {len(found)}; search errors: {len(es.LAST_ERRORS)}")
    for e in es.LAST_ERRORS[:3]:
        print("   error:", e)


def check_urgenttonight():
    """Dry run: what a cancellation of TONIGHT would do for each room type (real MiniHotel prices). Writes nothing."""
    hdr("CANCELLATION OF TONIGHT, DRY (what each room would do; nothing is written)")
    import pricing_calm_live
    today = datetime.now(timezone(timedelta(hours=4))).date().isoformat()
    for rt in ("ROOMS", "MAXELA", "BIG_APT", "FREEDOM", "ORBE_1", "ORBE_2", "XCV_1", "XCV_2", "VGL_ST", "VGL_AP"):
        res = pricing_calm_live.main(["--urgent", "--rooms", rt, "--dates", today, "--dry"])
        for dd in res.get("decisions", []):
            if dd["date"] == today:
                print(f"  RESULT {rt} {dd['currency']}: {dd['current']:.0f} -> {dd['proposed']:.0f} ({dd['kind']}; avail {dd['avail']}) {dd['why'][-1] if dd.get('why') else ''}"[:220])
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if BLOCKED:
        sys.exit(1)


def check_urgentdry():
    """Dry run of a cancellation run for one REAL cancelled stay (room type and nights only, no guest data). Writes nothing."""
    hdr("CANCELLATION RUN, DRY: one real cancelled stay")
    import pricing_calm_live
    import pricing_shadow as ps
    db = init_firestore()
    today = datetime.now(timezone(timedelta(hours=4))).date().isoformat()
    best = None
    for d in db.collection("reservations").where("status", "==", "CANCELLED").stream():
        x = d.to_dict() or {}
        rt = ps.ROOM_CODE_TO_RT.get(x.get("roomCode", ""))
        ci, co = str(x.get("checkin", "")), str(x.get("checkout", ""))
        if rt and ci >= today and co > ci and (best is None or ci < best[1]):
            best = (rt, ci, co)
    if not best:
        print("  no cancelled stay with a future check-in was found")
        return
    rt, ci, co = best
    nights = []
    d = datetime.fromisoformat(ci).date()
    while d < datetime.fromisoformat(co).date() and len(nights) < 14:
        nights.append(d.isoformat())
        d += timedelta(days=1)
    print(f"  cancelled stay: room type {rt}, check-in {ci}, check-out {co} -> nights {nights}")
    result = pricing_calm_live.main(["--urgent", "--rooms", rt, "--dates", ",".join(nights), "--dry"])
    print(f"  decisions for those nights: {len(result.get('decisions', []))} | price changes: {len(result.get('writes', []))} | sent: {bool(result.get('sent'))}")
    for dd in result.get("decisions", [])[:12]:
        print(f"   {dd['date']} {dd['currency']}: {dd['current']:.0f} -> {dd['proposed']:.0f} ({dd['kind']}) {dd['why'][-1] if dd.get('why') else ''}"[:200])
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if result.get("sent") or BLOCKED:
        sys.exit(1)


def check_moveold():
    hdr("MOVE OF THE 6 OLD ROOMS TO THE NEW ENGINE: dry run (calculates and prints; nothing sent, nothing saved)")
    import pricing_calm_live
    import pricing_shadow as ps
    orig_load = ps.load_rules

    def requested(db, repo_config):
        """The dry run uses what was asked for (live, normal, 90 days) even if Firestore says otherwise; the report lists the differences."""
        rules, settings = orig_load(db, repo_config)
        for rt in KNOWN_ROOM_TYPES:
            settings.setdefault("room_types", {}).setdefault(rt, {}).update({"engine": "live", "style": "normal", "window_days": 90})
        return rules, settings
    ps.load_rules = requested
    try:
        result = pricing_calm_live.main(["--dry"])
        db = init_firestore()
        repo_cfg = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config.json")))
        rules, settings = requested(db, repo_cfg)
    finally:
        ps.load_rules = orig_load
    fs = (db.collection("pricing_config").document("engine_v2").get().to_dict() or {}).get("settings", {}).get("room_types", {})
    checks = moveold_report(result, rules, settings, repo_cfg, fs)
    print(f"\nSent to MiniHotel: {bool(result.get('sent'))}")
    # Holiday nights 20 Dec - 14 Jan per room. The real window is 90 days (reaches about 10 Jan); this second
    # calculation reads 120 days so the last nights can be seen too. Nothing is sent or saved.
    hdr("HOLIDAY NIGHTS 20 DEC - 14 JAN: old price and new price per room (dry run, window 120 days for this table only)")

    def wide(db_, repo_config):
        rules_, settings_ = requested(db_, repo_config)
        for rt in KNOWN_ROOM_TYPES:
            settings_["room_types"][rt]["window_days"] = 120
        return rules_, settings_
    ps.load_rules = wide
    try:
        result2 = pricing_calm_live.main(["--dry"])
    finally:
        ps.load_rules = orig_load
    ht = holiday_table(result2.get("decisions", []), KNOWN_ROOM_TYPES)
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if result.get("sent") or result2.get("sent") or BLOCKED or ht["outside"] or not all(checks.values()):
        sys.exit(1)

# ---------------------------------------------------------------------------
# --check xcvscan: XCV_1 / XCV_2, next 180 days: season prices, today's prices, targets (read only)
# ---------------------------------------------------------------------------

def check_xcvscan():
    hdr("XCV SCAN: price boxes from the pricing page, then today vs target (nothing is written)")
    db = init_firestore()
    page = db.collection("pricing_config").document("rules").get().to_dict() or {}

    def get(table, rt, s):
        row = (table or {}).get(rt) if isinstance(table, dict) else None
        c = row.get(s) if isinstance(row, dict) else None
        return c

    for rt in ("XCV_1", "XCV_2"):
        for label, sk, rk in (("Booking GEL", "startPrices", "priceRules"), ("Airbnb EUR list", "startPricesEur", "eurRules")):
            print(f"\n{rt} | {label} | season: min / start / max")
            for s in LIVE_SEASONS:
                st = get(page.get(sk), rt, s)
                r = get(page.get(rk), rt, s)
                r = r if isinstance(r, dict) else {}
                print(f"   {s:9} {r.get('min')} / {st} / {r.get('max')}")
    import pricing_calm_live
    result = pricing_calm_live.main(["--reset", "XCV_1,XCV_2", "--dry"])
    print("\n'plain target' = start x weekend x holiday, inside min/max (what the reset uses). "
          "'engine target' = the same plus the demand adjustment of the normal engine.")
    print(f"Attempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if result.get("sent") or BLOCKED:
        sys.exit(1)


# ---------------------------------------------------------------------------
# --check recap: what happened since the XCV reset (read only; no names, phones or reservation numbers)
# ---------------------------------------------------------------------------

RECAP_FROM = "2026-10-09T14:00"          # XCV reset, Tbilisi time
RECAP_RESET_DAY = "2026-10-09"


def _short(x, n=110):
    x = str(x)
    return x if len(x) <= n else x[:n - 3] + "..."


def recap_reservations(db):
    import pricing_shadow as ps
    import pricing_recap as rc
    hdr("1. RESERVATIONS created since the reset (booking date has no time of day)")
    since = RECAP_FROM[:10]
    fields = ["roomCode", "checkin", "nights", "source", "status", "debit", "currency", "creationDate", "syncedAt"]
    docs = [d.to_dict() or {} for d in db.collection("reservations").where("creationDate", ">=", since).select(fields).stream()]
    print(f"reservation docs with booking date {since} or later: {len(docs)}")
    rows = rc.reservation_rows(docs, ps.ROOM_CODE_TO_RT, since)
    new_rts = set(rc.NEW_ENGINE_RTS)

    def show(title, lst):
        print(f"\n{title}: {len(lst)}")
        print(f"  {'room type':10} {'check-in':10} {'nights':>6}  {'channel':14} {'price/night':>14}  {'status':6} booked")
        for rt, ci, n, src, ppn, st, cr in lst:
            print(f"  {rt:10} {ci:10} {n:>6}  {src[:14]:14} {ppn:>14}  {st:6} {cr}" + ("   <- NEW ENGINE" if rt in new_rts else ""))

    show("New bookings (not cancelled)", rows["new"])
    show("Bookings made in the period and already cancelled", rows["cancelled_new"])
    allr = rows["new"] + rows["cancelled_new"]
    by = Counter(r[0] for r in allr)
    print("\nPer room type (new + cancelled):", dict(sorted(by.items())) or "none")
    print("New engine room types (XCV_1, XCV_2, VGL_ST, VGL_AP):",
          {rt: by.get(rt, 0) for rt in rc.NEW_ENGINE_RTS})
    print(f"Booking date {since} is only partly inside the period (the reset was at 14:00): "
          f"{sum(1 for r in allr if r[6] == since)} of these were booked that day, some may be from before 14:00.")
    # Older bookings that are cancelled now: the sync stores no cancellation date, so this is only a pointer.
    cl = [d.to_dict() or {} for d in db.collection("reservations").where("status", "==", "CL").select(fields).stream()]
    start = datetime.strptime(RECAP_FROM, "%Y-%m-%dT%H:%M").replace(tzinfo=TBILISI)
    touched = 0
    for x in cl:
        t = to_tbilisi(x.get("syncedAt"))
        if t and t >= start and str(x.get("creationDate") or "")[:10] < since:
            touched += 1
    print(f"Cancelled bookings made before the period (any check-in) that the sync touched since the reset: {touched} of "
          f"{len(cl)} cancelled in total. The sync stores no cancellation date, so a cancellation made in the period cannot be told apart.")


def recap_new_engine_runs(db):
    hdr("2. NEW ENGINE runs (pricing_calm_runs) since the reset")
    docs = [d.to_dict() or {} for d in db.collection("pricing_calm_runs").where("ts", ">=", RECAP_FROM).stream()]
    docs.sort(key=lambda x: x.get("ts", ""))
    print(f"runs: {len(docs)}")
    for x in docs:
        al = x.get("alerts") or []
        print(f"  {str(x.get('ts'))[:16].replace('T', ' ')} Tbilisi | ok={x.get('ok')} | prices written={x.get('writes')} | "
              f"min/max corrections={x.get('corrections')} | stopped={x.get('stopped_room_types') or 'none'} | "
              f"paused={x.get('paused')} | channel push failures={x.get('failed_portals') or 'none'}"
              + (f" | RESET {x.get('reset')}" if x.get("reset") else "")
              + (f" | note: {x.get('note')}" if x.get("note") else ""))
        for a in al[:5]:
            print("       alert:", _short(a))
    print(f"\nTotals: prices written {sum(int(x.get('writes') or 0) for x in docs)}, "
          f"corrections {sum(int(x.get('corrections') or 0) for x in docs)}, "
          f"runs with a stop {sum(1 for x in docs if x.get('stopped_room_types'))}, "
          f"runs with alerts {sum(1 for x in docs if x.get('alerts'))}, "
          f"paused runs {sum(1 for x in docs if x.get('paused'))}, "
          f"runs with channel push failures {sum(1 for x in docs if x.get('failed_portals'))}")


def recap_new_engine_prices(db):
    import io
    import contextlib
    import pricing_shadow as ps
    import pricing_recap as rc
    hdr("3. NEW ENGINE prices: right after the reset vs now")
    daily = {}
    for rt in rc.NEW_ENGINE_RTS:
        snap = db.collection("pricing_calm_daily").document(f"{RECAP_RESET_DAY}_{rt}").get()
        daily[rt] = (snap.to_dict() or {}).get("dates", {}) if snap.exists else {}
        print(f"  reset-day record {rt}: {len(daily[rt])} price entries")
    before = rc.after_reset_prices(daily)
    today = datetime.now(TBILISI).date()
    inv = ps.fetch_inventory(mh_cookie_header(), today, 200, room_types=list(rc.NEW_ENGINE_RTS))
    now = rc.now_prices(inv)
    print("'After the reset' is rebuilt from the engine's own day record (the last run of 9 Oct, stepped back if it "
          "moved the date), so it can include a few small raises made by later runs that evening.")
    for rt in rc.NEW_ENGINE_RTS:
        for cur in ("GEL", "USD"):
            rows = [r for r in rc.month_table(before, now) if r[0] == rt and r[1] == cur]
            print(f"\n--- {rt} | {rc.CUR_LABEL[cur]} ---")
            if not rows:
                print("   no dates in both snapshots")
                continue
            print(f"{'month':8} {'dates':>5} {'after reset':>12} {'now':>8} {'dates changed since':>20}")
            for _, _, m, n, b, a, ch in rows:
                print(f"{m:8} {n:>5} {b:>12.1f} {a:>8.1f} {ch:>20}")
    print("\n5 biggest moves since the reset (relative):")
    for pct_, rt, ds, cur, b, a in rc.biggest_moves(before, now, 5):
        print(f"   {rt} {ds} {rc.CUR_LABEL[cur]}: {b:g} -> {a:g} ({pct_:+.1f}%)")
    # Is any XCV date above its plain target again? Same calculation as the reset, dry (writes and saves nothing).
    import pricing_calm_live
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        res = pricing_calm_live.main(["--reset", "XCV_1,XCV_2", "--dry"])
    above = [d for d in res.get("decisions", []) if d["kind"] == "reset"]
    print(f"\nXCV dates (free, not today) priced ABOVE their plain target right now: {len(above)} price entries "
          f"on {len({(d['rt'], d['date']) for d in above})} dates")
    for d in sorted(above, key=lambda d: (d["current"] - d["proposed"]) / d["current"], reverse=True)[:10]:
        print(f"   {d['rt']} {d['date']} {rc.CUR_LABEL[d['currency']]}: now {d['current']:g}, target {d['proposed']:g}")
    print("Dry check sent to MiniHotel:", bool(res.get("sent")), "| run ok:", res.get("ok"),
          "| stopped:", res.get("stopped_room_types") or "none")


def recap_shadow(db):
    import pricing_recap as rc
    hdr("4. SHADOW TEST (six old rooms) since the reset")
    docs = [d.to_dict() or {} for d in db.collection("pricing_shadow_runs").where("ts", ">=", RECAP_FROM).stream()]
    docs.sort(key=lambda x: x.get("ts", ""))
    print(f"shadow runs: {len(docs)}")
    for x in docs:
        print(f"  {str(x.get('ts'))[:16].replace('T', ' ')} Tbilisi | ok={x.get('ok')} | lowering run={x.get('main_run')} | "
              f"virtual moves={x.get('moves')} | stopped={x.get('stopped_room_types') or 'none'} | alerts={len(x.get('alerts') or [])}")
        for a in (x.get("alerts") or [])[:3]:
            print("       alert:", _short(a))
    days = rc.run_days(docs)
    print("\nPer day (runs, lowering runs):", {d: v for d, v in days.items()})
    print("Days in the period with NO lowering run:", [d for d, v in days.items() if v[1] == 0] or "none",
          "(a day that is still running, or only has runs after the morning window, can show up here)")
    print(f"Runs with a stop: {sum(1 for x in docs if x.get('stopped_room_types'))}")
    print("\nDistance of the shadow price from the price now in MiniHotel (free dates with a price), latest record per room type:")
    latest = max([d for d in days] or [None]) if days else None
    for rt in ["ROOMS", "MAXELA", "BIG_APT", "FREEDOM", "ORBE_1", "ORBE_2"]:
        snap = db.collection("pricing_shadow_daily").document(f"{latest}_{rt}").get() if latest else None
        if not snap or not snap.exists:
            print(f"   {rt}: no record for {latest}")
            continue
        for cur, st in sorted(rc.shadow_distance((snap.to_dict() or {}).get("dates", {})).items()):
            print(f"   {rt:8} {cur}: {st['n']} dates, same {st['same']}, average gap {st['avg']:+.1f}%, "
                  f"average size of gap {st['avg_abs']:.1f}%, biggest gap {st['max_abs']:.1f}%")


def recap_current_engine(db):
    hdr("5. CURRENT ENGINE (six old rooms): pricing_log since the reset")
    start = datetime.strptime(RECAP_FROM, "%Y-%m-%dT%H:%M").replace(tzinfo=TBILISI)
    docs = list(db.collection("pricing_log").where("timestamp", ">=", start.astimezone(timezone.utc)).stream())
    runs = []
    for d in docs:
        x = d.to_dict() or {}
        t = to_tbilisi(x.get("timestamp"))
        if t:
            runs.append((t, x))
    runs.sort(key=lambda r: r[0])
    print(f"runs: {len(runs)}")
    by_day = defaultdict(list)
    for t, x in runs:
        by_day[t.date().isoformat()].append((t, x))
    for day in sorted(by_day):
        lst = by_day[day]
        print(f"\n{day}: {len(lst)} runs, {sum(int(x.get('changes_count') or 0) for _, x in lst)} price changes, "
              f"{sum(1 for _, x in lst if x.get('error'))} with errors")
        for t, x in lst:
            print(f"   {t.strftime('%H:%M')} trigger={x.get('trigger')} dry={x.get('dry_run')} paused={x.get('paused', False)} "
                  f"changes={x.get('changes_count')}" + (f"  ERROR: {_short(x['error'], 90)}" if x.get("error") else ""))


def check_recap():
    hdr(f"RECAP since the XCV reset ({RECAP_FROM} Tbilisi). Read only: no prices and no settings are changed.")
    db = init_firestore()
    for name, fn in [("1", recap_reservations), ("2", recap_new_engine_runs), ("3", recap_new_engine_prices),
                     ("4", recap_shadow), ("5", recap_current_engine)]:
        try:
            fn(db)
        except Exception as e:  # one failed section must not hide the rest
            print(f"\n[section {name} FAILED] {type(e).__name__}: {str(e)[:300]}")
    print(f"\nAttempted non-GET requests to MiniHotel (blocked by the check's guard): {len(BLOCKED)}")
    if BLOCKED:
        sys.exit(1)


# ---------------------------------------------------------------------------
# --check fsrules: live Firestore security rules (read only; nothing is deployed or written)
# ---------------------------------------------------------------------------

FS_PROBES = [  # (label, document path, method)
    ("read hk_pins", "hk_pins/probe", "get"),
    ("list hk_pins", "hk_pins/probe", "list"),
    ("write pricing_config/rules", "pricing_config/rules", "update"),
    ("write pricing_config/control", "pricing_config/control", "update"),
    ("write pricing_config/engine_v2", "pricing_config/engine_v2", "update"),
    ("create pricing_proposals", "pricing_proposals/probe", "create"),
    ("update pricing_proposals", "pricing_proposals/probe", "update"),
    ("read pricing_config/rules", "pricing_config/rules", "get"),
]


def check_fsrules():
    hdr("FIRESTORE SECURITY RULES (read only: nothing is deployed, written or changed)")
    import google.auth.transport.requests as gtr
    from google.oauth2 import service_account
    info = json.loads(base64.b64decode(os.environ["FIREBASE_SERVICE_ACCOUNT"]).decode())
    project = info["project_id"]
    print("project:", project)
    # 1. real requests from outside, no login. Field mask hides every field, so no data is returned.
    base = f"https://firestore.googleapis.com/v1/projects/{project}/databases/(default)/documents"
    for coll in ("hk_pins", "pricing_config", "pricing_proposals"):
        r = requests.get(f"{base}/{coll}", params={"pageSize": 1, "mask.fieldPaths": "_none_"}, timeout=30)
        print(f"  not logged in, list {coll}: HTTP {r.status_code}"
              + (f" (documents returned: {len(r.json().get('documents', []))})" if r.status_code == 200 else ""))
    # 2. the live ruleset
    creds = service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/cloud-platform"])
    creds.refresh(gtr.Request())
    h = {"Authorization": f"Bearer {creds.token}"}
    api = "https://firebaserules.googleapis.com/v1"
    rel = requests.get(f"{api}/projects/{project}/releases/cloud.firestore", headers=h, timeout=30)
    print("release:", rel.status_code)
    if rel.status_code != 200:
        print("  cannot read the live ruleset with this service account:", rel.text[:300])
        return
    rj = rel.json()
    print("  ruleset:", rj.get("rulesetName", "").split("/")[-1], "| updated:", rj.get("updateTime"))
    rs = requests.get(f"{api}/{rj['rulesetName']}", headers=h, timeout=30).json()
    files = (rs.get("source") or {}).get("files") or []
    print("\nRules (match and allow lines only, comments dropped):")
    for f in files:
        for line in f.get("content", "").splitlines():
            t = line.split("//")[0].rstrip()
            if re.search(r"\bmatch\b|\ballow\b|function|request\.auth|isAdmin|isSignedIn", t):
                print("   ", t.strip())
    # 2b. Cloud Storage (guest passport scans live here)
    print("\nCLOUD STORAGE")
    for bucket in (f"{project}.firebasestorage.app", f"{project}.appspot.com"):
        r = requests.get(f"https://firebasestorage.googleapis.com/v0/b/{bucket}/o",
                         params={"maxResults": 5, "delimiter": "/"}, timeout=30)
        line = f"  not logged in, list bucket {bucket}: HTTP {r.status_code}"
        if r.status_code == 200:
            j = r.json()
            line += f" | objects at top level: {len(j.get('items', []))} | folders: {[x for x in j.get('prefixes', [])][:12]}"
        print(line)
    bucket = f"{project}.firebasestorage.app"
    for prefix in ("passport_uploads/", "hk_damage/", "hk_ready/"):
        r = requests.get(f"https://firebasestorage.googleapis.com/v0/b/{bucket}/o",
                         params={"prefix": prefix, "maxResults": 1}, timeout=30)
        print(f"  not logged in, list folder {prefix}: HTTP {r.status_code}"
              + (f" (objects returned: {len(r.json().get('items', []))})" if r.status_code == 200 else ""))
    rl = requests.get(f"{api}/projects/{project}/releases", headers=h, params={"pageSize": 100}, timeout=30)
    names = [x for x in rl.json().get("releases", []) if "storage" in x.get("name", "")] if rl.status_code == 200 else []
    print("  storage rule releases:", [x["name"].split("releases/")[-1] for x in names] or f"none found (HTTP {rl.status_code})")
    for x in names:
        rs2 = requests.get(f"{api}/{x['rulesetName']}", headers=h, timeout=30).json()
        print("  ruleset updated:", x.get("updateTime"))
        for f in (rs2.get("source") or {}).get("files", []):
            for line in f.get("content", "").splitlines():
                t = line.split("//")[0].rstrip()
                if re.search(r"\bmatch\b|\ballow\b|request\.auth|function|size|contentType", t):
                    print("     ", t.strip())
    # 3. simulations against the live rules (the Rules API runs them on its side; no document is touched)
    users = {"not logged in": None,
             "anonymous sign-in": {"uid": "probe-anon", "token": {"firebase": {"sign_in_provider": "anonymous"}}},
             "email user (not admin)": {"uid": "probe-user", "token": {"email": "someone@example.com", "email_verified": True,
                                                                       "firebase": {"sign_in_provider": "password"}}}}
    print("\nSimulated requests against the live rules (ALLOW means the request would be accepted):")
    for who, auth in users.items():
        cases = []
        for label, path, method in FS_PROBES:
            req = {"path": f"/databases/(default)/documents/{path}", "method": method,
                   "resource": {"data": {"x": 1}}}
            if auth is not None:
                req["auth"] = auth
            cases.append({"expectation": "ALLOW", "request": req, "resource": {"data": {"x": 1}}})
        body = {"source": {"files": files}, "testSuite": {"testCases": cases}}
        tr = requests.post(f"{api}/projects/{project}:test", headers=h, json=body, timeout=60)
        if tr.status_code != 200:
            print(f"  {who}: simulation failed HTTP {tr.status_code} {tr.text[:200]}")
            continue
        results = tr.json().get("testResults", [])
        print(f"  {who}:")
        for (label, _, _), res in zip(FS_PROBES, results):
            print(f"     {label:34} {'ALLOW' if res.get('state') == 'SUCCESS' else 'DENY '}"
                  + (f"  ({res['errorPosition']})" if res.get("state") != "SUCCESS" and False else ""))


# ---------------------------------------------------------------------------
# --check infra: deployed functions, secrets (names only), Realtime Database exposure, old-style guest ids
# ---------------------------------------------------------------------------

def check_infra():
    hdr("INFRASTRUCTURE (read only: names and counts, no values)")
    import google.auth.transport.requests as gtr
    from google.oauth2 import service_account
    info = json.loads(base64.b64decode(os.environ["FIREBASE_SERVICE_ACCOUNT"]).decode())
    project = info["project_id"]
    creds = service_account.Credentials.from_service_account_info(info, scopes=["https://www.googleapis.com/auth/cloud-platform"])
    creds.refresh(gtr.Request())
    h = {"Authorization": f"Bearer {creds.token}"}

    r = requests.get(f"https://cloudfunctions.googleapis.com/v2/projects/{project}/locations/-/functions", headers=h, params={"pageSize": 200}, timeout=30)
    print("\nCloud Functions: HTTP", r.status_code)
    if r.status_code == 200:
        for f in sorted(r.json().get("functions", []), key=lambda x: x.get("name", "")):
            name = f["name"].split("/")
            sec = [x.get("secret") for x in (f.get("serviceConfig", {}).get("secretEnvironmentVariables") or [])]
            print(f"   {name[3]:14} {name[5]:34} state={f.get('state')} runtime={f.get('buildConfig', {}).get('runtime')} secrets={sec or '-'}")
    else:
        print("   cannot list functions with this service account:", r.text[:200])

    r = requests.get(f"https://secretmanager.googleapis.com/v1/projects/{project}/secrets", headers=h, timeout=30)
    print("\nSecret Manager: HTTP", r.status_code)
    if r.status_code == 200:
        print("   secret names:", sorted(x["name"].split("/")[-1] for x in r.json().get("secrets", [])) or "none")
    else:
        print("   cannot list secrets with this service account:", r.text[:160])

    rt = "https://sleepy-5c962-default-rtdb.europe-west1.firebasedatabase.app"
    for path in ("/elevator_code.json", "/.json?shallow=true"):
        r = requests.get(rt + path, timeout=30)
        extra = ""
        if r.status_code == 200:
            j = r.json()
            extra = f" | top-level keys: {len(j)}" if isinstance(j, dict) and path.startswith("/.json") else (" | has data" if j else " | empty")
        print(f"\nRealtime Database, not logged in, GET {path.split('?')[0]}: HTTP {r.status_code}{extra}")

    db = init_firestore()
    today = datetime.now(TBILISI).date().isoformat()
    n_all = n_old = 0
    for d in db.collection("checkin_guests").where("arrivalDate", ">=", today).select(["arrivalDate"]).stream():
        n_all += 1
        gid = d.id
        if not (re.fullmatch(r"[a-f0-9]{32}", gid, re.I) or (gid.startswith("g") and len(gid) > 8)):
            n_old += 1
    print(f"\nGuest records with arrival today or later: {n_all}; with an old-style id (not a random token): {n_old}")


# ---------------------------------------------------------------------------
# --check overrides: shape of pricing_config/rules.dateOverrides (read only)
# ---------------------------------------------------------------------------

def check_overrides():
    hdr("RULES SHAPE: pricing_config/rules")
    db = init_firestore()
    d = db.collection("pricing_config").document("rules").get().to_dict() or {}
    for k, v in d.items():
        print(f"  {k}: {type(v).__name__}" + (f" (len {len(v)})" if hasattr(v, "__len__") else ""))
    ov = d.get("dateOverrides")
    print("\ndateOverrides type:", type(ov).__name__)
    print("dateOverrides value:", json.dumps(ov, default=str)[:1500])
    ms = d.get("monthSeasons")
    print("monthSeasons value:", json.dumps(ms, default=str)[:500])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", default="step1")
    args = ap.parse_args()
    if args.check == "dryrun":
        check_dryrun()
        return
    if args.check == "shadow":
        check_shadow()
        return
    if args.check == "live":
        check_live()
        return
    if args.check == "infra":
        check_infra()
        return
    if args.check == "fsrules":
        check_fsrules()
        return
    if args.check == "recap":
        check_recap()
        return
    if args.check == "xcvscan":
        check_xcvscan()
        return
    if args.check == "moveold":
        check_moveold()
        return
    if args.check == "overrides":
        check_overrides()
        return
    if args.check == "secrets":
        check_secrets()
        return
    if args.check == "metatoken":
        check_meta_token()
        return
    if args.check == "urgent_events":
        check_urgent_events()
        return
    if args.check == "serpapi":
        check_serpapi()
        return
    if args.check == "serpapi_probe":
        check_serpapi_probe()
        return
    if args.check == "eventscan":
        check_eventscan()
        return
    if args.check == "urgenttonight":
        check_urgenttonight()
        return
    if args.check == "urgentdry":
        check_urgentdry()
        return
    if args.check == "watchdog":
        # re-read today's saved run and prices and refresh pricing_watchdog/latest (never sends a WhatsApp)
        import price_watchdog
        price_watchdog.main(["--no-send"])
        return
    if args.check in ("pause", "resume"):
        # the same switch the pricing page uses: pricing_config/control.paused
        db = init_firestore()
        db.collection("pricing_config").document("control").set({"paused": args.check == "pause", "updatedAt": datetime.now(timezone.utc)}, merge=True)
        print(f"pricing_config/control.paused = {args.check == 'pause'}")
        return
    if args.check in ("movedsettings", "movedsettings_apply"):
        # one-off for the go-live of the six rooms: the same script as the "Moved rooms settings" workflow
        import moved_rooms_settings
        moved_rooms_settings.main(["--apply"] if args.check.endswith("_apply") else [])
        return
    if args.check != "step1":
        raise SystemExit(f"unknown check: {args.check}")

    print(f"pricing_check step1 at {datetime.now(TBILISI).isoformat(timespec='minutes')} (Tbilisi)")
    db = init_firestore()
    for name, fn in [
        ("A", lambda: check_rules(db)),
        ("B", lambda: check_changes(db)),
        ("C", lambda: check_log(db)),
        ("D", lambda: check_reservations(db)),
        ("E", check_screen_a),
        ("F", check_res_api),
    ]:
        try:
            fn()
        except Exception as e:  # keep going; one failed section must not hide the rest
            print(f"\n[section {name} FAILED] {type(e).__name__}: {str(e)[:200]}")


if __name__ == "__main__":
    main()
