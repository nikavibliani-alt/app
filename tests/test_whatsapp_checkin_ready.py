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


if __name__ == '__main__':
    unittest.main()
