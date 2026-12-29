"""The weekly review as its own job on GitHub (where the Claude key is): once a week, a marker keeps it from running twice, a failure leaves the week open."""
import os
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import weekly_job as wj  # noqa: E402
from test_pmslog import DB  # noqa: E402

SUNDAY = datetime(2026, 10, 18, 22, 10)          # 18 Oct 2026 is a Sunday: the week 12-18 Oct is 2026-W42


def test_it_makes_the_week_once_and_marks_it():
    db, calls = DB(), []
    r = wj.main(db=db, now=SUNDAY, env={}, review=lambda args, **kw: calls.append((args, kw["now"])))
    assert r == {"done": True, "week": "2026-W42"} and len(calls) == 1 and calls[0][0] == []
    assert db.store["pricing_jobs"]["weekly_2026-W42"]["done_at"]
    assert wj.main(db=db, now=SUNDAY, env={}, review=lambda *a, **k: calls.append("again")) == {"skipped": True, "week": "2026-W42"}
    assert len(calls) == 1


def test_a_failure_or_a_missing_key_leaves_the_week_open_for_the_next_try():
    db = DB()

    def no_key(args, **kw):
        raise SystemExit("no AI key here")

    def boom(args, **kw):
        raise RuntimeError("x")
    assert wj.main(db=db, now=SUNDAY, env={}, review=no_key) == {"done": False, "week": "2026-W42"}
    assert wj.main(db=db, now=SUNDAY, env={}, review=boom) == {"done": False, "week": "2026-W42"}
    assert not db.store.get("pricing_jobs")


def test_a_past_week_by_hand_and_no_send_are_passed_on():
    db, calls = DB(), []
    r = wj.main(db=db, now=datetime(2026, 10, 25, 9, 0), env={"WEEK_TO": "2026-10-18", "NO_SEND": "true"}, review=lambda args, **kw: calls.append((args, kw["env"].get("WEEK_TO"))))
    assert r["week"] == "2026-W42" and calls == [(["--no-send"], "2026-10-18")]


def test_a_dry_run_looks_at_the_numbers_and_marks_nothing():
    db, calls = DB(), []
    r = wj.main(db=db, now=SUNDAY, env={"DRY": "true"}, review=lambda args, **kw: calls.append(args))
    assert calls == [["--dry"]] and not db.store.get("pricing_jobs") and r["done"] is True
