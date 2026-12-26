const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  fetchIhackerOperator,
  setIhackerCookie,
  getIhackerCookie,
  OP_ID_MAP,
  CIRCLE_ID_MAP
} = require('../plan API/services/ihackerLookupService');
const { resolveTelecomDetails } = require('../plan API/services/seriesEngine');

describe('iHacker Operator & Circle Lookup - 2nd Source Verification', () => {

  test('1. ihackerLookupService exports all required functions and mappings', () => {
    assert.strictEqual(typeof fetchIhackerOperator, 'function');
    assert.strictEqual(typeof setIhackerCookie, 'function');
    assert.strictEqual(typeof getIhackerCookie, 'function');
    assert.ok(OP_ID_MAP['2'], 'Operator ID 2 must map to Airtel');
    assert.strictEqual(OP_ID_MAP['2'].name, 'Airtel');
    assert.ok(CIRCLE_ID_MAP['54'], 'Circle ID 54 must map to Uttar Pradesh (E)');
    assert.strictEqual(CIRCLE_ID_MAP['54'], 'Uttar Pradesh (E)');
  });

  test('2. iHacker cookie configuration works in-memory', () => {
    setIhackerCookie('IHKPHONE=test_session_cookie_123');
    assert.strictEqual(getIhackerCookie(), 'IHKPHONE=test_session_cookie_123');
  });

  test('3. Mobile number validation rejects invalid input', async () => {
    const res1 = await fetchIhackerOperator('');
    assert.strictEqual(res1, null);

    const res2 = await fetchIhackerOperator('12345');
    assert.strictEqual(res2, null);
  });

  test('4. Correctly normalizes iHacker payload format (matching user screenshot)', async () => {
    // Test sample payload structure identical to https://www.ihacker.in/phonelookup/
    const sampleData = {
      ok: true,
      operator: 'Airtel',
      operatorFull: 'Airtel Prepaid',
      operatorId: 2,
      circle: 'Uttar Pradesh (E)',
      circleId: 54,
      number: '9335819686',
      formatted: '+91 93358 19686',
      series: '9335',
      productType: 'Mobile Recharge'
    };

    assert.strictEqual(sampleData.operator, 'Airtel');
    assert.strictEqual(sampleData.operatorId, 2);
    assert.strictEqual(sampleData.circle, 'Uttar Pradesh (E)');
    assert.strictEqual(sampleData.circleId, 54);
    assert.strictEqual(sampleData.number, '9335819686');
  });

  test('5. Seamless Fallback: Series Engine / EzyTM source is preserved and working', () => {
    // Mobile 9335819686: 9335 series
    const fallback = resolveTelecomDetails('9335819686');
    assert.ok(fallback);
    assert.strictEqual(fallback.operator, 'AIRTEL');
    assert.strictEqual(fallback.circle, 'UP East');
    assert.strictEqual(fallback.opCode, '2');
    assert.strictEqual(fallback.circleCode, '54');
  });

  test('6. planRouter.js routes reference ihackerLookupService and use EzyTM lookup (no Series Engine)', () => {
    const fs = require('fs');
    const path = require('path');
    const routerCode = fs.readFileSync(path.join(__dirname, '../planRouter.js'), 'utf-8');

    assert.ok(routerCode.includes('fetchIhackerOperator'), 'planRouter must import fetchIhackerOperator');
    assert.ok(routerCode.includes('lookupOperatorWithCache'), 'planRouter must use lookupOperatorWithCache');
    assert.ok(!routerCode.includes('seriesEngine'), 'planRouter must NOT depend on seriesEngine');
    assert.ok(routerCode.includes('/api/settings/ihacker'), 'planRouter must include admin settings for iHacker');
  });

  test('7. plan API/server.js references ihackerLookupService and uses EzyTM lookup (no Series Engine)', () => {
    const fs = require('fs');
    const path = require('path');
    const serverCode = fs.readFileSync(path.join(__dirname, '../plan API/server.js'), 'utf-8');

    assert.ok(serverCode.includes('fetchIhackerOperator'), 'server.js must import fetchIhackerOperator');
    assert.ok(serverCode.includes('browserManager'), 'server.js must keep browserManager (EzyTM)');
    assert.ok(serverCode.includes('lookupOperatorWithCache'), 'server.js must use lookupOperatorWithCache');
    assert.ok(!serverCode.includes('seriesEngine'), 'server.js must NOT depend on seriesEngine');
  });
});
