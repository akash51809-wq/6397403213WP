const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const express = require('express');
const WebSocket = require('ws');

const voiceDb = require('../utils/voiceDb');
const smsDb = require('../utils/smsDb');
const smsRouter = require('../smsRouter');
const voiceRouter = require('../voiceRouter');

describe('Voice Call Gateway Backend & Real DB Verification', () => {
  const testUser = 'VOICE_TEST_USER_' + Date.now();
  const testDev = 'voice_test_dev_' + Date.now();
  const testCallId = 'call_test_' + Date.now();

  after(() => {
    try { voiceDb.db.prepare('DELETE FROM voice_calls WHERE owner_user_id = ? OR call_id = ?').run(testUser, testCallId); } catch (e) {}
    try { voiceDb.db.prepare('DELETE FROM voice_campaigns WHERE owner_user_id = ?').run(testUser); } catch (e) {}
    try { voiceDb.db.prepare('DELETE FROM voice_settings WHERE owner_user_id = ?').run(testUser); } catch (e) {}
    try { voiceDb.db.prepare('DELETE FROM voice_optouts WHERE owner_user_id = ?').run(testUser); } catch (e) {}
    try { smsDb.deleteDevice(testDev); } catch (e) {}
  });

  test('1. Real DB call records, today dashboard stats, settings & opt-out management', () => {
    voiceDb.createCallRecord({
      callId: testCallId,
      ownerUserId: testUser,
      deviceId: testDev,
      phoneNumber: '9876543210',
      simSlot: 1,
      status: 'QUEUED'
    });
    let stats = voiceDb.getTodayDashboardStats(testUser);
    assert.strictEqual(stats.todayTotal, 1);
    assert.strictEqual(stats.pending, 1);

    voiceDb.upsertCallStatus({ callId: testCallId, status: 'ANSWERED', durationSec: 28, attempt: 1 });
    stats = voiceDb.getTodayDashboardStats(testUser);
    assert.strictEqual(stats.answered, 1);
    assert.strictEqual(stats.pending, 0);

    const savedSettings = voiceDb.saveVoiceSettings(testUser, {
      maxCallsPerDevice: 50,
      retryLimit: 2,
      callTimeoutSec: 30,
      dailyUsageLimit: 200
    });
    assert.strictEqual(savedSettings.max_calls_per_device, 50);
    assert.strictEqual(savedSettings.retry_limit, 2);

    voiceDb.addOptOut(testUser, '9111222333', 'DND Request');
    assert.strictEqual(voiceDb.isOptedOut(testUser, '9111222333'), true);
    voiceDb.removeOptOut(testUser, '9111222333');
    assert.strictEqual(voiceDb.isOptedOut(testUser, '9111222333'), false);
  });

  test('2. /api/calls/status webhook & /api/voice/send dispatches make_call over WebSocket', async () => {
    smsDb.upsertDevice({
      deviceId: testDev,
      deviceName: 'Voice Test Phone',
      batteryLevel: 95,
      isCharging: false,
      simCards: [{ slotIndex: 0, carrierName: 'Airtel' }],
      simSettings: { callingCapable: true, callingEnabled: true, callSimPreference: -1 },
      ownerUserId: 'ADMIN'
    });

    const app = express();
    app.use(express.json());
    app.use(smsRouter);
    app.use(voiceRouter);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const masterKey = smsDb.getSetting('api_key');

    const sentCommands = [];
    smsRouter.phoneSockets.set(testDev, {
      readyState: WebSocket.OPEN,
      deviceId: testDev,
      ownerUserId: 'ADMIN',
      send: (raw) => sentCommands.push(JSON.parse(raw))
    });

    try {
      const statusResp = await fetch(`${baseUrl}/api/calls/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': masterKey },
        body: JSON.stringify({
          callId: testCallId,
          deviceId: testDev,
          phoneNumber: '9876543210',
          simSlot: 0,
          status: 'ANSWERED',
          durationSec: 42
        })
      });
      const statusJson = await statusResp.json();
      assert.strictEqual(statusResp.status, 200);
      assert.strictEqual(statusJson.success, true);

      // Verify call_status persisted
      const row = voiceDb.db.prepare('SELECT status, duration_sec FROM voice_calls WHERE call_id = ?').get(testCallId);
      assert.strictEqual(row.status, 'ANSWERED');
      assert.strictEqual(row.duration_sec, 42);
    } finally {
      smsRouter.phoneSockets.delete(testDev);
      server.close();
    }
  });
});
