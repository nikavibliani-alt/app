"""
The weekly pricing review as its own job, started on GitHub (where the Claude key is) by cron-job.org, not on the Mac.

  python scripts/weekly_job.py                      # the week that ends today (Sunday 22:10 is the planned time)
  WEEK_TO=2026-12-27 python scripts/weekly_job.py   # a past week, by hand
  NO_SEND=true  ...                                 # make the report but send no WhatsApp
  DRY=true      ...                                 # only look at the numbers: no AI call, nothing saved, nothing marked

The marker pricing_jobs/weekly_<week> (the same one after_run.py uses) keeps it from running twice. It is set only when the review was made.
Without a Claude key the review stops and the week stays open: nothing is saved (a numbers-only report used to count as done and block the real one).
Prints counts only.
"""
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import pricing_shadow as ps  # noqa: E402
import after_run  # noqa: E402


def main(db=None, now=None, env=os.environ, review=None):
    now = now or datetime.now(ps.TBILISI).replace(tzinfo=None)
    if env.get("WEEK_TO"):
        now = datetime.fromisoformat(env["WEEK_TO"][:10] + "T23:59:00")
    db = db or ps.init_db()
    if review is None:
        import weekly_review
        review = weekly_review.main
    key = after_run.week_key(now)
    args = ["--dry"] if str(env.get("DRY")).lower() == "true" else (["--no-send"] if str(env.get("NO_SEND")).lower() == "true" else [])
    if "--dry" in args:
        review(args, db=db, now=now, env=env)
        return {"done": True, "week": key}
    ref = after_run.marker(db, f"weekly_{key}")
    if ref.get().exists:
        print(f"Weekly review {key} is already made.")
        return {"skipped": True, "week": key}
    ok = after_run.attempt("weekly", lambda: review(args, db=db, now=now, env=env))
    if ok:
        ref.set({"done_at": now.isoformat(), "property_id": "maxela"})
    print(f"Weekly job {key}: {'made' if ok else 'NOT made, the week stays open'}")
    return {"done": bool(ok), "week": key}


if __name__ == "__main__":
    out = main()
    sys.exit(0 if out.get("done") or out.get("skipped") else 1)
