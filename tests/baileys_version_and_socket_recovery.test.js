const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

test('1. waSocketHelper: never caches isLatest:false fallback and falls back to fetchLatestWaWebVersion', async () => {
    const helper = require('../utils/waSocketHelper');
    assert.notDeepEqual(helper.FALLBACK_VERSION, [2, 3000, 1043857760], 'FALLBACK_VERSION must not be the deprecated 1043857760 version');

    helper.invalidateBaileysVersionCache();

    // Simulate fetchLatestBaileysVersion failing (isLatest: false) and fetchLatestWaWebVersion succeeding
    const staleBaileys = async () => ({ version: [2, 3000, 1043857760], isLatest: false });
    const liveWaWeb = async () => ({ version: [2, 3000, 1056685290], isLatest: true });

    const res = await helper.getFastBaileysVersion(staleBaileys, liveWaWeb);
    assert.deepEqual(res.version, [2, 3000, 1056685290], 'Must prefer live fetchLatestWaWebVersion when fetchLatestBaileysVersion returns isLatest:false');

    // Invalidate cache (as done on 405) and verify fresh call occurs
    helper.invalidateBaileysVersionCache();
    let waWebCalled = 0;
    const liveWaWeb2 = async () => {
        waWebCalled++;
        return { version: [2, 3000, 1056685299], isLatest: true };
    };
    const res2 = await helper.getFastBaileysVersion(staleBaileys, liveWaWeb2);
    assert.equal(waWebCalled, 1, 'invalidateBaileysVersionCache must force fresh version lookup');
    assert.deepEqual(res2.version, [2, 3000, 1056685299]);
});

test('2. userSessions.js: guards null socket against isWsOpen(undefined) deadlock and attaches listeners before DB await', () => {
    const src = fs.readFileSync(path.join(ROOT, 'userSessions.js'), 'utf8');

    assert.ok(
        src.includes('if (sockObj && !sockObj.__waClosed && wsObj && (isWsOpen(wsObj)'),
        '15s connecting guard must require non-null, non-closed socket and ws object so null socket never short-circuits'
    );

    const makeIdx = src.indexOf('const socket = makeWASocket(');
    const evConnIdx = src.indexOf("socket.ev.on('connection.update'");
    const upsertIdx = src.indexOf('await WhatsAppSession.updateOne(');
    assert.ok(makeIdx !== -1 && evConnIdx > makeIdx, 'connection.update listener must attach after makeWASocket');
    assert.ok(evConnIdx < upsertIdx, 'connection.update listener must attach synchronously BEFORE WhatsAppSession DB upsert');
    assert.ok(src.includes('invalidateBaileysVersionCache()'), 'userSessions.js must invalidate cached version on 405');
});

test('3. index.js: invalidates version cache on 405, never suppresses Slot 1 QR, and isolates regular user sessions', () => {
    const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

    assert.ok(src.includes('invalidateBaileysVersionCache()'), 'index.js must invalidate cached version on 405');
    assert.ok(src.includes('getPairingAdminSocket'), 'index.js must export getPairingAdminSocket for unlinked pairing sockets');
    assert.ok(!src.includes('Suppressing QR.'), 'index.js must not suppress Slot 1 QR when other slots/users are active');
    assert.ok(
        src.includes("String(key).startsWith('admin_') && sess?.status === 'connected'"),
        'getActiveAdminSocket fallback must only check admin_ slots, never regular user sessions'
    );
});

test('4. auth.js: pairing code checks socket ws openness and __waClosed before using socket', () => {
    const src = fs.readFileSync(path.join(ROOT, 'auth.js'), 'utf8');
    const pairStart = src.indexOf("router.post('/api/devices/pairing-code'");
    const pairEnd = src.indexOf("router.post('/api/devices/disconnect'", pairStart);
    const pairBody = src.slice(pairStart, pairEnd);

    assert.ok(pairBody.includes('getPairingAdminSocket'), 'pairing-code must support getPairingAdminSocket for unlinked admin sockets');
    assert.ok(pairBody.includes('isWsOpen('), 'pairing-code must verify underlying WebSocket is open before calling requestPairingCode');
    assert.ok(pairBody.includes('__waClosed'), 'pairing-code must reject closed sockets and trigger fresh session startup');
});
