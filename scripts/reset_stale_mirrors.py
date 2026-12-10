"""
Keep the next-arrival "ready" markers in hk_status right.

Pressing Done also writes done:true on the next guest's arrival day (arrivalMirror:true, mirroredFrom).
When a new booking then lands between mirroredFrom and that day:
  1. the old marker is wrong (the room is used again first): set done:false, nothing else;
  2. the new booking can use the cleaning the room already has: write a marker on its arrival day.

Runs as the last step of the MiniHotel reservation sync workflow. It never fails that workflow.
    python scripts/reset_stale_mirrors.py            apply
    python scripts/reset_stale_mirrors.py --dry-run  list only
Needs FIREBASE_SERVICE_ACCOUNT (base64, as in the sync) or --key path/to/serviceAccountKey.json.
"""
import base64
import datetime
import json
import os
import sys

TBILISI = datetime.timezone(datetime.timedelta(hours=4))
# A marker for TODAY sends the room-ready WhatsApp at once, so it is only written in these hours.
# Markers for later days send nothing when written (the sender only reacts to today's date).
SEND_FROM_HOUR, SEND_UNTIL_HOUR = 9, 22
LOOKBACK_DAYS = 60   # how far back a Done and the departure before it are looked for
NOT_A_PLAIN_DAY = ('manuallyAdded', 'movedFrom', 'movedTo', 'removed')


def written_on_or_after(data):
    """A marker is written before its day. A later write is a real press (e.g. from an old cached page)."""
    updated = data.get('updatedAt')
    return bool(updated) and updated.astimezone(TBILISI).date().isoformat() >= data['date']


def is_candidate(data, since):
    return (data.get('arrivalMirror') is True and data.get('done') is True
            and not data.get('manuallyAdded') and not data.get('movedFrom') and not data.get('doneBy')
            and bool(data.get('roomCode')) and bool(data.get('mirroredFrom'))
            and str(data.get('date') or '') >= since
            and not written_on_or_after(data))


def is_live(stay):
    return str(stay.get('status') or '').upper() not in ('CANCELLED', 'CL')


def stay_between(stays, start, end):
    return any(is_live(s) and start <= str(s.get('checkin') or '') < end for s in stays)


def is_real_done(data):
    """Pressed by a person: not a marker, and (older unflagged markers) not written before its own day."""
    return (data.get('done') is True and not data.get('arrivalMirror')
            and bool(data.get('doneBy') or written_on_or_after(data)))


def is_plain(data):
    return not any(data.get(f) for f in NOT_A_PLAIN_DAY)


def find_stale(db, today):
    since = (today - datetime.timedelta(days=1)).isoformat()   # yesterday's Done still unlocks today's guest
    stays_by_room, stale = {}, []
    for snap in db.collection('hk_status').where('arrivalMirror', '==', True).stream():
        data = snap.to_dict()
        if not is_candidate(data, since):
            continue
        room = data['roomCode']
        if room not in stays_by_room:
            stays_by_room[room] = [r.to_dict() for r in
                                   db.collection('reservations').where('roomCode', '==', room).stream()]
        if stay_between(stays_by_room[room], data['mirroredFrom'], data['date']):
            stale.append({'id': snap.id, 'date': data['date'], 'mirroredFrom': data['mirroredFrom'], 'snap': snap})
    return sorted(stale, key=lambda s: (s['date'], s['id']))


def find_gaps(db, now):
    """Arrivals that can use the room's last real Done because nobody has stayed since."""
    today = now.date().isoformat()
    since = (now.date() - datetime.timedelta(days=LOOKBACK_DAYS)).isoformat()
    docs, stays = {}, {}
    for snap in db.collection('hk_status').where('date', '>=', since).stream():
        data = snap.to_dict()
        if data.get('roomCode') and data.get('date'):
            docs.setdefault(data['roomCode'], {})[data['date']] = (snap, data)
    for snap in db.collection('reservations').where('checkout', '>=', since).stream():
        r = snap.to_dict()
        if is_live(r) and r.get('roomCode') and r.get('checkin') and r.get('checkout'):
            stays.setdefault(r['roomCode'], []).append(r)

    gaps = []
    for room, by_date in docs.items():
        done_days = [d for d, (_, data) in by_date.items() if d <= today and is_real_done(data)]
        if not done_days:
            continue
        done_day = max(done_days)
        arrivals = [s['checkin'] for s in stays.get(room, []) if s['checkin'] >= done_day]
        if not arrivals:
            continue
        arrival = min(arrivals)   # the first stay since the Done: nobody uses the room in between
        if arrival <= done_day or arrival < today:
            continue
        departures = [s['checkout'] for s in stays[room] if s['checkin'] < arrival]
        if not departures or done_day < max(departures):
            continue
        if any(not is_plain(data) for d, (_, data) in by_date.items() if done_day <= d <= arrival):
            continue
        snap, data = by_date.get(arrival, (None, {}))
        if data.get('done') is True:
            continue
        waiting = arrival == today and not SEND_FROM_HOUR <= now.hour < SEND_UNTIL_HOUR
        gaps.append({'id': f'{room}_{arrival}', 'roomCode': room, 'date': arrival,
                     'mirroredFrom': done_day, 'snap': snap, 'waiting': waiting})
    return sorted(gaps, key=lambda g: (g['date'], g['id']))


def write_gaps(db, gaps, server_time):
    written, failed = [], []
    for g in gaps:
        if g['waiting']:
            continue
        data = {'roomCode': g['roomCode'], 'date': g['date'], 'done': True, 'arrivalMirror': True,
                'mirroredFrom': g['mirroredFrom'], 'updatedAt': server_time}
        try:
            # create / precondition: never overwrite something that changed after we read it
            if g['snap'] is None:
                db.collection('hk_status').document(g['id']).create(data)
            else:
                g['snap'].reference.update(data, option=db.write_option(last_update_time=g['snap'].update_time))
            written.append({'id': g['id'], 'mirroredFrom': g['mirroredFrom']})
            print(f"  marked ready: {g['id']}")
        except Exception as e:
            failed.append({'id': g['id'], 'error': str(e)[:200]})
            print(f"  not marked: {g['id']} ({e})")
    if written or failed:
        write_log(db, 'write_gap_arrival_mirrors', 'written', written, failed, server_time)


def write_log(db, action, key, done, failed, server_time):
    db.collection('system_logs').add({
        'controller': 'StaleMirrorReset',
        'action': action,
        'status': 'warn' if failed else 'ok',
        'message': f"{key} {len(done)}, failed {len(failed)}",
        'input': None,
        'output': {key: done, 'failed': failed},
        'correlationId': None,
        'timestamp': server_time,
    })


def run(db, now, apply, server_time):
    stale = reset_stale(db, now.date(), apply, server_time)
    gaps = find_gaps(db, now)   # read after the reset
    print(f"Gap bookings that can use an earlier cleaning: {len(gaps)}")
    for g in gaps:
        note = ', waits for daytime' if g['waiting'] else ''
        print(f"  {g['id']} (cleaned {g['mirroredFrom']}{note})")
    if apply:
        write_gaps(db, gaps, server_time)
    return {'stale': stale, 'gaps': gaps}


def reset_stale(db, today, apply, server_time):
    stale = find_stale(db, today)
    print(f"Stale next-arrival markers: {len(stale)}")
    for s in stale:
        print(f"  {s['id']} (marked from {s['mirroredFrom']})")
    if not apply or not stale:
        return stale

    reset, failed = [], []
    for s in stale:
        try:
            # Precondition: if someone pressed Done after we read the doc, leave it alone.
            s['snap'].reference.update({'done': False},
                                       option=db.write_option(last_update_time=s['snap'].update_time))
            reset.append({'id': s['id'], 'mirroredFrom': s['mirroredFrom']})
            print(f"  reset: {s['id']}")
        except Exception as e:
            failed.append({'id': s['id'], 'error': str(e)[:200]})
            print(f"  not reset: {s['id']} ({e})")

    write_log(db, 'reset_stale_arrival_mirrors', 'reset', reset, failed, server_time)
    return stale


def init_firestore(key_path=None):
    import firebase_admin
    from firebase_admin import credentials, firestore
    if key_path:
        cred = credentials.Certificate(key_path)
    else:
        cred = credentials.Certificate(json.loads(base64.b64decode(os.environ['FIREBASE_SERVICE_ACCOUNT'])))
    firebase_admin.initialize_app(cred)
    return firestore.client(), firestore.SERVER_TIMESTAMP


def main(argv, init=init_firestore):
    try:
        key_path = argv[argv.index('--key') + 1] if '--key' in argv else None
        db, server_time = init(key_path)
        run(db, datetime.datetime.now(TBILISI), apply='--dry-run' not in argv, server_time=server_time)
    except Exception as e:
        print(f"::warning::Stale marker reset failed: {e}")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
