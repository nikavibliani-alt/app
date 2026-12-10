"""
Reset stale next-arrival "ready" markers in hk_status.

Pressing Done also writes done:true on the next guest's arrival day (arrivalMirror:true, mirroredFrom).
When a new booking then lands between mirroredFrom and that day, the marker is wrong: the room will be
used again first. This sets done:false on those docs and nothing else.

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


def stay_between(stays, start, end):
    return any(str(s.get('status') or '').upper() != 'CANCELLED'
               and start <= str(s.get('checkin') or '') < end for s in stays)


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


def run(db, today, apply, server_time):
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

    db.collection('system_logs').add({
        'controller': 'StaleMirrorReset',
        'action': 'reset_stale_arrival_mirrors',
        'status': 'warn' if failed else 'ok',
        'message': f"reset {len(reset)}, failed {len(failed)}",
        'input': None,
        'output': {'reset': reset, 'failed': failed},
        'correlationId': None,
        'timestamp': server_time,
    })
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
        run(db, datetime.datetime.now(TBILISI).date(), apply='--dry-run' not in argv, server_time=server_time)
    except Exception as e:
        print(f"::warning::Stale marker reset failed: {e}")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
