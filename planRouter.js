const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { authRequired, User } = require('./auth');
const { User: DbUser } = require('./db');

// Telecom Services from "plan API"
const { resolveTelecomDetails, OPERATOR_CODE_MAP, CIRCLE_CODE_MAP } = require('./plan API/services/seriesEngine');
const { fetchIhackerOperator, setIhackerCookie, getIhackerCookie, getIhackerCookieInfo } = require('./plan API/services/ihackerLookupService');
const { lookupOperatorEzytmHttp } = require('./plan API/services/ezytmHttpHelper');
const { fetchOperatorPlans, OPERATORS_LIST, CIRCLES_LIST, DOC_OPERATORS_LIST, DOC_CIRCLES_LIST } = require('./plan API/services/mobilePlanService');

function extractApiCreds(params = {}) {
  const apiUserId =
    params.ApiUserID ||
    params.apiuserid ||
    params.apiUserId ||
    params.apimember_id ||
    params.member_id ||
    params.MemberId ||
    params.userMobile ||
    params.username;
  const token =
    params.token ||
    params.Token ||
    params.api_password ||
    params.ApiPassword ||
    params.apipassword ||
    params.password ||
    params.Password ||
    params.api_token ||
    params.apiToken;
  return { apiUserId, token };
}
const { fetchRofferDetails } = require('./plan API/services/rofferService');
const { fetchLastRechargeDetails } = require('./plan API/services/rechargeCheckService');
const { fetchDthInfoDetails, DTH_OPERATOR_MAP } = require('./plan API/services/dthInfoService');
const operatorCacheService = require('./plan API/services/operatorCacheService');
const { getUsers, saveUser, findUser, deductUserHit, regenerateUserToken } = require('./plan API/services/userService');
const { authenticateApiRequest } = require('./plan API/services/clientService');
const { getClientIp } = require('./plan API/services/ipService');

// Helper to deduct hit & wallet balance for developer REST requests
async function checkAndDeductPlanHit(auth, res, mobileNo = null) {
  let appUser = null;
  const UserModel = User || DbUser;
  if (auth && auth.user && UserModel) {
    try {
      if (auth.user.id) {
        appUser = await UserModel.findOne({ userId: auth.user.id }) || await UserModel.findOne({ id: auth.user.id });
      }
      if (!appUser && auth.user.mobile) {
        appUser = await UserModel.findOne({ mobile: auth.user.mobile });
      }
    } catch (e) {}
  }

  // 1. Direct Admin Bypass check: Checks auth.user (Master token / 8840457632) and appUser
  const adminMobile = (process.env.ADMIN_PHONE || process.env.PLANAPI_USERNAME || '8840457632').replace(/\D/g, '').slice(-10);
  const authUserMobile = String(auth?.user?.mobile || '').replace(/\D/g, '').slice(-10);
  const appUserMobile = String(appUser?.mobile || '').replace(/\D/g, '').slice(-10);

  const isAdmin = (
    auth?.user?.role === 'admin' ||
    String(auth?.user?.id || '').toUpperCase().includes('ADMIN') ||
    authUserMobile === adminMobile ||
    authUserMobile === '8840457632' ||
    appUser?.role === 'admin' ||
    String(appUser?.userId || '').toUpperCase() === 'ADMIN' ||
    appUserMobile === adminMobile ||
    appUserMobile === '8840457632'
  );

  if (isAdmin) return true;

  // 2. Strict Active Subscription check for regular users
  const { isUserServiceOnDemo } = require('./auth');
  const isPlanDemo = appUser ? isUserServiceOnDemo(appUser, 'plan') : false;
  const planOv = appUser?.demoOverrides?.plan;
  const isTillHits = isPlanDemo && planOv?.validityMode === 'till_hits';
  const planExpTime = appUser?.planApiExpiresAt ? new Date(appUser.planApiExpiresAt).getTime() : 0;
  const waExpTime = appUser?.planExpiresAt ? new Date(appUser.planExpiresAt).getTime() : 0;
  const isDemoEnabled = !isPlanDemo || planOv?.enabled !== false;

  const isPlanActive = Boolean(
    appUser &&
    isDemoEnabled &&
    (appUser.planApiPlan || appUser.plan) &&
    (
      (isTillHits && (!planExpTime || planExpTime > Date.now())) ||
      (planExpTime && planExpTime > Date.now()) ||
      (waExpTime && waExpTime > Date.now())
    )
  );

  if (!isPlanActive) {
    res.status(200).json({
      "ERROR": "4",
      "STATUS": "4",
      "error": "4",
      ...(mobileNo ? { "Mobile": String(mobileNo).trim(), "MOBILENO": String(mobileNo).trim() } : {}),
      "Operator": "null",
      "OpCode": "null",
      "Circle": "null",
      "CircleCode": "null",
      "RDATA": null,
      "DATA": null,
      "Message": "Active Plan API Required! Your plan has expired or is not active. Please subscribe or activate 1-time free demo.",
      "MESSAGE": "Active Plan API Required! Your plan has expired or is not active. Please subscribe or activate 1-time free demo."
    });
    return false;
  }

  // 3. Ensure Plan API hit record exists (e.g. fresh signup demo or server restart) and deduct hit
  if (appUser) {
    await getOrCreatePlanUser(appUser).catch(() => {});
  }
  const userId = auth?.user?.id || appUser?.userId || appUser?.id || auth?.user?.mobile || appUser?.mobile;
  const hitCheck = await deductUserHit(userId);
  if (!hitCheck.allowed) {
    res.status(200).json({
      "ERROR": "4",
      "STATUS": "4",
      "error": "4",
      ...(mobileNo ? { "Mobile": String(mobileNo).trim(), "MOBILENO": String(mobileNo).trim() } : {}),
      "Operator": "null",
      "OpCode": "null",
      "Circle": "null",
      "CircleCode": "null",
      "RDATA": null,
      "DATA": null,
      "Message": "Hits Exhausted! Insufficient plan API hits. Please purchase or renew your Plan API package from subscription plans.",
      "MESSAGE": "Hits Exhausted! Insufficient plan API hits. Please purchase or renew your Plan API package from subscription plans."
    });
    return false;
  }
  return true;
}

// Helper to check user plan hit quota on portal panel requests
async function checkAndDeductPanelHit(req, res) {
  try {
    const authHeader = req.headers['authorization'];
    let token = (authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '') || req.query.token;
    if (!token && req.cookies && req.cookies.wa_login) token = req.cookies.wa_login;
    if (!token && req.headers.cookie) {
      const match = req.headers.cookie.match(/(?:^|;\s*)wa_login=([^;]+)/);
      if (match) token = decodeURIComponent(match[1]).trim();
    }

    let authUser = req.user;
    if (!authUser && token) {
      const { authenticateToken } = require('./auth');
      authUser = await authenticateToken(token);
    }

    if (!authUser) {
      res.status(401).json({
        success: false,
        message: 'कृपया पहले लॉगिन करें।'
      });
      return false;
    }

    const isAdmin = authUser.role === 'admin' || String(authUser.userId).toUpperCase() === 'ADMIN';
    if (isAdmin) return true;

    // Strict plan check
    const { isUserServiceOnDemo } = require('./auth');
    const isPlanDemo = isUserServiceOnDemo(authUser, 'plan');
    const planOv = authUser?.demoOverrides?.plan;
    const isTillHits = isPlanDemo && planOv?.validityMode === 'till_hits';
    const planExpTime = authUser?.planApiExpiresAt ? new Date(authUser.planApiExpiresAt).getTime() : 0;
    const waExpTime = authUser?.planExpiresAt ? new Date(authUser.planExpiresAt).getTime() : 0;
    const isDemoEnabled = !isPlanDemo || planOv?.enabled !== false;

    const isPlanActive = Boolean(
      isDemoEnabled &&
      (authUser.planApiPlan || authUser.plan) &&
      (
        (isTillHits && (!planExpTime || planExpTime > Date.now())) ||
        (planExpTime && planExpTime > Date.now()) ||
        (waExpTime && waExpTime > Date.now())
      )
    );

    if (!isPlanActive) {
      res.status(403).json({
        success: false,
        code: 'PLAN_REQUIRED',
        message: 'Active Plan API पैकेज की आवश्यकता है! आपका Plan API प्लान समाप्त हो चुका है या एक्टिव नहीं है। कृपया Subscription पेज पर जाकर प्लान सब्सक्राइब करें या 1-Time फ्री डेमो एक्टिवेट करें।'
      });
      return false;
    }

    // Ensure Plan API hit record exists and deduct from user's Plan API hit quota
    await getOrCreatePlanUser(authUser).catch(() => {});
    const userId = authUser.userId || authUser.id || authUser.mobile;
    const hitCheck = await deductUserHit(userId);
    if (!hitCheck.allowed) {
      res.status(403).json({
        success: false,
        code: 'HITS_EXHAUSTED',
        message: 'आपके Plan API के टेस्ट हिट्स (Hits) समाप्त हो चुके हैं! कृपया अतिरिक्त हिट्स या प्लान खरीदें।'
      });
      return false;
    }
    return true;
  } catch (e) {
    res.status(500).json({ success: false, message: 'Plan validation error: ' + e.message });
    return false;
  }
}

// User helper to get or auto-initialize Plan API user profile with test hits
async function getOrCreatePlanUser(authUser) {
  if (!authUser) return null;
  const identifier = authUser.mobile || authUser.username || authUser.userId || 'User';
  const cleanMobile = String(identifier).trim().replace(/\D/g, '').slice(-10);
  const targetId = cleanMobile.length === 10 ? cleanMobile : String(identifier).trim();

  let user = await findUser(targetId);
  if (!user) {
    let defaultHits = 100;
    if (authUser.demoOverrides?.plan?.hits !== undefined) {
      defaultHits = Math.max(0, parseInt(authUser.demoOverrides.plan.hits, 10) || 0);
    } else if (authUser.planApiPlan) {
      try {
        const { getDemoSettings } = require('./auth');
        const ds = await getDemoSettings();
        defaultHits = Math.max(0, parseInt(ds?.plan?.hits ?? 100, 10) || 0);
      } catch (e) {}
    } else {
      defaultHits = 0;
    }
    user = await saveUser({
      name: authUser.name || authUser.username || 'User',
      mobile: targetId,
      id: authUser.userId || ('USR_' + targetId),
      totalHits: defaultHits,
      remainingHits: defaultHits,
      usedHits: 0,
      status: 'Active'
    });
  }
  return user;
}

// -------------------------------------------------------------
// 1. DASHBOARD PORTAL ENDPOINTS
// -------------------------------------------------------------

// Get Logged-in User's Plan API stats (hits, token, etc.)
router.get('/api/plans/user/stats', authRequired, async (req, res) => {
  try {
    const user = await getOrCreatePlanUser(req.user);
    res.json({
      success: true,
      stats: {
        id: user.id,
        name: user.name,
        mobile: user.mobile,
        apiToken: user.apiToken,
        remainingHits: user.remainingHits,
        totalHits: user.totalHits,
        usedHits: user.usedHits,
        status: user.status
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Regenerate API Token for user
router.post('/api/plans/user/regenerate-token', authRequired, async (req, res) => {
  try {
    const user = await getOrCreatePlanUser(req.user);
    const updated = await regenerateUserToken(user.mobile || user.id);
    res.json({
      success: true,
      message: 'New Plan API token generated successfully!',
      apiToken: updated.apiToken,
      stats: {
        apiToken: updated.apiToken,
        remainingHits: updated.remainingHits,
        totalHits: updated.totalHits,
        usedHits: updated.usedHits
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Get Operators and Circles metadata
router.get('/api/plans/mobile/meta', (req, res) => {
  try {
    res.json({
      success: true,
      operators: OPERATORS_LIST || [],
      circles: CIRCLES_LIST || [],
      docOperators: DOC_OPERATORS_LIST || [],
      docCircles: DOC_CIRCLES_LIST || []
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Query Mobile Plans by Operator and Circle
router.post('/api/plans/mobile/query', async (req, res) => {
  const t0 = performance.now();
  try {
    const { operatorCode, circleCode, userMobile } = req.body;
    if (!operatorCode) {
      return res.status(400).json({ success: false, message: 'Operator code is required.' });
    }

    let hitInfo = null;
    if (userMobile) {
      hitInfo = await deductUserHit(userMobile);
    }

    const result = fetchOperatorPlans(operatorCode, circleCode || '70');
    const elapsedMs = (performance.now() - t0).toFixed(2);

    res.json({
      success: true,
      data: {
        operator: result.operator,
        circle: result.circle,
        plans: result.plans,
        responseTime: `${elapsedMs} ms`,
        remainingHits: hitInfo ? hitInfo.remainingHits : undefined
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Real-Time Operator & Circle Lookup (Ultra-fast < 1ms)
router.post(['/api/lookup/operator', '/api/lookup/full'], async (req, res) => {
  const t0 = performance.now();
  try {
    const rawMobile = req.body.mobile || req.body.mobileNumber || req.body.number;
    if (!rawMobile || String(rawMobile).trim().length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required.' });
    }

    const cleanMobile = String(rawMobile).trim().replace(/\D/g, '').slice(-10);

    const allowed = await checkAndDeductPanelHit(req, res);
    if (!allowed) return;

    // 1. Check cache first (only trust live EzyTM cache or try EzyTM live lookup)
    let result = await operatorCacheService.getOperator(cleanMobile);

    // 2. Primary Source: EzyTM (planapi.in OperatorLook.aspx via Pool)
    if (!result || !result.operator || result.operator === 'Unknown' || result.source !== 'ezytm') {
      try {
        const ezytmRes = await lookupOperatorEzytmHttp(cleanMobile);
        if (ezytmRes && ezytmRes.operator && ezytmRes.operator !== 'Unknown') {
          result = {
            mobile: cleanMobile,
            operator: ezytmRes.operator,
            circle: ezytmRes.circle,
            opCode: ezytmRes.opCode,
            circleCode: ezytmRes.circleCode,
            source: 'ezytm',
            cached: false
          };
          await operatorCacheService.setOperator(cleanMobile, result);
        }
      } catch (ezytmErr) {}
    }

    // 3. Optional iHacker only if explicitly enabled by env flag
    if ((!result || !result.operator || result.operator === 'Unknown') && process.env.ENABLE_IHACKER_LOOKUP === 'true') {
      try {
        const ihackerRes = await fetchIhackerOperator(cleanMobile, {
          cf_token: req.body.cf_token,
          cookie: req.body.cookie
        });
        if (ihackerRes && ihackerRes.operator && ihackerRes.operator !== 'Unknown') {
          result = {
            mobile: cleanMobile,
            operator: ihackerRes.operator,
            operatorFull: ihackerRes.operatorFull,
            circle: ihackerRes.circle,
            opCode: ihackerRes.opCode,
            circleCode: ihackerRes.circleCode,
            series: ihackerRes.series,
            productType: ihackerRes.productType,
            formatted: ihackerRes.formatted,
            source: 'ihacker',
            cached: false
          };
          await operatorCacheService.setOperator(cleanMobile, result);
        }
      } catch (ihackerErr) {}
    }

    // 4. Fallback to Series Engine when upstream is unavailable (never overwrite cache with synthetic fallback)
    if (!result || !result.operator || result.operator === 'Unknown') {
      const resolved = resolveTelecomDetails(cleanMobile);
      result = {
        mobile: cleanMobile,
        operator: resolved.operator,
        circle: resolved.circle,
        opCode: resolved.opCode,
        circleCode: resolved.circleCode,
        source: 'seriesEngine',
        cached: false
      };
    }

    // Strip internal upstream provider identifiers before returning to user panel
    const {
      source: _omitSource,
      engine: _omitEngine,
      operatorLogo: _omitLogo,
      ...publicResult
    } = result || {};

    const elapsedMs = (performance.now() - t0).toFixed(4);
    res.json({
      success: true,
      data: {
        ...publicResult,
        responseTime: `${elapsedMs} ms`
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Query Customer R-Offer (Special Best Offers)
router.post('/api/roffer/query', async (req, res) => {
  const t0 = performance.now();
  try {
    const rawMobile = req.body.mobile || req.body.mobileNumber || req.body.number;
    const operatorCode = req.body.operatorCode || req.body.operator || req.body.opCode;
    if (!rawMobile || String(rawMobile).trim().length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required.' });
    }

    const cleanMobile = String(rawMobile).trim().replace(/\D/g, '').slice(-10);

    const allowed = await checkAndDeductPanelHit(req, res);
    if (!allowed) return;

    const result = await fetchRofferDetails(cleanMobile, operatorCode);
    const elapsedMs = (performance.now() - t0).toFixed(2);

    res.json({
      success: true,
      data: result,
      responseTime: `${elapsedMs} ms`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Query DTH Customer Information & Balance
router.post('/api/dth/query', async (req, res) => {
  const t0 = performance.now();
  try {
    const rawNumber = req.body.dthNumber || req.body.mobile || req.body.number;
    const operatorCode = req.body.operatorCode || req.body.operator || req.body.opCode;
    if (!rawNumber || String(rawNumber).trim().length < 8) {
      return res.status(400).json({ success: false, message: 'Valid DTH VC / Subscriber ID is required.' });
    }

    const cleanNumber = String(rawNumber).trim().replace(/\D/g, '');

    const allowed = await checkAndDeductPanelHit(req, res);
    if (!allowed) return;

    const result = await fetchDthInfoDetails(cleanNumber, operatorCode);
    const elapsedMs = (performance.now() - t0).toFixed(2);

    res.json({
      success: true,
      data: result,
      responseTime: `${elapsedMs} ms`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Query Last Recharge Check
router.post('/api/recharge/query', async (req, res) => {
  const t0 = performance.now();
  try {
    const rawMobile = req.body.mobile || req.body.mobileNumber || req.body.number;
    const operatorCode = req.body.operatorCode || req.body.operator || req.body.opCode;
    if (!rawMobile || String(rawMobile).trim().length < 8) {
      return res.status(400).json({ success: false, message: 'Valid Mobile or VC number is required.' });
    }

    const cleanNumber = String(rawMobile).trim().replace(/\D/g, '');

    const allowed = await checkAndDeductPanelHit(req, res);
    if (!allowed) return;

    const result = await fetchLastRechargeDetails(cleanNumber, operatorCode);
    const elapsedMs = (performance.now() - t0).toFixed(2);

    res.json({
      success: true,
      data: result,
      responseTime: `${elapsedMs} ms`
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin: Manage EzyTM Accounts Pool (Rotation Pool)
const ezytmAccountService = require('./plan API/services/ezytmAccountService');

function checkIsAdminUser(req, res) {
  const isAdmin = req.user && (req.user.role === 'admin' || String(req.user.userId).toUpperCase() === 'ADMIN');
  if (!isAdmin) {
    res.status(403).json({ success: false, message: 'Admin access required.' });
    return false;
  }
  return true;
}

router.get(['/api/settings/ezytm', '/api/admin/ezytm-accounts', '/api/admin/plan-pool'], authRequired, async (req, res) => {
  if (!checkIsAdminUser(req, res)) return;
  try {
    const accounts = await ezytmAccountService.getAllAccounts();
    res.json({ success: true, accounts, data: accounts });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(['/api/settings/ezytm', '/api/admin/ezytm-accounts', '/api/admin/plan-pool'], authRequired, async (req, res) => {
  if (!checkIsAdminUser(req, res)) return;
  try {
    const username = String(req.body.username || req.body.userId || '').trim();
    const password = String(req.body.password || '').trim();
    const label = req.body.label ? String(req.body.label).trim() : `Pool (${username})`;

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'User ID (Mobile No) and Password are required.' });
    }

    const account = await ezytmAccountService.addAccount({ username, password, label });
    res.json({ success: true, message: 'Pool Account added to rotation pool successfully!', account });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.all(['/api/settings/ezytm/:id/toggle', '/api/admin/ezytm-accounts/:id/toggle', '/api/admin/plan-pool/:id/toggle'], authRequired, async (req, res) => {
  if (!checkIsAdminUser(req, res)) return;
  try {
    const updated = await ezytmAccountService.toggleAccountStatus(req.params.id);
    res.json({ success: true, message: 'Pool Account status updated!', account: updated });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.delete(['/api/settings/ezytm/:id', '/api/admin/ezytm-accounts/:id', '/api/admin/plan-pool/:id'], authRequired, async (req, res) => {
  if (!checkIsAdminUser(req, res)) return;
  try {
    await ezytmAccountService.deleteAccount(req.params.id);
    res.json({ success: true, message: 'Pool Account removed from rotation pool.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: iHacker Lookup Source Configuration
router.get(['/api/settings/ihacker', '/api/admin/ihacker'], authRequired, (req, res) => {
  if (!checkIsAdminUser(req, res)) return;
  const cookie = getIhackerCookie();
  res.json({
    success: true,
    source: 'ihacker',
    targetUrl: 'https://www.ihacker.in/phonelookup/',
    enabled: true,
    hasCookie: Boolean(cookie),
    cookieMasked: cookie ? (cookie.length > 15 ? cookie.slice(0, 10) + '...' + cookie.slice(-5) : '***') : ''
  });
});

// Admin & Auto-Sync Extension: iHacker Lookup Source Status & Sync
router.get(['/api/sync/ihacker-cookie', '/api/sync/ihacker-cookie/status'], (req, res) => {
  const syncKey = req.headers['x-sync-key'] || req.query.syncKey;
  const validKeys = [
    'ers_sync_secret_8899',
    process.env.IHACKER_SYNC_KEY,
    process.env.SESSION_ENCRYPTION_KEY
  ].filter(Boolean);

  const isAuthorized = Boolean(syncKey && validKeys.includes(syncKey)) || (req.session && req.session.user && req.session.user.role === 'admin');
  if (!isAuthorized) {
    return res.status(403).json({ success: false, message: 'Invalid or missing sync key' });
  }

  const info = getIhackerCookieInfo();
  res.json({
    success: true,
    source: 'ihacker',
    targetUrl: 'https://www.ihacker.in/phonelookup/',
    ...info
  });
});

router.post(['/api/settings/ihacker', '/api/admin/ihacker', '/api/sync/ihacker-cookie'], async (req, res) => {
  const syncKey = req.headers['x-sync-key'] || req.body.syncKey || req.query.syncKey;
  const validKeys = [
    'ers_sync_secret_8899',
    process.env.IHACKER_SYNC_KEY,
    process.env.SESSION_ENCRYPTION_KEY
  ].filter(Boolean);
  
  let isAuthorized = Boolean(syncKey && validKeys.includes(syncKey));
  if (!isAuthorized) {
    if (!checkIsAdminUser(req, res)) return;
  }

  const rawCookie = req.body.cookie || req.body.session || '';
  if (rawCookie) {
    const clean = String(rawCookie).trim();
    const cookieStr = clean.includes('=') ? clean : `IHKPHONE=${clean}`;
    setIhackerCookie(cookieStr);
  }

  const info = getIhackerCookieInfo();
  res.json({
    success: true,
    message: 'iHacker session cookie synced successfully!',
    ...info
  });
});

// Admin & Sync Test: Test iHacker lookup with the active synced cookie
router.all(['/api/sync/ihacker-cookie/test', '/api/settings/ihacker/test'], async (req, res) => {
  const syncKey = req.headers['x-sync-key'] || req.body?.syncKey || req.query.syncKey;
  const validKeys = [
    'ers_sync_secret_8899',
    process.env.IHACKER_SYNC_KEY,
    process.env.SESSION_ENCRYPTION_KEY
  ].filter(Boolean);

  const isAuthorized = Boolean(syncKey && validKeys.includes(syncKey)) || (req.session && req.session.user && req.session.user.role === 'admin');
  if (!isAuthorized) {
    return res.status(403).json({ success: false, message: 'Invalid or missing sync key' });
  }

  const mobile = req.query.mobile || req.body?.mobile || '9335819686';
  const cookie = getIhackerCookie();
  const result = await fetchIhackerOperator(mobile, { cookie });
  res.json({
    success: Boolean(result),
    mobile,
    hasCookie: Boolean(cookie),
    cookieMasked: cookie ? (cookie.length > 15 ? cookie.slice(0, 10) + '...' + cookie.slice(-5) : '***') : '',
    result: result || 'Failed or Captcha Required'
  });
});

// Available Hit Packs & Pricing
router.get('/api/plans/pricing', (req, res) => {
  res.json({
    success: true,
    packs: [
      {
        id: 'pack_starter',
        name: 'Starter Developer Pack',
        hits: 2000,
        price: 199,
        popular: false,
        features: ['Operator & Circle Lookup', 'Mobile Plans Browse', 'Standard Speed (< 1ms)', 'API Token Access']
      },
      {
        id: 'pack_business',
        name: 'Business Pro Pack',
        hits: 8000,
        price: 499,
        popular: true,
        features: ['All Starter Features', 'Live R-Offer Check', 'DTH Customer Info Verification', 'Higher Rate Limit (120 req/min)']
      },
      {
        id: 'pack_enterprise',
        name: 'High Volume Enterprise',
        hits: 30000,
        price: 1499,
        popular: false,
        features: ['All Business Features', 'Last Recharge Check', 'Dedicated IP Whitelisting', 'Priority Support']
      },
      {
        id: 'pack_unlimited',
        name: 'Mega Ultra Bulk',
        hits: 100000,
        price: 3999,
        popular: false,
        features: ['Full API Access Suite', 'Maximum Throughput', 'Multi-app Client Keys', '24/7 Priority SLA']
      }
    ]
  });
});

// -------------------------------------------------------------
// 2. PUBLIC DEVELOPER REST APIs (Compatible with third-party software)
// -------------------------------------------------------------

// Helper code mappings for developer APIs
function getOpCode(operatorName) {
  if (!operatorName) return '2';
  const clean = operatorName.toUpperCase().trim();
  for (const [key, val] of Object.entries(OPERATOR_CODE_MAP)) {
    if (clean.includes(key) || key.includes(clean)) return val;
  }
  return '2';
}

function getCircleCode(circleName) {
  if (!circleName) return '51';
  const clean = circleName.toUpperCase().trim();
  for (const [key, val] of Object.entries(CIRCLE_CODE_MAP)) {
    if (clean.includes(key) || key.includes(clean)) return val;
  }
  return '51';
}

// 1. Operator Fetch API (EzyTM-first)
router.all(['/api/Mobile/OperatorFetchNew', '/api/mobile/operatorfetchnew'], async (req, res) => {
  const clientIp = getClientIp(req);
  const params = { ...req.query, ...req.body };

  const { apiUserId, token } = extractApiCreds(params);
  const mobileNo = params.Mobileno || params.mobileno || params.MobileNo || params.mobile;

  // Authenticate Request
  const auth = await authenticateApiRequest(apiUserId, token, clientIp);
  if (!auth.authenticated) {
    return res.status(200).json({
      "ERROR": "3",
      "STATUS": "3",
      "MOBILENO": mobileNo ? String(mobileNo).trim() : "null",
      "Operator": "null",
      "OpCode": "null",
      "Circle": "null",
      "CircleCode": "null",
      "Message": "Authentication failed"
    });
  }

  // Deduct hit / wallet balance
  const allowed = await checkAndDeductPlanHit(auth, res, mobileNo);
  if (!allowed) return;

  if (!mobileNo || String(mobileNo).trim().replace(/\D/g, '').length < 10) {
    return res.status(200).json({
      "ERROR": "2",
      "STATUS": "2",
      "Mobile": mobileNo ? String(mobileNo).trim() : "null",
      "Operator": "null",
      "OpCode": "null",
      "Circle": "null",
      "CircleCode": "null",
      "Message": "Invalid or missing mobile number"
    });
  }

  const cleanMobile = String(mobileNo).trim().replace(/\D/g, '').slice(-10);

  try {
    let cachedRecord = await operatorCacheService.getOperator(cleanMobile);
    let operator = cachedRecord?.operator;
    let circle = cachedRecord?.circle;
    let opCode = cachedRecord?.opcode || getOpCode(operator);
    let circleCode = cachedRecord?.circleCode || getCircleCode(circle);
    let resolvedSource = cachedRecord?.source || 'seriesEngine';

    // Always prefer live EzyTM if uncached or cached from fallback
    if (!operator || operator === 'Unknown' || cachedRecord?.source !== 'ezytm') {
      // 1. Primary Source: EzyTM (OperatorLook.aspx)
      try {
        const ezytmRes = await lookupOperatorEzytmHttp(cleanMobile);
        if (ezytmRes && ezytmRes.operator && ezytmRes.operator !== 'Unknown') {
          operator = ezytmRes.operator;
          circle = ezytmRes.circle;
          opCode = ezytmRes.opCode;
          circleCode = ezytmRes.circleCode;
          resolvedSource = 'ezytm';
          await operatorCacheService.setOperator(cleanMobile, {
            operator,
            circle,
            opcode: opCode,
            circleCode,
            source: 'ezytm'
          });
        }
      } catch (ezytmErr) {}

      // 2. Fallback: Series Engine (never poison permanent cache with fallback)
      if (!operator || operator === 'Unknown') {
        const resolved = resolveTelecomDetails(cleanMobile);
        operator = resolved.operator;
        circle = resolved.circle;
        opCode = resolved.opCode;
        circleCode = resolved.circleCode;
        resolvedSource = 'seriesEngine';
      }
    }

    return res.status(200).json({
      "ERROR": "0",
      "STATUS": "1",
      "Mobile": cleanMobile,
      "Operator": operator || "AIRTEL",
      "OpCode": opCode || "2",
      "Circle": circle || "UP East",
      "CircleCode": circleCode || "54",
      "Message": "Successfully"
    });
  } catch (err) {
    return res.status(200).json({
      "ERROR": "1",
      "STATUS": "0",
      "Mobile": cleanMobile,
      "Operator": "null",
      "OpCode": "null",
      "Circle": "null",
      "CircleCode": "null",
      "Message": "Service temporarily unavailable"
    });
  }
});

// 2. Mobile Plans Fetch API
router.all(['/api/Mobile/Operatorplan', '/api/Mobile/PlanFetch'], async (req, res) => {
  const clientIp = getClientIp(req);
  const params = { ...req.query, ...req.body };

  const { apiUserId, token } = extractApiCreds(params);
  const opCode = params.operatorcode || params.OpCode || params.operatorCode || params.opcode;
  const circleCode = params.cricle || params.circle || params.Circle || params.CircleCode || params.circleCode;

  const auth = await authenticateApiRequest(apiUserId, token, clientIp);
  if (!auth.authenticated) {
    return res.status(200).json({
      "ERROR": "3",
      "STATUS": "3",
      "Operator": "null",
      "Circle": "null",
      "RDATA": null,
      "MESSAGE": "Authentication failed"
    });
  }

  const allowed = await checkAndDeductPlanHit(auth, res);
  if (!allowed) return;

  if (!opCode) {
    return res.status(200).json({
      "ERROR": "0",
      "STATUS": "2",
      "Operator": "null",
      "Circle": "",
      "RDATA": null,
      "MESSAGE": "Operator code is required"
    });
  }

  try {
    const result = fetchOperatorPlans(opCode, circleCode || '70');
    return res.status(200).json({
      "ERROR": "0",
      "STATUS": "0",
      "Operator": result.operator,
      "Circle": result.circle,
      "RDATA": result.plans,
      "MESSAGE": "Operator Plan Successfully"
    });
  } catch (err) {
    return res.status(200).json({
      "ERROR": "1",
      "STATUS": "0",
      "Operator": "null",
      "Circle": "null",
      "RDATA": null,
      "MESSAGE": "Service temporarily unavailable"
    });
  }
});

// 3. R-Offer Check API
router.all(['/api/Mobile/RofferCheck', '/api/Mobile/roffercheck', '/api/mobile/roffercheck', '/api/Mobile/RofferData', '/api/Mobile/ROffersCheck'], async (req, res) => {
  const clientIp = getClientIp(req);
  const params = { ...req.query, ...req.body };

  const { apiUserId, token } = extractApiCreds(params);
  const opCode = params.operator_code || params.OpCode || params.operatorcode || params.opcode || params.operatorCode;
  const mobileNo = params.mobile_no || params.Mobileno || params.mobileno || params.mobile || params.MobileNo;

  const auth = await authenticateApiRequest(apiUserId, token, clientIp);
  if (!auth.authenticated) {
    return res.status(200).json({
      "ERROR": "3",
      "STATUS": "3",
      "MOBILENO": mobileNo ? String(mobileNo).trim() : "null",
      "RDATA": null,
      "MESSAGE": "Authentication failed"
    });
  }

  const allowed = await checkAndDeductPlanHit(auth, res, mobileNo);
  if (!allowed) return;

  if (!mobileNo || String(mobileNo).trim().replace(/\D/g, '').length < 10) {
    return res.status(200).json({
      "ERROR": "2",
      "STATUS": "2",
      "MOBILENO": mobileNo ? String(mobileNo).trim() : "null",
      "RDATA": null,
      "MESSAGE": "Invalid or missing mobile number"
    });
  }

  const cleanMobile = String(mobileNo).trim().replace(/\D/g, '').slice(-10);

  try {
    const result = await fetchRofferDetails(cleanMobile, opCode);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(200).json({
      "ERROR": "1",
      "STATUS": "0",
      "MOBILENO": cleanMobile,
      "RDATA": null,
      "MESSAGE": "Service temporarily unavailable"
    });
  }
});

// 4. DTH Customer Info API
router.all([
  '/api/Mobile/DthInfoWithLastRechargeDate',
  '/api/Mobile/dthinfowithlastrechargedate',
  '/api/mobile/dthinfowithlastrechargedate',
  '/api/Mobile/DthInfo',
  '/api/Mobile/DthInfoDetails',
  '/DTHinfoDetails.aspx',
  '/dthinfodetails.aspx'
], async (req, res) => {
  const clientIp = getClientIp(req);
  const params = { ...req.query, ...req.body };

  const { apiUserId, token } = extractApiCreds(params);
  const opCode = params.Opcode || params.opcode || params.operator_code || params.operatorcode || params.OpCode || '28';
  const mobileNo = params.dthnumber || params.DthNumber || params.dthNumber || params.dth_number || params.mobile_no || params.Mobileno || params.mobileno || params.mobile || params.MobileNo || params.VC || params.vc || params.number;

  const auth = await authenticateApiRequest(apiUserId, token, clientIp);
  if (!auth.authenticated) {
    return res.status(200).json({
      "error": "3",
      "DATA": null,
      "Message": "Authentication failed"
    });
  }

  const allowed = await checkAndDeductPlanHit(auth, res, mobileNo);
  if (!allowed) return;

  if (!mobileNo || String(mobileNo).trim().replace(/\D/g, '').length < 8) {
    return res.status(200).json({
      "error": "2",
      "DATA": null,
      "Message": "Invalid or missing mobile / DTH number"
    });
  }

  const cleanNumber = String(mobileNo).trim().replace(/\D/g, '');

  try {
    const result = await fetchDthInfoDetails(cleanNumber, opCode);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(200).json({
      "error": "1",
      "DATA": null,
      "Message": "Service temporarily unavailable"
    });
  }
});

// 5. Dedicated Last Recharge Check API (Matching https://planapi.in/RechargeCheck.aspx)
router.all([
  '/RechargeCheck.aspx',
  '/rechargecheck.aspx',
  '/Rechargecheck.aspx',
  '/api/RechargeCheck.aspx',
  '/api/rechargecheck.aspx',
  '/api/Mobile/RechargeCheck.aspx',
  '/api/mobile/rechargecheck.aspx',
  '/api/Mobile/RechargeCheck',
  '/api/mobile/rechargecheck',
  '/api/Mobile/LastRechargeCheck',
  '/api/mobile/lastrechargecheck',
  '/api/Mobile/LastRecharge',
  '/api/mobile/lastrecharge'
], async (req, res) => {
  const clientIp = getClientIp(req);
  const params = { ...req.query, ...req.body };

  const { apiUserId, token } = extractApiCreds(params);
  const opCode = params.Opcode || params.opcode || params.operator_code || params.operatorcode || params.OpCode || params.opCode || '2';
  const mobileNo = params.mobile_no || params.Mobileno || params.mobileno || params.mobile || params.MobileNo || params.Mobile || params.VC || params.vc || params.number || params.Number;

  const auth = await authenticateApiRequest(apiUserId, token, clientIp);
  if (!auth.authenticated) {
    return res.status(200).json({
      "error": "3",
      "DATA": null,
      "Message": "Authentication failed"
    });
  }

  const allowed = await checkAndDeductPlanHit(auth, res, mobileNo);
  if (!allowed) return;

  if (!mobileNo || String(mobileNo).trim().replace(/\D/g, '').length < 8) {
    return res.status(200).json({
      "error": "2",
      "DATA": null,
      "Message": "Invalid or missing mobile / DTH number"
    });
  }

  const cleanNumber = String(mobileNo).trim().replace(/\D/g, '');

  try {
    const result = await fetchLastRechargeDetails(cleanNumber, opCode);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(200).json({
      "error": "1",
      "DATA": null,
      "Message": "Service temporarily unavailable"
    });
  }
});

module.exports = router;
