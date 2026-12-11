'use strict';
/**
 * Limits on wrong tries when the guest page looks a booking up by name. Counted in the database per arrival date, per
 * booking, per visitor and overall, so changing the visitor address or sending many at once does not get more tries.
 * A try is counted before the name is checked and given back if it was right. The same input counts once.
 *
 * ctx.guard(keys, change) runs change(lists) as one database transaction; each list is [{at, mark}].
 */
const crypto = require('crypto');

const HOUR = 3600 * 1000;
const LIMITS = {
  date: { max: 20, ms: 24 * HOUR },      // wrong names for one arrival date
  booking: { max: 5, ms: 24 * HOUR },    // tries with one word of this booking's name right
  address: { max: 10, ms: HOUR },        // wrong tries by one visitor
  all: { max: 100, ms: HOUR },           // wrong names, everybody together
  numbers: { max: 300, ms: HOUR },       // wrong booking numbers, everybody together
  report: { max: 1, ms: HOUR },          // how often the owner is told that something closed
  regip: { max: 12, ms: 10 * 60 * 1000 },   // sign-ups from one visitor
  regbk: { max: 25, ms: 24 * HOUR },        // sign-ups for one booking (a group joins one by one)
};

const markOf = (...parts) => crypto.createHash('sha256').update(parts.join('|').toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 16);

const fresh = (list, kind, now) => list.filter(h => now - h.at < LIMITS[kind].ms);
const keyOf = ([kind, id]) => kind + ':' + id;

/**
 * Take one try from every budget in `wanted` ([[kind, id], ...]). Nothing is taken when one of them is used up:
 * {closed: kind}. Otherwise {taken: the budgets this mark was added to}, for giveBack.
 */
async function take(ctx, wanted, mark, now) {
  return ctx.guard(wanted.map(keyOf), lists => {
    const kept = lists.map((l, i) => fresh(l, wanted[i][0], now));
    const known = kept.map(l => l.some(h => h.mark === mark));
    const full = kept.findIndex((l, i) => !known[i] && l.length >= LIMITS[wanted[i][0]].max);
    if (full >= 0) return { lists: kept, value: { closed: wanted[full][0] } };
    return {
      lists: kept.map((l, i) => (known[i] ? l : [...l, { at: now, mark }])),
      value: { taken: wanted.filter((_, i) => !known[i]) },
    };
  });
}

/** The try was right: it costs nothing. */
async function giveBack(ctx, taken, mark) {
  if (!taken.length) return;
  await ctx.guard(taken.map(keyOf), lists => ({ lists: lists.map(l => l.filter(h => h.mark !== mark)), value: null }));
}

/** Note a try against one budget (up to its maximum); true when this mark was newly added. */
async function note(ctx, kind, id, mark, now) {
  return ctx.guard([keyOf([kind, id])], ([list]) => {
    const kept = fresh(list, kind, now);
    const add = !kept.some(h => h.mark === mark) && kept.length < LIMITS[kind].max;
    return { lists: [add ? [...kept, { at: now, mark }] : kept], value: add };
  });
}

async function isClosed(ctx, kind, id, now) {
  return ctx.guard([keyOf([kind, id])], ([list]) => {
    const kept = fresh(list, kind, now);
    return { lists: [kept], value: kept.length >= LIMITS[kind].max };
  });
}

module.exports = { LIMITS, markOf, take, giveBack, note, isClosed };
