const https = require('https');
const ezytmAccountService = require('./ezytmAccountService');
const operatorCacheService = require('./operatorCacheService');
const { normalizeOperatorName, mapOperatorCode, mapCircleCode } = require('./telecomCodes');

let httpRequestOverride = null;

const keepAliveAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  maxFreeSockets: 16,
  keepAliveMsecs: 30000
});

const accountCookieMap = new Map();
const inFlightLogins = new Map();
const pageFormCache = new Map();
const inFlightMobileLookups = new Map();

const COOKIE_TTL_MS = 15 * 60 * 1000;
const FORM_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CONCURRENT_EZYTM = Math.max(1, Number(process.env.EZYTM_MAX_CONCURRENCY) || 10);
const MAX_EZYTM_QUEUE = Math.max(20, Number(process.env.EZYTM_MAX_QUEUE) || 500);

let stickyAccountUsername = null;
let activeUpstreamCount = 0;
const waitQueue = [];

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function acquireUpstreamSlot() {
  if (activeUpstreamCount < MAX_CONCURRENT_EZYTM) {
    activeUpstreamCount += 1;
    return Promise.resolve();
  }
  if (waitQueue.length >= MAX_EZYTM_QUEUE) {
    return Promise.reject(new Error('Operator lookup queue is full. Please retry shortly.'));
  }
  return new Promise((resolve, reject) => {
    waitQueue.push({ resolve, reject });
  });
}

function releaseUpstreamSlot() {
  if (activeUpstreamCount > 0) activeUpstreamCount -= 1;
  while (activeUpstreamCount < MAX_CONCURRENT_EZYTM && waitQueue.length > 0) {
    const next = waitQueue.shift();
    activeUpstreamCount += 1;
    next.resolve();
  }
}

function parseSetCookie(headers) {
  if (!headers) return '';
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  }
  const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
  if (!raw) return '';
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map(c => c.split(';')[0].trim()).join('; ');
}

function extractAspNetHiddenFields(html) {
  const vs = html.match(/id="__VIEWSTATE"\s+value="([^"]*)"/)?.[1] || '';
  const vsg = html.match(/id="__VIEWSTATEGENERATOR"\s+value="([^"]*)"/)?.[1] || '';
  const ev = html.match(/id="__EVENTVALIDATION"\s+value="([^"]*)"/)?.[1] || '';
  return { vs, vsg, ev };
}

/**
 * Persistent keep-alive HTTP request.
 * Uses global.fetch if overridden in tests, otherwise uses https.request with keepAliveAgent.
 */
async function httpRequest(url, options = {}) {
  if (typeof httpRequestOverride === 'function') {
    return httpRequestOverride(url, options);
  }
  if (typeof global.fetch === 'function' && global.fetch.name !== 'fetch') {
    const res = await global.fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      redirect: options.redirect || 'follow',
      signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  }

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const bodyStr = options.body ? String(options.body) : null;
    const headers = { ...(options.headers || {}) };
    if (bodyStr && !headers['Content-Length']) {
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || 'GET',
        headers,
        agent: keepAliveAgent,
        timeout: options.timeoutMs || 5000
      },
      (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 200,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Upstream timeout after ${options.timeoutMs || 5000}ms`));
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function getAccountCredentials(account) {
  const envUser = (process.env.PLANAPI_USERNAME && process.env.PLANAPI_USERNAME !== '8840457632') ? process.env.PLANAPI_USERNAME : '';
  const username = (account && account.username) || envUser || '9936099385';
  const password = (account && account.password) || (envUser ? process.env.PLANAPI_PASSWORD : '') || 'amart@74';
  return { username, password };
}

/**
 * Single-flight authentication per account username.
 * Concurrent requests on cold start or expired session share one Login.aspx handshake.
 */
async function getAuthCookieForAccount(account, timeoutMs = 4500, forceRefresh = false) {
  const { username, password } = getAccountCredentials(account);

  if (!forceRefresh) {
    const cached = accountCookieMap.get(username);
    if (cached && (Date.now() - cached.lastAuthLoginTime < COOKIE_TTL_MS)) {
      return cached.cookie;
    }
  } else {
    accountCookieMap.delete(username);
  }

  const existingLogin = inFlightLogins.get(username);
  if (existingLogin) {
    return existingLogin;
  }

  const loginPromise = (async () => {
    try {
      const loginGet = await httpRequest('https://planapi.in/Login.aspx', {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_USER_AGENT },
        timeoutMs
      });

      const getCookie = parseSetCookie(loginGet.headers);
      const { vs, vsg, ev } = extractAspNetHiddenFields(loginGet.text);

      const params = new URLSearchParams();
      params.append('__EVENTTARGET', 'ctl00$ContentPlaceHolder1$LinkButton1');
      params.append('__EVENTARGUMENT', '');
      params.append('__VIEWSTATE', vs);
      params.append('__VIEWSTATEGENERATOR', vsg);
      if (ev) params.append('__EVENTVALIDATION', ev);
      params.append('ctl00$ContentPlaceHolder1$txtUsername', username);
      params.append('ctl00$ContentPlaceHolder1$Password', password);

      const loginPost = await httpRequest('https://planapi.in/Login.aspx', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': getCookie,
          'User-Agent': DEFAULT_USER_AGENT,
          'Referer': 'https://planapi.in/Login.aspx'
        },
        body: params.toString(),
        redirect: 'manual',
        timeoutMs
      });

      if (loginPost.status !== 302) {
        const postHtml = loginPost.text || '';
        const loginErr =
          postHtml.match(/id="ContentPlaceHolder1_lblError"[^>]*>([^<]+)</i)?.[1]?.trim() ||
          postHtml.match(/id="ContentPlaceHolder1_lblMsg"[^>]*>([^<]+)</i)?.[1]?.trim() ||
          'Upstream pool login failed';
        if (account?.id) {
          ezytmAccountService.recordAccountFailure(account.id, loginErr).catch(() => {});
        }
        throw new Error(`Upstream pool authentication error: ${loginErr}`);
      }

      const postCookie = parseSetCookie(loginPost.headers);
      const fullCookie = [getCookie, postCookie].filter(Boolean).join('; ');
      accountCookieMap.set(username, { cookie: fullCookie, lastAuthLoginTime: Date.now() });
      return fullCookie;
    } finally {
      inFlightLogins.delete(username);
    }
  })();

  inFlightLogins.set(username, loginPromise);
  return loginPromise;
}

async function getCandidateAccounts() {
  const activeAccounts = await ezytmAccountService.getActiveAccounts().catch(() => []);
  if (activeAccounts.length === 0) {
    return [await ezytmAccountService.getNextActiveAccount()];
  }

  const candidates = [];
  if (stickyAccountUsername) {
    const sticky = activeAccounts.find(a => a.username === stickyAccountUsername);
    if (sticky) candidates.push(sticky);
  }
  for (const acc of activeAccounts) {
    if (!candidates.some(c => c.username === acc.username) && candidates.length < 3) {
      candidates.push(acc);
    }
  }
  return candidates;
}

async function getPageFormFields(account, cleanPath, targetUrl, cookie, timeoutMs, forceRefresh = false) {
  const cacheKey = `${account.username}:${cleanPath}`;
  if (!forceRefresh) {
    const cached = pageFormCache.get(cacheKey);
    if (cached && (Date.now() - cached.cachedAt < FORM_CACHE_TTL_MS) && cached.vs) {
      return { fields: cached, cookie };
    }
  } else {
    pageFormCache.delete(cacheKey);
  }

  let activeCookie = cookie;
  let pageGet = await httpRequest(targetUrl, {
    method: 'GET',
    headers: { 'Cookie': activeCookie, 'User-Agent': DEFAULT_USER_AGENT },
    redirect: 'manual',
    timeoutMs
  });

  if (pageGet.status === 302 || pageGet.text.includes('Login.aspx')) {
    activeCookie = await getAuthCookieForAccount(account, timeoutMs, true);
    pageGet = await httpRequest(targetUrl, {
      method: 'GET',
      headers: { 'Cookie': activeCookie, 'User-Agent': DEFAULT_USER_AGENT },
      redirect: 'manual',
      timeoutMs
    });
  }

  const extracted = extractAspNetHiddenFields(pageGet.text);
  const entry = { ...extracted, cachedAt: Date.now() };
  if (extracted.vs) {
    pageFormCache.set(cacheKey, entry);
  }
  return { fields: entry, cookie: activeCookie };
}

/**
 * Authenticates via sticky pool account (with failover on actual errors), reuses cached
 * ViewState form fields where possible, submits `buildParamsFn(params)` and returns `{ html, account }`.
 */
async function submitEzytmPage(pagePath, buildParamsFn, timeoutMs = 4500) {
  const cleanPath = pagePath.startsWith('/') ? pagePath : `/${pagePath}`;
  const targetUrl = `https://planapi.in${cleanPath}`;
  const candidateAccounts = await getCandidateAccounts();

  let lastErr = null;
  for (const account of candidateAccounts) {
    try {
      let cookie = await getAuthCookieForAccount(account, timeoutMs, false);
      let { fields, cookie: refreshedCookie } = await getPageFormFields(account, cleanPath, targetUrl, cookie, timeoutMs, false);
      cookie = refreshedCookie;

      const buildPostBody = (formFields) => {
        const params = new URLSearchParams();
        params.append('__EVENTTARGET', 'ctl00$ContentPlaceHolder1$LinkButton1');
        params.append('__EVENTARGUMENT', '');
        params.append('__VIEWSTATE', formFields.vs || '');
        params.append('__VIEWSTATEGENERATOR', formFields.vsg || '');
        if (formFields.ev) params.append('__EVENTVALIDATION', formFields.ev);
        if (typeof buildParamsFn === 'function') {
          buildParamsFn(params);
        }
        return params.toString();
      };

      let pagePost = await httpRequest(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': cookie,
          'User-Agent': DEFAULT_USER_AGENT,
          'Referer': targetUrl
        },
        body: buildPostBody(fields),
        redirect: 'manual',
        timeoutMs
      });

      // If session expired or cached ViewState was rejected, refresh cookie + ViewState once and retry POST
      const isSessionExpired = pagePost.status === 302 || pagePost.text.includes('Login.aspx');
      const isInvalidViewState =
        pagePost.text.includes('Validation of viewstate MAC failed') ||
        (cleanPath === '/OperatorLook.aspx' && !/Operator\s*Name\s*:/i.test(pagePost.text));

      if (isSessionExpired || isInvalidViewState) {
        pageFormCache.delete(`${account.username}:${cleanPath}`);
        if (isSessionExpired) {
          cookie = await getAuthCookieForAccount(account, timeoutMs, true);
        }
        const refreshed = await getPageFormFields(account, cleanPath, targetUrl, cookie, timeoutMs, true);
        cookie = refreshed.cookie;
        fields = refreshed.fields;

        pagePost = await httpRequest(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': cookie,
            'User-Agent': DEFAULT_USER_AGENT,
            'Referer': targetUrl
          },
          body: buildPostBody(fields),
          redirect: 'manual',
          timeoutMs
        });
      }

      if (pagePost.status === 302 || pagePost.text.includes('Login.aspx')) {
        throw new Error('Upstream session expired during submit');
      }

      stickyAccountUsername = account.username;
      return { html: pagePost.text, account };
    } catch (err) {
      lastErr = err;
      if (stickyAccountUsername === account.username) {
        stickyAccountUsername = null;
      }
      accountCookieMap.delete(account.username);
      pageFormCache.delete(`${account.username}:${cleanPath}`);
    }
  }

  throw lastErr || new Error('Upstream pool request failed');
}

function parseOperatorLookHtml(html) {
  if (!html || typeof html !== 'string') return { operator: '', circle: '' };

  // Slice only the ContentPlaceHolder1 section if present to avoid full-document regex passes
  const idx = html.indexOf('ContentPlaceHolder1');
  const slice = idx >= 0 ? html.slice(Math.max(0, idx - 64), idx + 4096) : html;
  const text = slice.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  const opMatch = text.match(/Operator\s*Name\s*:\s*([A-Za-z0-9\s&().-]+?)(?=Circle\s*Name|Mobile\s*No|$)/i);
  const cirMatch = text.match(/Circle\s*Name\s*:\s*([A-Za-z0-9\s&().-]+?)(?=Mobile\s*No|Operator\s*Name|$)/i);

  const rawOperator = opMatch ? opMatch[1].trim() : '';
  const rawCircle = cirMatch ? cirMatch[1].trim() : '';
  return { operator: rawOperator, circle: rawCircle };
}

function isValidField(val) {
  if (!val) return false;
  const lower = String(val).trim().toLowerCase();
  return Boolean(
    lower &&
    lower !== 'unknown' &&
    lower !== 'null' &&
    lower !== 'na' &&
    lower !== 'n/a' &&
    !lower.includes('not found') &&
    !lower.includes('invalid') &&
    !lower.includes('error')
  );
}

/**
 * Authoritative EzyTM OperatorLook.aspx lookup (NO Series Engine / NO prefix guessing).
 * Validates both Operator and Circle and maps official opCode/circleCode.
 */
async function lookupOperatorEzytmHttp(mobileNumber) {
  const cleanMobile = String(mobileNumber || '').trim().replace(/\D/g, '').slice(-10);
  if (!cleanMobile || cleanMobile.length !== 10) return null;

  const { html, account } = await submitEzytmPage('/OperatorLook.aspx', (params) => {
    params.append('ctl00$ContentPlaceHolder1$TxtRechMobLoo', cleanMobile);
  }, 4500);

  const { operator: rawOperator, circle: rawCircle } = parseOperatorLookHtml(html);

  if (!isValidField(rawOperator) || !isValidField(rawCircle)) {
    if (account?.id) {
      ezytmAccountService.recordAccountFailure(account.id, 'Invalid or incomplete OperatorLook response').catch(() => {});
    }
    throw new Error('No valid operator or circle returned from EzyTM OperatorLook');
  }

  if (account?.id) {
    ezytmAccountService.recordAccountSuccess(account.id).catch(() => {});
  }

  const normalizedOperator = normalizeOperatorName(rawOperator);
  const opCode = mapOperatorCode(normalizedOperator) || mapOperatorCode(rawOperator);
  const circleCode = mapCircleCode(rawCircle);

  return {
    mobile: cleanMobile,
    operator: normalizedOperator,
    circle: rawCircle,
    opCode,
    circleCode,
    source: 'ezytm'
  };
}

/**
 * Maximum-speed Cache-First + Single-Flight Coalesced + Bounded-Concurrency Operator Lookup.
 * Flow: Memory Cache -> PostgreSQL Cache -> Coalesced Bounded EzyTM Lookup -> Async Cache Persist.
 */
async function lookupOperatorWithCache(mobileNumber) {
  const cleanMobile = String(mobileNumber || '').trim().replace(/\D/g, '').slice(-10);
  if (!cleanMobile || cleanMobile.length !== 10) {
    throw new Error('Valid 10-digit mobile number is required.');
  }

  // 1. Fast In-Memory check before any DB or external request
  const memHit = operatorCacheService.memoryCache.get(cleanMobile);
  if (memHit !== undefined) {
    const expMs = memHit.expiresAtMs || (memHit.expires_at ? new Date(memHit.expires_at).getTime() : 0);
    if (expMs > Date.now() && isValidField(memHit.operator) && isValidField(memHit.circle)) {
      return {
        mobile: cleanMobile,
        operator: memHit.operator,
        circle: memHit.circle,
        opCode: memHit.opcode || memHit.opCode || mapOperatorCode(memHit.operator),
        circleCode: memHit.circleCode || mapCircleCode(memHit.circle),
        source: memHit.source || 'ezytm',
        cached: true,
        isCacheHit: true
      };
    }
    operatorCacheService.memoryCache.delete(cleanMobile);
  }

  // 2. Per-mobile request coalescing (prevents duplicate PG/EzyTM calls for concurrent same number)
  const existingLookup = inFlightMobileLookups.get(cleanMobile);
  if (existingLookup) {
    return existingLookup;
  }

  const lookupPromise = (async () => {
    try {
      // 3. Check PostgreSQL cache (also populates memory cache on hit)
      const cached = await operatorCacheService.getOperator(cleanMobile);
      if (cached && isValidField(cached.operator) && isValidField(cached.circle)) {
        return {
          mobile: cleanMobile,
          operator: cached.operator,
          circle: cached.circle,
          opCode: cached.opcode || cached.opCode || mapOperatorCode(cached.operator),
          circleCode: cached.circleCode || mapCircleCode(cached.circle),
          source: cached.source || 'ezytm',
          cached: true,
          isCacheHit: true
        };
      }

      // 4. Bounded concurrency upstream EzyTM lookup
      await acquireUpstreamSlot();
      let live;
      try {
        live = await lookupOperatorEzytmHttp(cleanMobile);
      } finally {
        releaseUpstreamSlot();
      }

      if (!live || !isValidField(live.operator) || !isValidField(live.circle)) {
        throw new Error('Operator lookup failed');
      }

      // 5. Persist to Memory + Debounced JSON + PostgreSQL
      await operatorCacheService.setOperator(cleanMobile, {
        operator: live.operator,
        circle: live.circle,
        opcode: live.opCode,
        circleCode: live.circleCode,
        source: 'ezytm'
      });

      return {
        ...live,
        cached: false,
        isCacheHit: false
      };
    } finally {
      inFlightMobileLookups.delete(cleanMobile);
    }
  })();

  inFlightMobileLookups.set(cleanMobile, lookupPromise);
  return lookupPromise;
}

function resetRuntimeStateForTest() {
  accountCookieMap.clear();
  inFlightLogins.clear();
  pageFormCache.clear();
  inFlightMobileLookups.clear();
  stickyAccountUsername = null;
  activeUpstreamCount = 0;
  waitQueue.length = 0;
}

function setHttpRequestForTest(fn) {
  httpRequestOverride = typeof fn === 'function' ? fn : null;
}

module.exports = {
  parseSetCookie,
  getAuthCookieForAccount,
  submitEzytmPage,
  lookupOperatorEzytmHttp,
  lookupOperatorWithCache,
  parseOperatorLookHtml,
  resetRuntimeStateForTest,
  setHttpRequestForTest,
  accountCookieMap,
  pageFormCache,
  inFlightLogins,
  inFlightMobileLookups
};
