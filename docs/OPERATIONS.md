# Operations — locked facts for agents

**Host confirmed — do not re-litigate in every session.**

---

## Database access (since 11 Dec 2026) — read before changing any page

- The database and passport storage are closed to the public. Rules live in `firestore.rules`, `storage.rules`, `database.rules.json`; deploy with `firebase deploy --only firestore:rules,storage,database` (test changes first; never reopen a collection to make a page work).
- Guest pages must not read or write Firestore directly: they use guestFind / guestStay / guestData (`shared/server-db.js` gives the same getDoc / setDoc / onSnapshot calls). The cleaner page uses staffData. A new thing a page needs is a new rule in `pipeline-functions/controllers/guestData.js` or `staffData.js`, with a test.
- Admin and pricing pages sign in with Google. Admin list: `shared/admin-auth.js`, `pipeline-functions/lib/adminAccess.js`, `firestore.rules`.
- Passport files: no browser can read, list or write them, and each one is encrypted (AES-256-GCM, key in Secret Manager as `CHECKIN_PHOTO_KEY`). Guests add one through `passportUpload` (current booking only; pictures become JPEG without camera data). The only way to see one is `passportView`, which accepts the owner's own Google sign-in and nothing else, logs every opening and refusal, and sends a watermarked copy. These functions run as their own service account (`passport-vault`), the only one that can read the key. A daily job tries to read passports as an outsider and alerts if anything opens. See docs/DATA_RETENTION.md.
- Scripts use the `FIREBASE_SERVICE_ACCOUNT` GitHub secret. The old local `serviceAccountKey.json` no longer works; on a Mac use `gcloud auth` instead of a key file.
- This repo and its job logs are public: no secrets, no guest names, phones or codes in files or log lines.

## MiniHotel reservation sync

```
cron-job.org  ──workflow_dispatch──►  GitHub Actions: minihotel_reservation_sync.yml
                                              │
                                              ▼
                              minihotel_reservation_sync.py  ──►  Firestore reservations
```

| Question | Answer |
|----------|--------|
| Where does it run? | **cron-job.org** (external scheduler) |
| How often? | **~every 10 minutes** (host setup) |
| What does it call? | GitHub API → `workflow_dispatch` on `MiniHotel Reservation Sync` workflow |
| Script | `minihotel_reservation_sync.py` |
| Secrets | `FIREBASE_SERVICE_ACCOUNT`, `MINIHOTEL_USER`, `MINIHOTEL_PASS`, `MINIHOTEL_HOTEL` in GitHub |

**Wrong advice (never say this):** "Enable scheduled sync in GitHub Actions" as if sync doesn't exist.

**If reservations look stale:** check cron-job.org job history → GitHub Actions run log → script output. Not "add a schedule block" as first step.

Note: `.github/workflows/minihotel_reservation_sync.yml` may also define a GitHub `schedule:` cron as backup; **production cadence is cron-job.org per host.**

---

## Airbnb calendar bookings (apartments not in MiniHotel)

`scripts/airbnb_ical_sync.py`, a step in the same workflow (after the MiniHotel sync, also when that sync fails; never fails the job).

- Feed list: Firestore `config/ical_feeds` = `{feeds: [{roomCode, url}]}`. Change the link there. The links are private: never put one in this repo or a log.
- Writes `reservations/ical_<uid>` with `syncSource: airbnb_ical`; skips "Not available" / "blocked" days.
- A booking that has not ended and left the feed gets `status: CANCELLED` (never deleted); if it returns it is `OK` again. If most coming bookings vanish at once, none is cancelled.
- The MiniHotel sync does not touch these documents (`tests/calm/test_sync_leaves_ical.py`).
- Errors: workflow log + `system_logs` (`controller: AirbnbIcalSync`). Check by hand: `python scripts/airbnb_ical_sync.py --dry-run` (gcloud login).
- Tests: `python3 scripts/test_airbnb_ical_sync.py`.

## Other scheduled jobs

| Job | Trigger |
|-----|---------|
| Pricing engine | cron-job.org → `pricing_engine.yml` |
| Live rates sync (WhatsApp bot prices) | cron-job.org every 15 min → `workflow_dispatch` on `live_rates_sync.yml` (no GitHub `schedule:`). Writes `live_rates/{type}`. Older than 30 min: the bot sends the Booking.com link without a price and alerts the owner at most once an hour (WhatsApp + push). |
| Health monitor | GitHub schedule 2× daily (`health-monitor.yml`) |
| Elevator monitor | cron-job.org every 10-30 min → `workflow_dispatch` on `elevator-monitor.yml` (the GitHub `schedule:` is removed). Alerts when the code has passed `expires_at` + 30 min with no new code: one email per problem, no push. Details: docs/ELEVATOR_APP.md |
| Weekly pricing report | cron-job.org -> `weekly_report.yml` (`workflow_dispatch`, ref main, no GitHub `schedule:`): Sunday 22:10 Tbilisi, and Monday 08:00 as a retry (the marker `pricing_jobs/weekly_<week>` makes a second start harmless). Runs on GitHub because the Claude key is there; the Mac has none, so without a key the review stops and saves nothing. By hand: Actions, Weekly pricing report, `week_to` = last day of the week; `no_send` makes the report without a WhatsApp. |
| Noon price-run check | Google Cloud Scheduler -> `pricingRunWatch` (own codebase `pricingwatch`, folder `pricing-watch-functions/`), :15 and :45 from 12:15 to 21:45 Tbilisi. WhatsApp + push when no good morning price run (GitHub or Mac helper) by 12:00, with the reason (Mac offline / signed out / ...). Deploy by name only: `firebase deploy --only functions:pricingwatch --project sleepy-5c962`. Details: `pricing-watch-functions/README.md` |
| Pipeline unit tests | GitHub on PR / push to `pipeline-functions/` |

---

## Urgent WhatsApp alerts: the push repeats

Only real emergencies are urgent (a guest still locked out after the bot's steps, flooding, security, waiting for someone who did not come, the QR code not updated). They go out once on WhatsApp and as a push, also during the quiet time after the host writes. The push alone is repeated every 10 minutes until the notification is tapped, the host writes in that chat, the guest says it is solved, or one hour has passed. Each of the bot's updates to the guest (at most 3, 20 minutes apart) is one more push, without a new hour. An angry guest is one urgent alert without repeats. Repeats are Cloud Tasks of `whatsappBotWorker` (`{ urgentRepeat }`), no extra function. A tap makes `sw.js` call `whatsappWebhook/alert-seen?t=<random token>`. Opening the admin app from its icon does not stop them.

Urgent pushes go only to the owner's phone: `globals/config` `urgentPushDevice` = the id of its document in `push_subscriptions`. Not set, or that phone no longer subscribed: every registered phone gets them. Normal pushes go to every phone.

## QR code watch

`scripts/elevator-monitor.js` (every 15 minutes) calls `whatsappWebhook/qr-check`. The bot reads only the time of the last update (`globals/elevator_code` and RTDB `/elevator_code/updatedAt`, the newer one counts, like on the check-in page). After 24 hours 31 minutes (`qrWatch.js` `QR_STALE_MS`) the owner gets one urgent alert per stale period (`whatsapp_alert_throttle/qr_stale_<time>`), pushed 5 times in total, 5 minutes apart (`QR_REPEAT`), until it is tapped or a new code comes. When a guest reports a QR problem while the code is old, that guest's normal urgent alert (every 10 minutes, up to one hour) replaces it. The monitor itself only sends its email (30 minutes after `expires_at`).

iPhone web push cannot choose a sound, vibrate, stay on screen or break through Silent mode or a Focus; only the iPhone's own settings can (Settings, Notifications, Maxela; and Focus, Sleep, allowed apps).

## Health monitor — MiniHotel check caveat

`scripts/health-monitor.js` samples `reservations.syncedAt`. A failure like "Last syncedAt ~298h ago" may be:

- cron-job.org paused/failed (check external scheduler), **or**
- `syncedAt` not updated on all reservation writes (field sampling issue)

**First step:** cron-job.org + recent GitHub Actions sync run — not "enable GitHub schedule."

---

## Firebase deploy (pipeline)

```bash
firebase functions:secrets:set ADMIN_ACTION_PASSWORD --project sleepy-5c962
firebase deploy --only functions:pipeline:adminAction,functions:pipeline:guestRegister --project sleepy-5c962
firebase functions:list --project sleepy-5c962 | grep -E 'adminAction|guestRegister|elevator'
```

Callable names in production: **`adminAction`**, **`guestRegister`**.

**Merge the latest main before any functions deploy (all three codebases).** Every `firebase deploy --only functions...`
first runs `scripts/require-latest-main.js` (a `predeploy` step in `firebase.json`). It fetches `origin/main` and **refuses
the deploy** if your copy does not contain everything on it, because an outdated copy would roll the live functions back
and undo fixes made since (security fixes included). Fix: `git fetch origin && git merge origin/main`, run the tests,
deploy again. Being ahead of main is fine. The one deliberate way past it, for a rollback only:
`FORCE_DEPLOY_OUTDATED=yes firebase deploy ...`. The guard only exists in copies that already have this file, so an old
copy (for example a long-lived feature branch) must merge main once before its first deploy, and until then
must not deploy at all.

---

## Live URLs

- Guest: https://app.maxelaapartments.com/checkin-guest.html
- Admin: https://app.maxelaapartments.com/checkin-admin.html

## Family elevator page (`/family?k=KEY`)

A page for family that shows only the elevator code and QR. Kept apart from everything else on purpose.

- Page: `family.html` (one file, loads nothing else; its hosting headers wall it off). Function: `familypage-functions/`
  (codebase `familypage`). Admin card: Elevator tab, "Family link" / "New family link".
- The function runs as `familypage@sleepy-5c962.iam.gserviceaccount.com`. Its only role is `roles/datastore.user` with a
  condition limiting it to the `familypage` Firestore database (the link's key and when it was last opened). It reads the
  code from the open `/elevator_code`, so it needs no other permission. Do not give this account anything else, and do
  not put anything else in that database.
- Deploy: `firebase deploy --only functions:familypage --project sleepy-5c962`. Its database rules:
  `firebase deploy --config firebase.familypage.json --only firestore --project sleepy-5c962`. It has its own settings
  file on purpose: listing a second database in `firebase.json` changes how the main rules are tested and deployed.
- Link seen by the wrong people: press "New family link"; the old one stops at once.
- Tests: `node --test` in `familypage-functions/`; `tests/family-page/`.
