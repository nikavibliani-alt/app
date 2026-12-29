"""Run one after-run task by hand: python scripts/run_task.py <scorecard|twin|twin_compare|weekly|history> <true|false = dry>"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def main(task, dry):
    flag = ["--dry"] if str(dry).lower() == "true" else []
    if task == "scorecard":
        import scorecard_job as m
        return m.main(flag)
    if task == "history":
        import pmslog_daily as m
        return m.main(flag)
    if task == "twin":
        import twin_run as m
        return m.main(flag)
    if task == "twin_compare":
        import twin_run as m
        return m.compare(dry=bool(flag))
    if task == "weekly":
        import weekly_review as m
        return m.main(flag + ["--no-send"])
    if task == "weekly_show":
        import weekly_show as m
        return m.main()
    if task == "manual_probe":
        import manual_probe as m
        return m.main()
    if task == "seasons_migrate":
        import seasons_migrate as m
        return m.main(flag)
    if task == "alert_probe":
        import alert_probe as m
        return m.main()
    if task == "weekly_probe":
        import weekly_probe as m
        return m.main()
    if task == "push_probe":
        import push_probe as m
        return m.main()
    if task == "night_probe":
        import night_probe as m
        return m.main()
    if task == "res_probe":
        import res_probe as m
        return m.main()
    if task == "window_probe":
        import window_probe as m
        return m.main()
    if task == "last_days_probe":
        import last_days_probe as m
        return m.main()
    if task == "small_rooms_probe":
        import small_rooms_probe as m
        return m.main()
    if task == "release_nights":
        import release_nights as m
        return m.main(flag)
    if task == "xcv_now_probe":
        import xcv_now_probe as m
        return m.main()
    if task == "three_weeks_probe":
        import three_weeks_probe as m
        return m.main()
    if task == "three_weeks_probe2":
        import three_weeks_probe2 as m
        return m.main()
    if task == "bigmoves_probe":
        import bigmoves_probe as m
        return m.main()
    if task == "reservations_repair":
        import reservations_repair as m
        return m.main(flag)
    if task == "vis_probe":
        import vis_probe as m
        return m.main()
    if task == "orbe2_test":
        import orbe2_test as m
        return m.main(flag)
    if task == "orbe2_test_undo":
        import orbe2_test as m
        return m.main(flag + ["--undo"])
    if task == "xcv_test_mark":
        import xcv_test_mark as m
        return m.main(flag)
    if task == "new_listing_probe":
        import new_listing_probe as m
        return m.main()
    if task == "raise_audit":
        import raise_audit as m
        return m.main()
    if task == "raise_audit2":
        import raise_audit2 as m
        return m.main()
    if task == "raise_audit3":
        import raise_audit3 as m
        return m.main()
    if task == "code_equiv_probe":
        import code_equiv_probe as m
        return m.main()
    if task == "live_dry":
        import pricing_calm_live as m
        return m.main(["--dry"])
    if task == "xcv_speed_change":
        import xcv_speed_change as m
        return m.main(flag)
    if task == "xcv_speed_undo":
        import xcv_speed_change as m
        return m.main(flag + ["--undo"])
    if task == "jan_feb_compare_probe":
        import jan_feb_compare_probe as m
        return m.main()
    if task == "jan_feb_history_probe":
        import jan_feb_history_probe as m
        return m.main()
    if task == "orbe2_jan_probe":
        import orbe2_jan_probe as m
        return m.main()
    if task == "bookable_probe":
        import bookable_probe as m
        return m.main()
    if task == "scan_dec3":
        import scan_dec3 as m
        return m.main()
    if task == "scan_dec2":
        import scan_dec2 as m
        return m.main()
    if task == "airbnb_lists_probe":
        import airbnb_lists_probe as m
        return m.main()
    if task == "weekly_job":
        import weekly_job as m
        os.environ["DRY"] = "true" if flag else "false"
        return m.main()
    if task == "quiet_dates_change":
        import quiet_dates_change as m
        return m.main(flag)
    if task == "quiet_dates_undo":
        import quiet_dates_change as m
        return m.main(flag + ["--undo"])
    if task == "scan_dec13":
        import scan_dec13 as m
        return m.main()
    if task == "mac_runs_probe":
        import mac_runs_probe as m
        return m.main()
    if task == "scan_dec":
        import scan_dec as m
        return m.main()
    if task == "live_rates_show":
        import live_rates_show as m
        return m.main()
    if task == "morning_check2":
        import morning_check2 as m
        return m.main()
    if task == "morning_check":
        import morning_check as m
        return m.main()
    if task == "holiday_ranges_change":
        import holiday_ranges_change as m
        return m.main(flag)
    if task == "holiday_ranges_undo":
        import holiday_ranges_change as m
        return m.main(flag + ["--undo"])
    if task == "raise_rules_probe":
        import raise_rules_probe as m
        return m.main()
    if task == "ideas_cleanup":
        import ideas_logic_cleanup as m
        return m.main(flag)
    raise SystemExit(f"unknown task {task}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "true")
