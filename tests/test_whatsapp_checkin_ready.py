"""Room-ready fallback (whatsapp_checkin_ready.py): which rooms get the message.

Run: python3 -m unittest tests/test_whatsapp_checkin_ready.py
"""

import datetime
import os
import sys
import types
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

# The script imports these at module level; the tested function needs neither.
for _name in ('requests', 'firebase_admin'):
    if _name not in sys.modules:
        try:
            __import__(_name)
        except ImportError:
            sys.modules[_name] = types.ModuleType(_name)
if not hasattr(sys.modules['firebase_admin'], 'credentials'):
    sys.modules['firebase_admin'].credentials = types.ModuleType('firebase_admin.credentials')
    sys.modules['firebase_admin'].firestore = types.ModuleType('firebase_admin.firestore')

import whatsapp_checkin_ready as wcr  # noqa: E402


class RoomReadyExclusionTest(unittest.TestCase):
    def test_orbeliani_vgl_xcv_excluded(self):
        for code in ('orb-1', 'orb-2', 'orb-3', 'vgl-st1', 'vgl-st2', 'vgl-ap3', 'vgl-ap4',
                     'xcv-1', 'xcv-2', 'XCV-1', ' vgl-ap4 '):
            self.assertTrue(wcr.room_ready_excluded(code), code)

    def test_shartava_and_freedom_square_still_get_it(self):
        for code in ('0-1', '0-5', '6-2', '6-3', '7-4', 'tab-1', 'tab-2', 'tab-3'):
            self.assertFalse(wcr.room_ready_excluded(code), code)

    def test_empty(self):
        self.assertFalse(wcr.room_ready_excluded(''))
        self.assertFalse(wcr.room_ready_excluded(None))



class RoomReadyCutoffTest(unittest.TestCase):
    """Owner, 30 Dec 2026: only 11:00-15:00 Tbilisi time (GitHub often starts this job hours late, even after midnight)."""

    def run_at(self, hour, minute=0):
        now = datetime.datetime(2027, 2, 10, hour, minute)
        db = mock.MagicMock()
        db.collection.return_value.where.return_value.stream.return_value = []
        with mock.patch.object(wcr, 'tbilisi_now', return_value=now), \
                mock.patch.object(wcr, 'init_firestore', return_value=db) as init, \
                mock.patch.object(wcr, 'send_whatsapp_text') as send:
            wcr.main()
        self.assertFalse(send.called)
        return init.called

    def test_outside_11_to_15_nothing_is_read_or_sent(self):
        for hour, minute in ((15, 0), (19, 30), (22, 30), (23, 59), (0, 0), (1, 21), (9, 0), (10, 59)):
            self.assertFalse(self.run_at(hour, minute), (hour, minute))

    def test_from_11_to_15_runs_as_before(self):
        for hour, minute in ((11, 0), (12, 0), (14, 59)):
            self.assertTrue(self.run_at(hour, minute), (hour, minute))


class RoomReadyBookingTest(unittest.TestCase):
    """30 Dec 2026: a cancelled guest's old form was the only WhatsApp form of the unit. Invented data."""

    LIVE = {'reservationNumber': '009000001', 'guest': 'Test Guest', 'roomCode': '6-2', 'status': 'OK2',
            'syncedAt': datetime.datetime(2027, 2, 10, 7, 30, tzinfo=datetime.timezone.utc)}
    CANCELLED = {**LIVE, 'reservationNumber': '009000005', 'guest': 'Cancelled Guest', 'status': 'CANCELLED'}
    FORM = {'name': 'Test Guest', 'contact': '995500000000', 'matchedReservationId': '009000001_001'}
    OLD_FORM = {'name': 'Cancelled Guest', 'contact': '995500000005', 'matchedReservationId': '009000005_001'}

    def sent_to(self, reservations, forms):
        def docs(rows):
            return [mock.MagicMock(to_dict=mock.MagicMock(return_value=r)) for r in rows]
        query = {}
        for name, rows in (('reservations', reservations), ('checkin_guests', forms), ('whatsapp_messages', [])):
            q = mock.MagicMock()
            q.where.return_value = q
            q.limit.side_effect = lambda n, rows=rows: mock.MagicMock(stream=lambda: docs(rows[:n]))
            q.stream.side_effect = lambda rows=rows: docs(rows)
            query[name] = q
        hk = mock.MagicMock()
        hk.document.return_value.get.return_value = mock.MagicMock(exists=True, to_dict=lambda: {'done': True})
        query['hk_status'] = hk
        db = mock.MagicMock()
        db.collection.side_effect = lambda name: query[name]
        with mock.patch.object(wcr, 'tbilisi_now', return_value=datetime.datetime(2027, 2, 10, 12, 0)), \
                mock.patch.object(wcr, 'init_firestore', return_value=db), \
                mock.patch.object(wcr, 'write_message_record'), \
                mock.patch.object(wcr, 'send_whatsapp_text', return_value={'messages': [{'id': 'x'}]}) as send:
            wcr.main()
        return [c.args[0] for c in send.call_args_list]

    def test_live_guest_gets_it(self):
        self.assertEqual(self.sent_to([self.LIVE], [self.FORM]), ['995500000000'])

    def test_cancelled_guest_never_gets_it(self):
        self.assertEqual(self.sent_to([self.CANCELLED, self.LIVE], [self.OLD_FORM]), [])

    def test_both_forms_only_the_live_guest(self):
        self.assertEqual(self.sent_to([self.CANCELLED, self.LIVE], [self.OLD_FORM, self.FORM]), ['995500000000'])

    def test_booking_data_older_than_6_hours_or_without_a_time(self):
        old = {**self.LIVE, 'syncedAt': datetime.datetime(2027, 2, 10, 1, 59, tzinfo=datetime.timezone.utc)}
        self.assertEqual(self.sent_to([old], [self.FORM]), [])
        self.assertEqual(self.sent_to([{**self.LIVE, 'syncedAt': None}], [self.FORM]), [])
        limit = {**self.LIVE, 'syncedAt': datetime.datetime(2027, 2, 10, 2, 0, tzinfo=datetime.timezone.utc)}
        self.assertEqual(self.sent_to([limit], [self.FORM]), ['995500000000'])


if __name__ == '__main__':
    unittest.main()
