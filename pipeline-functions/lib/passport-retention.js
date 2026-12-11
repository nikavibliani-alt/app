'use strict';
/** How long a passport photo is kept: 120 days after check-out (cancelled and no-show bookings too). */
const KEEP_DAYS = 120;
const LOG_KEEP_DAYS = 365;

const day = value => (/^\d{4}-\d{2}-\d{2}/.test(String(value || '')) ? String(value).slice(0, 10) : '');

function addDays(date, count) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}

/** The last day the photo is kept: 120 days after the latest check-out known for it, else after it was uploaded. */
function keepUntil({ checkouts = [], uploaded = '' }) {
  const known = checkouts.map(day).filter(Boolean).sort();
  const from = known.length ? known[known.length - 1] : day(uploaded);
  return from ? addDays(from, KEEP_DAYS) : '';
}

/** Only once the whole last day has passed. A photo whose date cannot be worked out is never due. */
const isDue = (until, today) => !!until && !!day(today) && today > until;

module.exports = { keepUntil, isDue, addDays, KEEP_DAYS, LOG_KEEP_DAYS };
