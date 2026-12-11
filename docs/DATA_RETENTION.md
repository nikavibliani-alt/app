# Data retention: passport / ID photos

## The rule

A passport photo is kept for **120 days after check-out** (cancelled and no-show bookings too), then deleted.
Where no booking is known for a file, the 120 days count from the day it was uploaded. A photo whose date cannot be
worked out is never deleted automatically.

It is kept for card chargebacks: if a payment is disputed, the photo taken at check-in ties the booking to a person.
(Georgian guest-registration rules may also ask for a minimum period. Confirm that with a lawyer before ever
shortening this.)

## What is covered

| Where | What |
|---|---|
| Storage `passport_uploads/` | the encrypted photo or PDF |
| `checkin_guests/{id}.passportUrl` | its private path (never a web link); cleared when the file is deleted, with `passportDeletedAt` |
| `passport_log` | one line per upload, opening, refusal and deletion; never edited; removed after 1 year |

## Who deletes

- `passportCleanup`, once a day. **Deletion is switched off** (`DELETE_ENABLED` in
  `pipeline-functions/controllers/passport.js`): the job only counts, in `passport_cleanup`. It is switched on only
  after the owner has seen the count.
- `passportDelete`, on request from the admin page, only once the date has passed.

A guest record with `passportHold: true` (a dispute, a claim, a legal matter) keeps its photo whatever the date.
Deleted files stay recoverable for 7 days (the bucket's soft delete), then they are gone for good.
