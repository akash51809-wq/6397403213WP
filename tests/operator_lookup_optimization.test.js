const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const db = require(path.join(REPO_ROOT, 'plan API', 'services', 'db'));
const ezytmAccountService = require(path.join(REPO_ROOT, 'plan API', 'services', 'ezytmAccountService'));
const operatorCacheService = require(path.join(REPO_ROOT, 'plan API', 'services', 'operatorCacheService'));
const ezytmHelper = require(path.join(REPO_ROOT, 'plan API', 'services', 'ezytmHttpHelper'));

describe('Operator + Circle Lookup Maximum Speed Optimization', () => {
  let origIsDbConnected;
  let origQuery;
  let origGetActiveAccounts;
  let origGetNextActiveAccount;
  let origRecordSuccess;
  let origRecordFailure;

  let pgStore;
  let pgSelectCalls;
  let counters;
  let sessionExpiredOnce;
  let invalidResponseMode;
  let failPrimaryAccount;

  beforeEach(() => {
    origIsDbConnected = db.isDbConnected;
    origQuery = db.query;
    origGetActiveAccounts = ezytmAccountService.getActiveAccounts;
    origGetNextActiveAccount = ezytmAccountService.getNextActiveAccount;
    origRecordSuccess = ezytmAccountService.recordAccountSuccess;
    origRecordFailure = ezytmAccountService.recordAccountFailure;

    pgStore = new Map();
    pgSelectCalls = 0;
    counters = { loginGet: 0, loginPost: 0, opGet: 0, opPost: 0 };
    sessionExpiredOnce = false;
    invalidResponseMode = false;
    failPrimaryAccount = false;

    operatorCacheService.memoryCache.clear();
    ezytmHelper.resetRuntimeStateForTest();

    db.isDbConnected = () => true;
    db.query = async (sql, params = []) => {
      const s = String(sql).trim().toUpperCase();
      if (s.startsWith('SELECT') && s.includes('OPERATOR_FETCH_CACHE')) {
        pgSelectCalls++;
        const row = pgStore.get(params[0]);
        if (row && new Date(row.expires_at).getTime() > Date.now()) {
          return { rows: [row] };
        }
        return { rows: [] };
      }
      if (s.startsWith('INSERT INTO OPERATOR_FETCH_CACHE')) {
        const [mobile, operator, circle, opcode, circleCode, expiresAt] = params;
        pgStore.set(mobile, {
          mobile,
          operator,
          circle,
          opcode,
          circle_code: circleCode,
          cached_at: new Date().toISOString(),
          expires_at: expiresAt
        });
        return { rowCount: 1, rows: [] };
      }
      return { rows: [] };
    };

    const acc1 = { id: 'ACC_1', username: '9936099385', password: 'secret_pwd_1', status: 'Active' };
    const acc2 = { id: 'ACC_2', username: '9936099386', password: 'secret_pwd_2', status: 'Active' };

    ezytmAccountService.getActiveAccounts = async () => [acc1, acc2];
    ezytmAccountService.getNextActiveAccount = async () => acc1;
    ezytmAccountService.recordAccountSuccess = async () => {};
    ezytmAccountService.recordAccountFailure = async () => {};

    ezytmHelper.setHttpRequestForTest(async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();

      if (u.includes('Login.aspx')) {
        if (method === 'GET') {
          counters.loginGet++;
          return {
            status: 200,
            headers: { 'set-cookie': 'ASP.NET_SessionId=mock_sess_1; path=/' },
            text: '<input id="__VIEWSTATE" value="VS_LOGIN" /><input id="__VIEWSTATEGENERATOR" value="VSG1" /><input id="__EVENTVALIDATION" value="EV1" />'
          };
        }
        counters.loginPost++;
        const body = String(opts.body || '');
        if (failPrimaryAccount && body.includes('9936099385')) {
          return {
            status: 200,
            headers: {},
            text: '<span id="ContentPlaceHolder1_lblError">USER LOCKED.</span>'
          };
        }
        return {
          status: 302,
          headers: { 'set-cookie': '.ASPXAUTH=mock_auth_token; path=/' },
          text: ''
        };
      }

      if (u.includes('OperatorLook.aspx')) {
        if (method === 'GET') {
          counters.opGet++;
          return {
            status: 200,
            headers: {},
            text: '<input id="__VIEWSTATE" value="VS_OP" /><input id="__VIEWSTATEGENERATOR" value="VSG2" /><input id="__EVENTVALIDATION" value="EV2" />'
          };
        }
        counters.opPost++;
        if (sessionExpiredOnce) {
          sessionExpiredOnce = false;
          return {
            status: 302,
            headers: { location: '/Login.aspx' },
            text: 'Login.aspx'
          };
        }
        if (invalidResponseMode) {
          return {
            status: 200,
            headers: {},
            text: '<span id="ContentPlaceHolder1_lblMsg">Operator Name : Unknown Circle Name : </span>'
          };
        }
        const bodyStr = String(opts.body || '');
        const m = bodyStr.match(/TxtRechMobLoo(?:%24|\$)?[^=]*=(\d{10})/) || bodyStr.match(/=(\d{10})/);
        const mob = m ? m[1] : '9876543210';
        return {
          status: 200,
          headers: {},
          text: `<span id="ContentPlaceHolder1_lblMsg">Mobile No : ${mob} Operator Name : Reliance Jio Infocomm Limited Circle Name : Delhi</span>`
        };
      }

      throw new Error('Unexpected URL: ' + u);
    });
  });

  afterEach(() => {
    ezytmHelper.setHttpRequestForTest(null);
    ezytmHelper.resetRuntimeStateForTest();
    operatorCacheService.memoryCache.clear();
    db.isDbConnected = origIsDbConnected;
    db.query = origQuery;
    ezytmAccountService.getActiveAccounts = origGetActiveAccounts;
    ezytmAccountService.getNextActiveAccount = origGetNextActiveAccount;
    ezytmAccountService.recordAccountSuccess = origRecordSuccess;
    ezytmAccountService.recordAccountFailure = origRecordFailure;
  });

  test('1. Cache miss -> EzyTM lookup -> maps official codes -> populates memory & PG cache', async () => {
    const res = await ezytmHelper.lookupOperatorWithCache('9811111111');
    assert.strictEqual(res.operator, 'JIO');
    assert.strictEqual(res.circle, 'Delhi');
    assert.strictEqual(res.opCode, '11');
    assert.strictEqual(res.circleCode, '10');
    assert.strictEqual(res.cached, false);
    assert.strictEqual(counters.loginPost, 1);
    assert.strictEqual(counters.opPost, 1);
    assert.ok(pgStore.has('9811111111'));
    assert.ok(operatorCacheService.memoryCache.has('9811111111'));
  });

  test('2. Memory cache hit makes zero DB or EzyTM HTTP requests', async () => {
    await ezytmHelper.lookupOperatorWithCache('9811111112');
    counters = { loginGet: 0, loginPost: 0, opGet: 0, opPost: 0 };
    pgSelectCalls = 0;

    const hit = await ezytmHelper.lookupOperatorWithCache('9811111112');
    assert.strictEqual(hit.operator, 'JIO');
    assert.strictEqual(hit.circle, 'Delhi');
    assert.strictEqual(hit.cached, true);
    assert.strictEqual(pgSelectCalls, 0);
    assert.strictEqual(counters.loginPost, 0);
    assert.strictEqual(counters.opPost, 0);
  });

  test('3. PostgreSQL cache hit populates memory cache and makes zero EzyTM requests', async () => {
    pgStore.set('9811111113', {
      mobile: '9811111113',
      operator: 'VI',
      circle: 'Maharashtra',
      opcode: '6',
      circle_code: '90',
      cached_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600_000).toISOString()
    });

    const pgHit = await ezytmHelper.lookupOperatorWithCache('9811111113');
    assert.strictEqual(pgHit.operator, 'VI');
    assert.strictEqual(pgHit.circle, 'Maharashtra');
    assert.strictEqual(pgHit.opCode, '6');
    assert.strictEqual(pgHit.circleCode, '90');
    assert.strictEqual(pgHit.cached, true);
    assert.strictEqual(pgSelectCalls, 1);
    assert.strictEqual(counters.loginPost, 0);
    assert.strictEqual(counters.opPost, 0);

    // Subsequent call must hit memory cache with 0 PG selects
    const memHit = await ezytmHelper.lookupOperatorWithCache('9811111113');
    assert.strictEqual(memHit.operator, 'VI');
    assert.strictEqual(pgSelectCalls, 1);
  });

  test('4. Concurrent identical mobile requests coalesce into single login + single OperatorLook', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => ezytmHelper.lookupOperatorWithCache('9811111114'))
    );
    assert.strictEqual(results.length, 10);
    for (const r of results) {
      assert.strictEqual(r.operator, 'JIO');
      assert.strictEqual(r.circle, 'Delhi');
    }
    assert.strictEqual(counters.loginPost, 1);
    assert.strictEqual(counters.opPost, 1);
  });

  test('5. Concurrent distinct mobiles on cold auth share single-flight login and reuse ViewState', async () => {
    const nums = Array.from({ length: 15 }, (_, i) => String(9822222200 + i));
    const results = await Promise.all(nums.map(n => ezytmHelper.lookupOperatorWithCache(n)));
    assert.strictEqual(results.length, 15);
    assert.strictEqual(counters.loginPost, 1, 'Expected single-flight login across concurrent requests');
    assert.strictEqual(counters.opPost, 15);
    assert.ok(counters.opGet <= 10, `Expected ViewState cache to eliminate repeat GETs, got ${counters.opGet}`);
  });

  test('6. Session expiry auto-refreshes cookie and retries seamlessly; account failover works on primary lock', async () => {
    // First warm login
    await ezytmHelper.lookupOperatorWithCache('9833333301');
    assert.strictEqual(counters.loginPost, 1);

    // Simulate expired session on next POST
    sessionExpiredOnce = true;
    const res = await ezytmHelper.lookupOperatorWithCache('9833333302');
    assert.strictEqual(res.operator, 'JIO');
    assert.strictEqual(counters.loginPost, 2, 'Should re-login once on expired session');

    // Simulate primary account locked -> fails over to ACC_2
    ezytmHelper.resetRuntimeStateForTest();
    failPrimaryAccount = true;
    const resFailover = await ezytmHelper.lookupOperatorWithCache('9833333303');
    assert.strictEqual(resFailover.operator, 'JIO');
  });

  test('7. Invalid EzyTM response throws error and NEVER substitutes default AIRTEL/UP East', async () => {
    invalidResponseMode = true;
    await assert.rejects(
      () => ezytmHelper.lookupOperatorWithCache('9844444401'),
      /No valid operator or circle|Upstream pool request failed/i
    );
    assert.strictEqual(operatorCacheService.memoryCache.has('9844444401'), false);
    assert.strictEqual(pgStore.has('9844444401'), false);
  });

  test('8. Series Engine is completely removed from Operator + Circle Lookup modules', () => {
    const filesToVerify = [
      path.join(REPO_ROOT, 'planRouter.js'),
      path.join(REPO_ROOT, 'plan API', 'server.js'),
      path.join(REPO_ROOT, 'plan API', 'services', 'ezytmHttpHelper.js'),
      path.join(REPO_ROOT, 'plan API', 'services', 'operatorCacheService.js'),
      path.join(REPO_ROOT, 'plan API', 'services', 'telecomCodes.js')
    ];

    for (const f of filesToVerify) {
      const content = fs.readFileSync(f, 'utf8');
      assert.ok(!/seriesEngine/i.test(content), `${path.basename(f)} must not reference seriesEngine`);
      assert.ok(!/resolveTelecomDetails/i.test(content), `${path.basename(f)} must not reference resolveTelecomDetails`);
    }
  });
});
