'use strict';
/**
 * One-off: encrypts the passport files stored before encryption existed, in place. Deployed only to run it and then
 * removed. Private: only the project owner can call it. It reports counts, never names or contents.
 */
const seals = require('../lib/photo-seal');
const { passportPath } = require('../lib/passport-path');
const M = require('../lib/guest-match');
const { sniff, vaultOptions, KIND } = require('./passport');

async function runSealExisting(ctx, { limit = 40 } = {}) {
  const key = ctx.photoKey();
  if (!key) throw new Error('The photo key is missing: nothing was changed');
  const files = await ctx.listFiles('passport_uploads/');
  const todo = files.filter(f => (f.metadata || {}).sealed !== seals.SEALED);
  const bookingByPath = new Map();
  for (const row of await ctx.uploadLog()) if (row.booking) bookingByPath.set(row.path, row.booking);
  for (const g of await ctx.passportGuests()) {
    const base = M.reservationBaseNum(g.matchedReservationId || '');
    if (base && passportPath(g.passportUrl)) bookingByPath.set(g.passportUrl, base);
  }
  let done = 0;
  const failed = [];
  for (const file of todo.slice(0, limit)) {
    try {
      const plain = await ctx.readFile(file.name);
      const bookingId = bookingByPath.get(file.name) || 'unlinked';
      const sealed = seals.seal(key, plain, bookingId, KIND);
      if (!seals.open(key, sealed, bookingId, KIND).equals(plain)) throw new Error('check before writing failed');
      const metadata = {
        ...(file.metadata || {}), sealed: seals.SEALED, keyName: seals.keyName(key), bookingId, kind: KIND,
        origType: sniff(plain) || file.contentType || 'application/octet-stream',
      };
      await ctx.replaceFile(file.name, sealed, metadata, file.generation);   // only if nothing changed since it was listed
      const stored = await ctx.readFile(file.name);
      let same = false;
      try { same = seals.open(key, stored, bookingId, KIND).equals(plain); } catch (e) { same = false; }
      if (!same) {
        const now = await ctx.fileInfo(file.name);
        await ctx.replaceFile(file.name, plain, file.metadata || {}, now.generation);
        throw new Error('check after writing failed: the original was put back');
      }
      done++;
    } catch (e) {
      failed.push(String(e && e.message).slice(0, 120));
    }
  }
  return { files: files.length, alreadySealed: files.length - todo.length, sealedNow: done, failed: failed.length, reasons: [...new Set(failed)].slice(0, 5), left: todo.length - done };
}

function registerCloudFunction() {
  const { onRequest } = require('firebase-functions/v2/https');
  const vault = vaultOptions();
  return onRequest({ ...vault.options, invoker: 'private', timeoutSeconds: 540, memory: '1GiB', maxInstances: 1, concurrency: 1 }, async (req, res) => {
    try {
      res.json(await runSealExisting(vault.ctx(), { limit: Math.min(Number(req.query.limit) || 40, 80) }));
    } catch (err) {
      console.error('[passportSealExisting]', err && err.message);
      res.status(500).json({ error: String(err && err.message).slice(0, 200) });
    }
  });
}

module.exports = { runSealExisting, registerCloudFunction };
