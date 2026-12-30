const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');

const smsDb = require('../utils/smsDb');
const smsRouter = require('../smsRouter');

describe('SMS Gateway Multi-Device & Per-SIM Routing Verification', () => {
  const testDev1 = 'test_multi_dev_1_' + Date.now();
  const testDev2 = 'test_multi_dev_2_' + Date.now();

  after(() => {
    try { smsDb.deleteDevice(testDev1); } catch (e) {}
    try { smsDb.deleteDevice(testDev2); } catch (e) {}
  });

  test('1. Persists and retrieves independent simSettings for multiple devices', () => {
    smsDb.upsertDevice({
      deviceId: testDev1,
      deviceName: 'Test Phone 1',
      batteryLevel: 88,
      isCharging: false,
      simCards: [{ slotIndex: 0, carrierName: 'Airtel' }, { slotIndex: 1, carrierName: 'Jio' }],
      simSettings: {
        incomingSim1: true,
        incomingSim2: false,
        outgoingSim1: false,
        outgoingSim2: false
      },
      ownerUserId: 'ADMIN'
    });

    smsDb.upsertDevice({
      deviceId: testDev2,
      deviceName: 'Test Phone 2',
      batteryLevel: 72,
      isCharging: true,
      simCards: [{ slotIndex: 0, carrierName: 'VI' }, { slotIndex: 1, carrierName: 'BSNL' }],
      simSettings: {
        incomingSim1: true,
        incomingSim2: true,
        outgoingSim1: false,
        outgoingSim2: true
      },
      ownerUserId: 'ADMIN'
    });

    const d1 = smsDb.getDevice(testDev1);
    const d2 = smsDb.getDevice(testDev2);

    assert.strictEqual(d1.simSettings.incomingSim1, true);
    assert.strictEqual(d1.simSettings.incomingSim2, false);
    assert.strictEqual(d1.simSettings.outgoingSim1, false);
    assert.strictEqual(d1.simSettings.outgoingSim2, false);

    assert.strictEqual(d2.simSettings.incomingSim1, true);
    assert.strictEqual(d2.simSettings.incomingSim2, true);
    assert.strictEqual(d2.simSettings.outgoingSim1, false);
    assert.strictEqual(d2.simSettings.outgoingSim2, true);
  });

  test('2. Outgoing SMS auto-routing respects per-device SIM settings across multiple sockets', async () => {
    const app = express();
    app.use(express.json());
    app.use(smsRouter);

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const masterKey = smsDb.getSetting('api_key');

    const sentToDev1 = [];
    const sentToDev2 = [];

    smsRouter.phoneSockets.set(testDev1, {
      readyState: WebSocket.OPEN,
      deviceId: testDev1,
      ownerUserId: 'ADMIN',
      send: (payload) => sentToDev1.push(JSON.parse(payload))
    });
    smsRouter.phoneSockets.set(testDev2, {
      readyState: WebSocket.OPEN,
      deviceId: testDev2,
      ownerUserId: 'ADMIN',
      send: (payload) => sentToDev2.push(JSON.parse(payload))
    });

    try {
      // Auto route (simSlot=0): must skip testDev1 (outgoing OFF) and route to testDev2 SIM 2 (hardware slot 1)
      const rAuto = await fetch(`${baseUrl}/api/sms/send?apiKey=${encodeURIComponent(masterKey)}&recipient=9876543210&message=HelloMulti&simSlot=0`);
      const bodyAuto = await rAuto.json();
      assert.strictEqual(rAuto.status, 200);
      assert.strictEqual(bodyAuto.success, true);
      assert.strictEqual(bodyAuto.deviceId, testDev2);
      assert.strictEqual(bodyAuto.dispatchSim, 2);
      assert.strictEqual(sentToDev1.length, 0);
      assert.strictEqual(sentToDev2.length, 1);
      assert.strictEqual(sentToDev2[0].data.simSlot, 1);

      // Request SIM 1 explicitly when neither device enables SIM 1 outgoing -> must return 400
      const rSim1 = await fetch(`${baseUrl}/api/sms/send?apiKey=${encodeURIComponent(masterKey)}&recipient=9876543210&message=HelloSim1&simSlot=1`);
      const bodySim1 = await rSim1.json();
      assert.strictEqual(rSim1.status, 400);
      assert.strictEqual(bodySim1.code, 'NO_OUTGOING_SIM_ENABLED');

      // Enforce 100 SMS/day per SIM limit -> 101st SMS on testDev2 SIM 2 must return 429 DAILY_SMS_LIMIT_EXCEEDED
      for (let i = 1; i < 100; i++) {
        smsDb.saveOutgoingSms({
          id: `limit_msg_${testDev2}_${i}`,
          ownerUserId: 'ADMIN',
          deviceId: testDev2,
          deviceName: 'Test Phone 2',
          recipient: '9876543210',
          message: 'Limit Test',
          simSlot: 2,
          status: 'DISPATCHED_TO_PHONE'
        });
      }
      assert.strictEqual(smsDb.getDailySimSentCount(testDev2, 2), 100);

      const rLimit = await fetch(`${baseUrl}/api/sms/send?apiKey=${encodeURIComponent(masterKey)}&recipient=9876543210&message=OverLimit&simSlot=0`);
      const bodyLimit = await rLimit.json();
      assert.strictEqual(rLimit.status, 429);
      assert.strictEqual(bodyLimit.code, 'DAILY_SMS_LIMIT_EXCEEDED');
      assert.ok(String(bodyLimit.message).toLowerCase().includes('daily sms limit exceeded'));

      const counters = smsDb.getDailySimCounters('ADMIN');
      const dev2Counter = counters.find(c => c.deviceId === testDev2);
      assert.ok(dev2Counter, 'Counter must include testDev2');
      assert.strictEqual(dev2Counter.sim2Count, 100);
      assert.strictEqual(dev2Counter.sim2Remaining, 0);
    } finally {
      try { smsDb.db.prepare('DELETE FROM sms_outbox WHERE device_id = ?').run(testDev2); } catch (e) {}
      smsRouter.phoneSockets.delete(testDev1);
      smsRouter.phoneSockets.delete(testDev2);
      server.close();
    }
  });

  test('3. Per-user SMS auto-delete retention cleans only that user old data and keeps unconfigured users unlimited', async () => {
    const userA = 'ret_user_a_' + Date.now();
    const userB = 'ret_user_b_' + Date.now();
    const oldTs = Date.now() - (10 * 24 * 60 * 60 * 1000); // 10 days ago
    const newTs = Date.now() - (1 * 24 * 60 * 60 * 1000);  // 1 day ago

    try {
      smsDb.db.prepare(`INSERT INTO sms_outbox (id, owner_user_id, device_id, recipient, message, sim_slot, status, sent_date_ist, created_at_ist, created_at) VALUES (?, ?, 'd1', '9999999999', 'oldA', 1, 'SENT', '2026-01-01', '2026-01-01', ?)`).run('out_old_' + userA, userA, oldTs);
      smsDb.db.prepare(`INSERT INTO sms_outbox (id, owner_user_id, device_id, recipient, message, sim_slot, status, sent_date_ist, created_at_ist, created_at) VALUES (?, ?, 'd1', '9999999999', 'newA', 1, 'SENT', '2026-12-29', '2026-12-29', ?)`).run('out_new_' + userA, userA, newTs);
      smsDb.db.prepare(`INSERT INTO sms_outbox (id, owner_user_id, device_id, recipient, message, sim_slot, status, sent_date_ist, created_at_ist, created_at) VALUES (?, ?, 'd2', '9999999999', 'oldB', 1, 'SENT', '2026-01-01', '2026-01-01', ?)`).run('out_old_' + userB, userB, oldTs);

      // User A sets 5 days retention; User B sets nothing (unlimited)
      smsDb.setUserSmsSettings(userA, 5);
      assert.strictEqual(smsDb.getUserSmsSettings(userA).retentionDays, 5);
      assert.strictEqual(smsDb.getUserSmsSettings(userB).retentionDays, 0);

      await smsDb.cleanupPerUserData();

      const rowsA = smsDb.getOutgoingSmsList({ ownerUserId: userA });
      const rowsB = smsDb.getOutgoingSmsList({ ownerUserId: userB });
      assert.strictEqual(rowsA.length, 1, 'User A old 10d record must be deleted, 1d kept');
      assert.strictEqual(rowsA[0].id, 'out_new_' + userA);
      assert.strictEqual(rowsB.length, 1, 'User B unlimited record must NEVER be deleted');
    } finally {
      try { smsDb.db.prepare('DELETE FROM sms_outbox WHERE owner_user_id IN (?, ?)').run(userA, userB); } catch (e) {}
      try { smsDb.db.prepare('DELETE FROM sms_user_settings WHERE owner_user_id IN (?, ?)').run(userA, userB); } catch (e) {}
    }
  });
});
