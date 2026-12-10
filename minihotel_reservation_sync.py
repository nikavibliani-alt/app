#!/usr/bin/env python3
"""
minihotel_reservation_sync.py

Syncs reservations from MiniHotel Calendar API directly to Firestore.
Replaces the email parsing + XLSX scraping pipeline.

Runs via GitHub Actions workflow `minihotel_reservation_sync.yml`.
Production trigger: cron-job.org → workflow_dispatch (~every 10 min). See docs/OPERATIONS.md.
Requires: FIREBASE_SERVICE_ACCOUNT, MINIHOTEL_USER, MINIHOTEL_PASS, MINIHOTEL_HOTEL secrets.
"""

import os, sys, json, base64, datetime, time, re
import requests
from bs4 import BeautifulSoup
import firebase_admin
from firebase_admin import credentials, firestore

# ── Config ──
HOTEL_CODE = os.environ.get('MINIHOTEL_HOTEL', '')
USERNAME = os.environ.get('MINIHOTEL_USER', '')
PASSWORD = os.environ.get('MINIHOTEL_PASS', '')

# ── Room name mapping: MiniHotel → Firestore ──
ROOM_MAP = {
    '0-1': '0-1', '0-2': '0-2', '0-3': '0-3', '0-4': '0-4', '0-5': '0-5',
    'M-6-1': '6-1', 'M-6-2': '6-2', 'M-6-3': '6-3', 'M-6-4': '6-4',
    'M-7-1': '7-1', 'M-7-2': '7-2', 'M-7-4': '7-4',
    'T-1': 'tab-1', 'T-2': 'tab-2', 'T-3': 'tab-3',
    'Midamo 1': 'orb-1', 'Midamo 2': 'orb-2', 'Midamo 3': 'orb-3',
    'VGL_ST1': 'vgl-st1', 'VGL_ST2': 'vgl-st2',
    'VGL_AP3': 'vgl-ap3', 'VGL_AP4': 'vgl-ap4',
}

SKIP_ROOMS = set()  # No rooms skipped — VGL now synced
VALID_STATUSES = {'OK', 'OK2', 'CL', 'WL'}

# Room code (post-ROOM_MAP) → pricing property type
ROOM_TO_PROPERTY = {}
for _i in range(1, 6):
    ROOM_TO_PROPERTY[f"0-{_i}"] = "ROOMS"
for _i in range(1, 5):
    ROOM_TO_PROPERTY[f"6-{_i}"] = "MAXELA"
ROOM_TO_PROPERTY["6-3"] = "BIG_APT"
for _i in [1, 2, 3]:
    ROOM_TO_PROPERTY[f"tab-{_i}"] = "FREEDOM"
ROOM_TO_PROPERTY["orb-1"] = "ORBE_1"
ROOM_TO_PROPERTY["orb-2"] = "ORBE_1"
ROOM_TO_PROPERTY["orb-3"] = "ORBE_2"
for _i in [1, 2, 4]:
    ROOM_TO_PROPERTY[f"7-{_i}"] = "MAXELA"
# The pricing engine's room types (the same names the new engine uses): VGL studios and apartments, XCV 1 and 2.
for _code, _ptype in [
    ('vgl-st1', 'VGL_ST'), ('vgl-st2', 'VGL_ST'), ('vgl-ap3', 'VGL_AP'), ('vgl-ap4', 'VGL_AP'),
    ('xcv-1', 'XCV_1'), ('xcv-2', 'XCV_2'),
]:
    ROOM_TO_PROPERTY[_code] = _ptype


def parse_date(d):
    """Convert MiniHotel YYYYMMDD → YYYY-MM-DD"""
    if not d or len(d) != 8:
        return None
    return f"{d[:4]}-{d[4:6]}-{d[6:]}"


def init_firestore():
    sa_base64 = os.environ.get('FIREBASE_SERVICE_ACCOUNT')
    if not sa_base64:
        print("ERROR: FIREBASE_SERVICE_ACCOUNT not set")
        sys.exit(1)
    sa_json = json.loads(base64.b64decode(sa_base64))
    cred = credentials.Certificate(sa_json)
    firebase_admin.initialize_app(cred)
    return firestore.client()


def login_minihotel():
    """Log into MiniHotel using requests session."""
    if not USERNAME or not PASSWORD:
        print("ERROR: MINIHOTEL_USER or MINIHOTEL_PASS not set")
        sys.exit(1)

    print("Logging into MiniHotel...")
    session = requests.Session()
    session.headers.update({
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                      "AppleWebKit/537.36 (KHTML, like Gecko) "
                      "Chrome/124.0 Safari/537.36",
    })

    # Step 1: GET login page to scrape ASP.NET hidden fields
    r = session.get('https://login.minihotel.cloud/login.aspx', timeout=30)
    print(f"[AUTH] GET login page: {r.status_code}")
    soup = BeautifulSoup(r.text, 'html.parser')

    def _field(field_id):
        tag = soup.find('input', {'id': field_id})
        val = tag['value'] if tag else ''
        if not val:
            print(f"[AUTH] WARNING: could not extract {field_id} from login page")
        return val

    viewstate       = _field('__VIEWSTATE')
    viewstate_gen   = _field('__VIEWSTATEGENERATOR')
    event_validation = _field('__EVENTVALIDATION')

    if not viewstate:
        raise RuntimeError("Could not extract __VIEWSTATE — MiniHotel login page structure may have changed")

    # Step 2: POST credentials (LoginButton as a submit field, not __EVENTTARGET)
    payload = {
        'LoginButton':          'Login',
        '__EVENTARGUMENT':      '',
        '__VIEWSTATE':          viewstate,
        '__VIEWSTATEGENERATOR': viewstate_gen,
        '__EVENTVALIDATION':    event_validation,
        'txt_hotel_code':       HOTEL_CODE,
        'txt_username':         USERNAME,
        'txt_password':         PASSWORD,
        'hdd_language':         'en',
        'txt_agent_username':   '',
        'txt_agent_password':   '',
    }

    resp = session.post(
        'https://login.minihotel.cloud/login.aspx',
        data=payload,
        allow_redirects=True,
        timeout=30,
    )
    print(f"[AUTH] POST login: status={resp.status_code} final_url={resp.url}")

    # Only the number of cookies is printed: their values are a live login and this log is public.
    print(f"[AUTH] Cookies received: {len(list(session.cookies))}")

    # Verify we landed on the dashboard
    if 'login' in resp.url.lower() or 'dashboard' not in resp.url.lower():
        print(f"[AUTH] Login FAILED — still on {resp.url}")
        # (the page is not printed: these logs are public)
        raise RuntimeError(f"MiniHotel login failed — ended up at {resp.url}. Check credentials.")

    if 'ASP.NET_SessionId' not in {c.name for c in session.cookies}:
        print(f"[AUTH] WARNING: no ASP.NET_SessionId in cookies after login")

    print(f"[AUTH] Login succeeded — session established")
    return session


def fetch_reservations(session, from_date, to_date):
    """Call the MiniHotel Reservations API."""
    from_iso = f"{from_date}T20:00:00.000Z"
    to_iso = f"{to_date}T20:00:00.000Z"

    url = (
        f"https://emea5.hotelpms.cloud/api/Reservations"
        f"?FromDate={from_iso}&ToDate={to_iso}"
    )
    print(f"Fetching reservations: {from_date} → {to_date}")

    req_headers = {'Accept': 'application/json', 'Content-Type': 'application/json'}
    print(f"[API] Request URL: {url}")
    print(f"[API] Request headers: {req_headers}")
    print(f"[API] Cookies being sent: {len(list(session.cookies))} (values are never printed)")

    r = session.get(url, headers=req_headers)

    if r.status_code != 200:
        print(f"ERROR: API returned {r.status_code}")
        print(f"({len(r.text)} bytes of reply, not printed: these logs are public)")
        sys.exit(1)

    data = r.json()
    reservations = data.get('reservations', [])
    rooms = data.get('rooms', [])
    print(f"Got {len(reservations)} reservations, {len(rooms)} rooms")
    return reservations


def build_room_map(db):
    """Merge hardcoded ROOM_MAP with admin checkin_rooms minihotelNames."""
    merged = dict(ROOM_MAP)
    try:
        for snap in db.collection('checkin_rooms').stream():
            data = snap.to_dict() or {}
            room_code = snap.id
            names = data.get('minihotelNames') or []
            if isinstance(names, str):
                names = [n.strip() for n in names.split(',') if n.strip()]
            for name in names:
                if name:
                    merged[name] = room_code
        print(f'Room map: {len(merged)} entries ({len(merged) - len(ROOM_MAP)} from checkin_rooms)')
    except Exception as e:
        print(f'WARN: checkin_rooms map load failed, using defaults: {e}')
    return merged


def transform_reservation(r):
    """Transform a MiniHotel reservation to Firestore format."""
    room_mh = r.get('roomNumber', '')
    room_code = ROOM_MAP.get(room_mh)
    if not room_code:
        return None

    checkin = parse_date(r.get('checkIn'))
    checkout = parse_date(r.get('checkOut'))
    if not checkin or not checkout:
        return None

    first = (r.get('firstName') or '').strip()
    last = (r.get('lastName') or '').strip()
    guest = f"{first} {last}".strip()

    try:
        ci = datetime.datetime.strptime(checkin, '%Y-%m-%d')
        co = datetime.datetime.strptime(checkout, '%Y-%m-%d')
        nights = (co - ci).days
    except:
        nights = 0

    return {
        'reservationNumber': r.get('reservationNumber', ''),
        'firstName': first,
        'lastName': last,
        'guest': guest,
        'roomCode': room_code,
        'allRooms': room_code,
        'checkin': checkin,
        'checkout': checkout,
        'nights': nights,
        'source': (r.get('source') or '').lower(),
        'status': r.get('status', ''),
        'statusDescription': r.get('statusDescription', ''),
        'total': f"{r.get('balance', {}).get('currency', 'USD')} {r.get('balance', {}).get('debit', 0):.2f}",
        'currency': r.get('balance', {}).get('currency', 'USD'),
        'debit': r.get('balance', {}).get('debit', 0),
        'credit': r.get('balance', {}).get('credit', 0),
        'board': r.get('board', ''),
        'creationDate': parse_date(r.get('creationDate')),
        'minihotelRoom': room_mh,
        'syncSource': 'minihotel_api',
        'syncedAt': firestore.SERVER_TIMESTAMP,
    }


def dates_overlap(a_in, a_out, b_in, b_out):
    """True when two stay ranges overlap (exclusive checkout)."""
    if not all([a_in, a_out, b_in, b_out]):
        return False
    return a_in < b_out and b_in < a_out


def live_room_for_doc(doc_id, res_num, live_entries):
    """Map a Firestore doc id to MiniHotel's current room for that booking."""
    if not live_entries:
        return None
    if doc_id == res_num:
        rooms = {e['roomCode'] for e in live_entries.values() if e.get('roomCode')}
        return next(iter(rooms)) if len(rooms) == 1 else None
    if doc_id.startswith(res_num + '_'):
        suffix = doc_id[len(res_num) + 1:]
        if suffix in live_entries:
            return live_entries[suffix].get('roomCode')
        for key, entry in live_entries.items():
            if entry.get('roomCode') == suffix:
                return suffix
    return None


def build_live_room_index(api_reservations):
    """reservationNumber -> {memberId|roomCode -> {roomCode, checkin, checkout}}"""
    res_num_counts = {}
    for r in api_reservations:
        if r.get('status', '') not in VALID_STATUSES:
            continue
        if r.get('roomNumber', '') not in ROOM_MAP:
            continue
        rn = str(r.get('reservationNumber', '') or '').strip()
        if rn:
            res_num_counts[rn] = res_num_counts.get(rn, 0) + 1

    index = {}
    for r in api_reservations:
        if r.get('status', '') not in VALID_STATUSES:
            continue
        room_code = ROOM_MAP.get(r.get('roomNumber', ''))
        if not room_code:
            continue
        rn = str(r.get('reservationNumber', '') or '').strip()
        if not rn:
            continue
        member_id = r.get('memberId', '')
        is_multi = res_num_counts.get(rn, 1) > 1
        if member_id:
            key = member_id
        elif is_multi:
            key = room_code
        else:
            key = rn
        index.setdefault(rn, {})[key] = {
            'roomCode': room_code,
            'checkin': parse_date(r.get('checkIn')),
            'checkout': parse_date(r.get('checkOut')),
        }
    return index


def auto_release_conflicting_manualroom(db, api_reservations, from_date, to_date):
    """Clear stale manualRoom pins that have drifted from MiniHotel's live room.

    When an admin move (manualRoom:true) left a guest pinned to a room that MiniHotel
    has since changed, the frozen room can be wrong in two ways:

    1. Visible double-booking — the frozen room now overlaps another live guest,
       e.g. Ilia pinned to 0-3 while MiniHotel shows 0-2 and Emiliya is actually in 0-3.
    2. Silent drift — no one else is fighting over the frozen room (so nothing looks
       broken in the UI), but the guest is quietly shown in the wrong room and the
       MiniHotel room they actually belong in sits correctly free. e.g. Nina pinned to
       0-2 while MiniHotel shows 0-1 and nobody else needs 0-1 for her dates.

    Auto-release covers both: release whenever the frozen pin disagrees with MiniHotel
    AND applying the live room would not displace anyone (target room free for those
    dates). If the target room is occupied by someone else, we leave the pin in place —
    that's a case a human should look at (could be an intentional admin move MiniHotel
    hasn't caught up with yet), and it keeps surfacing via the MANUALROOM DRIFT log.
    """
    coll = db.collection('reservations')
    live_index = build_live_room_index(api_reservations)

    snap = coll \
        .where('checkout', '>=', from_date) \
        .where('checkout', '<=', to_date) \
        .get()

    active_stays = []
    for doc in snap:
        data = doc.to_dict() or {}
        if (data.get('status') or '').upper() == 'CANCELLED':
            continue
        room = data.get('roomCode') or data.get('room')
        ci = data.get('checkin')
        co = data.get('checkout')
        if not room or not ci or not co:
            continue
        active_stays.append({
            'id': doc.id,
            'resNum': str(data.get('reservationNumber') or '').strip(),
            'guest': data.get('guest') or '',
            'room': room,
            'checkin': ci,
            'checkout': co,
            'manualRoom': bool(data.get('manualRoom')),
        })

    releases = []
    for stay in active_stays:
        if not stay['manualRoom']:
            continue
        rn = stay['resNum']
        if not rn:
            continue
        live_room = live_room_for_doc(stay['id'], rn, live_index.get(rn, {}))
        frozen = stay['room']
        if not live_room or live_room == frozen:
            continue

        frozen_room_overlap = False
        target_room_occupied = False
        for other in active_stays:
            if other['id'] == stay['id']:
                continue
            overlaps_dates = dates_overlap(stay['checkin'], stay['checkout'],
                                            other['checkin'], other['checkout'])
            if not overlaps_dates:
                continue
            if other['room'] == frozen:
                frozen_room_overlap = True
            if other['room'] == live_room:
                target_room_occupied = True

        if frozen_room_overlap:
            releases.append((stay['id'], rn, live_room, frozen, stay['guest'], 'overlap'))
        elif not target_room_occupied:
            releases.append((stay['id'], rn, live_room, frozen, stay['guest'], 'silent_drift'))
        # else: frozen room is quiet but target room is occupied by someone else —
        # leave the pin; a human should look at this one (see MANUALROOM DRIFT log).

    if not releases:
        return 0

    batch = db.batch()
    for doc_id, _rn, live_room, _frozen, guest, reason in releases:
        ref = coll.document(doc_id)
        batch.update(ref, {
            'roomCode': live_room,
            'allRooms': live_room,
            'manualRoom': False,
            'syncedAt': firestore.SERVER_TIMESTAMP,
        })
        print(f"  Auto-released manualRoom ({reason}): {doc_id} → {live_room}")
    batch.commit()

    for doc_id, rn, live_room, _frozen, _guest, _reason in releases:
        propagate_room_change(db, doc_id, rn, live_room)

    print(f"Auto-released {len(releases)} conflicting manualRoom override(s)")
    return len(releases)


def propagate_room_change(db, reservation_doc_id, reservation_number, new_room):
    """Propagate a roomCode correction into checkin_guests.aptId.

    Queries checkin_guests where matchedReservationId matches either the doc ID
    or the raw reservationNumber, then updates aptId on any stale docs found.
    """
    cg = db.collection('checkin_guests')
    updated = 0
    seen = set()
    search_ids = list(dict.fromkeys(i for i in [reservation_doc_id, reservation_number] if i))
    for sid in search_ids:
        for snap in cg.where('matchedReservationId', '==', sid).get():
            if snap.id in seen:
                continue
            seen.add(snap.id)
            d = snap.to_dict()
            old_apt = d.get('aptId', '')
            if old_apt != new_room:
                snap.reference.update({'aptId': new_room})
                print(f"  [propagate] check-in record moved: '{old_apt}' → '{new_room}'")
                updated += 1
    return updated


def sync_to_firestore(db, reservations):
    """Write/update reservations in Firestore using reservationNumber as doc ID."""
    coll = db.collection('reservations')
    batch = db.batch()
    count = 0
    skipped = 0
    pending_propagations = []

    # Detect which reservation numbers appear more than once with different valid rooms
    res_num_counts = {}
    for r in reservations:
        if r.get('roomNumber', '') in SKIP_ROOMS:
            continue
        if r.get('status', '') not in VALID_STATUSES:
            continue
        if r.get('roomNumber', '') not in ROOM_MAP:
            continue
        rn = r.get('reservationNumber', '')
        if rn:
            res_num_counts[rn] = res_num_counts.get(rn, 0) + 1

    for r in reservations:
        if r.get('roomNumber', '') in SKIP_ROOMS:
            skipped += 1
            continue

        if r.get('status', '') not in VALID_STATUSES:
            skipped += 1
            continue

        doc = transform_reservation(r)
        if not doc:
            skipped += 1
            continue

        res_num = doc['reservationNumber']
        member_id = r.get('memberId', '')
        is_multi_room = res_num_counts.get(res_num, 1) > 1

        if member_id:
            doc_id = f"{res_num}_{member_id}"
        elif is_multi_room:
            doc_id = f"{res_num}_{doc['roomCode']}"
        else:
            doc_id = res_num

        ref = coll.document(doc_id)
        existing = ref.get()
        payload = dict(doc)
        live_room_code = payload.get('roomCode')
        if live_room_code:
            payload['minihotelLiveRoom'] = live_room_code
        if existing.exists:
            _ed = existing.to_dict()
            if not _ed.get('manualRoom'):
                _old = _ed.get('roomCode', '')
                _new = payload.get('roomCode', '')
                if _old and _new and _old != _new:
                    pending_propagations.append((doc_id, res_num, _new))
        if existing.exists and existing.to_dict().get('manualRoom'):
            existing_data = existing.to_dict()
            frozen_room = existing_data.get('roomCode')
            live_room = payload.get('roomCode')
            if frozen_room and live_room and frozen_room != live_room:
                # manualRoom permanently blocks roomCode updates from here on — that's
                # intentional for one-off overrides, but if MiniHotel's live room has since
                # diverged from the frozen value, this doc will silently show the WRONG room
                # forever unless a human notices. Surface it loudly every run instead of
                # letting it drift unseen.
                print(f"  ⚠️  MANUALROOM DRIFT: {doc_id} is frozen at "
                      f"roomCode='{frozen_room}' but MiniHotel now shows '{live_room}'. "
                      f"If this is stale, clear manualRoom or update roomCode by hand.")
            # Keep minihotelRoom updating so admin can see live PMS room vs pinned roomCode.
            payload.pop('roomCode', None)
            payload.pop('allRooms', None)
        batch.set(ref, payload, merge=True)
        count += 1

        if is_multi_room:
            print(f"  Multi-room: {doc_id} → {doc.get('roomCode')}")

        if count % 450 == 0:
            batch.commit()
            batch = db.batch()
            print(f"  Committed {count} docs...")

    if count % 450 != 0:
        batch.commit()

    for _did, _rn, _room in pending_propagations:
        propagate_room_change(db, _did, _rn, _room)

    print(f"Synced {count} reservations, skipped {skipped}")
    return count


# Real cancellations arrive a few at a time. A short or damaged answer from MiniHotel (an outage, a restored backup)
# must never empty the calendar: when this many bookings vanish at once, none of them is cancelled.
MASS_CANCEL_MIN = 8
MASS_CANCEL_SHARE = 0.15
BLOCKED_CANCELLATIONS = 0   # how many were held back; main() then ends in failure so that it is noticed


def mass_cancellation(docs, active_res_nums, today_iso):
    """How many stored bookings would be cancelled, when that is too many to believe; otherwise 0."""
    live, missing = set(), set()
    for d in docs:
        rn = str(d.get('reservationNumber') or '').strip()
        if not rn or d.get('status') == 'CANCELLED' or str(d.get('checkout') or '') < today_iso:
            continue
        live.add(rn)
        if rn not in active_res_nums:
            missing.add(rn)
    return len(missing) if len(missing) > max(MASS_CANCEL_MIN, int(len(live) * MASS_CANCEL_SHARE)) else 0


def detect_cancellations(db, api_reservations, from_date, to_date):
    """Mark Firestore reservations as cancelled if they're not in the API response.
    Also deletes stale room-move orphan docs and old non-API docs with no API match.

    Returns list of {checkin, property_type} for newly cancelled near-term reservations
    (checkin within 14 days) so the caller can trigger urgent repricing.
    """
    coll = db.collection('reservations')

    # Build lookup sets from the API response
    active_res_nums = set()     # all reservation numbers — no room/status filtering
    active_room_pairs = set()   # "{rn}_{roomCode}" for known-room entries
    active_checkin_keys = set() # "{roomCode}_{checkin}" for old-doc cleanup (unchanged)
    rooms_by_rn = {}            # rn -> set of currently-valid room codes (for plain-doc self-heal)
    room_code_values = set(ROOM_MAP.values())

    for r in api_reservations:
        rn = str(r.get('reservationNumber', '') or '').strip()
        if rn:
            active_res_nums.add(rn)
        # BUG FIX: only count a room as "active" for this reservation if the row's
        # status is actually valid. Previously this had no status filter, so a
        # superseded/historical row MiniHotel still echoes back for a reservation
        # that had a room change (e.g. a stale line for the OLD room) kept counting
        # as "active" forever — which masked the fact that the OLD room assignment
        # was stale, so the orphan-cleanup below never removed it and the wrong
        # room kept showing to guests indefinitely.
        if r.get('status', '') not in VALID_STATUSES:
            continue
        room_code = ROOM_MAP.get(r.get('roomNumber', ''))
        checkin = parse_date(r.get('checkIn'))
        if room_code and rn:
            active_room_pairs.add(f"{rn}_{room_code}")
            rooms_by_rn.setdefault(rn, set()).add(room_code)
        if room_code and checkin:
            active_checkin_keys.add(f"{room_code}_{checkin}")

    # ── Cancellation + stale room-move cleanup ────────────────────────────────
    snap = coll \
        .where('checkout', '>=', from_date) \
        .where('checkout', '<=', to_date) \
        .where('syncSource', '==', 'minihotel_api') \
        .get()

    batch = db.batch()
    op_count = 0
    cancelled = 0
    stale_deleted = 0
    near_term_cancellations = []  # {checkin, property_type} for urgent reprice trigger
    self_heal_propagations = []

    today = datetime.datetime.utcnow().date()
    cutoff_14d = (today + datetime.timedelta(days=14)).strftime('%Y-%m-%d')

    global BLOCKED_CANCELLATIONS
    held = 0 if os.environ.get('ALLOW_MASS_CANCEL') == '1' else mass_cancellation(
        [d.to_dict() for d in snap], active_res_nums, today.isoformat())
    if held:
        BLOCKED_CANCELLATIONS = held
        print(f"::warning::{held} bookings are missing from MiniHotel's answer at once: none were cancelled. "
              "Check MiniHotel; if they really are cancelled, the sync needs one run with ALLOW_MASS_CANCEL=1 set.")

    for doc in snap:
        data = doc.to_dict()
        rn = str(data.get('reservationNumber') or '').strip()

        if not rn:
            continue  # can't key without a reservation number — skip safely

        if rn not in active_res_nums:
            # A stay that is already over is never "cancelled" for dropping out of the answer: MiniHotel stops returning a stay
            # on the day its check-out reaches the start of our look-back window, and that looked like a cancellation
            # (1,100+ finished stays were wrongly marked, exactly 7 days after check-out). Only a stay that has not ended can be cancelled here.
            if str(data.get('checkout') or '') < today.isoformat():
                continue
            # Reservation is entirely gone from MiniHotel — true cancellation
            if data.get('status') != 'CANCELLED' and not held:
                batch.update(doc.reference, {
                    'status': 'CANCELLED',
                    'statusDescription': 'Cancelled (not in MiniHotel)',
                    'syncedAt': firestore.SERVER_TIMESTAMP,
                })
                cancelled += 1
                op_count += 1
                checkin = data.get('checkin', '')
                room_code = data.get('roomCode', '')
                print(f"  Cancelled: {doc.id} | {room_code} | {data.get('checkout')}")

                # Track near-term cancellations for urgent repricing
                prop_type = ROOM_TO_PROPERTY.get(room_code)
                if prop_type and checkin and checkin <= cutoff_14d:
                    near_term_cancellations.append({
                        'checkin': checkin,
                        'checkout': data.get('checkout', ''),
                        'property_type': prop_type,
                    })
        else:
            # Reservation is active — check for stale room-move orphan
            doc_id = doc.id
            if doc_id != rn and doc_id.startswith(rn + '_'):
                suffix = doc_id[len(rn) + 1:]
                if (suffix in room_code_values
                        and f"{rn}_{suffix}" not in active_room_pairs
                        and not data.get('manualRoom')):
                    batch.delete(doc.reference)
                    stale_deleted += 1
                    op_count += 1
                    print(f"  Stale orphan deleted: {doc_id} | {data.get('roomCode')}")
            elif doc_id == rn:
                # BUG FIX: plain (non-suffixed) docs — the normal case for a single-room
                # reservation, e.g. Juan's doc "007005004" — were previously EXEMPT from
                # any staleness check at all. If MiniHotel's room for this reservation
                # changed and, for whatever reason (a manualRoom flag set at some point,
                # or a doc-ID naming change across syncs), sync_to_firestore's normal
                # merge write stopped landing on this doc, the stored roomCode could
                # silently go stale forever with nothing here ever catching it. Self-heal
                # it: if we know the single currently-valid room for this reservation
                # and it doesn't match what's stored, correct it — unless manualRoom is
                # set, in which case we leave it alone (that's a deliberate override) but
                # the drift warning in sync_to_firestore already flags it loudly.
                live_rooms = rooms_by_rn.get(rn)
                stored_room = data.get('roomCode')
                if (live_rooms and len(live_rooms) == 1 and not data.get('manualRoom')):
                    correct_room = next(iter(live_rooms))
                    if stored_room and stored_room != correct_room:
                        batch.update(doc.reference, {
                            'roomCode': correct_room,
                            'allRooms': correct_room,
                            'syncedAt': firestore.SERVER_TIMESTAMP,
                        })
                        op_count += 1
                        self_heal_propagations.append((doc_id, rn, correct_room))
                        print(f"  Self-healed stale roomCode: {doc_id} | "
                              f"{stored_room} → {correct_room}")

        if op_count > 0 and op_count % 450 == 0:
            batch.commit()
            batch = db.batch()
            print(f"  Committed {op_count} ops...")

    if op_count % 450 != 0:
        batch.commit()

    for _did, _rn, _room in self_heal_propagations:
        propagate_room_change(db, _did, _rn, _room)

    print(f"Detected {cancelled} cancellations, deleted {stale_deleted} stale room-move orphans")
    return near_term_cancellations

    # ── Old-doc cleanup: non-API docs with no API equivalent ─────────────────
    # Collect old docs in the date window from known legacy syncSource values
    old_docs = []
    for old_src in ['reservations_query', 'old_parser']:
        old_snap = coll \
            .where('checkout', '>=', from_date) \
            .where('checkout', '<=', to_date) \
            .where('syncSource', '==', old_src) \
            .get()
        old_docs.extend(old_snap)

    # Also pick up docs with no syncSource field (can't query directly, so
    # fetch all in range and filter client-side)
    seen_ids = {d.id for d in old_docs}
    all_range = coll \
        .where('checkout', '>=', from_date) \
        .where('checkout', '<=', to_date) \
        .get()
    for doc in all_range:
        if doc.id not in seen_ids and 'syncSource' not in doc.to_dict():
            old_docs.append(doc)

    batch2 = db.batch()
    deleted = 0
    for doc in old_docs:
        d = doc.to_dict()
        key = f"{d.get('roomCode')}_{d.get('checkin')}"
        if key not in active_checkin_keys:
            batch2.delete(doc.reference)
            deleted += 1
            print(f"  Deleted old doc (no API match): {doc.id} | {d.get('roomCode')} | {d.get('checkin')}→{d.get('checkout')}")

    if deleted > 0:
        batch2.commit()
    print(f"Cleaned {deleted} old non-API docs with no API equivalent")


def urgent_inputs(cancellations: list, today) -> tuple:
    """Room types and the nights that a cancellation frees (check-in up to the night before check-out), from today on."""
    props = sorted(set(c['property_type'] for c in cancellations if c.get('property_type')))
    nights = set()
    for c in cancellations:
        try:
            ci = datetime.date.fromisoformat(c.get('checkin', ''))
            co = datetime.date.fromisoformat(c.get('checkout') or '') if c.get('checkout') else ci + datetime.timedelta(days=1)
        except ValueError:
            continue
        d = max(ci, today)
        while d < co and len(nights) < 60:
            nights.add(d.isoformat())
            d += datetime.timedelta(days=1)
    return props, sorted(nights)


def trigger_urgent_pricing(cancellations: list):
    """Trigger pricing_engine workflow for near-term cancellations via GitHub API."""
    if not cancellations:
        return

    gh_token = os.environ.get('GITHUB_TOKEN', '')
    if not gh_token:
        print('  No GITHUB_TOKEN — skipping urgent pricing trigger')
        return

    affected_props, affected_dates = urgent_inputs(cancellations, datetime.datetime.utcnow().date())

    if not affected_props or not affected_dates:
        return

    gh_repo = os.environ.get('GITHUB_REPOSITORY', 'nikavibliani-alt/app')
    url = f'https://api.github.com/repos/{gh_repo}/actions/workflows/pricing_engine.yml/dispatches'

    try:
        resp = requests.post(url, json={
            'ref': 'main',
            'inputs': {
                'urgent':         'true',
                'property_types': ','.join(affected_props),
                'dates':          ','.join(affected_dates),
            },
        }, headers={
            'Authorization':        f'Bearer {gh_token}',
            'Accept':               'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        }, timeout=15)

        if resp.status_code == 204:
            print(f'  Urgent pricing triggered: properties={affected_props} dates={affected_dates}')
        else:
            print(f'  Warning: GitHub dispatch returned {resp.status_code}: {resp.text[:200]}', file=sys.stderr)
    except Exception as e:
        print(f'  Warning: could not trigger urgent pricing: {e}', file=sys.stderr)


def cleanup_old_duplicates(db):
    """Remove old parser/query docs that have a matching minihotel_api doc."""
    coll = db.collection('reservations')

    # Get all API-synced reservations
    api_snap = coll.where('syncSource', '==', 'minihotel_api').get()
    api_keys = {}
    for doc in api_snap:
        d = doc.to_dict()
        key = f"{d.get('roomCode')}_{d.get('checkin')}_{d.get('checkout')}"
        api_keys[key] = True

    # Find old docs that have a matching API doc
    old_sources = ['old_parser', 'reservations_query', None]
    batch = db.batch()
    deleted = 0

    for source in ['old_parser', 'reservations_query']:
        snap = coll.where('syncSource', '==', source).get()
        for doc in snap:
            d = doc.to_dict()
            key = f"{d.get('roomCode')}_{d.get('checkin')}_{d.get('checkout')}"
            if key in api_keys:
                batch.delete(doc.reference)
                deleted += 1

    # Also check docs without syncSource field
    all_snap = coll.get()
    for doc in all_snap:
        d = doc.to_dict()
        if 'syncSource' not in d:
            key = f"{d.get('roomCode')}_{d.get('checkin')}_{d.get('checkout')}"
            if key in api_keys:
                batch.delete(doc.reference)
                deleted += 1

    if deleted > 0:
        batch.commit()
    print(f"Cleaned up {deleted} old duplicate docs")


def fetch_guest_details(session, db, reservations):
    """Fetch phone/email/country for reservations checking in within 7 days."""
    now = datetime.datetime.utcnow()
    cutoff = (now + datetime.timedelta(days=7)).strftime('%Y-%m-%d')
    today = now.strftime('%Y-%m-%d')

    # Only reservations checking in today or within 7 days, in a known room
    targets = [
        r for r in reservations
        if ROOM_MAP.get(r.get('roomNumber', ''))
        and r.get('status', '') in VALID_STATUSES
        and r.get('roomNumber', '') not in SKIP_ROOMS
        and today <= (parse_date(r.get('checkIn')) or '') <= cutoff
    ]
    print(f"Fetching guest details for {len(targets)} reservations (checkin within 7 days)")

    coll = db.collection('reservations')
    updated = skipped = errors = 0

    for r in targets:
        res_num = str(r.get('reservationNumber', '')).strip()
        if not res_num:
            continue

        # Find every Firestore doc for this reservationNumber (handles both the
        # single-doc case and multi-room bookings, whose doc IDs are suffixed
        # with either memberId or roomCode by sync_to_firestore — never assume
        # which suffix was used, always look up by the reservationNumber field
        # so we don't accidentally write phone/email into a stray, wrong doc).
        try:
            docs = list(coll.where('reservationNumber', '==', res_num).stream())
        except Exception as e:
            print(f"  Firestore read error for {res_num}: {e}")
            errors += 1
            continue
        if not docs:
            skipped += 1
            continue
        doc_id = ",".join(d.id for d in docs)

        # Re-fetch when guest count still missing even if phone was stored earlier
        if all(d.to_dict().get('phone') for d in docs) and all(
            (d.to_dict().get('guestCount') or d.to_dict().get('guests') or d.to_dict().get('adults'))
            for d in docs
        ):
            skipped += 1
            continue

        # Call MiniHotel detail endpoint
        try:
            resp = session.post(
                'https://emea5.hotelpms.cloud/ajax/request_reservation_info.aspx/get_reservation_info',
                json={'reservation_id': res_num},
                headers={'Content-Type': 'application/json', 'Accept': 'application/json'},
            )
            if resp.status_code != 200:
                print(f"  Detail API error {resp.status_code} for {doc_id}")
                errors += 1
                time.sleep(1)
                continue

            outer = resp.json()
            inner_raw = outer.get('d', '{}')
            inner = json.loads(inner_raw) if isinstance(inner_raw, str) else inner_raw
            guest_info = inner.get('reservation', {}).get('PrimaryGuest', {})

            phone   = (guest_info.get('phone') or '').strip()
            email   = (guest_info.get('email') or '').strip()
            country = (guest_info.get('Country_iso2') or '').strip()
            guest_count = inner.get('reservation', {}).get('guestsCounts')

            update = {}
            if phone:   update['phone'] = phone
            if email:   update['email'] = email
            if country: update['country'] = country
            if guest_count is not None: update['guestCount'] = guest_count

            if update:
                for d in docs:
                    d.reference.set(update, merge=True)
                print(f"  {doc_id}: contact details saved (phone: {'yes' if phone else 'no'}, email: {'yes' if email else 'no'})")
                updated += 1
            else:
                print(f"  {doc_id}: no contact details returned")
                skipped += 1

        except Exception as e:
            print(f"  Error fetching details for {doc_id}: {e}")
            errors += 1

        time.sleep(1)

    print(f"Guest details: {updated} updated, {skipped} skipped, {errors} errors")


def parse_guest_counts_from_remarks(remarks_text):
    """Parse OTA remarks text, e.g. 'Adult Count:2' / 'Child Count:1'."""
    if not remarks_text:
        return {}
    adults_m = re.search(r'Adult Count:\s*(\d+)', remarks_text, re.IGNORECASE)
    child_m = re.search(r'Child(?:ren)? Count:\s*(\d+)', remarks_text, re.IGNORECASE)
    out = {}
    if adults_m:
        out['adults'] = int(adults_m.group(1))
    if child_m:
        out['children'] = int(child_m.group(1))
    if 'adults' in out or 'children' in out:
        total = out.get('adults', 0) + out.get('children', 0)
        if total > 0:
            out['guests'] = total
            out['guestCount'] = total
    return out


def classify_rate_model(ota_text):
    """Return 'HotelCollect', 'ExpediaCollect' or 'unknown' from Expedia remarks text.
    All whitespace is removed first because MiniHotel wraps the text mid-word."""
    t = re.sub(r'\s+', '', ota_text or '').lower()
    hotel = ('ratemodel:hotelcollect' in t or 'collectpaymentfromguest' in t
             or 'hotelcollectbooking' in t)
    expedia = ('ratemodel:expediacollect' in t or 'expediavirtualcard' in t
               or 'virtualcardwillbeactivated' in t)
    if hotel and not expedia:
        return 'HotelCollect'
    if expedia and not hotel:
        return 'ExpediaCollect'
    return 'unknown'


def fetch_booking_ids(session, db, reservations):
    """
    For OTA reservations (source=booking/expedia) fetch MiniHotel detail API and parse
    remarks.printed for bookingId and guest counts (Adult Count / Child Count).
    Handles multi-room bookings by querying all Firestore docs per reservationNumber.
    """
    ota_sources = {'booking', 'expedia'}
    coll = db.collection('reservations')

    # Deduplicate by reservationNumber — multi-room bookings share one res number
    seen = set()
    targets = []
    expedia_checkins = {}  # reservationNumber -> check-in date (Expedia only)
    for r in reservations:
        if (r.get('source') or '').lower() not in ota_sources:
            continue
        if r.get('status', '') not in VALID_STATUSES:
            continue
        if r.get('roomNumber', '') in SKIP_ROOMS:
            continue
        rn = str(r.get('reservationNumber', '')).strip()
        if rn and rn not in seen:
            seen.add(rn)
            targets.append(rn)
            if (r.get('source') or '').lower() == 'expedia':
                expedia_checkins[rn] = parse_date(r.get('checkIn')) or ''

    print(f"Checking OTA remarks (bookingId + guest counts) for {len(targets)} reservations...")
    updated = skipped = errors = 0
    today_str = datetime.datetime.utcnow().strftime('%Y-%m-%d')

    for res_num in targets:
        try:
            docs = list(coll.where('reservationNumber', '==', res_num).stream())
            if not docs:
                skipped += 1
                continue
            doc_payloads = [d.to_dict() or {} for d in docs]
            needs_booking_id = not any(p.get('bookingId') for p in doc_payloads)
            needs_guests = not any(
                p.get('guestCount') or p.get('guests') or p.get('adults')
                for p in doc_payloads
            )
            # HotelCollect / ExpediaCollect are final. Missing -> check once.
            # 'unknown' -> keep re-checking each sync until the check-in date has passed.
            models = {p.get('rateModel') for p in doc_payloads}
            has_unknown = 'unknown' in models
            needs_rate_model = (
                res_num in expedia_checkins
                and not (models & {'HotelCollect', 'ExpediaCollect'})
                and (not has_unknown or expedia_checkins[res_num] >= today_str)
            )
            if not needs_booking_id and not needs_guests and not needs_rate_model:
                skipped += 1
                continue

            resp = session.get(
                f'https://emea5.hotelpms.cloud/api/Reservations/{res_num}',
                headers={'Accept': 'application/json'},
                timeout=10,
            )
            if resp.status_code != 200:
                print(f"  {res_num}: detail API error {resp.status_code}")
                errors += 1
                time.sleep(0.5)
                continue

            remarks_obj = resp.json().get('remarks') or {}
            remarks = remarks_obj.get('printed') or ''
            update = {}

            if needs_booking_id:
                m = re.search(r'Booking id[:\s]+(\d+)', remarks, re.IGNORECASE)
                if m:
                    update['bookingId'] = m.group(1)

            if needs_guests:
                guest_fields = parse_guest_counts_from_remarks(remarks)
                if guest_fields:
                    update.update(guest_fields)

            if needs_rate_model:
                # Only the verdict is saved; the remarks text itself is never stored or logged.
                rate_model = classify_rate_model(remarks_obj.get('ota') or remarks)
                if rate_model != 'unknown':
                    update['rateModel'] = rate_model
                    update['hotelCollect'] = (rate_model == 'HotelCollect')
                elif not has_unknown:
                    update['rateModel'] = 'unknown'
                print(f"  {res_num}: rateModel={rate_model}")

            if update:
                for doc in docs:
                    doc.reference.set(update, merge=True)
                parts = []
                if update.get('bookingId'):
                    parts.append(f"bookingId={update['bookingId']}")
                if update.get('guestCount'):
                    parts.append(f"guests={update['guestCount']}")
                print(f"  {res_num}: {', '.join(parts)} ({len(docs)} doc(s))")
                updated += 1
            else:
                skipped += 1

        except Exception as e:
            print(f"  {res_num}: error: {e}")
            errors += 1

        time.sleep(0.5)

    print(f"OTA remarks: {updated} updated, {skipped} skipped, {errors} errors")


# The guest page accepts arrival dates up to 365 days ahead, so reservations are fetched and saved for the whole year.
# Cancellation detection and the manual-room release keep looking only at the near window (they compare Firestore docs
# against what MiniHotel returned, so a longer window must never widen what they are allowed to change).
SYNC_DAYS_BACK = 7
SYNC_DAYS_AHEAD = 450       # at least a year ahead, with room to spare (MiniHotel shows about 14 months)
NEAR_DAYS_AHEAD = 60


def main():
    now = datetime.datetime.utcnow()
    print(f"Starting MiniHotel reservation sync at {now.isoformat()}")

    from_dt = now - datetime.timedelta(days=SYNC_DAYS_BACK)
    to_dt = now + datetime.timedelta(days=SYNC_DAYS_AHEAD)
    from_date = from_dt.strftime('%Y-%m-%d')
    to_date = to_dt.strftime('%Y-%m-%d')
    near_to_date = (now + datetime.timedelta(days=NEAR_DAYS_AHEAD)).strftime('%Y-%m-%d')
    print(f"Date range: {from_date} → {to_date} (cancellation checks: {from_date} → {near_to_date})")

    db = init_firestore()
    global ROOM_MAP
    ROOM_MAP = build_room_map(db)

    session = login_minihotel()
    reservations = fetch_reservations(session, from_date, to_date)
    synced = sync_to_firestore(db, reservations)

    if not reservations:
        # An empty answer must never be read as "everything was cancelled".
        print("MiniHotel returned no reservations: skipping the manual-room release and cancellation checks")
        print(f"Done. {synced} reservations synced.")
        return

    # Drop stale manualRoom pins that double-book a room (e.g. pinned 0-3, MiniHotel says 0-2)
    auto_release_conflicting_manualroom(db, reservations, from_date, near_to_date)

    # Fetch phone/email/country for upcoming check-ins
    fetch_guest_details(session, db, reservations)

    # Fetch Booking.com/Expedia confirmation IDs for OTA reservations
    # (only bookings that still need it make an API call, so the longer window adds only a few calls)
    fetch_booking_ids(session, db, reservations)

    # Detect cancellations and trigger urgent repricing for near-term ones
    near_term = detect_cancellations(db, reservations, from_date, near_to_date)
    trigger_urgent_pricing(near_term)

    # Clean up old duplicates (run once, then can be removed)
    cleanup_old_duplicates(db)

    print(f"Done. {synced} reservations synced.")
    if BLOCKED_CANCELLATIONS:
        sys.exit(1)   # a red run: someone should look


if __name__ == '__main__':
    main()
