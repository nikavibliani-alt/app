# whatsapp-functions

WhatsApp (Meta) guest messaging. Firebase Functions codebase id `whatsapp`,
deployed independently from `tuya-functions/` (`default`) and
`pipeline-functions/` (`pipeline`).

Split out of `tuya-functions/` — that codebase is reserved for Tuya
smart-lock integration and these functions have nothing to do with locks.
See `tuya-functions/README.md` for the prior history.

## Current exports

| Export | Type | Notes |
|---|---|---|
| `whatsappWebhook` | `onRequest` (HTTPS) | Meta WhatsApp inbound webhook — GET for Meta's verification handshake. POST: persists the inbound message, handles coexistence owner echoes, and — unless the kill switch is off — batches the message into `whatsapp_pending/{phone}` and enqueues a debounced Cloud Task. Returns 200 immediately; it never calls Claude or waits on a timer itself. |
| `whatsappBotWorker` | `onRequest` (HTTPS, Cloud Tasks target only) | The deferred worker. Runs after the debounce delay, resolves the effective bot mode, calls Claude with the batched messages + mode context, sends the reply, and writes escalation alerts. Not publicly invokable — see "Cloud Tasks setup" below. |
| `roomReadyNotification` | `onDocumentWritten` on `hk_status/{docId}` | Sends a WhatsApp "room ready" template message via the Meta Cloud API when `done` flips to `true`, deduped via `whatsapp_messages`. |
| `summarizeGuestConversation` | `onDocumentWritten` on `reservations/{docId}` | Once per checkout (after the checkout day ends in Tbilisi, reservation not cancelled), summarizes that stay onto `whatsapp_checkout_summaries/{reservationNumber}` and as the latest summary in `whatsapp_guests/{phone}.summary`. Never deletes messages. See "Post-checkout summary" below. |

`whatsappWebhook` needs `WEBHOOK_VERIFY_TOKEN`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`,
`ANTHROPIC_API_KEY` (the last one currently unused there but kept for parity).
`whatsappBotWorker` needs its own copies of `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`,
`ANTHROPIC_API_KEY`. `roomReadyNotification` needs `META_ACCESS_TOKEN` and
`META_PHONE_NUMBER_ID`. `summarizeGuestConversation` needs `ANTHROPIC_API_KEY`.

## Bot modes / kill switch (`globals/config`)

All fields live on the single Firestore doc `globals/config` (merge writes; the
admin "Bot Settings" panel in `checkin-admin.html` edits this doc):

| Field | Type | Default | Meaning |
|---|---|---|---|
| `aiBotEnabled` | boolean | `true` | Hard kill switch. `false` → the bot never calls Claude and never replies to guests; the inbound message is still saved and a `whatsapp_alerts` doc (`reason: "bot_paused"`) is written. |
| `botMode` | `"available" \| "away" \| "night" \| "auto"` | `"available"` | See resolution below. |
| `botResponseDelay` | number (seconds) | `20` | Debounce delay before the worker runs, in `available` mode (and in `auto` mode when not in the night window). Away/night always debounce at `min(botResponseDelay, 3)`s instead, so bursts still batch without making the guest wait. |
| `ownerPhone` | string | `''` | Digits-only or E.164 WhatsApp number for owner alerts and the night-mode contact line. |
| `nightStart` / `nightEnd` | number (0-23) | `22` / `9` | Tbilisi-local night window for `botMode: "auto"`. Supports wrap-around (`22 → 9` = 10pm-9am). If equal, auto-night is disabled (always resolves to `available`). |
| `ownerSilenceWindowMinutes` | number (minutes) | `30` | How long after the owner's most recent WhatsApp message the bot treats a short guest follow-up ("okay", "thanks") as already resolved and stays silent — see "Owner silence" below. |

Effective mode resolution (`resolveEffectiveMode` in `index.js`):
1. `aiBotEnabled === false` → bot silent (checked separately, before mode resolution).
2. `botMode === "away"` → `away`.
3. `botMode === "night"` → `night`.
4. `botMode === "auto"` → `night` when the current Tbilisi hour falls in `[nightStart, nightEnd)` (wrap-around aware), else `available`.
5. `botMode === "available"` (or anything else) → `available`.

Each effective mode injects extra context into the system prompt (away/night
tell the guest not to expect an instant human reply; available mode tells the
model to defer to a `Host:`-prefixed message already in the conversation
history, which comes from a coexistence owner echo — see below).

## Message batching / Cloud Tasks worker

The webhook must return fast and must not `await` long delays, so replies are
handled by a **Cloud Tasks deferred worker** instead of a timer inside the
request handler:

1. `whatsappWebhook` saves the inbound message, then upserts
   `whatsapp_pending/{phone}` in a transaction — `arrayUnion`s the new message
   text into `messages`, rotates a random `batchToken`, and bumps
   `lastMessageAt` (`batchStartedAt` is set once, on first create).
2. It enqueues a Cloud Task targeting `whatsappBotWorker` with
   `{ phone, batchToken }`, scheduled `botResponseDelay` (or the away/night
   3s cap) seconds out, then returns 200.
3. If another message arrives before the task fires, step 1 rotates the
   token again — the earlier task still fires, sees a stale `batchToken`
   against the (now newer) `whatsapp_pending` doc, and exits as a no-op.
   Only the task scheduled by the *last* message in a burst does real work.
4. `whatsappBotWorker` combines `pending.messages` into one guest turn,
   builds the last ~15 messages of history (owner echoes become an
   `assistant` turn prefixed `"Host: "`), calls Claude with the mode context
   appended to `SYSTEM_PROMPT`, strips `[VIDEO:id]` / `[ESCALATE]`, sends the
   reply, saves it, writes escalation alerts if needed, and deletes
   `whatsapp_pending/{phone}` (only if the token still matches).
5. Before replying, in **every mode** (not only `available`), the worker checks
   whether an owner echo (`role: "owner"`) landed in
   `whatsapp_conversations/{phone}/messages` since the batch started — if so,
   it deletes the pending doc and stays silent instead of double-answering.
   This is on top of the webhook already dropping the pending batch the
   instant an owner echo arrives (`clearPendingForPhone`) — belt and braces,
   since the two run at different times relative to a debounced task.

## Owner silence (`ownerSilence.js`)

Real incident this guards against: Away mode -> guest asked to move to a
city-view apartment -> bot correctly escalated -> the owner replied "not
possible" from the WhatsApp Business app -> the guest said "okay" -> the bot
invented Tbilisi viewpoint tips instead of staying quiet. `ownerSilence.js`
(unit-tested in `ownerSilence.test.js`) implements the fix, applied in the
worker in this order, before ever calling Claude:

1. **Owner-since-batch-start** (all modes): if `role: "owner"` landed in the
   conversation since this batch started, stay silent — the standard case,
   covered by a dedicated Firestore query so it's reliable at any history depth.
2. **Owner continuation silence** (`findMostRecentOwnerMessage` +
   `ownerSilenceWindowMinutes`): scans the last 15 messages for the most
   recent `role: "owner"` message, even if it isn't the directly preceding
   turn. If it's within `ownerSilenceWindowMinutes` (default 30) and the
   guest's current message is a short acknowledgement, stay silent.
3. **Short acknowledgement after the immediately preceding turn**
   (`shouldStaySilentFromHistory`): if the guest's message is just "okay" /
   "thanks" / similar right after an `owner` or `assistant` turn that already
   closed the topic, stay silent — this doesn't require the time window above.
4. **`[SILENT]` tag** (`isSilentAiReply`): the system prompt asks Claude to
   reply with only `[SILENT]` when the history already shows the host
   answered, or the guest's question is explicitly out of scope (see
   "Outside-topic questions" below). Detected before any other tag stripping —
   a reply carrying it is never sent to WhatsApp.

`isShortAcknowledgement` is intentionally strict (a fixed word list, max 48
chars) so the bot never mistakes a real new question for a closed topic.

### Cloud Tasks setup (one-time, manual — not run by this repo)

This repo implements the enqueue client (`enqueueBotWorker` in `index.js`),
the worker function, and (via `invoker:` on `whatsappBotWorker`) the Cloud
Run Invoker IAM binding itself — that part is now self-healing on every
deploy. The queue and the invoker service account are still real GCP
infrastructure that need to be created once per project, outside this repo:

```bash
# 1. Create the queue (europe-west1, matching the functions' region)
gcloud tasks queues create whatsapp-bot-debounce \
  --location=europe-west1 \
  --project=sleepy-5c962

# 2. Create (or reuse) a service account Cloud Tasks will use to sign the
#    OIDC token it sends with each task request
gcloud iam service-accounts create whatsapp-tasks-invoker \
  --project=sleepy-5c962 \
  --display-name="Cloud Tasks invoker for whatsappBotWorker"
```

That's the only manual, one-time step now. The Cloud Run Invoker binding on
`whatsappBotWorker` itself is **no longer a manual `gcloud` step** — the
function is declared with `invoker:
'whatsapp-tasks-invoker@sleepy-5c962.iam.gserviceaccount.com'` directly in
`index.js`, so `firebase deploy` (re-)applies that exact IAM binding itself
on every deploy. This is why the binding kept disappearing before: with
`invoker: 'private'`, Firebase doesn't manage any invoker principal at all,
so a manually-added `gcloud run services add-iam-policy-binding` grant was
invisible to deploy's own reconciliation and got wiped on the next deploy.
Pinning the service account by name in code fixes that permanently — no
post-deploy `gcloud` command needed anymore.

`whatsappWebhook` needs two deploy-time params so it knows the worker's URL
and which service account to sign task tokens with — `firebase deploy` will
prompt for these interactively if left unset.

Then set the params either by answering the `firebase deploy` prompts, or by
creating `whatsapp-functions/.env.whatsapp` with:

```
WHATSAPP_BOT_WORKER_URL=https://<the deployed whatsappBotWorker Cloud Run URL>
WHATSAPP_TASKS_INVOKER_SA=whatsapp-tasks-invoker@sleepy-5c962.iam.gserviceaccount.com
```

The worker URL is only known after the first deploy (2nd-gen functions get a
generated Cloud Run URL), so the intended order is: deploy once with the
params left blank (the webhook will log and no-op on enqueue until this is
set), copy the printed `whatsappBotWorker` URL, fill in `.env.whatsapp`, then
redeploy.

Also watch for a **missing Firestore composite index** error in the worker's
logs the first time it runs in `available` mode — the owner-echo freshness
check (`where('role','==','owner').where('timestamp','>=',...)` on
`whatsapp_conversations/{phone}/messages`) needs a composite index that
Firestore will offer to auto-create via a link in that error.

## Coexistence owner echoes

When WhatsApp Business Coexistence is enabled, messages the owner sends from
the official WhatsApp Business app arrive on the webhook as echoes (this repo
checks `value.smb_message_echoes`, falling back to `value.message_echoes` —
the exact field name wasn't independently verifiable from this environment,
so confirm against a live payload before relying on it). Echoes are saved as
`role: "owner"` messages, never enqueue a bot reply, and — in every mode —
immediately clear (`clearPendingForPhone`) any debounced bot batch already
queued for that guest, so a slow Away/Night debounce can't fire after the
owner has taken over. Without any of this, the "let a human answer first"
behavior can't detect that the owner already replied.

## Hour-dependent scenarios

The worker injects `CURRENT_TBILISI_HOUR: {0-23}` (via the existing
`tbilisiHour()` helper) into the system-prompt guest-context block on every
call, alongside guest name/room/dates. It's used by "apartment was not
cleaned properly" (cleaning staff availability, 10:00-19:00 vs after hours).

Check-in timing is computed in code, not left to the model (`stayRules.js`):
today's Tbilisi date, whether it's the guest's arrival day, whether 15:00 has
passed, and "Check-in is already open for this guest" (yes on the arrival day
from 15:00 and on every later day of the stay). The entrance and door-code
scenarios use that line, so a guest who arrives after 15:00 is never told the
code "switches on at 3pm".

## Other-property bookings (Freedom Square, Orbeliani, VGL, XCV, Abashidze)

If the guest's current booking room starts with `tab-` (Freedom Square),
`orb-` (Orbeliani), `vgl-` (VGL), `xcv-` (XCV / Modern Avlabari) or is
`abashidze` (`OTHER_PROPERTIES` in `stayRules.js`), the worker sends nothing
and never calls Claude. The owner gets one alert per conversation per stay
(`reason: "other_property"`, claimed once in `whatsapp_alert_throttle`). This
replaced the old keyword-based sticky `isFreedomSquare` flag, which is no
longer read or written. Guests who only mention Freedom Square as a landmark
are answered normally.

## Room ready

`roomReadyNotification` sends nothing for Orbeliani (`orb-`), VGL (`vgl-`) and
XCV (`xcv-`) rooms (`isRoomReadyExcluded` in `roomReadyDate.js`); the daily
fallback `whatsapp_checkin_ready.py` skips the same rooms. Shartava and Freedom
Square rooms still get it.

Guests get it only from 11:00 (when a cleaned unit's door code shows) to 15:00
Tbilisi time on the arrival day (owner,
30 Dec 2026; `isRoomReadyHour`, the same hours in the daily fallback). A Done
pressed in those hours sends it at once. A Done from before (the day before, at
night, early morning) is sent at 11:00, and a form filled in after the Done gets
it then, by `stayExtensionRunner` every 2 minutes (`runRoomReadyCheck` in `roomReadySender.js`); when somebody slept in the unit
the night before, only a Done pressed that day counts. One message per room and
day.

It goes only to the guest whose own booking is live and arrives in that unit that
day (`arrivingGuest`): a cancelled guest's old form can still be on the same unit
and day. When MiniHotel last confirmed that booking (`syncedAt`) more than 6 hours
ago, nothing is sent and the owner gets one push instead ("6-2 is ready, booking
data is 7 hours old, check MiniHotel"); if a sync then confirms the booking before
15:00, the message goes out.

From 15:00 on the arrival day the bot answers "is it ready?" from the same mark
(`unitReady` in `liveData.js`): ready is a yes with the check-in page link, not
ready is the holding line with an alert.

## Urgent issues (lockout, flooding, security)

Two scenarios page the owner **immediately**, regardless of bot mode or time
of day, instead of waiting for the normal end-of-turn escalation notify:
a guest lockout / smart lock failure (`[URGENT:LOCKOUT]`) and flooding or a
security issue (`[URGENT:ISSUE]`). The system prompt has Claude append one of
these right after `[ESCALATE]`; the worker strips both tags before sending,
sends `URGENT: {guestName} {room} — guest is locked out` (or `— {the guest's
message}` for the issue case) to `ownerPhone` before the humanizer delay or
the guest-facing reply, and sets `urgency: true` on the `whatsapp_alerts` doc
(the normal end-of-turn owner notify is skipped for these to avoid a
duplicate ping).

## Outside-topic questions

Restaurants, tourist attractions, sightseeing, transport unrelated to the
property, general Tbilisi questions, and requests for a different
room/view/upgrade all end in `[SILENT]` or `[ESCALATE]` rather than an
invented answer — see the `FACTUALITY RULE` in `SYSTEM_PROMPT`. The bot must
never fill a silence with sightseeing tips or made-up recommendations.

## Duplicate webhook delivery

Meta can redeliver the same webhook payload (slow response, network retry).
`whatsappWebhook` dedupes on the inbound message's `id` before doing any
other work — `isDuplicateMessage()` atomically claims
`whatsapp_messages_seen/{messageId}` via Firestore's `create()` (fails if the
doc already exists, so there's no get-then-set race between two near-
simultaneous redeliveries). A duplicate returns 200 immediately, before it
can rotate `whatsapp_pending`'s `batchToken` a second time or double-log the
conversation. No `messageId` (shouldn't happen, but defensively) or an
unexpected Firestore error both fall through to normal processing rather
than silently dropping a message.

**One-time manual setup:** `whatsapp_messages_seen` will grow forever
without a TTL policy. Point one at the `processedAt` field — easiest via
Firestore Console → your database → Indexes → TTL Policies, or `gcloud
firestore fields ttls update processedAt
--collection-group=whatsapp_messages_seen --enable-ttl
--project=sleepy-5c962` (check `gcloud firestore fields ttls --help` for the
exact current flags, since this wasn't verified against a live project from
this environment). A day or two of retention is plenty — this only needs to
outlive Meta's redelivery window, not serve as long-term storage.

## Post-checkout summary (`summarizer.js`)

`summarizeGuestConversation` fires on every `reservations/{docId}` write, and
the MiniHotel sync rewrites every reservation in `[now-7d, now+60d]` roughly
every 10 minutes (fresh `syncedAt`). Those rewrites are not checkout events:
MiniHotel has no "checked out" status, so the real event is the first write
seen after the checkout day ended. `runPostCheckoutSummary` (unit-tested in
`summarizer.test.js`) therefore:

- **Runs once per checkout.** It atomically claims
  `whatsapp_checkout_summaries/{reservationNumber}` (`create()`). Any later
  sync rewrite finds the marker and exits before reading the conversation. A
  failed summary releases the claim so a later write retries.
- **Never deletes messages.** The full raw conversation in
  `whatsapp_conversations/{phone}/messages` (guest, bot and owner) is kept
  forever. It only reads the stay's messages: those after the previous
  summarized stay's checkout day and before this one's end.
- **Keeps every stay's summary** on its marker doc (`summary`, `stay`), and
  writes the newest stay's summary to `whatsapp_guests/{phone}.summary` /
  `lastStay` (a late-processed older checkout never overwrites a newer one).

## Guest check-in form lookup (`guestLookup.js`)

The worker finds the guest's WhatsApp check-in form (`contactType: 'wa'`)
by comparing phone numbers as digits. It treats `+`, a leading `00`, spaces,
dashes and a Georgian local mobile (9 digits starting with 5, with or without
995) as the same number, because the check-in page stores the phone exactly
as typed. It reads forms with an arrival date in the last 60 days and matches
them in code. When several match, it picks the current stay (the latest
check-in), else the nearest upcoming one. Cancelled reservations never count,
and only past matches mean "Filled check-in form: no" (a returning guest).

## Current-stay history (`stayContext.js`)

Messages are never deleted, so a returning guest's conversation still holds
their previous stays. The worker's 15-message history is scoped to the
**current stay**: only messages after the phone's most recent completed
checkout (the newest `cutoffMs` among its `whatsapp_checkout_summaries`
markers). Pre-arrival messages for the upcoming stay count as current. That
one scoped read feeds every history-based check: owner continuation silence,
short-ack / escalation-nudge silence, and Claude's history (its `Host:` lines
and `[VIDEO_SENT:id]` markers). No completed checkout means history is
unchanged, and so does a failed marker lookup. The owner mute and pre-send
re-check are time-windowed queries and aren't affected.

## Time labels and tone guard

Every history line sent to Claude starts with how long ago it was sent
(`[5 min ago]`, `[3 hours ago]`, `[2 days ago]`, Tbilisi calendar days after
24 hours; `relativeTimeLabel` in `stayContext.js`). The prompt's MESSAGE TIMES
section tells the model to reply only to the guest's newest message(s), so an
old Host reply, escalation or answer can't make the bot stay silent or answer
a stale message. A Host reply only counts as "already answered" if it came
after the guest's latest message. Any label the model copies into its reply
is stripped (`stripTimeLabels`) before tag parsing.

`toneGuard.js` runs on the final guest-facing text of every reply. It turns
`!` into `.` and `—` into `, `, and never changes anything inside a link.

## Non-text guest messages (`inboundContent.js`, `metaMedia.js`)

`describeInbound` decides how each Meta message type is stored and whether the bot runs:

| Type | Stored as | Bot run |
|---|---|---|
| text | the text | yes |
| image | `[image]` + caption, plus `media: { type, id, mimeType }` (the media id only, never the image) | yes |
| reaction | not stored | no, and no alert |
| sticker | `[sticker]` | no run of its own (a text in the same batch sees it) |
| location | `[location: name, address, lat, lng]` | yes |
| document | `[document: filename]` + caption | yes |
| button / interactive reply | the button or list text | yes |
| video | `[video]` + caption | yes |
| audio | `[audio]` | yes |
| anything else | `[unsupported]` | yes |

How photos reach Claude:
- **Attached:** photos in the guest's current unanswered batch (newest 4) are downloaded from Meta when the worker runs (media id → URL → bytes, with the access token, 10 s timeout, max 5 MB, jpeg/png/gif/webp). They go to Claude as image blocks and are then dropped; nothing is stored.
- **Not attached:** every photo Claude cannot see (a failed download, or an older photo in the history) reaches Claude as `[photo you cannot see]`, so it never writes as if it could see it.
- **Cost:** a phone photo adds about 1,400–1,600 input tokens, which isn't cached (about $0.0045 on Sonnet 4.6).

## Model and prompt caching (`claudeClient.js`)

- **Model:** `MODEL` in `claudeClient.js` is the only place the model is set, for guest replies and post-checkout summaries alike. Since 13 Dec 2026 it's `claude-sonnet-5-5` (owner, after a test on 170 real decision points: about a third as many poor replies as Sonnet 4.6, a bit cheaper). It runs with adaptive thinking at medium effort (at low effort it sometimes wrote its own notes before the reply), at least 1,500 output tokens, and the server-side refusal fallback (`fallbacks: "default"`).
- **Back to Sonnet 4.6:** set `const MODEL = 'claude-sonnet-4-6';` in `claudeClient.js` (and its test in `claudeClient.test.js`), run the tests, merge the latest `origin/main`, deploy the four WhatsApp functions by name. `requestBodyFor` sends Sonnet 4.6 its old request (thinking `{ type: 'disabled' }`, 500 tokens). Or check out the tag `restore/before-sonnet55-1213` for the code as it was before this switch.
- **Caching:** guest replies send the system prompt as two blocks. The fixed `SYSTEM_PROMPT` comes first with `cache_control: ephemeral` (5-minute cache, refreshed on every hit). The per-guest part (guest context, mode, times) comes after it, uncached.
- **Logging:** every reply logs `Claude usage (model, attempts): in … · cache write … · cache read … · out …`.

## When something fails (`claudeClient.js`, `replyDelivery.js`)

- **Claude call:**
  - It has a 25 s timeout.
  - It retries once, after 2 s, for temporary errors: 429, 5xx/529, timeout, network.
  - It never retries 400/401/403 or an empty credit balance.
  - If it still fails, the guest gets nothing. A `whatsapp_alerts` doc with `reason: "bot_error"` (plus `errorType`, `errorMessage`) is written every time. The owner gets a WhatsApp note like "Bot could not reply to Anna / 6-2: Claude credit is empty", at most once per error type per 30 minutes (`whatsapp_alert_throttle/{key}`).
  - The pending batch is kept, so the guest's message is answered together with their next one.
- **Tag-only reply** (e.g. just `[ESCALATE]`): no empty WhatsApp message is sent. An escalation still alerts the owner.
- **Meta send:** every send's response is checked.
  - A failed text is not stored as a bot message. It's logged, alerted (`errorType: meta_send_failed`) and throttled like the above, and the pending batch is kept.
  - A failed video is alerted, and the text still goes out, stored without the `[VIDEO_SENT]` marker.
- **Order of the send phase:** the final pre-send check runs before any send and before any urgent or angry owner alert. A run that is replaced by a newer guest message, or overtaken by the owner, never sends and never alerts.

## Deploy

```bash
firebase deploy --only functions:whatsapp --project sleepy-5c962
# or, from inside this folder:
npm run deploy
```

## After deploying for the first time

2nd-gen HTTPS functions get a new URL when they move to a new codebase
(the underlying Cloud Run service is recreated). **Update the webhook URL
in the Meta Business dashboard (WhatsApp > Configuration > Webhook) to
the new `whatsappWebhook` URL before removing it from `tuya-functions/`**,
or inbound WhatsApp messages will stop reaching the assistant.
