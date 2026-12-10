"""Offline tests: python3 scripts/test_reset_stale_mirrors.py (no Firebase needed)."""
import datetime
import unittest

import reset_stale_mirrors as m

UTC = datetime.timezone.utc
TODAY = datetime.date(2026, 12, 10)
STAMP = datetime.datetime(2026, 12, 10, 8, 0, tzinfo=UTC)   # what the server would write as updatedAt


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
        self.db.data['hk_status'][self.id].update(patch)

    def create(self, data):
        if self.id in self.db.data['hk_status'] or self.id in self.db.changed_meanwhile:
            raise RuntimeError('ALREADY_EXISTS')
        self.db.updates.append((self.id, data, 'create'))
        self.db.data['hk_status'][self.id] = dict(data)


class Coll:
    def __init__(self, db, name, filters=()):
        self.db, self.name, self.filters = db, name, filters

    def where(self, field, op, value):
        assert op in ('==', '>=')
        return Coll(self.db, self.name, self.filters + ((field, op, value),))

    def document(self, doc_id):
        return Ref(self.db, doc_id)

    def stream(self):
        for doc_id, data in self.db.data.get(self.name, {}).items():
            if all(data.get(f) == v if op == '==' else str(data.get(f) or '') >= v for f, op, v in self.filters):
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


def run(db, apply=True, hour=12):
    now = datetime.datetime(2026, 12, 10, hour, 0, tzinfo=m.TBILISI)
    return m.run(db, now, apply=apply, server_time=STAMP)


def done(room='7-4', date='2026-12-10', **extra):
    """A real press: written on its own day."""
    return {'roomCode': room, 'date': date, 'done': True, 'updatedAt': at(date), 'doneBy': 'Tsira', **extra}


PREV = stay(checkin='2026-12-07', checkout='2026-12-10')
LATER = stay(checkin='2026-12-16', checkout='2026-12-18')
GAP = stay(checkin='2026-12-12', checkout='2026-12-14')


def mirror_writes(db):
    return [(i, d['mirroredFrom']) for i, d, _ in db.updates if d.get('done') is True]


class GapMirrorTests(unittest.TestCase):
    def test_gap_booking_gets_a_mirror_and_the_later_one_resets(self):
        db = DB([done(), mirror(date='2026-12-16', frm='2026-12-10')], [PREV, GAP, LATER])
        run(db)
        self.assertEqual(mirror_writes(db), [('7-4_2026-12-12', '2026-12-10')])
        self.assertEqual(db.data['hk_status']['7-4_2026-12-12'],
                         {'roomCode': '7-4', 'date': '2026-12-12', 'done': True, 'arrivalMirror': True,
                          'mirroredFrom': '2026-12-10', 'updatedAt': STAMP})
        self.assertFalse(db.data['hk_status']['7-4_2026-12-16']['done'])
        self.assertEqual([l['action'] for l in db.logs], ['reset_stale_arrival_mirrors', 'write_gap_arrival_mirrors'])

    def test_second_run_changes_nothing(self):
        db = DB([done()], [PREV, GAP])
        run(db)
        db.updates.clear()
        run(db)
        self.assertEqual(db.updates, [])

    def test_existing_not_done_doc_is_updated_with_precondition(self):
        db = DB([done(), {'roomCode': '7-4', 'date': '2026-12-12', 'done': False}], [PREV, GAP])
        run(db)
        self.assertEqual(db.updates[0][2], 'v1')
        self.assertEqual(mirror_writes(db), [('7-4_2026-12-12', '2026-12-10')])

    def test_no_mirror_when_the_room_was_used_after_the_done(self):
        used = stay(checkin='2026-12-10', checkout='2026-12-11')
        db = DB([done()], [PREV, used, GAP])
        run(db)
        self.assertEqual(db.updates, [])

    def test_no_mirror_when_done_is_older_than_previous_departure(self):
        db = DB([done(date='2026-12-06')], [PREV, GAP])
        run(db)
        self.assertEqual(db.updates, [])

    def test_no_mirror_without_a_real_done(self):
        for source in (mirror(date='2026-12-10', frm='2026-12-07'),
                       {'roomCode': '7-4', 'date': '2026-12-10', 'done': True,      # unflagged old marker
                        'updatedAt': at('2026-12-07')},
                       done(done=False)):
            db = DB([source], [PREV, GAP])
            run(db)
            self.assertEqual(mirror_writes(db), [], source)

    def test_no_mirror_without_a_previous_stay(self):
        db = DB([done()], [GAP])
        run(db)
        self.assertEqual(db.updates, [])

    def test_manual_moved_and_removed_days_are_untouched(self):
        target = {'roomCode': '7-4', 'date': '2026-12-12', 'done': False}
        between = {'roomCode': '7-4', 'date': '2026-12-11', 'done': False}
        cases = [[done(), {**target, 'manuallyAdded': True}], [done(), {**target, 'movedTo': '2026-12-13'}],
                 [done(), {**target, 'movedFrom': '2026-12-11'}], [done(), {**target, 'removed': True}],
                 [done(), {**between, 'manuallyAdded': True}], [done(), {**between, 'removed': True}],
                 [done(manuallyAdded=True)], [done(movedFrom='2026-12-09')]]
        for docs in cases:
            db = DB(docs, [PREV, GAP])
            run(db)
            self.assertEqual(db.updates, [], docs)

    def test_cancelled_gap_booking_gets_nothing(self):
        db = DB([done()], [PREV, {**GAP, 'status': 'CANCELLED'}])
        run(db)
        self.assertEqual(db.updates, [])

    def test_future_arrival_is_written_at_any_hour(self):
        db = DB([done(date='2026-12-10')], [PREV, GAP])
        run(db, hour=2)
        self.assertEqual(len(mirror_writes(db)), 1)

    def test_same_day_arrival_only_between_9_and_22(self):
        stays = [stay(checkin='2026-12-05', checkout='2026-12-08'), stay(checkin='2026-12-10', checkout='2026-12-12')]
        for hour, expected in ((2, 0), (8, 0), (9, 1), (21, 1), (22, 0)):
            db = DB([done(date='2026-12-08')], stays)
            run(db, hour=hour)
            self.assertEqual(len(mirror_writes(db)), expected, hour)

    def test_dry_run_lists_the_gap_mirror_and_writes_nothing(self):
        db = DB([done()], [PREV, GAP])
        found = run(db, apply=False)
        self.assertEqual([g['id'] for g in found['gaps']], ['7-4_2026-12-12'])
        self.assertEqual((db.updates, db.logs), ([], []))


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
        self.assertEqual([f['id'] for f in found['stale']], ['7-4_2026-12-11'])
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
