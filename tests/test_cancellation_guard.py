"""A short or damaged answer from MiniHotel must never cancel the calendar."""
import contextlib
import datetime
import io
import os
import sys
import types
import unittest
from unittest import mock

for name in ('requests', 'bs4', 'firebase_admin'):
    sys.modules.setdefault(name, types.ModuleType(name))
sys.modules['bs4'].BeautifulSoup = getattr(sys.modules['bs4'], 'BeautifulSoup', object)
firestore = types.SimpleNamespace(SERVER_TIMESTAMP='now')
sys.modules['firebase_admin'].credentials = getattr(sys.modules['firebase_admin'], 'credentials', object())
sys.modules['firebase_admin'].firestore = getattr(sys.modules['firebase_admin'], 'firestore', firestore)
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import minihotel_reservation_sync as sync  # noqa: E402

TODAY = datetime.datetime.utcnow().date()
IN = lambda days: (TODAY + datetime.timedelta(days=days)).isoformat()


class Doc:
    def __init__(self, rn, status='OK'):
        self.id = rn
        self.reference = rn
        self.data = {'reservationNumber': rn, 'status': status, 'checkin': IN(3), 'checkout': IN(6), 'roomCode': '6-1', 'syncSource': 'minihotel_api'}

    def to_dict(self):
        return dict(self.data)


class Db:
    def __init__(self, docs):
        self.docs, self.updated, self.deleted = docs, [], []

    def collection(self, _):
        db = self

        class Query:
            def where(self, *a):
                return self

            def get(self):
                return db.docs
        return Query()

    def batch(self):
        db = self

        class Batch:
            def update(self, ref, data):
                db.updated.append((ref, data.get('status')))

            def delete(self, ref):
                db.deleted.append(ref)

            def commit(self):
                pass
        return Batch()


def run(stored, answered, env=None):
    db = Db([Doc(f'{n:09d}') for n in range(stored)])
    rows = [{'reservationNumber': f'{n:09d}', 'status': 'OK', 'roomNumber': '', 'checkIn': IN(3)} for n in range(answered)]
    sync.ROOM_MAP = {}
    sync.BLOCKED_CANCELLATIONS = 0
    out = io.StringIO()
    with mock.patch.dict(os.environ, env or {}, clear=False), contextlib.redirect_stdout(out):
        os.environ.pop('ALLOW_MASS_CANCEL', None) if not env else None
        sync.detect_cancellations(db, rows, IN(-7), IN(60))
    cancelled = [r for r, s in db.updated if s == 'CANCELLED']
    return cancelled, sync.BLOCKED_CANCELLATIONS, out.getvalue()


class CancellationGuard(unittest.TestCase):
    def test_ordinary_cancellations_still_happen(self):
        cancelled, blocked, _ = run(stored=100, answered=97)
        self.assertEqual((len(cancelled), blocked), (3, 0))

    def test_half_the_calendar_missing_cancels_nothing(self):
        cancelled, blocked, out = run(stored=100, answered=50)
        self.assertEqual((cancelled, blocked), ([], 50))
        self.assertIn('none were cancelled', out)

    def test_small_hotel_numbers(self):
        self.assertEqual(len(run(stored=10, answered=3)[0]), 7)      # within the minimum of 8
        self.assertEqual(run(stored=20, answered=5)[0], [])          # 15 of 20 gone at once

    def test_a_person_can_confirm_a_real_mass_cancellation(self):
        cancelled, blocked, _ = run(stored=100, answered=50, env={'ALLOW_MASS_CANCEL': '1'})
        self.assertEqual((len(cancelled), blocked), (50, 0))


if __name__ == '__main__':
    unittest.main()
