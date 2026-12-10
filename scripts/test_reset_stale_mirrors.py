"""Offline tests: python3 scripts/test_reset_stale_mirrors.py (no Firebase needed)."""
import datetime
import unittest

import reset_stale_mirrors as m

UTC = datetime.timezone.utc
TODAY = datetime.date(2026, 12, 10)


def at(day):
    return datetime.datetime.fromisoformat(day + 'T09:00:00+00:00')


def mirror(room='7-4', date='2026-12-11', frm='2026-12-05', **extra):
    return {'roomCode': room, 'date': date, 'done': True, 'arrivalMirror': True,
            'mirroredFrom': frm, 'updatedAt': at(frm), **extra}


def stay(room='7-4', checkin='2026-12-08', checkout='2026-12-11', **extra):
    return {'roomCode': room, 'checkin': checkin, 'checkout': checkout, 'status': 'OK', **extra}


class Snap:
    def __init__(self, doc_id, data):
        self.id, self._data, self.update_time = doc_id, data, 'v1'
        self.reference = None

    def to_dict(self):
        return dict(self._data)


class Ref:
    def __init__(self, db, doc_id):
        self.db, self.id = db, doc_id

    def update(self, patch, option=None):
        if self.id in self.db.changed_meanwhile:
            raise RuntimeError('FAILED_PRECONDITION')
        self.db.updates.append((self.id, patch, option))


class Coll:
    def __init__(self, db, name, filters=()):
        self.db, self.name, self.filters = db, name, filters

    def where(self, field, op, value):
        assert op == '=='
        return Coll(self.db, self.name, self.filters + ((field, value),))

    def stream(self):
        for doc_id, data in self.db.data.get(self.name, {}).items():
            if all(data.get(f) == v for f, v in self.filters):
                snap = Snap(doc_id, data)
                snap.reference = Ref(self.db, doc_id)
                yield snap

    def add(self, data):
        self.db.logs.append(data)


class DB:
    def __init__(self, statuses, stays=(), changed_meanwhile=()):
        self.data = {'hk_status': {f"{s['roomCode']}_{s['date']}": s for s in statuses},
                     'reservations': {str(i): r for i, r in enumerate(stays)}}
        self.updates, self.logs, self.changed_meanwhile = [], [], set(changed_meanwhile)

    def collection(self, name):
        return Coll(self, name)

    def write_option(self, last_update_time):
        return last_update_time


def run(db, apply=True):
    return m.run(db, TODAY, apply=apply, server_time='NOW')


class StaleMirrorTests(unittest.TestCase):
    def test_stay_between_resets_done_only_and_logs(self):
        db = DB([mirror()], [stay()])
        run(db)
        self.assertEqual(db.updates, [('7-4_2026-12-11', {'done': False}, 'v1')])
        self.assertEqual(db.logs[0]['output']['reset'], [{'id': '7-4_2026-12-11', 'mirroredFrom': '2026-12-05'}])
        self.assertEqual(db.logs[0]['status'], 'ok')

    def test_stay_starting_on_the_cleaned_day_counts(self):
        db = DB([mirror()], [stay(checkin='2026-12-05')])
        run(db)
        self.assertEqual(len(db.updates), 1)

    def test_next_arrival_itself_is_not_stale(self):
        db = DB([mirror()], [stay(checkin='2026-12-11', checkout='2026-12-14'),
                             stay(checkin='2026-12-01', checkout='2026-12-05')])
        run(db)
        self.assertEqual(db.updates, [])
        self.assertEqual(db.logs, [])

    def test_cancelled_stay_and_other_room_are_ignored(self):
        db = DB([mirror()], [stay(status='CANCELLED'), stay(room='7-1')])
        run(db)
        self.assertEqual(db.updates, [])

    def test_real_done_manual_add_and_moved_are_never_touched(self):
        for extra in ({'arrivalMirror': False}, {'manuallyAdded': True}, {'movedFrom': '2026-12-09'},
                      {'doneBy': 'Tsira'}, {'done': False},
                      {'updatedAt': at('2026-12-11')}):   # old cached page: real press on the day, flag left behind
            db = DB([mirror(**extra)], [stay()])
            run(db)
            self.assertEqual(db.updates, [], extra)

    def test_dates_yesterday_onward_only(self):
        db = DB([mirror(date='2026-12-09', frm='2026-12-01'), mirror(room='7-1', date='2026-12-08', frm='2026-12-01')],
                [stay(checkin='2026-12-02', checkout='2026-12-05'), stay(room='7-1', checkin='2026-12-02')])
        run(db)
        self.assertEqual([u[0] for u in db.updates], ['7-4_2026-12-09'])

    def test_dry_run_writes_nothing(self):
        db = DB([mirror()], [stay()])
        found = run(db, apply=False)
        self.assertEqual([f['id'] for f in found], ['7-4_2026-12-11'])
        self.assertEqual((db.updates, db.logs), ([], []))

    def test_doc_changed_meanwhile_is_skipped_and_others_continue(self):
        db = DB([mirror(), mirror(room='7-1')], [stay(), stay(room='7-1')],
                changed_meanwhile=['7-4_2026-12-11'])
        run(db)
        self.assertEqual([u[0] for u in db.updates], ['7-1_2026-12-11'])
        self.assertEqual(db.logs[0]['status'], 'warn')

    def test_main_never_fails_the_workflow(self):
        def boom():
            raise RuntimeError('no credentials')
        self.assertEqual(m.main([], init=boom), 0)


if __name__ == '__main__':
    unittest.main()
