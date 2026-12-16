"""The MiniHotel sync never cancels, deletes or moves a booking that came from an Airbnb calendar (ical_ documents)."""

import os
import sys
from datetime import datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import minihotel_reservation_sync as sync  # noqa: E402


class Snap:
    def __init__(self, id_, data, store):
        self.id, self._d, self.reference = id_, data, (store, id_)

    def to_dict(self):
        return dict(self._d)


class Query:
    """Filters like the database does, so the sync's own `where` clauses are what protects the document."""

    def __init__(self, store, filters=()):
        self.store, self.filters = store, filters

    def where(self, field, op, value):
        return Query(self.store, self.filters + ((field, op, value),))

    def get(self):
        ok = {"==": lambda a, b: a == b, ">=": lambda a, b: str(a or "") >= b, "<=": lambda a, b: str(a or "") <= b}
        return [Snap(i, d, self.store) for i, d in list(self.store.items())
                if all(ok[op](d.get(f), v) for f, op, v in self.filters)]

    def stream(self):
        return iter(self.get())


class Batch:
    def update(self, ref, data):
        store, i = ref
        store[i].update(data)

    def delete(self, ref):
        store, i = ref
        store.pop(i, None)

    def commit(self):
        pass


class Db:
    def __init__(self, store):
        self.store = store

    def collection(self, name):
        return Query(self.store)

    def batch(self):
        return Batch()


def day(n):
    return (datetime.utcnow().date() + timedelta(days=n)).isoformat()


def ical_doc():
    return {"guest": "Reserved", "roomCode": "abashidze", "checkin": day(2), "checkout": day(5),
            "source": "airbnb", "syncSource": "airbnb_ical", "manualRoom": True, "icalUid": "a@x"}


def test_minihotel_sync_leaves_calendar_bookings_alone():
    # a MiniHotel booking with the same room and dates, which the duplicate cleanup compares against
    store = {"ical_a_x": ical_doc(),
             "007": {"reservationNumber": "007", "roomCode": "abashidze", "checkin": day(2), "checkout": day(5),
                     "status": "OK2", "syncSource": "minihotel_api", "guest": "x"}}
    before = dict(store["ical_a_x"])
    db = Db(store)
    sync.auto_release_conflicting_manualroom(db, [], day(-7), day(60))
    sync.detect_cancellations(db, [], day(-7), day(60))
    sync.cleanup_old_duplicates(db)
    assert store["ical_a_x"] == before
