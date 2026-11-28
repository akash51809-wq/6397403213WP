/**
 * iHACKER Live Operator & Circle Lookup Service
 * Primary live data source for telecom operator and circle detection
 * Target: https://www.ihacker.in/phonelookup/
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const IHACKER_HOST = 'www.ihacker.in';
const IHACKER_API_PATH = '/phonelookup/api.php';
const IHACKER_PAGE_URL = 'https://www.ihacker.in/phonelookup/';
const COOKIE_CACHE_PATH = path.join(__dirname, '..', '..', 'ihacker_cookie.json');

// In-memory cookie store for iHacker session (Microsecond in-memory access)
let currentIhackerCookie = process.env.IHACKER_COOKIE || process.env.IHACKER_SESSION || '';
let lastCookieCapturedAt = null;

// Try loading persisted cookie on server start
try {
  if (fs.existsSync(COOKIE_CACHE_PATH)) {
    const cached = JSON.parse(fs.readFileSync(COOKIE_CACHE_PATH, 'utf8'));
    if (cached && cached.cookie) {
      currentIhackerCookie = cached.cookie;
      lastCookieCapturedAt = cached.updatedAt || Date.now();
    }
  }
} catch (e) {
  // Non-fatal cache read error
}

// Auto-capture set-cookie from response headers in microseconds (< 0.001 ms)
function captureCookieFromHeaders(headers) {
  if (!headers || !headers['set-cookie']) return null;
  const rawCookies = headers['set-cookie'];
  const cookieList = Array.isArray(rawCookies) ? rawCookies : [rawCookies];
  for (const c of cookieList) {
    const part = String(c || '').split(';')[0].trim();
    if (part.startsWith('IHKPHONE=')) {
      currentIhackerCookie = part;
      lastCookieCapturedAt = Date.now();
      return part;
    }
  }
  return null;
}

// Operator ID to standard name and normalized name
const OP_ID_MAP = {
  '1': { code: '11', name: 'Jio', norm: 'JIO' },
  '2': { code: '2', name: 'Airtel', norm: 'AIRTEL' },
  '3': { code: '6', name: 'VI', norm: 'VI' },
  '4': { code: '4', name: 'BSNL', norm: 'BSNL' },
  '5': { code: '5', name: 'MTNL', norm: 'MTNL' },
  '6': { code: '6', name: 'VI', norm: 'VI' },
  '11': { code: '11', name: 'Jio', norm: 'JIO' }
};

// Circle ID to standard circle names
const CIRCLE_ID_MAP = {
  '54': 'Uttar Pradesh (E)',
  '97': 'Uttar Pradesh (W)',
  '10': 'Delhi',
  '92': 'Mumbai',
  '90': 'Maharashtra',
  '70': 'Rajasthan',
  '52': 'Bihar',
  '98': 'Gujarat',
  '06': 'Karnataka',
  '6': 'Karnataka',
  '95': 'Kerala',
  '40': 'Chennai',
  '94': 'Tamil Nadu',
  '49': 'Andhra Pradesh',
  '51': 'West Bengal',
  '31': 'Kolkata',
  '53': 'Odisha',
  '56': 'Assam',
  '16': 'North East',
  '02': 'Punjab',
  '2': 'Punjab',
  '96': 'Haryana',
  '03': 'Himachal Pradesh',
  '3': 'Himachal Pradesh',
  '55': 'Jammu & Kashmir',
  '93': 'Madhya Pradesh'
};

/**
 * Configure or update iHacker session cookie at runtime
 */
function setIhackerCookie(cookie) {
  if (cookie && typeof cookie === 'string') {
    currentIhackerCookie = cookie.trim();
    lastCookieCapturedAt = Date.now();
    try {
      fs.writeFileSync(COOKIE_CACHE_PATH, JSON.stringify({
        cookie: currentIhackerCookie,
        updatedAt: lastCookieCapturedAt
      }), 'utf8');
    } catch (e) {
      // Non-fatal cache write error
    }
    logger.info('iHacker session cookie updated successfully.', { length: currentIhackerCookie.length });
  }
}

/**
 * Retrieve current iHacker cookie
 */
function getIhackerCookie() {
  return currentIhackerCookie;
}

/**
 * Retrieve current iHacker cookie info
 */
function getIhackerCookieInfo() {
  return {
    hasCookie: Boolean(currentIhackerCookie),
    cookieMasked: currentIhackerCookie ? (currentIhackerCookie.length > 15 ? currentIhackerCookie.slice(0, 10) + '...' + currentIhackerCookie.slice(-5) : '***') : '',
    updatedAt: lastCookieCapturedAt ? new Date(lastCookieCapturedAt).toISOString() : null
  };
}

/**
 * Perform live HTTPS POST lookup to ihacker.in/phonelookup/api.php
 * @param {string} mobile 10-digit Indian mobile number
 * @param {object} options Optional options (cookie, cf_token, timeoutMs)
 * @returns {Promise<object|null>} Standardized telecom details or null on failure
 */
async function fetchIhackerOperator(mobile, options = {}) {
  const cleanMobile = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
  if (!cleanMobile || cleanMobile.length !== 10) {
    return null;
  }

  const timeoutMs = options.timeoutMs || 4500;
  const cookie = options.cookie || currentIhackerCookie || '';
  const cfToken = options.cf_token || options.token || null;

  const payload = JSON.stringify({
    section: 'lookup',
    target: cleanMobile,
    ...(cfToken ? { cf_token: cfToken } : {})
  });

  return new Promise((resolve) => {
    let resolved = false;

    const req = https.request({
      hostname: IHACKER_HOST,
      port: 443,
      path: IHACKER_API_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Origin': 'https://' + IHACKER_HOST,
        'Referer': IHACKER_PAGE_URL,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/plain, */*',
        ...(cookie ? { 'Cookie': cookie } : {})
      },
      timeout: timeoutMs
    }, (res) => {
      // 1. Microsecond Auto-Capture of set-cookie header from iHacker
      captureCookieFromHeaders(res.headers);

      let rawData = '';
      res.on('data', (chunk) => {
        rawData += chunk;
      });

      res.on('end', () => {
        if (resolved) return;
        resolved = true;

        try {
          if (!rawData || !rawData.trim().startsWith('{')) {
            logger.warn('iHacker returned non-JSON response', { status: res.statusCode });
            return resolve(null);
          }

          const parsed = JSON.parse(rawData);

          // Check if response indicates success
          if (parsed && parsed.ok && parsed.data && (parsed.data.ok || parsed.data.operator || parsed.data.operatorId)) {
            const d = parsed.data;

            const opIdStr = String(d.operatorId || '');
            const mappedOp = OP_ID_MAP[opIdStr] || {};
            const opName = d.operator || mappedOp.name || 'Unknown';
            const opFull = d.operatorFull || opName;
            const opCode = String(d.operatorId || mappedOp.code || '2');

            const circleIdStr = String(d.circleId || '');
            const circleName = d.circle || CIRCLE_ID_MAP[circleIdStr] || 'Unknown';
            const circleCode = circleIdStr || '54';

            const result = {
              mobile: cleanMobile,
              number: d.number || cleanMobile,
              formatted: d.formatted || `+91 ${cleanMobile.slice(0, 5)} ${cleanMobile.slice(5)}`,
              operator: opName,
              operatorFull: opFull,
              opCode: opCode,
              opcode: opCode,
              circle: circleName,
              circleCode: circleCode,
              series: d.series || cleanMobile.slice(0, 4),
              productType: d.productType || 'Mobile Recharge',
              operatorLogo: d.operatorLogo || null,
              source: 'ihacker',
              success: true
            };

            logger.info('iHacker lookup successful', { mobile: cleanMobile, operator: opName, circle: circleName });
            return resolve(result);
          }

          // If captcha or verification is required, log clean notice and resolve null
          if (parsed && !parsed.ok) {
            logger.info('iHacker lookup notice (fallback to secondary source)', {
              error: parsed.error || 'Verification needed',
              captcha: !!parsed.captcha
            });
            return resolve(null);
          }

          return resolve(null);
        } catch (parseErr) {
          logger.warn('Failed to parse iHacker response', { error: parseErr.message });
          return resolve(null);
        }
      });
    });

    req.on('timeout', () => {
      if (!resolved) {
        resolved = true;
        req.destroy();
        logger.info('iHacker lookup request timed out, falling back to secondary source');
        resolve(null);
      }
    });

    req.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        logger.warn('iHacker lookup request network error', { error: err.message });
        resolve(null);
      }
    });

    req.write(payload);
    req.end();
  });
}

module.exports = {
  fetchIhackerOperator,
  setIhackerCookie,
  getIhackerCookie,
  getIhackerCookieInfo,
  captureCookieFromHeaders,
  OP_ID_MAP,
  CIRCLE_ID_MAP
};
