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
});
