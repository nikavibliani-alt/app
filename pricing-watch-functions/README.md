# pricing-watch-functions: the noon price-run alert

One small Cloud Function, `pricingRunWatch`, in its **own codebase** (`pricingwatch` in `firebase.json`).
Deploying it never touches the WhatsApp bot, the pipeline functions or the Tuya functions.

## What it does

Google's timer starts it at :15 and :45 from 12:15 to 21:45, Tbilisi time. Nothing runs at night.

It looks for a **good morning price run today**: the first run after 09:00 (`main_run`), not failed, in `pricing_calm_runs`.
GitHub runs and Mac helper runs are the same records, so both count. A failed run and a cancellation-only run do not.

If there is none:

| What | When |
|---|---|
| WhatsApp (the `owner_alert` template) plus an urgent push | the first time today |
| Push only | a reminder about every 4 hours, at most 3 a day |
| One push, "Prices are running again" | when the morning run finally comes after an alert |

The message says **why** the Mac did not run, from `mac_runner/status`:

- The Mac is offline (last seen ...)
- The Mac is on, but MiniHotel is signed out since ... / shows the human check since ...
- The Mac is on, but Chrome is not answering or the MiniHotel add-on is off / MiniHotel is not open in Chrome / MiniHotel could not be reached
- The Mac is on and signed in, but no morning price run was saved (with the time of its last price run)
- There is no sign of the Mac helper

A run that is in progress at the first check is waited for once. The day's memory is `pricing_run_watch/state`
(written only by this function; no Firestore rules change is needed). A new day starts clean.

It reads `pricing_calm_runs`, `mac_runner/status` and `globals/config` (`ownerPhone`, `urgentPushDevice`). It changes no prices.

## Deploy (by hand, by its own name)

From a copy of the repo that has merged the latest `origin/main` (the deploy guard refuses otherwise):

```
git fetch origin
git merge origin/main
cd pricing-watch-functions && npm ci && npm test && cd ..
firebase deploy --only functions:pricingwatch --project sleepy-5c962
```

Use `functions:pricingwatch` exactly. Not `--only functions` (that deploys every codebase, the bot included) and not `functions:whatsapp`.

The first deploy may print that it is giving the new function access to the secrets `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`,
`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Those are the ones the bot already uses; say yes.

## Check that it works

- Firebase console, Functions: `pricingRunWatch`, region `europe-west1`, with a Cloud Scheduler job.
- Logs at the next :15 or :45 show `pricing run watch: nothing to send` while the morning run is done, and a line starting
  `pricing run watch: alert` when it sends. The logs hold no phone numbers and no guest data.

## Take it away again

`firebase functions:delete pricingRunWatch --region europe-west1 --project sleepy-5c962` removes only this function.

## Tests

`npm test` (48 tests): the decision logic, a replay of the real 23, 24 and 25 Dec run records, the senders, and one full check
with a stand-in database.

`senders.js` is a small copy of the owner-alert and push code in `whatsapp-functions` (`ownerAlert.js`, `ownerPush.js`), kept on purpose so this
function deploys on its own. If the owner-alert template or the push format changes there, change it here too.
