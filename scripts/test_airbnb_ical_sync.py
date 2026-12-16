"""Offline tests: python3 scripts/test_airbnb_ical_sync.py (no Firebase, no network). Invented data only."""
import contextlib
import datetime
import io
import unittest

import airbnb_ical_sync as m

TODAY = datetime.date(2026, 12, 17)
FEED_URL = 'https://calendar.invalid/ical/secret-token.ics'


def event(uid, start, end, summary='Reserved', value=';VALUE=DATE'):
    return (f'BEGIN:VEVENT\r\nDTSTART{value}:{start}\r\nDTEND{value}:{end}\r\n'
            f'SUMMARY:{summary}\r\nUID:{uid}\r\nEND:VEVENT\r\n')


def calendar(*events):
    return 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + ''.join(events) + 'END:VCALENDAR\r\n'


class ParserTests(unittest.TestCase):
    def test_date_only(self):
        self.assertEqual(m.parse_ical(calendar(event('a@x', '20261217', '20261220'))),
                         [{'uid': 'a@x', 'checkin': '2026-12-17', 'checkout': '2026-12-20', 'summary': 'Reserved'}])

    def test_date_time_utc_becomes_the_tbilisi_date(self):
        got = m.parse_ical(calendar(event('a@x', '20261217T100000Z', '20261220T210000Z', value='')))
        self.assertEqual((got[0]['checkin'], got[0]['checkout']), ('2026-12-17', '2026-12-21'))

    def test_date_time_with_zone_keeps_its_own_date(self):
        got = m.parse_ical(calendar(event('a@x', '20261217T140000', '20261220T110000', value=';TZID=Asia/Tbilisi')))
        self.assertEqual((got[0]['checkin'], got[0]['checkout']), ('2026-12-17', '2026-12-20'))

    def test_folded_lines_are_joined(self):
        text = calendar(event('abc123-very-long\r\n -uid@x', '20261217', '20261220', summary='Reser\r\n\tved'))
        got = m.parse_ical(text)
        self.assertEqual((got[0]['uid'], got[0]['summary']), ('abc123-very-long-uid@x', 'Reserved'))

    def test_not_available_and_blocked_are_skipped(self):
        text = calendar(event('a@x', '20261217', '20261220', 'Airbnb (Not available)'),
                        event('b@x', '20261221', '20261222', 'Blocked'),
                        event('c@x', '20261223', '20261224'))
        self.assertEqual([e['uid'] for e in m.parse_ical(text)], ['c@x'])

    def test_broken_events_are_skipped(self):
        text = calendar(event('', '20261217', '20261220'), event('b@x', 'soon', '20261220'),
                        event('c@x', '20261220', '20261220'))
        self.assertEqual(m.parse_ical(text), [])

    def test_something_that_is_not_a_calendar_is_an_error(self):
        for text in ('<html>blocked</html>', 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n'):
            with self.assertRaises(ValueError):
                m.parse_ical(text)


class Snap:
    def __init__(self, doc_id, data):
        self.id, self._data, self.exists = doc_id, data, data is not None

    def to_dict(self):
        return None if self._data is None else dict(self._data)


class Ref:
    def __init__(self, db, coll, doc_id):
        self.db, self.coll, self.id = db, coll, doc_id

    def get(self):
        return Snap(self.id, self.db.data.get(self.coll, {}).get(self.id))

    def set(self, data, merge=False):
        assert merge, 'always merge'
        self.db.writes.append((self.id, data))
        self.db.data.setdefault(self.coll, {}).setdefault(self.id, {}).update(data)


class Coll:
    def __init__(self, db, name, filters=()):
        self.db, self.name, self.filters = db, name, filters

    def document(self, doc_id):
        return Ref(self.db, self.name, doc_id)

    def where(self, field, op, value):
        assert op == '=='
        return Coll(self.db, self.name, self.filters + ((field, value),))

    def stream(self):
        for doc_id, data in list(self.db.data.get(self.name, {}).items()):
            if all(data.get(f) == v for f, v in self.filters):
                yield Snap(doc_id, data)

    def add(self, data):
        self.db.logs.append(data)


class DB:
    def __init__(self, reservations=None, feeds=True):
        self.data = {'reservations': dict(reservations or {}),
                     'config': {'ical_feeds': {'feeds': [{'roomCode': 'abashidze', 'url': FEED_URL}]}} if feeds else {},
                     'properties': {'p1': {'shortCode': 'abashidze'}}}
        self.writes, self.logs = [], []

    def collection(self, name):
        return Coll(self, name)


def booking(checkin, checkout, **extra):
    return {'guest': 'Reserved', 'checkin': checkin, 'checkout': checkout, 'roomCode': 'abashidze',
            'source': 'airbnb', 'icalUid': 'x', **extra}


def run(db, text, apply=True):
    fetch = text if callable(text) else (lambda url: text)
    with contextlib.redirect_stdout(io.StringIO()) as out:
        result = m.run(db, fetch, TODAY, apply=apply, server_time='NOW')
    return result, out.getvalue()


class SyncTests(unittest.TestCase):
    def test_new_booking_gets_the_old_import_fields(self):
        db = DB()
        run(db, calendar(event('ab.c@airbnb.com', '20261221', '20261229')))
        self.assertEqual(db.data['reservations']['ical_ab_c_airbnb_com'], {
            'guest': 'Reserved', 'checkin': '2026-12-21', 'checkout': '2026-12-29', 'roomCode': 'abashidze',
            'propertyId': 'p1', 'source': 'airbnb', 'icalUid': 'ab.c@airbnb.com', 'currency': 'GEL', 'price': 0,
            'manualRoom': True, 'syncSource': 'airbnb_ical', 'updatedAt': 'NOW', 'createdAt': 'NOW'})

    def test_unchanged_booking_is_not_written_again(self):
        db = DB()
        text = calendar(event('a@x', '20261221', '20261229'))
        run(db, text)
        db.writes.clear(); db.logs.clear()
        run(db, text)
        self.assertEqual((db.writes, db.logs), ([], []))

    def test_old_import_doc_is_taken_over_keeping_its_price_and_created_time(self):
        db = DB({'ical_a_x': booking('2026-12-21', '2026-12-29', price=300, createdAt='OLD')})
        run(db, calendar(event('a@x', '20261221', '20261230')))
        d = db.data['reservations']['ical_a_x']
        self.assertEqual((d['checkout'], d['syncSource'], d['price'], d['createdAt']),
                         ('2026-12-30', 'airbnb_ical', 300, 'OLD'))

    def test_future_booking_gone_from_the_feed_is_cancelled_not_deleted(self):
        db = DB({'ical_gone': booking('2026-12-25', '2026-12-28'),
                 'ical_past': booking('2026-12-01', '2026-12-05'),
                 'ical_leaves_today': booking('2026-12-15', '2026-12-17'),
                 '007': booking('2026-12-25', '2026-12-28'),
                 'ical_other_room': booking('2026-12-25', '2026-12-28', roomCode='elsewhere')})
        run(db, calendar(event('a@x', '20261218', '20261219')))
        statuses = {k: v.get('status') for k, v in db.data['reservations'].items() if k != 'ical_a_x'}
        self.assertEqual(statuses, {'ical_gone': 'CANCELLED', 'ical_past': None, 'ical_leaves_today': None,
                                    '007': None, 'ical_other_room': None})

    def test_cancelled_booking_that_returns_is_live_again(self):
        db = DB()
        text = calendar(event('a@x', '20261221', '20261229'))
        run(db, text)
        run(db, calendar())
        self.assertEqual(db.data['reservations']['ical_a_x']['status'], 'CANCELLED')
        run(db, text)
        self.assertEqual(db.data['reservations']['ical_a_x']['status'], 'OK')

    def test_booking_cancelled_by_a_person_stays_cancelled(self):
        db = DB({'ical_a_x': booking('2026-12-21', '2026-12-29', status='CANCELLED')})
        run(db, calendar(event('a@x', '20261221', '20261229')))
        self.assertEqual(db.data['reservations']['ical_a_x']['status'], 'CANCELLED')

    def test_most_bookings_vanishing_at_once_cancels_nothing(self):
        db = DB({f'ical_{i}': booking('2026-12-25', '2026-12-28') for i in range(3)})
        run(db, calendar())
        self.assertEqual(db.writes, [])
        self.assertEqual(db.logs[0]['status'], 'warn')

    def test_a_failed_download_changes_nothing_and_never_shows_the_link(self):
        def boom(url):
            raise RuntimeError(f'403 for url: {url}')
        db = DB({'ical_a_x': booking('2026-12-21', '2026-12-29')})
        _, out = run(db, boom)
        self.assertEqual(db.writes, [])
        self.assertEqual(db.logs[0]['status'], 'error')
        self.assertNotIn('secret-token', out + str(db.logs))

    def test_a_link_saved_wrongly_is_never_shown(self):
        db = DB()
        def boom(url):
            raise ValueError("unknown url type: 'calendar.invalid/ical/secret-token.ics'")
        _, out = run(db, boom)
        self.assertNotIn('secret-token', out + str(db.logs))

    def test_dry_run_writes_nothing(self):
        db = DB({'ical_gone': booking('2026-12-25', '2026-12-28')})
        result, _ = run(db, calendar(event('a@x', '20261221', '20261229')), apply=False)
        self.assertEqual([c['id'] for c in result], ['ical_a_x', 'ical_gone'])
        self.assertEqual((db.writes, db.logs), ([], []))

    def test_no_feed_list_does_nothing(self):
        db = DB(feeds=False)
        run(db, calendar(event('a@x', '20261221', '20261229')))
        self.assertEqual(db.writes, [])

    def test_main_never_fails_the_workflow(self):
        def boom():
            raise RuntimeError('no credentials')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(m.main([], init=boom), 0)


if __name__ == '__main__':
    unittest.main()
