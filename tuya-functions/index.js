/**
 * tuya-functions/index.js
 * Firebase Cloud Functions v2 — Tuya offline lock password generation
 *
 * Exports:
 *   generateOfflinePasswordOnReservation  Firestore trigger (reservations/{id} create)
 *   regenerateTuyaPassword                HTTPS callable — force regenerate for any reservation
 *   deleteTuyaPassword                    HTTPS callable — revoke a password from the lock
 *   cleanupTuyaPasswordOnDelete           Firestore trigger (reservations/{id} delete)
 *   receiveElevatorCode                   HTTPS request  — receive daily elevator code from Macrodroid
 *
 * TODO: migrate credentials to Firebase Secrets before production:
 *   firebase functions:secrets:set TUYA_ACCESS_ID
 *   firebase functions:secrets:set TUYA_ACCESS_SECRET
 *   Then access via process.env.TUYA_ACCESS_ID inside the function.
 */

const { onDocumentCreated, onDocumentDeleted } = require('firebase-functions/v2/firestore');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { logger }             = require('firebase-functions');
const { defineSecret }       = require('firebase-functions/params');
const admin                  = require('firebase-admin');
const crypto                 = require('crypto');
const https                  = require('https');

admin.initializeApp();
const db = admin.firestore();

// ── Credentials (hardcoded for now) ──────────────────────────────────────────
// TODO: migrate to Firebase Secrets before production
// Secrets live in Secret Manager only: never put their values in this file (the repository is public).
const TUYA_ACCESS_ID      = defineSecret('TUYA_ACCESS_ID');
const TUYA_ACCESS_SECRET  = defineSecret('TUYA_ACCESS_SECRET');
const INTERNAL_CALL_KEY   = defineSecret('INTERNAL_CALL_KEY');
const TUYA_SECRETS        = [TUYA_ACCESS_ID, TUYA_ACCESS_SECRET];
const OWNER_EMAILS        = ['nikavibliani@gmail.com'];
const OWNER_GOOGLE_ID_SHA256 = '9270da3fd8e4120d9cfa41cc695c6882b2341a5ee8d1d5428ed404cbe88110ee';   // the same pin as pipeline-functions/lib/google-account.js

/** The manual lock actions are for the owner (Google login) or our own server (internal key); nobody else. */
function requireOwnerOrServer(request) {
    const t = request.auth && request.auth.token;
    const ids = (t && t.firebase && t.firebase.identities && t.firebase.identities['google.com']) || [];
    if (t && t.email_verified === true && OWNER_EMAILS.includes(t.email) && t.firebase.sign_in_provider === 'google.com'
        && ids.length === 1 && crypto.createHash('sha256').update(String(ids[0])).digest('hex') === OWNER_GOOGLE_ID_SHA256) return;
    const key = request.rawRequest && request.rawRequest.get('x-maxela-internal');
    if (key && key === INTERNAL_CALL_KEY.value()) return;
    throw new HttpsError('permission-denied', 'Not allowed');
}
const TUYA_HOST          = 'openapi.tuyaeu.com';

// Tbilisi is UTC+4 year-round (Georgia Standard Time, no DST)
const TBILISI_OFFSET_HOURS = 4;

// ── Tuya signing (copied verbatim from tuya-proxy.js) ────────────────────────
function sha256hex(s) {
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}
function hmacUpper(s, k) {
    return crypto.createHmac('sha256', k).update(s, 'utf8').digest('hex').toUpperCase();
}
function signPath(rawPath) {
    const qi = rawPath.indexOf('?');
    if (qi === -1) return rawPath;
    const pathname = rawPath.slice(0, qi);
    const sorted   = rawPath.slice(qi + 1).split('&').filter(Boolean).sort().join('&');
    return pathname + '?' + sorted;
}
function buildTuyaHeaders(method, path, token, body) {
    body = body || '';
    const t       = Date.now().toString();
    const nonce   = '';
    const sig     = signPath(path);
    const sts     = [method.toUpperCase(), sha256hex(body), '', sig].join('\n');
    const signStr = TUYA_ACCESS_ID.value() + (token || '') + t + nonce + sts;
    const h = {
        'client_id':      TUYA_ACCESS_ID.value(),
        'sign':           hmacUpper(signStr, TUYA_ACCESS_SECRET.value()),
        't':              t,
        'sign_method':    'HMAC-SHA256',
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8').toString(),
    };
    if (token) h['access_token'] = token;
    return h;
}

// ── Low-level Tuya HTTPS call — always resolves ───────────────────────────────
function tuyaCall(method, path, token, body) {
    body = body || '';
    const headers = buildTuyaHeaders(method, path, token, body);
    return new Promise((resolve) => {
        const req = https.request(
            { hostname: TUYA_HOST, port: 443, method, path, headers, timeout: 15000 },
            (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                    logger.info(`TUYA ${method} ${path} → ${res.statusCode}`, { raw: raw.slice(0, 500) });
                    try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
                    catch { resolve({ status: res.statusCode, data: { _raw: raw } }); }
                });
            }
        );
        req.on('timeout', () => { req.destroy(); resolve({ status: 504, data: { error: 'timeout' } }); });
        req.on('error',   (e) => resolve({ status: 0,   data: { error: e.message } }));
        req.write(body);
        req.end();
    });
}

// ── Get Tuya access token ─────────────────────────────────────────────────────
async function getTuyaToken() {
    const r = await tuyaCall('GET', '/v1.0/token?grant_type=1', null, '');
    if (!r.data.success) throw new Error(`Tuya token failed: ${r.data.msg} (code ${r.data.code})`);
    return r.data.result.access_token;
}

// ── Time helpers ──────────────────────────────────────────────────────────────
/**
 * Convert a date string "YYYY-MM-DD" + hour (local Tbilisi time) to Unix seconds.
 * Tbilisi = UTC+4, no DST.
 */
function tbilisiDateToUnix(dateStr, hourLocal) {
    // dateStr = "2026-05-20", hourLocal = 14 → 2026-05-20T10:00:00Z
    const [y, m, d] = dateStr.split('-').map(Number);
    const utcHour   = hourLocal - TBILISI_OFFSET_HOURS;
    const dt        = new Date(Date.UTC(y, m - 1, d, utcHour, 0, 0));
    return Math.floor(dt.getTime() / 1000);
}

// ── Core: generate offline password for a reservation ────────────────────────
async function generateForReservation(reservationId) {
    const resRef  = db.collection('reservations').doc(reservationId);
    const resSnap = await resRef.get();
    if (!resSnap.exists) throw new Error(`Reservation ${reservationId} not found`);

    const res = resSnap.data();
    const roomCode = (res.roomCode || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, '-')           // "orb 1"  → "orb-1"
        .replace(/^orb(\d)$/, 'orb-$1') // "orb1"   → "orb-1"
        .replace(/^tab(\d)$/, 'tab-$1');// "tab1"   → "tab-1"

    if (!roomCode) {
        logger.info(`[${reservationId}] no roomCode — skipping`);
        return { skipped: true, reason: 'no roomCode' };
    }

    // Look up Tuya device ID from checkin_apartments/{roomCode}
    const aptSnap = await db.collection('checkin_apartments').doc(roomCode).get();
    const tuyaDeviceId = aptSnap.exists ? (aptSnap.data().tuyaDeviceId || '') : '';

    if (!aptSnap.exists) {
        logger.warn(`[${reservationId}] checkin_apartments/${roomCode} does not exist — raw roomCode was "${res.roomCode}"`);
        return { skipped: true, reason: `no checkin_apartments doc for "${roomCode}" (raw: "${res.roomCode}")` };
    }

    if (!tuyaDeviceId) {
        logger.info(`[${reservationId}] room ${roomCode} has no tuyaDeviceId — skipping (raw roomCode: "${res.roomCode}")`);
        return { skipped: true, reason: 'no tuyaDeviceId for room ' + roomCode };
    }

    // Check-in at configured time (default 14:00), checkout at configured time (default 12:00)
    const checkIn  = res.checkin  || res.checkIn  || '';
    const checkOut = res.checkout || res.checkOut || '';
    if (!checkIn || !checkOut) {
        await resRef.update({ tuyaError: 'Missing checkin or checkout date', tuyaGeneratedAt: admin.firestore.FieldValue.serverTimestamp() });
        throw new Error(`[${reservationId}] missing dates`);
    }

    const aptData      = aptSnap.data();
    const checkInHour  = parseInt((aptData.checkInTime  || '14:00').split(':')[0], 10) || 14;
    const checkOutHour = parseInt((aptData.checkOutTime || '12:00').split(':')[0], 10) || 12;
    const effectiveSec = tbilisiDateToUnix(checkIn,  checkInHour);
    const invalidSec   = tbilisiDateToUnix(checkOut, checkOutHour);
    logger.info(`[${reservationId}] times: checkIn=${checkInHour}:00 checkOut=${checkOutHour}:00`);

    const guestName = res.guest || res.guestName || 'Guest';
    const pwdName   = `${guestName} - ${roomCode}`.slice(0, 30);   // Tuya name limit

    logger.info(`[${reservationId}] generating password`, {
        roomCode, tuyaDeviceId, pwdName,
        effectiveSec, invalidSec,
        checkIn, checkOut,
    });

    try {
        const token = await getTuyaToken();
        const body  = JSON.stringify({
            name:           pwdName,
            type:           'multiple',
            effective_time: effectiveSec,
            invalid_time:   invalidSec,
        });
        const r = await tuyaCall(
            'POST',
            `/v1.1/devices/${tuyaDeviceId}/door-lock/offline-temp-password`,
            token,
            body
        );

        if (!r.data.success) {
            const errMsg = `Tuya error ${r.data.code}: ${r.data.msg}`;
            await resRef.update({
                tuyaError:        errMsg,
                tuyaGeneratedAt:  admin.firestore.FieldValue.serverTimestamp(),
            });
            throw new Error(errMsg);
        }

        const pwd   = r.data.result?.offline_temp_password || r.data.result?.password || '';
        const pwdId = r.data.result?.offline_temp_password_id || r.data.result?.id || '';

        await resRef.update({
            tuyaPassword:       pwd,
            tuyaPasswordId:     pwdId,
            tuyaEffectiveTime:  effectiveSec,
            tuyaInvalidTime:    invalidSec,
            tuyaGeneratedAt:    admin.firestore.FieldValue.serverTimestamp(),
            tuyaError:          admin.firestore.FieldValue.delete(),   // clear any previous error
        });

        logger.info(`[${reservationId}] ✅ password generated`, { pwdId, tuyaDeviceId });
        return { ok: true, pwdId, tuyaDeviceId, effectiveSec, invalidSec };

    } catch (err) {
        // If not already written above, write the error
        try {
            await resRef.update({
                tuyaError:       err.message,
                tuyaGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
        } catch (_) {}
        throw err;
    }
}

// ── Export 1: Firestore trigger on reservation create ────────────────────────
exports.generateOfflinePasswordOnReservation = onDocumentCreated(
    { document: 'reservations/{reservationId}', region: 'europe-west1', secrets: TUYA_SECRETS },
    async (event) => {
        const reservationId = event.params.reservationId;
        logger.info(`[trigger] new reservation ${reservationId}`);
        try {
            const result = await generateForReservation(reservationId);
            if (result.skipped) logger.info(`[trigger] skipped: ${result.reason}`);
        } catch (err) {
            logger.error(`[trigger] failed for ${reservationId}:`, err.message);
            // Don't rethrow — a trigger failure shouldn't block reservation creation
        }
    }
);

// ── Export 2: Callable — manually regenerate password ────────────────────────
exports.regenerateTuyaPassword = onCall(
    { region: 'europe-west1', secrets: [...TUYA_SECRETS, INTERNAL_CALL_KEY] },
    async (request) => {
        requireOwnerOrServer(request);
        const { reservationId } = request.data;
        if (!reservationId) throw new HttpsError('invalid-argument', 'reservationId required');
        logger.info(`[callable] regenerateTuyaPassword for ${reservationId}`);
        try {
            return await generateForReservation(reservationId);
        } catch (err) {
            throw new HttpsError('internal', err.message);
        }
    }
);

// ── Export 3: Callable — delete/revoke a password from the lock ──────────────
exports.deleteTuyaPassword = onCall(
    { region: 'europe-west1', secrets: [...TUYA_SECRETS, INTERNAL_CALL_KEY] },
    async (request) => {
        requireOwnerOrServer(request);
        const { reservationId } = request.data;
        if (!reservationId) throw new HttpsError('invalid-argument', 'reservationId required');

        const resRef  = db.collection('reservations').doc(reservationId);
        const resSnap = await resRef.get();
        if (!resSnap.exists) throw new HttpsError('not-found', `Reservation ${reservationId} not found`);

        const res          = resSnap.data();
        const tuyaPasswordId = res.tuyaPasswordId;
        const roomCode     = (res.roomCode || '').toLowerCase().trim();

        if (!tuyaPasswordId) throw new HttpsError('failed-precondition', 'No tuyaPasswordId on this reservation');

        const aptSnap      = await db.collection('checkin_apartments').doc(roomCode).get();
        const tuyaDeviceId = aptSnap.exists ? (aptSnap.data().tuyaDeviceId || '') : '';
        if (!tuyaDeviceId) throw new HttpsError('failed-precondition', `No tuyaDeviceId for room ${roomCode}`);

        logger.info(`[callable] deleteTuyaPassword`, { reservationId, tuyaDeviceId, tuyaPasswordId });

        const token = await getTuyaToken();
        const r = await tuyaCall(
            'DELETE',
            `/v1.0/devices/${tuyaDeviceId}/door-lock/temp-password/${tuyaPasswordId}`,
            token,
            ''
        );

        if (!r.data.success) {
            throw new HttpsError('internal', `Tuya delete failed: code=${r.data.code} msg=${r.data.msg}`);
        }

        await resRef.update({
            tuyaPassword:    admin.firestore.FieldValue.delete(),
            tuyaPasswordId:  admin.firestore.FieldValue.delete(),
            tuyaDeletedAt:   admin.firestore.FieldValue.serverTimestamp(),
        });

        logger.info(`[callable] ✅ password revoked`, { tuyaPasswordId });
        return { ok: true, tuyaPasswordId };
    }
);

// ── Export 4: Firestore trigger on reservation delete — auto-revoke lock code ─
exports.cleanupTuyaPasswordOnDelete = onDocumentDeleted(
    { document: 'reservations/{reservationId}', region: 'europe-west1', secrets: TUYA_SECRETS },
    async (event) => {
        const reservationId = event.params.reservationId;
        const data = event.data?.data();
        if (!data) return;

        const tuyaPasswordId = data.tuyaPasswordId;
        const roomCode = (data.roomCode || '')
            .toLowerCase().trim()
            .replace(/\s+/g, '-')
            .replace(/^orb(\d)$/, 'orb-$1')
            .replace(/^tab(\d)$/, 'tab-$1');

        if (!tuyaPasswordId) {
            logger.info(`[onDelete] ${reservationId} had no tuyaPasswordId — nothing to clean up`);
            return;
        }

        const aptSnap = await db.collection('checkin_apartments').doc(roomCode).get();
        const tuyaDeviceId = aptSnap.exists ? (aptSnap.data().tuyaDeviceId || '') : '';
        if (!tuyaDeviceId) {
            logger.info(`[onDelete] no tuyaDeviceId for ${roomCode} — skipping`);
            return;
        }

        try {
            const token = await getTuyaToken();
            const r = await tuyaCall('DELETE', `/v1.0/devices/${tuyaDeviceId}/door-lock/temp-password/${tuyaPasswordId}`, token, '');
            logger.info(r.data.success
                ? `[onDelete] ✅ revoked ${tuyaPasswordId}`
                : `[onDelete] failed: ${r.data.msg}`);
        } catch (err) {
            logger.error(`[onDelete] error:`, err.message);
        }
    }
);

// ── Export 5: HTTP endpoint — receive daily elevator/entrance code from Macrodroid ─
/**
 * receiveElevatorCode
 * Called by a Macrodroid macro on a phone that receives a daily SMS from "ASG" containing
 * the building's 6-digit elevator/entrance access code. The macro POSTs (or GETs) the raw
 * SMS text to this endpoint alongside a shared secret for lightweight auth.
 *
 * Shared secret: Secret Manager ELEVATOR_RECEIVE_SECRET. Not used by the current phone app; kept closed.
 */
const ELEVATOR_SECRET = defineSecret('ELEVATOR_RECEIVE_SECRET');

exports.receiveElevatorCode = onRequest(
    { region: 'europe-west1', secrets: [ELEVATOR_SECRET] },
    async (req, res) => {
        try {
            // Parse input from multiple shapes: JSON, form-encoded, Buffer, or query params
            let secret, sender, raw;

            if (Buffer.isBuffer(req.body)) {
                const bodyStr = req.body.toString('utf8');
                try {
                    const parsed = new URLSearchParams(bodyStr);
                    secret = parsed.get('secret') || undefined;
                    sender = parsed.get('sender') || undefined;
                    raw    = parsed.get('raw')    || bodyStr;
                } catch (_) {
                    raw = bodyStr;
                }
            } else if (req.body && typeof req.body === 'object') {
                ({ secret, sender, raw } = req.body);
            } else if (typeof req.body === 'string') {
                const parsed = new URLSearchParams(req.body);
                secret = parsed.get('secret') || undefined;
                sender = parsed.get('sender') || undefined;
                raw    = parsed.get('raw')    || req.body;
            }

            // Fall back to query params for any missing fields
            secret = secret || req.query.secret;
            sender = sender || req.query.sender;
            raw    = raw    || req.query.raw;

            // Validate shared secret
            if (!secret || secret !== ELEVATOR_SECRET.value()) {
                res.status(403).json({ error: 'invalid secret' });
                return;
            }

            // Extract 6-digit code from raw SMS text
            const rawStr = String(raw || '').slice(0, 1000);
            let code = null;
            const m1 = rawStr.match(/access code:\s*(\d{6})/i);
            if (m1) {
                code = m1[1];
            } else {
                const m2 = rawStr.match(/(\d{6})/);
                if (m2) code = m2[1];
            }

            if (!code) {
                res.status(422).json({ error: 'no 6-digit code found in raw', raw: rawStr });
                return;
            }

            const payload = {
                code,
                sender:  String(sender || 'unknown'),
                rawText: rawStr,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            };

            await db.collection('globals').doc('elevator_code').set(payload, { merge: true });

            logger.info(`[receiveElevatorCode] stored code=${code} sender=${payload.sender}`);
            res.status(200).json({ ok: true, code, sender: payload.sender });

        } catch (err) {
            logger.error('[receiveElevatorCode] error:', err.message);
            res.status(500).json({ error: err.message, stack: err.stack });
        }
    }
);
