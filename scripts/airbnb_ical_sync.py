"""
Import bookings for apartments that are not in MiniHotel from their Airbnb calendar (iCal).

Runs as a step after the MiniHotel reservation sync. It never fails that workflow.
The feed list is in Firestore, so a link can change without a code change:
    config/ical_feeds = {"feeds": [{"roomCode": "...", "url": "https://www.airbnb.com/calendar/ical/....ics"}]}
The links are private: never put one in this public repo or print one in a log.

Writes reservations/ical_<uid>. A booking that has not ended and left the feed gets status CANCELLED
(never deleted). The MiniHotel sync only cancels its own documents, so it leaves these alone.

    python scripts/airbnb_ical_sync.py            apply
    python scripts/airbnb_ical_sync.py --dry-run  list only
Needs FIREBASE_SERVICE_ACCOUNT (base64); without it, the gcloud application default login.
"""
import base64
import datetime
import json
import os
import re
import sys
import urllib.request

TBILISI = datetime.timezone(datetime.timedelta(hours=4))
ME = 'airbnb_ical'
SKIP_SUMMARY = ('not available', 'blocked')
HOLD_FROM = 3   # this many vanishing at once, and more than half, means a bad answer from the feed


class Refused(ValueError):
    """A reason written by this script: safe to log. Other errors may hold the private link."""


def _date(params, value):
    value = value.strip()
    if re.fullmatch(r'\d{8}', value):
        return datetime.datetime.strptime(value, '%Y%m%d').date().isoformat()
    when = datetime.datetime.strptime(value.rstrip('Z'), '%Y%m%dT%H%M%S')
    if value.endswith('Z'):
        when = when.replace(tzinfo=datetime.timezone.utc).astimezone(TBILISI)
    return when.date().isoformat()


def parse_ical(text):
    """Booked stays as [{uid, checkin, checkout, summary}]. Raises ValueError if it is not a whole calendar."""
    if 'BEGIN:VCALENDAR' not in text or 'END:VCALENDAR' not in text:
        raise Refused('not a complete calendar')
    lines = re.sub(r'\r?\n[ \t]', '', text).splitlines()   # unfold long lines
    events, current = [], None
    for line in lines:
        if line == 'BEGIN:VEVENT':
            current = {}
        elif line == 'END:VEVENT' and current is not None:
            events.append(current)
            current = None
        elif current is not None and ':' in line:
            name, value = line.split(':', 1)
            key, _, params = name.partition(';')
            current[key.upper()] = (params, value)
    stays = []
    for e in events:
        summary = e.get('SUMMARY', ('', ''))[1].strip()
        if any(word in summary.lower() for word in SKIP_SUMMARY):
            continue
        try:
            uid = e['UID'][1].strip()
            checkin, checkout = _date(*e['DTSTART']), _date(*e['DTEND'])
        except (KeyError, ValueError):
            continue
        if uid and checkin < checkout:
            stays.append({'uid': uid, 'checkin': checkin, 'checkout': checkout, 'summary': summary})
    return stays


def doc_id(uid):
    return 'ical_' + re.sub(r'[^a-zA-Z0-9_-]', '_', uid)


def plan_feed(db, room, events, today):
    """What would change for one room: [{id, what, checkin, checkout, data}]."""
    existing = {s.id: s.to_dict() for s in db.collection('reservations').where('roomCode', '==', room).stream()
                if s.id.startswith('ical_')}
    prop = next((s.id for s in db.collection('properties').where('shortCode', '==', room).stream()), '')
    changes, seen = [], set()
    for e in events:
        key = doc_id(e['uid'])
        seen.add(key)
        # A booking the admin moved to another room is no longer in `existing`: read it by id so it is not re-created.
        old = existing.get(key) or db.collection('reservations').document(key).get().to_dict()
        data = {'guest': e['summary'], 'checkin': e['checkin'], 'checkout': e['checkout'], 'roomCode': room,
                'propertyId': prop, 'source': 'airbnb', 'icalUid': e['uid'], 'currency': 'GEL', 'price': 0,
                'manualRoom': True, 'syncSource': ME}
        if old is None:
            what = 'new'
        else:
            data.pop('price')   # a price typed in by hand stays
            if old.get('cancelledBy') == ME:
                data.update(status='OK', cancelledBy='')
            if all(old.get(k) == v for k, v in data.items()):
                continue
            what = 'back' if 'cancelledBy' in data else 'update'
        changes.append({'id': key, 'what': what, 'checkin': e['checkin'], 'checkout': e['checkout'], 'data': data})

    # checkout TODAY is left alone: that stay has happened, and it is today's cleaning.
    future = {k: d for k, d in existing.items()
              if str(d.get('checkout') or '') > today.isoformat() and str(d.get('status') or '').upper() != 'CANCELLED'}
    gone = [k for k in future if k not in seen]
    if len(gone) >= HOLD_FROM and len(gone) * 2 > len(future):
        raise Refused(f'{len(gone)} of {len(future)} coming bookings are missing from the feed: none cancelled, check Airbnb')
    for k in gone:
        changes.append({'id': k, 'what': 'cancel', 'checkin': future[k].get('checkin'), 'checkout': future[k].get('checkout'),
                        'data': {'status': 'CANCELLED', 'statusDescription': 'Cancelled (not in Airbnb calendar)',
                                 'cancelledBy': ME}})
    return sorted(changes, key=lambda c: (c['checkin'] or '', c['id']))


def write_log(db, status, message, output, server_time):
    db.collection('system_logs').add({
        'controller': 'AirbnbIcalSync', 'action': 'import_ical', 'status': status, 'message': message,
        'input': None, 'output': output, 'correlationId': None, 'timestamp': server_time,
    })


def run(db, fetch, today, apply, server_time):
    feeds = (db.collection('config').document('ical_feeds').get().to_dict() or {}).get('feeds') or []
    print(f"Calendar feeds: {len(feeds)}")
    all_changes = []
    for feed in feeds:
        room = str(feed.get('roomCode') or '')
        try:
            events = parse_ical(fetch(feed['url']))
            changes = plan_feed(db, room, events, today)
            print(f"{room}: {len(events)} bookings in the feed, {len(changes)} to change")
            for c in changes:
                print(f"  {c['what']}: {c['checkin']} to {c['checkout']}  {c['id'][:18]}")
            all_changes += changes
            if not apply or not changes:
                continue
            for c in changes:
                data = dict(c['data'], updatedAt=server_time)
                if c['what'] == 'new':
                    data['createdAt'] = server_time
                db.collection('reservations').document(c['id']).set(data, merge=True)
            write_log(db, 'ok', f"{room}: {len(changes)} changed",
                      {'roomCode': room, 'changes': [{k: c[k] for k in ('id', 'what', 'checkin', 'checkout')} for c in changes]},
                      server_time)
        except Exception as e:
            # Other errors (download, bad link) can carry the private link in their text: keep only the kind of error.
            reason = str(e) if isinstance(e, Refused) else type(e).__name__
            if getattr(e, 'code', None):
                reason += f' {e.code}'
            print(f"::warning::Calendar import for {room} failed: {reason}")
            if apply:
                held = 'missing from the feed' in reason
                write_log(db, 'warn' if held else 'error', f"{room}: {reason}", {'roomCode': room}, server_time)
    return all_changes


def fetch_url(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'calendar-import/1.0'})
    with urllib.request.urlopen(request, timeout=20) as response:
        return response.read().decode('utf-8', 'replace')


def init_firestore():
    import firebase_admin
    from firebase_admin import credentials, firestore
    sa = os.environ.get('FIREBASE_SERVICE_ACCOUNT')
    if sa:
        firebase_admin.initialize_app(credentials.Certificate(json.loads(base64.b64decode(sa))))
    else:
        firebase_admin.initialize_app(options={'projectId': 'sleepy-5c962'})
    return firestore.client(), firestore.SERVER_TIMESTAMP


def main(argv, init=init_firestore):
    try:
        db, server_time = init()
        run(db, fetch_url, datetime.datetime.now(TBILISI).date(), apply='--dry-run' not in argv, server_time=server_time)
    except Exception as e:
        print(f"::warning::Calendar import failed: {type(e).__name__}")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
