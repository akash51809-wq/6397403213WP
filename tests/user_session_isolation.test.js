/**
 * User WhatsApp Session — Isolation & Concurrency Tests
 * Covers the fixes applied to userSessions.js:
 * 1. Concurrency guard (startingSessionIds mutex) — no duplicate sockets
 * 2. Dead WebSocket detection (ws.readyState check) — connected status respected only when ws is open
 * 3. Admin/user session strict isolation — 'ADMIN' userId always blocked from user sessions Map
 * 4. stopUserSession safety — only deletes user-{userId}_* keys, never admin keys
 * 5. Watchdog guard — logged_out sessions not re-revived; reconnecting status clears connectingSince
 * 6. phoneNum scope fix — sessionData.connectedNumber used in history sync handler
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// ─── Read source files for static analysis ───────────────────────────────────
const userSessionsSrc = fs.readFileSync(
    path.join(__dirname, '..', 'userSessions.js'), 'utf-8'
).replace(/\r\n/g, '\n');

const indexSrc = fs.readFileSync(
    path.join(__dirname, '..', 'index.js'), 'utf-8'
).replace(/\r\n/g, '\n');

// ─── Test 1: Concurrency Guard (mutex) ───────────────────────────────────────
test('1. startUserSession: startingSessionIds mutex prevents duplicate socket creation', (t) => {
    // Must declare the Set
    assert.ok(
        userSessionsSrc.includes('const startingSessionIds = new Set()'),
        'startingSessionIds Set must be declared'
    );

    // Must check the lock before creating a socket
    assert.ok(
        userSessionsSrc.includes('startingSessionIds.has(normalizedUserId)'),
        'Must guard entry with startingSessionIds.has() check'
    );

    // Must acquire the lock
    assert.ok(
        userSessionsSrc.includes('startingSessionIds.add(normalizedUserId)'),
        'Must add to startingSessionIds before creating socket'
    );

    // Must release the lock in a finally block
    assert.ok(
        userSessionsSrc.includes('} finally {') &&
        userSessionsSrc.includes('startingSessionIds.delete(normalizedUserId)'),
        'Must release lock in finally block so it always runs'
    );
});

// ─── Test 2: Dead WebSocket Detection ────────────────────────────────────────
test('2. startUserSession: Does not return early if connected socket has dead WebSocket', (t) => {
    // Must check ws.readyState when status === 'connected'
    assert.ok(
        userSessionsSrc.includes('ws?.readyState'),
        'Must check ws.readyState to detect dead sockets'
    );

    // Must log a warning when dead socket detected
    assert.ok(
        userSessionsSrc.includes('Dead socket detected for'),
        'Must log a warning when dead socket is detected'
    );

    // 'reconnecting' status must be used as intermediate state
    assert.ok(
        userSessionsSrc.includes("currentSession.status = 'reconnecting'") ||
        userSessionsSrc.includes("session.status = 'reconnecting'"),
        "Must set status to 'reconnecting' before calling startUserSession from watchdog"
    );
});

// ─── Test 3: Admin/User Session Strict Isolation ─────────────────────────────
test('3. startUserSession: ADMIN userId is blocked from user sessions Map', (t) => {
    // Top of startUserSession must block ADMIN
    assert.ok(
        userSessionsSrc.includes("normalizedUserId.toUpperCase() === 'ADMIN'"),
        'startUserSession must block ADMIN userId at entry'
    );

    // getUserSession must also block ADMIN
    assert.ok(
        userSessionsSrc.includes("String(userId || '').trim().toUpperCase() === 'ADMIN') return null"),
        'getUserSession must return null for ADMIN userId'
    );

    // QR endpoint must block ADMIN
    assert.ok(
        userSessionsSrc.includes("'ADMIN') {\n        console.warn(`[UserSession] BLOCKED QR request for admin user"),
        'getUserQR must block ADMIN userId'
    );

    // sendUserMessage must block ADMIN
    assert.ok(
        userSessionsSrc.includes("'ADMIN') {\n        throw new Error('Admin messages must use dedicated Admin WhatsApp socket')"),
        'sendUserMessage must block ADMIN userId'
    );

    // Watchdog must purge any accidentally-inserted ADMIN entries from the map
    assert.ok(
        userSessionsSrc.includes("String(userId).trim().toUpperCase() === 'ADMIN') {\n                    sessions.delete(userId)"),
        'Watchdog must delete any ADMIN entry that leaks into sessions Map'
    );
});

// ─── Test 4: stopUserSession — Only deletes user keys, never admin keys ───────
test('4. stopUserSession: Only deletes user-{userId}_* keys from SessionAuth', (t) => {
    // Must delete user-{userId}_* pattern
    assert.ok(
        userSessionsSrc.includes('`^user-${userId}_`'),
        'stopUserSession must delete keys matching ^user-{userId}_ pattern'
    );

    // Must NOT contain the dead admin deletion block
    assert.ok(
        !userSessionsSrc.includes("String(userId).trim().toUpperCase() === 'ADMIN') {\n            await SessionAuth.deleteMany"),
        'stopUserSession must not contain dead admin deletion block'
    );

    // Must NOT import { connection } from db (that export does not exist)
    const stopUserSessionSection = userSessionsSrc.slice(
        userSessionsSrc.indexOf('async function stopUserSession'),
        userSessionsSrc.indexOf('function getUserSession')
    );
    assert.ok(
        !stopUserSessionSection.includes("require('./db')"),
        'stopUserSession must not import connection from db.js (wrong export name)'
    );
});

// ─── Test 5: Watchdog — connectingSince cleared before retry ─────────────────
test('5. Watchdog: Clears connectingSince and sets reconnecting before calling startUserSession', (t) => {
    const watchdogSection = userSessionsSrc.slice(
        userSessionsSrc.indexOf('function startUserSessionWatchdog'),
        userSessionsSrc.lastIndexOf('}') + 1
    );

    // Dead socket path must set status and clear connectingSince
    assert.ok(
        watchdogSection.includes("session.status = 'reconnecting'"),
        'Watchdog must mark session as reconnecting before calling startUserSession for dead ws'
    );
    assert.ok(
        watchdogSection.includes('session.connectingSince = null'),
        'Watchdog must clear connectingSince before retrying startUserSession'
    );

    // Revive path must skip logged_out sessions
    assert.ok(
        watchdogSection.includes("continue; // connected, connecting, waiting, or logged_out — skip"),
        'Watchdog revive must skip non-disconnected sessions (including logged_out)'
    );

    // Revive path must still check DB for logged_out status
    assert.ok(
        watchdogSection.includes("dbRec.status !== 'logged_out'"),
        'Watchdog revive must confirm DB status is not logged_out before reviving'
    );
});

// ─── Test 6: phoneNum Scope Fix in history sync ───────────────────────────────
test('6. messaging-history.set handler: Uses sessionData.connectedNumber (not out-of-scope phoneNum)', (t) => {
    // Find the messaging-history.set handler section
    const histStart = userSessionsSrc.indexOf("socket.ev.on('messaging-history.set'");
    const histEnd = userSessionsSrc.indexOf("socket.ev.on('messages.upsert'");
    const historySection = userSessionsSrc.slice(histStart, histEnd);

    // Must NOT reference bare `phoneNum` inside the broadcast call inside history sync
    // The correct fix uses `sessionData.connectedNumber`
    assert.ok(
        historySection.includes('sessionData.connectedNumber'),
        'History sync broadcastIncomingEvent must use sessionData.connectedNumber (not scoped phoneNum)'
    );

    // Must contain the explanatory comment about scope
    assert.ok(
        historySection.includes('phoneNum is scoped to connection.update handler'),
        'Must have comment explaining why sessionData.connectedNumber is used'
    );
});

// ─── Test 7: Admin/User socket isolation in index.js ─────────────────────────
test('7. index.js: Admin socket (global.__waAdminSocket / sock) never mixed with user sessions', (t) => {
    // Admin socket must be set as global.__waAdminSocket
    assert.ok(
        indexSrc.includes('global.__waAdminSocket'),
        'index.js must maintain admin socket as global.__waAdminSocket'
    );

    // clearAdminWhatsAppCredentials must not match user-{userId} pattern
    const clearAdminFn = indexSrc.slice(
        indexSrc.indexOf('clearAdminWhatsAppCredentials'),
        indexSrc.indexOf('clearAdminWhatsAppCredentials') + 1000
    );
    assert.ok(
        clearAdminFn.includes("id = 'admin'"),
        'clearAdminWhatsAppCredentials must target admin id'
    );
    assert.ok(
        !clearAdminFn.includes('user-'),
        'clearAdminWhatsAppCredentials must NOT target user- session ids'
    );
});

// ─── Test 8: Reconnect on connection.close uses setTimeout not synchronous call ──
test('8. connection.update close: Reconnect uses setTimeout delay (not immediate recursive call)', (t) => {
    const connUpdateSection = userSessionsSrc.slice(
        userSessionsSrc.indexOf("socket.ev.on('connection.update'"),
        userSessionsSrc.indexOf("socket.ev.on('creds.update'")
    );

    // Reconnect must use setTimeout
    assert.ok(
        connUpdateSection.includes('setTimeout(() => startUserSession(userId), 3000)'),
        'Reconnect on close must use setTimeout with 3s delay to avoid hammering WhatsApp servers'
    );

    // Logged-out must clear credentials
    assert.ok(
        connUpdateSection.includes('isLoggedOut') &&
        connUpdateSection.includes('SessionAuth.deleteMany'),
        'Logged out must trigger SessionAuth credential deletion'
    );
});

// ─── Test 9: Admin API calls NEVER fall back to regular user sessions Map ─────
test('9. index.js: Admin API calls never hijack regular user sessions when admin WhatsApp is logged out', (t) => {
    const handleSendSection = indexSrc.slice(
        indexSrc.indexOf('async function handleSendText('),
        indexSrc.indexOf('async function handleSendText(') + 12000
    );
    const dispatchQueuedSection = indexSrc.slice(
        indexSrc.indexOf('function dispatchQueuedApiMessage('),
        indexSrc.indexOf('async function handleSendText(')
    );

    assert.ok(
        handleSendSection.includes("caller.role === 'admin' ? 'admin' : caller.userId"),
        'Admin targetSessionParam must default to admin, never caller.mobile'
    );
    assert.ok(
        !handleSendSection.includes('for (const [k, sess] of sessions.entries())'),
        'handleSendText must NEVER iterate regular user sessions.entries() for Admin'
    );
    assert.ok(
        !dispatchQueuedSection.includes('for (const [k, sess] of sessions.entries())'),
        'dispatchQueuedApiMessage must NEVER iterate regular user sessions.entries() for Admin'
    );
});

// ─── Test 10: findOrLoadSession strict isolation (no Admin->User or User->User fallback) ─────
test('10. userSessions.js: findOrLoadSession strictly isolates Admin and regular User sessions', async (t) => {
    const { sessions, findOrLoadSession } = require('../userSessions');
    const fakeUserSocket = { user: { id: '918840457632:1@s.whatsapp.net' }, ws: { readyState: 1, isOpen: true } };
    sessions.set('user_8840457632', {
        status: 'connected',
        socket: fakeUserSocket,
        connectedNumber: '918840457632'
    });

    try {
        // Admin calling findOrLoadSession('admin') when admin is disconnected must NEVER return user_8840457632
        const adminRes = await findOrLoadSession('admin', { userId: 'ADMIN', role: 'admin' });
        assert.notEqual(adminRes?.userId, 'user_8840457632', 'Admin must never hijack regular user session');
        assert.notEqual(adminRes?.session?.socket, fakeUserSocket, 'Admin must never receive regular user socket');

        // Admin explicitly passing another user's phone must also NOT return user_8840457632
        const adminCross = await findOrLoadSession('918840457632', { userId: 'ADMIN', role: 'admin' });
        assert.equal(adminCross?.session?.socket || null, null, 'Admin must not send via another user session');

        // Different user passing 8840457632 must get 403
        await assert.rejects(
            () => findOrLoadSession('918840457632', { userId: 'other_user_1', role: 'user', mobile: '919999999999' }),
            (err) => err && err.statusCode === 403
        );
    } finally {
        sessions.delete('user_8840457632');
    }
});

// ─── Test 11: Mobile SMS strict Admin & User device/message isolation ─────
test('11. smsRouter & smsDb: Admin and Users only see and send via their own connected SMS devices', async (t) => {
    const http = require('node:http');
    const express = require('express');
    const WebSocket = require('ws');
    const smsDb = require('../utils/smsDb');
    const smsRouter = require('../smsRouter');

    const devUserA = 'test_iso_userA_' + Date.now();
    const sentToUserA = [];
    const masterKey = smsDb.getSetting('api_key');

    smsDb.upsertDevice({
        deviceId: devUserA,
        deviceName: 'User A Phone',
        simCards: [{ slotIndex: 0, carrierName: 'Jio' }],
        simSettings: { incomingSim1: true, outgoingSim1: true, incomingSim2: true, outgoingSim2: true },
        ownerUserId: 'user_A_iso',
        deviceToken: 'dt_test_iso_userA_' + Date.now()
    });

    smsRouter.phoneSockets.set(devUserA, {
        readyState: WebSocket.OPEN,
        deviceId: devUserA,
        ownerUserId: 'user_A_iso',
        send: (payload) => sentToUserA.push(JSON.parse(payload))
    });

    const app = express();
    app.use(express.json());
    app.use(smsRouter);
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        // 1. Admin has NO connected device -> Admin /api/sms/send MUST NOT use User A's device, and MUST return 400 NO_DEVICE_CONNECTED
        const rAdmin = await fetch(`${baseUrl}/api/sms/send?apiKey=${encodeURIComponent(masterKey)}&recipient=9876543210&message=AdminTest`);
        const bodyAdmin = await rAdmin.json();
        assert.equal(rAdmin.status, 400);
        assert.equal(bodyAdmin.code, 'NO_DEVICE_CONNECTED');
        assert.equal(sentToUserA.length, 0, 'Admin SMS must NEVER be sent from User A phone');

        // 2. isDuplicateSms is scoped by ownerUserId so identical messages to different owners are not suppressed
        const sender = 'VM-TEST-' + Date.now();
        smsDb.saveIncomingSms({ deviceId: devUserA, sender, message: 'OTP 1234', simSlot: 0, ownerUserId: 'user_A_iso' });
        assert.equal(smsDb.isDuplicateSms(sender, 'OTP 1234', 60000, 'user_A_iso'), true);
        assert.equal(smsDb.isDuplicateSms(sender, 'OTP 1234', 60000, 'user_B_iso'), false);

        // 3. smsRouter resolveSmsUser supports dashboard JWT login (authenticateToken & wa_login cookie)
        const smsSrc = fs.readFileSync(path.join(__dirname, '../smsRouter.js'), 'utf8');
        assert.ok(smsSrc.includes('authenticateToken(token)'), 'resolveSmsUser must verify dashboard JWT via authenticateToken');
        assert.ok(smsSrc.includes('wa_login'), 'resolveSmsUser must support wa_login cookie for panel requests');

        // 4. Signed SMS QR pairing token survives server restarts (stateless HMAC verification)
        const signedTok = smsRouter.createPairingToken('9935413670');
        assert.equal(smsRouter.verifyPairingToken(signedTok), '9935413670');
        assert.equal(smsRouter.verifyPairingToken(signedTok + 'tampered'), null);
    } finally {
        smsRouter.phoneSockets.delete(devUserA);
        try { smsDb.deleteDevice(devUserA); } catch (e) {}
        server.close();
    }
});

// ─── Test 12: Unlimited Lifetime Plan (WhatsApp & SMS) ─────
test('12. auth.js & smsRouter.js: Unlimited Lifetime plan grants unlimited validity and unlimited messages', async (t) => {
    const authMod = require('../auth');
    const { Plan, getUserPlanFeatures, checkAndIncrementDailyUsage } = authMod;
    const origFindOne = Plan.findOne;

    Plan.findOne = () => ({
        lean: async () => ({
            planId: 'plan_unlim_test',
            service: 'whatsapp',
            name: 'Lifetime Unlimited WA',
            dailyLimit: 'Unlimited',
            validity: 'Unlimited Lifetime',
            isUnlimitedValidity: true,
            apiAccess: true,
            webAccess: true,
            bulkMsg: true,
            groupOption: true,
            scheduleMsg: true
        })
    });

    try {
        const u = { userId: 'usr_unlim_1', role: 'user', status: 'active', plan: 'Lifetime Unlimited WA', planExpiresAt: null };
        const features = await getUserPlanFeatures(u);
        assert.equal(features.active, true);
        assert.equal(features.isExpired, false);
        assert.equal(features.isUnlimited, true);
        assert.equal(features.dailyLimit, 999999999);

        const usageRes = await checkAndIncrementDailyUsage(u, 5000);
        assert.equal(usageRes.allowed, true);
        assert.equal(usageRes.limit, 999999999);
    } finally {
        Plan.findOne = origFindOne;
    }

    const smsSrc = fs.readFileSync(path.join(__dirname, '../smsRouter.js'), 'utf8');
    assert.ok(smsSrc.includes('isUnlimitedSmsPlan'), 'smsRouter must support Unlimited Lifetime SMS plans');
});
