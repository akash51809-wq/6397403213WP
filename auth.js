const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { generateTTS, convertAudioToWhatsAppVoice, generateWhatsAppVoiceNote } = require('./ttsHelper');
const { 
  connection, 
  query,
  User, 
  Otp, 
  WhatsAppSession, 
  Plan, 
  PlanPurchaseRequest, 
  CompanySettings,
  ApiSettings,
  AppSettings,
  MediaFile
} = require('./db');
const { mediaStorage, MEDIA_DIR, inferMimeType, sanitizeFilename } = require('./mediaStorage');
const { 
  getSmtpConfig, 
  saveSmtpConfig, 
  sendEmail, 
  sendNotificationEmail, 
  sendTestEmail 
} = require('./emailService');


const router = express.Router();
const { createRateLimiter } = require('./rateLimiter');

// Configurable Admin Parameters (strictly from environment, no hardcoded identities)
const CONFIG_ADMIN_PHONE = (process.env.ADMIN_PHONE || '').trim();
const CONFIG_ADMIN_DEFAULT_USER_ID = (process.env.ADMIN_DEFAULT_USER_ID || '').trim();

// Security Rate Limiters
const loginLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 15,
  message: 'लॉगिन के अत्यधिक प्रयास। कृपया 5 मिनट बाद पुनः प्रयास करें।'
});

const otpLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: 'OTP अनुरोध सीमा समाप्त हो गई है। कृपया 10 मिनट बाद प्रयास करें।'
});

const passwordLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'पासवर्ड बदलने के अत्यधिक अनुरोध। कृपया 15 मिनट बाद प्रयास करें।'
});

const sendLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  message: 'संदेश भेजने की सीमा (Rate limit) पार हो गई है। कृपया 1 मिनट बाद प्रयास करें।'
});

const COMPANY_SETTINGS_FILE = path.join(__dirname, 'company_settings.json');

function getCompanySettingsFile() {
  try {
    if (fs.existsSync(COMPANY_SETTINGS_FILE)) {
      const data = fs.readFileSync(COMPANY_SETTINGS_FILE, 'utf-8');
      return JSON.parse(data || '{}');
    }
  } catch (e) {
    console.error('Error reading company_settings.json:', e);
  }
  return {};
}

function saveCompanySettingsFile(settings) {
  try {
    fs.writeFileSync(COMPANY_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8');
  } catch (e) {
    console.error('Error saving company_settings.json:', e);
  }
}

const cleanMobile = (value) => {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  return digits;
};
const randomDigits = (length) => {
  const max = 10 ** length;
  return String(crypto.randomInt(0, max)).padStart(length, '0');
};
const hashText = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function getCandidateTokens(rawToken) {
  const candidates = new Set();
  if (!rawToken) return [];
  const clean = String(rawToken).trim().replace(/^['"]|['"]$/g, '');
  if (!clean) return [];
  candidates.add(clean);

  // If token starts with 'wa_' and length is 52 (accidental trailing '1' or extra char typo),
  // or length > 51, also add the canonical 51-char slice.
  if (clean.startsWith('wa_') && clean.length >= 52) {
    candidates.add(clean.slice(0, 51));
  }
  return Array.from(candidates);
}

function getClientIp(req) {
  if (!req) return '';
  const cfIp = req.headers?.['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();

  const xff = req.headers?.['x-forwarded-for'];
  if (xff) {
    const parts = String(xff).split(',');
    if (parts.length > 0 && parts[0].trim()) {
      return parts[0].trim();
    }
  }

  const xRealIp = req.headers?.['x-real-ip'];
  if (xRealIp) return String(xRealIp).trim();

  const remote = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || '127.0.0.1';
  let clean = String(remote).trim();
  if (clean.startsWith('::ffff:')) {
    clean = clean.substring(7);
  }
  return clean;
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + parseInt(octet, 10)) >>> 0, 0);
}

function isClientIpAllowed(clientIp, allowedIpConfig) {
  if (!allowedIpConfig) return true;
  const raw = String(allowedIpConfig).trim();
  if (!raw || raw === '*' || raw.toLowerCase() === 'all') return true;

  const cleanClient = String(clientIp || '').trim().replace(/^::ffff:/, '');
  if (!cleanClient) return false;

  const rules = raw.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
  if (rules.length === 0) return true;

  for (const rule of rules) {
    if (rule === '*' || rule.toLowerCase() === 'all') return true;
    if (rule === cleanClient) return true;

    // IPv6 localhost vs IPv4 localhost
    if ((cleanClient === '::1' || cleanClient === '127.0.0.1') && (rule === '127.0.0.1' || rule === '::1' || rule.toLowerCase() === 'localhost')) {
      return true;
    }

    // CIDR match (e.g. 192.168.1.0/24)
    if (rule.includes('/')) {
      const [subnet, bitsStr] = rule.split('/');
      const bits = parseInt(bitsStr, 10);
      if (net.isIPv4(cleanClient) && net.isIPv4(subnet) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
        const clientInt = ipv4ToInt(cleanClient);
        const subnetInt = ipv4ToInt(subnet);
        if ((clientInt & mask) === (subnetInt & mask)) {
          return true;
        }
      }
    }
  }

  return false;
}

function safeErrorMessage(error, defaultMsg = 'सर्वर पर अनुरोध संसाधित करने में त्रुटि आई।') {
  if (!error) return defaultMsg;
  const msg = String(error.message || error);
  if (
    msg.includes('SELECT') ||
    msg.includes('UPDATE') ||
    msg.includes('INSERT') ||
    msg.includes('DELETE') ||
    msg.includes('relation') ||
    msg.includes('column') ||
    msg.includes('postgres') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('password') ||
    msg.includes('syntax error') ||
    msg.includes('at ')
  ) {
    return defaultMsg;
  }
  return msg;
}

const hashPassword = async (password, salt = crypto.randomBytes(16).toString('hex')) => {
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64, (err, key) => err ? reject(err) : resolve(key.toString('hex')));
  });
  return `scrypt$${salt}$${derived}`;
};

const verifyPassword = async (password, stored) => {
  try {
    const [, salt, expected] = String(stored).split('$');
    if (!salt || !expected) return false;
    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt(String(password), salt, 64, (err, key) => err ? reject(err) : resolve(key.toString('hex')));
    });
    return crypto.timingSafeEqual(Buffer.from(derived, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
};

const makeUserId = async () => {
  for (;;) {
    const id = `USR${randomDigits(8)}`;
    if (!(await User.exists({ userId: id }))) return id;
  }
};

const makeUsername = async () => {
  for (;;) {
    const id = `user${randomDigits(7)}`;
    if (!(await User.exists({ username: id }))) return id;
  }
};

const makePassword = () => {
  const length = Math.max(8, Number(process.env.USER_PASSWORD_LENGTH || 10));
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$%';
  let value = '';
  for (let i = 0; i < length; i++) value += alphabet[crypto.randomInt(0, alphabet.length)];
  return value;
};
const tokenHash = (token) => hashText(token);
function generateApiTokenData() {
  const rawToken = 'wa_' + crypto.randomBytes(24).toString('hex');
  const hash = hashText(rawToken);
  const prefix = rawToken.slice(0, 7);
  const last4 = rawToken.slice(-4);
  return { 
    rawToken, 
    hash, 
    prefix, 
    last4,
    apiTokenHash: hash,
    apiTokenPrefix: prefix,
    apiTokenLast4: last4
  };
}
const generateApiToken = () => generateApiTokenData().rawToken;

const DEFAULT_PLANS_LIST = [
  {
    planId: 'plan_startup',
    name: 'Startup',
    service: 'whatsapp',
    price: 99,
    currency: 'INR',
    description: 'Send message to contacts only',
    dailyLimit: '500/Day',
    validity: '30 Days',
    validityDays: 30,
    deviceLimit: '1 Free + 1 Add-on',
    apiAccess: true,
    webAccess: true,
    bulkMsg: false,
    groupOption: false,
    scheduleMsg: false,
    ipSecurity: false,
    headerColor: '#5398f5',
    sortOrder: 1,
    active: true
  },
  {
    planId: 'plan_business',
    name: 'Business',
    service: 'whatsapp',
    price: 149,
    currency: 'INR',
    description: 'Send message to groups also',
    dailyLimit: '1000/Day',
    validity: '30 Days',
    validityDays: 30,
    deviceLimit: '1 Free + 2 Add-ons',
    apiAccess: true,
    webAccess: true,
    bulkMsg: true,
    groupOption: true,
    scheduleMsg: true,
    ipSecurity: false,
    headerColor: '#128c7e',
    sortOrder: 2,
    active: true
  },
  {
    planId: 'plan_enterprise',
    name: 'Enterprise',
    service: 'whatsapp',
    price: 199,
    currency: 'INR',
    description: 'Received message webhook support',
    dailyLimit: '2000/Day',
    validity: '30 Days',
    validityDays: 30,
    deviceLimit: '1 Free + 4 Add-ons',
    apiAccess: true,
    webAccess: true,
    bulkMsg: true,
    groupOption: true,
    scheduleMsg: true,
    ipSecurity: true,
    headerColor: '#705ec8',
    sortOrder: 3,
    active: true
  },
  {
    planId: 'plan_sms_starter',
    name: 'SMS Starter',
    service: 'sms',
    price: 199,
    currency: 'INR',
    description: 'Connect Android phones as gateway to receive SMS and route to webhooks.',
    validity: '30 Days',
    validityDays: 30,
    incomingAllowed: true,
    outgoingAllowed: true,
    apiAccess: true,
    webAccess: true,
    headerColor: '#0284c7',
    sortOrder: 1,
    active: true
  },
  {
    planId: 'plan_sms_pro',
    name: 'SMS Business Pro',
    service: 'sms',
    price: 399,
    currency: 'INR',
    description: 'Full two-way SMS gateway for high-throughput OTPs, alerts and notifications.',
    validity: '30 Days',
    validityDays: 30,
    incomingAllowed: true,
    outgoingAllowed: true,
    apiAccess: true,
    webAccess: true,
    headerColor: '#0369a1',
    sortOrder: 2,
    active: true
  },
  {
    planId: 'plan_gst_hit',
    name: 'GST Pay-Per-Hit',
    service: 'gst',
    price: 1.0,
    pricePerHit: 1.0,
    currency: 'INR',
    description: 'Pay ₹1.0 per lookup deducted directly from user wallet balance.',
    validity: 'Pay-per-hit',
    validityDays: 365,
    apiAccess: true,
    webAccess: true,
    headerColor: '#7c3aed',
    sortOrder: 1,
    active: true
  }
];

function escapeRegex(string) {
  return String(string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findOrCreatePlan(planIdOrName) {
  if (!planIdOrName) return null;
  const queryStr = String(planIdOrName).trim();
  let plan = await Plan.findOne({
    $or: [
      { planId: queryStr },
      { planId: queryStr.toLowerCase() },
      { name: new RegExp('^' + escapeRegex(queryStr) + '$', 'i') }
    ]
  });
  if (!plan) {
    const match = DEFAULT_PLANS_LIST.find(p => 
      p.planId === queryStr || 
      p.planId.toLowerCase() === queryStr.toLowerCase() || 
      p.name.toLowerCase() === queryStr.toLowerCase()
    );
    if (match) {
      try {
        plan = await Plan.create(match);
      } catch (e) {
        plan = await Plan.findOne({ planId: match.planId });
      }
    }
  }
  return plan;
}

async function ensureDefaultPlans() {
  if (connection.readyState !== 1) return;
  for (const p of DEFAULT_PLANS_LIST) {
    try {
      const existing = await Plan.findOne({
        $or: [
          { planId: p.planId },
          { name: new RegExp('^' + escapeRegex(p.name) + '$', 'i'), service: p.service }
        ]
      });
      if (!existing) {
        await Plan.create(p);
      }
    } catch (e) {
      // ignore concurrency conflicts
    }
  }
  console.log('[PlanSystem] Default WhatsApp, SMS & GST plans verified.');
}

async function ensureAdminUser() {
  if (connection.readyState !== 1) return null;
  const username = (process.env.ADMIN_USERNAME || 'admin').trim();
  let password = process.env.ADMIN_PASSWORD;
  if (!password) {
    password = crypto.randomBytes(12).toString('hex');
    console.log(`[Security Advisory] ADMIN_PASSWORD environment variable was not set. Generated initial admin password: ${password}`);
  }
  let admin = await User.findOne({ role: 'admin' });
  if (!admin) {
    const tokenData = generateApiTokenData();
    admin = await User.create({
      userId: 'ADMIN',
      username,
      passwordHash: await hashPassword(password),
      apiTokenHash: tokenData.hash,
      apiTokenPrefix: tokenData.prefix,
      apiTokenLast4: tokenData.last4,
      role: 'admin',
      status: 'active',
    });
    console.log(`Admin user created: ${username}`);
  } else if (!admin.apiTokenHash && !admin.apiToken) {
    const tokenData = generateApiTokenData();
    admin.apiTokenHash = tokenData.hash;
    admin.apiTokenPrefix = tokenData.prefix;
    admin.apiTokenLast4 = tokenData.last4;
    admin.apiToken = null;
    await admin.save();
  } else if (admin.apiToken && !admin.apiTokenHash) {
    admin.apiTokenHash = hashText(admin.apiToken);
    admin.apiTokenPrefix = String(admin.apiToken).slice(0, 7);
    admin.apiTokenLast4 = String(admin.apiToken).slice(-4);
    admin.apiToken = null;
    await admin.save();
  }
  await WhatsAppSession.updateOne(
    { sessionId: process.env.ADMIN_WHATSAPP_SESSION_ID || 'admin' },
    { $setOnInsert: { ownerUserId: admin.userId, role: 'admin', status: 'waiting' } },
    { upsert: true }
  );
  await ensureDefaultPlans().catch(err => console.error('[PlanSystem] Seeding error:', err.message));
  return admin;
}

function getSessionTokenTtlMs() {
  if (process.env.AUTH_TOKEN_TTL_MS) {
    const ms = Number(process.env.AUTH_TOKEN_TTL_MS);
    if (!isNaN(ms) && ms > 0) return ms;
  }
  if (process.env.AUTH_TOKEN_TTL_HOURS) {
    const hours = Number(process.env.AUTH_TOKEN_TTL_HOURS);
    if (!isNaN(hours) && hours > 0) return hours * 3600000;
  }
  if (process.env.AUTH_TOKEN_TTL_DAYS) {
    const days = Math.min(7, Math.max(0.1, Number(process.env.AUTH_TOKEN_TTL_DAYS)));
    if (!isNaN(days) && days > 0) return days * 86400000;
  }
  // Secure configurable short lifetime: default 24 hours (1 day) instead of 30 days
  return 24 * 3600000;
}

async function createLoginToken(user) {
  const token = crypto.randomBytes(32).toString('hex');
  const ttlMs = getSessionTokenTtlMs();
  const expiresAt = new Date(Date.now() + ttlMs);
  const now = new Date();
  user.sessions = (user.sessions || []).filter(s => s && s.expiresAt && new Date(s.expiresAt) > now).slice(-4);
  user.sessions.push({ tokenHash: tokenHash(token), expiresAt, createdAt: now });
  user.updatedAt = now;
  await user.save();
  return token;
}

async function authenticateToken(token) {
  if (!token) return null;
  const hash = tokenHash(token);
  const user = await User.findOne({ 'sessions.tokenHash': hash, status: 'active' });
  if (!user || !Array.isArray(user.sessions)) return null;
  const session = user.sessions.find(s => s && s.tokenHash === hash);
  if (!session || !session.expiresAt) return null;
  const exp = new Date(session.expiresAt).getTime();
  if (isNaN(exp) || exp <= Date.now()) {
    // Immediately filter out and reject expired session
    user.sessions = user.sessions.filter(s => s && s.tokenHash !== hash && new Date(s.expiresAt) > new Date());
    await user.save().catch(() => {});
    return null;
  }
  return user;
}

async function authRequired(req, res, next) {
  if (req.user) return next();
  try {
    const header = req.headers.authorization || '';
    let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

    if (!token && req.headers['x-api-token']) {
      token = String(req.headers['x-api-token']).trim();
    }
    if (!token && req.cookies && req.cookies.wa_login) {
      token = String(req.cookies.wa_login).trim();
    }
    if (!token && req.headers.cookie) {
      const match = req.headers.cookie.match(/(?:^|;\s*)wa_login=([^;]+)/);
      if (match) token = decodeURIComponent(match[1]).trim();
    }

    // URL ?token= authentication is restricted strictly to SSE stream endpoints
    // where browser EventSource API cannot supply custom Authorization headers.
    const isSseEndpoint = req.path === '/api/incoming/events' || req.headers.accept?.includes('text/event-stream');
    if (!token && req.query && req.query.token) {
      if (isSseEndpoint) {
        token = String(req.query.token).trim();
      } else {
        return res.status(401).json({
          success: false,
          message: 'URL query parameter token authentication is disabled for security. Please use Authorization: Bearer header.'
        });
      }
    }

    let user = await authenticateToken(token);
    if (!user && token) {
      try {
        const candidateTokens = getCandidateTokens(token);
        for (const cand of candidateTokens) {
          const tokenH = hashText(cand);
          user = await User.findOne({ apiTokenHash: tokenH, status: 'active' });
          if (!user) {
            // Seamless migration fallback for unmigrated legacy plain text token
            user = await User.findOne({ apiToken: cand, status: 'active' });
            if (user) {
              user.apiTokenHash = tokenH;
              user.apiTokenPrefix = String(cand).slice(0, 7);
              user.apiTokenLast4 = String(cand).slice(-4);
              user.apiToken = null;
              await user.save().catch(() => {});
            }
          }
          if (user) break;
        }
      } catch {}
    }
    if (!user) return res.status(401).json({ success: false, message: 'लॉगिन समाप्त हो गया है। फिर से लॉगिन करें।' });
    req.user = user;
    next();
  } catch (error) {
    console.error('Auth middleware error:', error);
    res.status(500).json({ success: false, message: 'Authentication service error' });
  }
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    userId: u.userId,
    username: u.username,
    name: u.name || u.username || 'User',
    mobile: u.mobile || '',
    email: u.email || '',
    role: u.role || 'user',
    plan: u.plan || 'Standard',
    status: u.status || 'active',
    planExpiresAt: u.planExpiresAt || null,
    dailyMessageCount: u.dailyMessageCount || 0,
    dailyCountDate: u.dailyCountDate || '',
    createdAt: u.createdAt,
    updatedAt: u.updatedAt
  };
}

function getTodayDateIST() {
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const ist = new Date(utc + (330 * 60000));
  return ist.toISOString().slice(0, 10); // YYYY-MM-DD
}

const TILL_HITS_SENTINEL_ISO = '2099-12-31T23:59:59.000Z';

function normalizeValidityMode(rawMode) {
  return String(rawMode || '').toLowerCase() === 'till_hits' ? 'till_hits' : 'days';
}

function computeDemoExpiresAt(cfg, baseDate = new Date()) {
  if (normalizeValidityMode(cfg?.validityMode) === 'till_hits') {
    return new Date(TILL_HITS_SENTINEL_ISO);
  }
  const days = Math.max(1, parseInt(cfg?.demoDays, 10) || 7);
  return new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
}

function buildUserServiceDemoOverride(service, cfg = {}) {
  const sKey = String(service || '').toLowerCase();
  const validityMode = normalizeValidityMode(cfg.validityMode);
  const demoDays = Math.max(1, parseInt(cfg.demoDays, 10) || 7);
  const hits = Math.max(0, parseInt(cfg.hits ?? (sKey === 'sms' ? 50 : sKey === 'gst' ? (cfg.trialBalance ?? 20) : 100), 10) || 0);
  const base = {
    isDemo: true,
    enabled: cfg.enabled !== false,
    planName: String(cfg.planName || '').trim(),
    validityMode,
    demoDays,
    hits,
    remainingHits: hits,
    updatedAt: new Date().toISOString()
  };
  if (sKey === 'whatsapp') {
    base.devices = Math.min(10, Math.max(1, parseInt(cfg.devices, 10) || 1));
  }
  if (sKey === 'gst') {
    base.trialBalance = hits;
  }
  return base;
}

function isUserServiceOnDemo(user, service) {
  if (!user) return false;
  const sKey = String(service || '').toLowerCase();
  const planField = sKey === 'sms' ? 'smsPlan' : (sKey === 'plan' ? 'planApiPlan' : (sKey === 'gst' ? 'gstPlan' : 'plan'));
  const planStr = String(user[planField] || '').trim();
  if (!planStr) return false;
  if (planStr.toLowerCase().includes('demo')) return true;
  const ov = user.demoOverrides && typeof user.demoOverrides === 'object' ? user.demoOverrides[sKey] : null;
  if (ov && ov.isDemo === true && ov.planName && String(ov.planName).trim().toLowerCase() === planStr.toLowerCase()) {
    return true;
  }
  return false;
}

function parseDeviceCount(planDoc, fallback = 1) {
  if (!planDoc) return fallback;
  if (typeof planDoc.allowedDevices === 'number' && planDoc.allowedDevices > 0) {
    return planDoc.allowedDevices;
  }
  if (planDoc.deviceLimit) {
    const str = String(planDoc.deviceLimit);
    if (str.includes('4')) return 4;
    if (str.includes('3')) return 3;
    if (str.includes('2')) return 2;
    if (str.includes('1')) return 1;
    const m = str.match(/(\d+)/);
    if (m && m[1]) return Math.max(1, parseInt(m[1], 10));
  }
  return fallback;
}

async function getWhatsAppAllowedDevices(user) {
  if (!user) return 1;
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') return 4;
  if (isUserServiceOnDemo(user, 'whatsapp')) {
    const ov = user.demoOverrides?.whatsapp;
    if (ov && ov.devices !== undefined && ov.devices !== null) {
      return Math.min(10, Math.max(1, parseInt(ov.devices, 10) || 1));
    }
    const demoSet = await getDemoSettings().catch(() => null);
    return Math.min(10, Math.max(1, parseInt(demoSet?.whatsapp?.devices, 10) || 1));
  }
  const planName = String(user.plan || '').trim();
  if (!planName) return 1;
  const planDoc = await Plan.findOne({
    $or: [
      { name: new RegExp(`^${planName}$`, 'i') },
      { planId: planName.toLowerCase() }
    ]
  }).lean().catch(() => null);
  return parseDeviceCount(planDoc, 1);
}

async function getUserPlanFeatures(user) {
  const denied = {
    active: false,
    isExpired: true,
    hitsExhausted: false,
    apiAccess: false,
    webAccess: false,
    bulkMsg: false,
    groupOption: false,
    scheduleMsg: false,
    dailyLimit: 0,
    deviceLimit: 1,
    allowedDevices: 1,
    rawDailyLimit: '0/Day'
  };
  if (!user) return { ...denied };
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') {
    return {
      active: true,
      isExpired: false,
      hitsExhausted: false,
      apiAccess: true,
      webAccess: true,
      bulkMsg: true,
      groupOption: true,
      scheduleMsg: true,
      dailyLimit: 999999,
      deviceLimit: 4,
      allowedDevices: 4
    };
  }

  // Non-active or blocked users are NOT active (FAIL-CLOSED)
  if (user.status && user.status !== 'active') {
    return { ...denied };
  }

  const planName = String(user.plan || '').trim();
  const isDemo = isUserServiceOnDemo(user, 'whatsapp');

  let planDoc = null;
  if (planName) {
    try {
      planDoc = await Plan.findOne({
        $or: [
          { name: new RegExp(`^${planName}$`, 'i') },
          { planId: planName.toLowerCase() }
        ]
      }).lean();
    } catch (err) {
      console.warn('[PlanFeatures] Lookup error:', err.message);
    }
  }

  const isUnlimitedPlan = Boolean(
    !isDemo && planDoc && (
      planDoc.isUnlimitedValidity === true ||
      String(planDoc.dailyLimit || '').trim().toLowerCase() === 'unlimited' ||
      String(planDoc.validity || '').trim().toLowerCase().includes('unlimited')
    )
  );

  // Strict check on planExpiresAt: if missing or past Date.now(), mark expired (FAIL-CLOSED), unless Unlimited Lifetime plan
  const waOverride = user.demoOverrides && typeof user.demoOverrides === 'object' ? user.demoOverrides.whatsapp : null;
  const demoSet = isDemo ? await getDemoSettings().catch(() => null) : null;
  const validityMode = isDemo ? normalizeValidityMode(waOverride?.validityMode || demoSet?.whatsapp?.validityMode) : 'days';
  const planExpiresTime = user.planExpiresAt ? new Date(user.planExpiresAt).getTime() : 0;

  let isDateExpired = !planExpiresTime || planExpiresTime < Date.now();
  if (isUnlimitedPlan) {
    isDateExpired = false;
  } else if (isDemo && validityMode === 'till_hits') {
    // Valid by time unless explicitly disabled or expired before 2090 sentinel
    isDateExpired = Boolean(waOverride?.enabled === false || (planExpiresTime > 0 && planExpiresTime < Date.now()));
  }
  if (!planName || isDateExpired) {
    return { ...denied };
  }

  // FAIL-CLOSED: If custom plan not found in database and not a standard demo fallback, deny access
  if (!planDoc && !isDemo) {
    return { ...denied };
  }

  if (isDemo) {
    if (waOverride?.enabled === false) {
      return { ...denied };
    }
    const configuredHits = Math.max(0, parseInt(waOverride?.hits ?? demoSet?.whatsapp?.hits ?? 100, 10) || 0);
    const hasRemainingField = Boolean(waOverride && waOverride.remainingHits !== undefined && waOverride.remainingHits !== null);
    const remainingHits = hasRemainingField ? Math.max(0, parseInt(waOverride.remainingHits, 10) || 0) : configuredHits;
    const hitsExhausted = hasRemainingField ? (remainingHits <= 0) : (configuredHits <= 0 && Boolean(waOverride));

    if (hitsExhausted) {
      return { ...denied, hitsExhausted: true, remainingHits: 0, validityMode };
    }

    const demoDevices = Math.min(10, Math.max(1, parseInt(waOverride?.devices ?? demoSet?.whatsapp?.devices ?? 1, 10) || 1));
    return {
      active: true,
      isExpired: false,
      isDemo: true,
      hitsExhausted: false,
      validityMode,
      hits: configuredHits,
      remainingHits,
      trackDemoHits: true,
      apiAccess: planDoc ? planDoc.apiAccess !== false : true,
      webAccess: planDoc ? planDoc.webAccess !== false : true,
      bulkMsg: planDoc ? Boolean(planDoc.bulkMsg) : true,
      groupOption: planDoc ? Boolean(planDoc.groupOption) : true,
      scheduleMsg: planDoc ? Boolean(planDoc.scheduleMsg) : true,
      dailyLimit: configuredHits > 0 ? Math.min(configuredHits, remainingHits) : remainingHits,
      deviceLimit: demoDevices,
      allowedDevices: demoDevices,
      rawDailyLimit: `${configuredHits} Hits`
    };
  }

  // Parse numeric daily limit for paid plans
  let dailyLimitNum = 500;
  const rawLimit = planDoc?.dailyLimit || '0/Day';
  if (isUnlimitedPlan || (typeof rawLimit === 'string' && rawLimit.trim().toLowerCase() === 'unlimited')) {
    dailyLimitNum = 999999999;
  } else if (typeof rawLimit === 'number') {
    dailyLimitNum = rawLimit;
  } else if (typeof rawLimit === 'string') {
    const match = rawLimit.match(/\d+/);
    if (match) dailyLimitNum = parseInt(match[0], 10);
  }
  const paidDevices = parseDeviceCount(planDoc, 1);

  return {
    active: true,
    isExpired: false,
    isDemo: false,
    isUnlimited: isUnlimitedPlan || dailyLimitNum >= 999999999,
    hitsExhausted: false,
    apiAccess: planDoc ? planDoc.apiAccess !== false : false,
    webAccess: planDoc ? planDoc.webAccess !== false : true,
    bulkMsg: planDoc ? Boolean(planDoc.bulkMsg) : false,
    groupOption: planDoc ? Boolean(planDoc.groupOption) : false,
    scheduleMsg: planDoc ? Boolean(planDoc.scheduleMsg) : false,
    dailyLimit: dailyLimitNum,
    deviceLimit: paidDevices,
    allowedDevices: paidDevices,
    rawDailyLimit: isUnlimitedPlan ? 'Unlimited' : rawLimit
  };
}

const userQuotaLocks = new Map();

async function withUserQuotaLock(userId, fn) {
  const normalizedId = String(userId || 'global');
  const prevLock = userQuotaLocks.get(normalizedId) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const currentLock = prevLock.then(() => gate, () => gate);
  userQuotaLocks.set(normalizedId, currentLock);

  try {
    await prevLock;
    return await fn();
  } finally {
    release();
    if (userQuotaLocks.get(normalizedId) === currentLock) {
      userQuotaLocks.delete(normalizedId);
    }
  }
}

async function updateDemoOverrideHitCount(user, service, delta) {
  if (!user || !service) return { allowed: true, isDemo: false };
  const sKey = String(service).toLowerCase();
  const isDemo = isUserServiceOnDemo(user, sKey);
  if (!isDemo) return { allowed: true, isDemo: false };

  const demoSet = await getDemoSettings().catch(() => ({}));
  const globalCfg = demoSet[sKey] || {};
  const planField = sKey === 'sms' ? 'smsPlan' : (sKey === 'plan' ? 'planApiPlan' : (sKey === 'gst' ? 'gstPlan' : 'plan'));
  const expField = sKey === 'sms' ? 'smsPlanExpiresAt' : (sKey === 'plan' ? 'planApiExpiresAt' : (sKey === 'gst' ? 'gstPlanExpiresAt' : 'planExpiresAt'));

  const currentOv = (user.demoOverrides && typeof user.demoOverrides === 'object') ? { ...user.demoOverrides } : {};
  const existingSrv = currentOv[sKey] && typeof currentOv[sKey] === 'object' ? { ...currentOv[sKey] } : null;
  const validityMode = normalizeValidityMode(existingSrv?.validityMode || globalCfg.validityMode);
  const configuredHits = Math.max(0, parseInt(existingSrv?.hits ?? globalCfg.hits ?? (sKey === 'sms' ? 50 : sKey === 'gst' ? 20 : 100), 10) || 0);

  if (delta < 0) {
    if (existingSrv?.enabled === false) {
      return { allowed: false, isDemo: true, code: 'DEMO_DISABLED', message: 'आपका डेमो प्लान अभी निष्क्रिय (Disabled) है।' };
    }
    const expTime = user[expField] ? new Date(user[expField]).getTime() : 0;
    if (validityMode === 'days' && (!expTime || expTime < Date.now())) {
      return { allowed: false, isDemo: true, code: 'PLAN_EXPIRED', message: 'आपका डेमो प्लान समाप्त हो चुका है। कृपया प्लान अपग्रेड करें।' };
    }
    if (validityMode === 'till_hits' && expTime > 0 && expTime < Date.now()) {
      return { allowed: false, isDemo: true, code: 'PLAN_EXPIRED', message: 'आपका डेमो प्लान समाप्त हो चुका है। कृपया प्लान अपग्रेड करें।' };
    }
  }

  return await withUserQuotaLock(user.userId || 'global', async () => {
    let workingOv = currentOv;
    if (connection.readyState === 1 && user.userId && typeof query === 'function') {
      try {
        const res = await query(`SELECT "demoOverrides" FROM users WHERE "userId" = $1 LIMIT 1`, [user.userId]);
        if (res.rows && res.rows.length > 0 && res.rows[0].demoOverrides && typeof res.rows[0].demoOverrides === 'object') {
          workingOv = { ...res.rows[0].demoOverrides };
        }
      } catch (e) {}
    }

    const srvData = workingOv[sKey] && typeof workingOv[sKey] === 'object'
      ? { ...workingOv[sKey] }
      : {
          isDemo: true,
          enabled: true,
          planName: String(user[planField] || globalCfg.planName || '').trim(),
          validityMode,
          demoDays: Math.max(1, parseInt(globalCfg.demoDays, 10) || 7),
          hits: configuredHits,
          remainingHits: configuredHits,
          ...(sKey === 'whatsapp' ? { devices: Math.min(10, Math.max(1, parseInt(globalCfg.devices, 10) || 1)) } : {})
        };

    const curRemaining = srvData.remainingHits !== undefined && srvData.remainingHits !== null
      ? Math.max(0, parseInt(srvData.remainingHits, 10) || 0)
      : configuredHits;

    if (delta < 0 && curRemaining < Math.abs(delta)) {
      return {
        allowed: false,
        isDemo: true,
        code: 'DEMO_HITS_EXHAUSTED',
        remainingHits: curRemaining,
        limit: srvData.hits ?? configuredHits,
        message: `डेमो हिट्स समाप्त हो चुके हैं (शेष: ${curRemaining})। कृपया प्लान रिन्यू या अपग्रेड करें।`
      };
    }

    const maxCap = Math.max(curRemaining, parseInt(srvData.hits ?? configuredHits, 10) || 0);
    const nextRemaining = delta < 0
      ? Math.max(0, curRemaining + delta)
      : Math.min(maxCap > 0 ? maxCap : curRemaining + delta, curRemaining + delta);

    workingOv[sKey] = {
      ...srvData,
      isDemo: true,
      remainingHits: nextRemaining,
      updatedAt: new Date().toISOString()
    };

    if (connection.readyState === 1 && user.userId && typeof query === 'function') {
      try {
        await query(
          `UPDATE users SET "demoOverrides" = $1::jsonb, "updatedAt" = NOW() WHERE "userId" = $2`,
          [JSON.stringify(workingOv), user.userId]
        );
      } catch (dbErr) {
        console.warn(`[DemoHit:${sKey}] DB update fallback:`, dbErr.message);
      }
    }
    user.demoOverrides = workingOv;
    return {
      allowed: true,
      isDemo: true,
      remainingHits: nextRemaining,
      limit: srvData.hits ?? configuredHits
    };
  });
}

async function consumeServiceDemoHit(user, service, count = 1) {
  if (!user || count <= 0) return { allowed: true, isDemo: false };
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') {
    return { allowed: true, isDemo: false, remainingHits: 999999 };
  }
  return await updateDemoOverrideHitCount(user, service, -Math.abs(count));
}

async function refundServiceDemoHit(user, service, count = 1) {
  if (!user || count <= 0) return { allowed: true, isDemo: false };
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') {
    return { allowed: true, isDemo: false };
  }
  return await updateDemoOverrideHitCount(user, service, Math.abs(count));
}

async function checkAndIncrementDailyUsage(user, count = 1) {
  if (!user) return { allowed: false, message: 'User not found' };
  if (user.status === 'blocked' || user.status === 'inactive') {
    return { allowed: false, message: 'Account is blocked or inactive' };
  }
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') {
    return { allowed: true, current: 0, limit: 999999, remaining: 999999 };
  }

  const features = await getUserPlanFeatures(user);
  if (features.isExpired) {
    return {
      allowed: false,
      code: features.hitsExhausted ? 'DEMO_HITS_EXHAUSTED' : 'PLAN_EXPIRED',
      message: features.hitsExhausted
        ? 'आपकी WhatsApp डेमो हिट्स सीमा समाप्त हो चुकी है! कृपया प्लान अपग्रेड करें।'
        : 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
    };
  }

  // If on WhatsApp Demo plan, enforce & deduct total demo hits first
  if (features.isDemo && features.trackDemoHits) {
    const demoHitRes = await consumeServiceDemoHit(user, 'whatsapp', count);
    if (!demoHitRes.allowed) {
      return demoHitRes;
    }
  }

  const dailyLimit = typeof features.dailyLimit === 'number' ? features.dailyLimit : 500;
  if (features.isUnlimited || dailyLimit >= 999999999) {
    return { allowed: true, current: 0, limit: 999999999, remaining: 999999999 };
  }
  const today = getTodayDateIST();
  const userId = user.userId;

  // Execute inside per-user lock to serialize concurrent requests in this process
  const dailyRes = await withUserQuotaLock(userId, async () => {
    // 1. If PostgreSQL is connected, perform atomic database-level increment
    if (connection.readyState === 1 && userId && typeof query === 'function') {
      try {
        // Attempt atomic same-day increment
        const sameDayRes = await query(
          `UPDATE users
           SET "dailyMessageCount" = "dailyMessageCount" + $1,
               "updatedAt" = NOW()
           WHERE "userId" = $2
             AND "dailyCountDate" = $3
             AND ("dailyMessageCount" + $1) <= $4
           RETURNING "dailyMessageCount"`,
          [count, userId, today, dailyLimit]
        );

        if (sameDayRes.rows && sameDayRes.rows.length > 0) {
          const newCount = Number(sameDayRes.rows[0].dailyMessageCount);
          user.dailyMessageCount = newCount;
          user.dailyCountDate = today;
          return {
            allowed: true,
            current: newCount,
            limit: dailyLimit,
            remaining: Math.max(0, dailyLimit - newCount)
          };
        }

        // Same-day query did not match: could be date mismatch or limit exceeded
        // Try atomic new-day reset & increment
        const newDayRes = await query(
          `UPDATE users
           SET "dailyMessageCount" = $1,
               "dailyCountDate" = $2,
               "updatedAt" = NOW()
           WHERE "userId" = $3
             AND ("dailyCountDate" IS DISTINCT FROM $2)
             AND $1 <= $4
           RETURNING "dailyMessageCount"`,
          [count, today, userId, dailyLimit]
        );

        if (newDayRes.rows && newDayRes.rows.length > 0) {
          const newCount = Number(newDayRes.rows[0].dailyMessageCount);
          user.dailyMessageCount = newCount;
          user.dailyCountDate = today;
          return {
            allowed: true,
            current: newCount,
            limit: dailyLimit,
            remaining: Math.max(0, dailyLimit - newCount)
          };
        }

        // Both atomic updates failed: limit has definitely been exceeded!
        // Retrieve current count for reporting
        const currRes = await query(
          `SELECT "dailyMessageCount", "dailyCountDate" FROM users WHERE "userId" = $1 LIMIT 1`,
          [userId]
        );
        let currCount = 0;
        if (currRes.rows && currRes.rows.length > 0) {
          const r = currRes.rows[0];
          currCount = (r.dailyCountDate === today) ? Number(r.dailyMessageCount || 0) : 0;
        } else {
          currCount = Number(user.dailyMessageCount || 0);
        }

        user.dailyMessageCount = currCount;
        user.dailyCountDate = today;

        return {
          allowed: false,
          code: 'DAILY_LIMIT_EXCEEDED',
          current: currCount,
          limit: dailyLimit,
          message: `दैनिक सीमा समाप्त: आपके प्लान की दैनिक सीमा ${dailyLimit} संदेश प्रति दिन है। (उपयोग: ${currCount}/${dailyLimit})`
        };
      } catch (dbErr) {
        console.warn('[DailyUsage] Atomic DB increment fallback to memory lock:', dbErr.message);
      }
    }

    // 2. In-memory / Mock fallback (guaranteed serialized by withUserQuotaLock)
    if (user.dailyCountDate !== today) {
      user.dailyMessageCount = 0;
      user.dailyCountDate = today;
    }

    const currentCount = Number(user.dailyMessageCount || 0);
    if (currentCount + count > dailyLimit) {
      return {
        allowed: false,
        code: 'DAILY_LIMIT_EXCEEDED',
        current: currentCount,
        limit: dailyLimit,
        message: `दैनिक सीमा समाप्त: आपके प्लान की दैनिक सीमा ${dailyLimit} संदेश प्रति दिन है। (उपयोग: ${currentCount}/${dailyLimit})`
      };
    }

    user.dailyMessageCount = currentCount + count;
    user.dailyCountDate = today;
    user.updatedAt = new Date();
    if (typeof user.save === 'function') {
      await user.save().catch((e) => console.warn('[DailyUsage] Counter save warning:', e.message));
    }

    return {
      allowed: true,
      current: user.dailyMessageCount,
      limit: dailyLimit,
      remaining: Math.max(0, dailyLimit - user.dailyMessageCount)
    };
  });

  if (!dailyRes.allowed && features.isDemo && features.trackDemoHits) {
    await refundServiceDemoHit(user, 'whatsapp', count).catch(() => {});
  }
  return dailyRes;
}

async function refundDailyUsage(user, count = 1) {
  if (!user || count <= 0) return { refunded: false, count: 0 };
  if (user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN') {
    return { refunded: true, count };
  }

  if (isUserServiceOnDemo(user, 'whatsapp')) {
    await refundServiceDemoHit(user, 'whatsapp', count).catch(() => {});
  }

  const today = getTodayDateIST();
  const userId = user.userId;

  return await withUserQuotaLock(userId, async () => {
    if (connection.readyState === 1 && userId && typeof query === 'function') {
      try {
        const res = await query(
          `UPDATE users
           SET "dailyMessageCount" = GREATEST(0, "dailyMessageCount" - $1),
               "updatedAt" = NOW()
           WHERE "userId" = $2 AND "dailyCountDate" = $3
           RETURNING "dailyMessageCount"`,
          [count, userId, today]
        );
        if (res.rows && res.rows.length > 0) {
          const newCount = Number(res.rows[0].dailyMessageCount);
          user.dailyMessageCount = newCount;
          return { refunded: true, current: newCount, count };
        }
      } catch (dbErr) {
        console.warn('[DailyUsage] Atomic DB refund fallback to memory lock:', dbErr.message);
      }
    }

    if (user.dailyCountDate === today) {
      user.dailyMessageCount = Math.max(0, Number(user.dailyMessageCount || 0) - count);
      user.updatedAt = new Date();
      if (typeof user.save === 'function') {
        await user.save().catch((e) => console.warn('[DailyUsage] Counter refund save warning:', e.message));
      }
    }
    return { refunded: true, current: user.dailyMessageCount, count };
  });
}

router.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    await ensureAdminUser();
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!username || !password) return res.status(400).json({ success: false, message: 'Username और password आवश्यक हैं।' });
    
    // Support login using username, mobile number, or userId
    const user = await User.findOne({ 
      $or: [
        { username },
        { mobile: username },
        { userId: username }
      ], 
      status: 'active' 
    });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json({ success: false, message: 'Username या password गलत है।' });
    }
    const configuredAdminPhone = process.env.ADMIN_PHONE ? String(process.env.ADMIN_PHONE).trim() : '';
    const configuredAdminUser = (process.env.ADMIN_USERNAME || 'admin').trim();
    const isConfiguredAdmin = (configuredAdminPhone && (user.mobile === configuredAdminPhone || user.username === configuredAdminPhone)) || (user.username === configuredAdminUser);
    if (isConfiguredAdmin && user.role !== 'admin') {
      user.role = 'admin';
      await user.save();
    }
    // Only backfill legacy pre-multi-service accounts where usedDemos does not exist yet AND plan was assigned without expiry
    if (!Array.isArray(user.usedDemos) && !user.planExpiresAt && user.role !== 'admin') {
      const demoSet = await getDemoSettings();
      const baseDate = user.createdAt ? new Date(user.createdAt) : new Date();
      user.planExpiresAt = computeDemoExpiresAt(demoSet.whatsapp || demoSet, baseDate);
      if (!user.plan) user.plan = demoSet.whatsapp?.planName || demoSet.planName || 'Demo Plan';
      user.usedDemos = ['whatsapp'];
      await user.save().catch(() => {});
    }
    const token = await createLoginToken(user);
    const ttlMs = getSessionTokenTtlMs();
    res.cookie('wa_login', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: ttlMs,
      path: '/'
    });
    res.json({ 
      success: true, 
      user: { 
        token, 
        userId: user.userId, 
        username: user.username, 
        name: user.name || '',
        mobile: user.mobile || null, 
        role: user.role,
        plan: user.plan || '',
        planExpiresAt: user.planExpiresAt || null,
        smsPlan: user.smsPlan || '',
        smsPlanExpiresAt: user.smsPlanExpiresAt || null,
        planApiPlan: user.planApiPlan || '',
        planApiExpiresAt: user.planApiExpiresAt || null,
        gstPlan: user.gstPlan || '',
        gstPlanExpiresAt: user.gstPlanExpiresAt || null,
        walletBalance: Number(user.walletBalance || 0),
        usedDemos: Array.isArray(user.usedDemos) ? user.usedDemos : [],
        demoOverrides: user.demoOverrides || {}
      } 
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Login service error' });
  }
});

function getLiveAdminWhatsAppSender() {
  if (typeof global.__waSendAdminText === 'function') {
    return global.__waSendAdminText;
  }
  let socket = global.__waAdminSocket;
  if (!socket || typeof socket.sendMessage !== 'function') {
    try {
      const { getSessionByPhoneOrUserId, sessions } = require('./userSessions');
      const adminPhone = CONFIG_ADMIN_PHONE;
      const match = adminPhone ? getSessionByPhoneOrUserId(adminPhone) : null;
      if (match?.session?.socket && match?.session?.status === 'connected') {
        socket = match.session.socket;
        global.__waAdminSocket = socket;
      } else if (CONFIG_ADMIN_DEFAULT_USER_ID) {
        const userS = sessions?.get(CONFIG_ADMIN_DEFAULT_USER_ID);
        if (userS?.socket && userS?.status === 'connected') {
          socket = userS.socket;
          global.__waAdminSocket = socket;
        }
      }
    } catch (e) {}
  }
  if (socket && typeof socket.sendMessage === 'function') {
    return async (number, text) => {
      let digits = String(number || '').replace(/\D/g, '');
      if (digits.length === 10) digits = `91${digits}`;
      return socket.sendMessage(`${digits}@s.whatsapp.net`, { text: String(text) });
    };
  }
  return null;
}

async function waitForAdminWhatsAppSender(timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const sender = getLiveAdminWhatsAppSender();
    if (sender) return sender;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return null;
}

/* =========================================================
   OTP-BASED SIGNUP (Credentials sent via Admin WhatsApp)
========================================================= */

router.post('/api/auth/signup/request-otp', otpLimiter, async (req, res) => {
  try {
    const mobile = cleanMobile(req.body?.mobile);
    if (!/^\d{10}$/.test(mobile)) {
      return res.status(400).json({ success: false, message: '10 अंकों का मोबाइल नंबर डालें।' });
    }
    if (await User.exists({ $or: [{ mobile }, { username: mobile }] })) {
      return res.status(409).json({ success: false, message: 'इस मोबाइल नंबर का account पहले से मौजूद है।' });
    }

    const latest = await Otp.findOne({ mobile }).sort({ createdAt: -1 });
    if (latest?.lastSentAt && Date.now() - latest.lastSentAt.getTime() < 60000) {
      return res.status(429).json({ success: false, message: 'OTP दोबारा भेजने से पहले 60 सेकंड प्रतीक्षा करें।' });
    }

    const sender = await waitForAdminWhatsAppSender(8000);
    if (!sender) {
      return res.status(503).json({ 
        success: false, 
        message: 'Admin WhatsApp अभी connected नहीं है। कृपया कुछ देर बाद प्रयास करें।' 
      });
    }

    const otp = randomDigits(Number(process.env.OTP_LENGTH || 6));
    const expiresAt = new Date(Date.now() + Math.max(1, Number(process.env.OTP_EXPIRY_MINUTES || 5)) * 60000);
    await Otp.deleteMany({ mobile });
    await Otp.create({ mobile, otpHash: hashText(otp), expiresAt, lastSentAt: new Date() });

    await sender(mobile, `WA Control Center verification OTP: ${otp}\nयह OTP ${process.env.OTP_EXPIRY_MINUTES || 5} मिनट तक valid है।`);
    res.json({ success: true, message: 'OTP आपके WhatsApp नंबर पर भेज दिया गया है।' });
  } catch (error) {
    console.error('OTP request error:', error);
    res.status(500).json({ success: false, message: error.message || 'OTP भेजने में समस्या हुई।' });
  }
});

router.post('/api/auth/signup/verify', otpLimiter, async (req, res) => {
  try {
    const mobile = cleanMobile(req.body?.mobile);
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{10}$/.test(mobile) || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'मोबाइल और 6 अंकों का OTP सही डालें।' });
    }

    const record = await Otp.findOne({ mobile });
    if (!record || record.expiresAt <= new Date() || record.verified) {
      return res.status(400).json({ success: false, message: 'OTP expired या invalid है।' });
    }
    if (record.attempts >= 5) {
      return res.status(429).json({ success: false, message: 'OTP attempts की सीमा समाप्त हो गई है।' });
    }

    record.attempts += 1;
    if (hashText(otp) !== record.otpHash) {
      await record.save();
      return res.status(400).json({ success: false, message: 'OTP गलत है।' });
    }
    record.verified = true;
    await record.save();

    if (await User.exists({ $or: [{ mobile }, { username: mobile }] })) {
      return res.status(409).json({ success: false, message: 'Account पहले से मौजूद है।' });
    }

    // Extract selected services for free demo (whatsapp, sms, plan, gst)
    let selectedServices = req.body?.services;
    if (!Array.isArray(selectedServices)) {
      if (req.body?.selectedServices && Array.isArray(req.body.selectedServices)) {
        selectedServices = req.body.selectedServices;
      } else {
        selectedServices = ['whatsapp', 'sms', 'plan', 'gst'];
      }
    }
    selectedServices = selectedServices
      .map(s => String(s).toLowerCase().replace(/[-_]/g, ''))
      .map(s => s === 'mobilesms' ? 'sms' : (s === 'planapi' ? 'plan' : s))
      .filter(s => ['whatsapp', 'sms', 'plan', 'gst'].includes(s));
    selectedServices = Array.from(new Set(selectedServices));
    if (selectedServices.length === 0 && !Array.isArray(req.body?.services)) {
      selectedServices = ['whatsapp', 'sms', 'plan', 'gst'];
    }

    const userId = await makeUserId();
    const username = mobile; // User ID = Registered mobile number
    const password = makePassword(); // Random password

    const demoSet = await getDemoSettings();

    const isWaSelected = selectedServices.includes('whatsapp') && demoSet.whatsapp?.enabled !== false;
    const isSmsSelected = selectedServices.includes('sms') && demoSet.sms?.enabled !== false;
    const isPlanSelected = selectedServices.includes('plan') && demoSet.plan?.enabled !== false;
    const isGstSelected = selectedServices.includes('gst') && demoSet.gst?.enabled !== false;

    const grantedDemos = [];
    if (isWaSelected) grantedDemos.push('whatsapp');
    if (isSmsSelected) grantedDemos.push('sms');
    if (isPlanSelected) grantedDemos.push('plan');
    if (isGstSelected) grantedDemos.push('gst');

    const waExpiresAt = isWaSelected ? computeDemoExpiresAt(demoSet.whatsapp) : null;
    const smsExpiresAt = isSmsSelected ? computeDemoExpiresAt(demoSet.sms) : null;
    const planExpiresAt = isPlanSelected ? computeDemoExpiresAt(demoSet.plan) : null;
    const gstExpiresAt = isGstSelected ? computeDemoExpiresAt(demoSet.gst) : null;

    const demoOverrides = {};
    if (isWaSelected) demoOverrides.whatsapp = buildUserServiceDemoOverride('whatsapp', demoSet.whatsapp);
    if (isSmsSelected) demoOverrides.sms = buildUserServiceDemoOverride('sms', demoSet.sms);
    if (isPlanSelected) demoOverrides.plan = buildUserServiceDemoOverride('plan', demoSet.plan);
    if (isGstSelected) demoOverrides.gst = buildUserServiceDemoOverride('gst', demoSet.gst);

    const trialGstBalance = Math.max(0, parseFloat(demoSet.gst?.hits ?? demoSet.gst?.trialBalance ?? 20) || 0);
    const trialPlanHits = Math.max(0, parseInt(demoSet.plan?.hits ?? 100, 10) || 0);

    const tokenData = generateApiTokenData();
    const user = await User.create({
      userId,
      username,
      mobile,
      passwordHash: await hashPassword(password),
      apiTokenHash: tokenData.hash,
      apiTokenPrefix: tokenData.prefix,
      apiTokenLast4: tokenData.last4,
      role: 'user',
      plan: isWaSelected ? (demoSet.whatsapp?.planName || 'Demo Plan') : '',
      planExpiresAt: waExpiresAt,
      smsPlan: isSmsSelected ? (demoSet.sms?.planName || 'SMS Demo Plan') : '',
      smsPlanExpiresAt: smsExpiresAt,
      planApiPlan: isPlanSelected ? (demoSet.plan?.planName || 'Plan API Demo') : '',
      planApiExpiresAt: planExpiresAt,
      gstPlan: isGstSelected ? (demoSet.gst?.planName || 'GST Demo') : '',
      gstPlanExpiresAt: gstExpiresAt,
      walletBalance: isGstSelected ? trialGstBalance : 0,
      usedDemos: grantedDemos,
      demoOverrides,
      status: 'active'
    });

    // If Plan API demo selected, initialize configured free trial hits even if user doesn't exist in Plan API table yet
    if (isPlanSelected) {
      try {
        const { saveUser, findUser } = require('./plan API/services/userService');
        const pu = await findUser(mobile);
        await saveUser({
          ...(pu || {}),
          id: pu?.id || userId,
          name: username,
          mobile,
          remainingHits: trialPlanHits,
          totalHits: trialPlanHits,
          usedHits: 0,
          status: 'Active'
        });
      } catch (e) {}
    }

    // Create a WhatsApp session record for this user
    await WhatsAppSession.updateOne(
      { sessionId: `user-${userId}` },
      { 
        $setOnInsert: { 
          ownerUserId: userId, 
          role: 'user', 
          status: 'waiting', 
          createdAt: new Date() 
        }, 
        $set: { updatedAt: new Date() } 
      },
      { upsert: true }
    );

    // Format activated demo services for WhatsApp message
    const activeNames = [];
    if (isWaSelected) activeNames.push('WhatsApp Automation');
    if (isSmsSelected) activeNames.push('Mobile SMS Gateway');
    if (isPlanSelected) activeNames.push('Plan API');
    if (isGstSelected) activeNames.push('GST+ Verification');

    const unselectedNames = [];
    if (!isWaSelected && demoSet.whatsapp?.enabled !== false) unselectedNames.push('WhatsApp');
    if (!isSmsSelected && demoSet.sms?.enabled !== false) unselectedNames.push('Mobile SMS');
    if (!isPlanSelected && demoSet.plan?.enabled !== false) unselectedNames.push('Plan API');
    if (!isGstSelected && demoSet.gst?.enabled !== false) unselectedNames.push('GST+');

    let demoSummary = activeNames.length > 0
      ? `Active Demo Services: *${activeNames.join(', ')}*`
      : 'No demo selected at signup.';
    if (unselectedNames.length > 0) {
      demoSummary += `\n\n💡 बाकी सर्विस (*${unselectedNames.join(', ')}*) का 1-Time फ्री डेमो आप लॉगिन के बाद Dashboard से "Active Demo" बटन दबाकर ले सकते हैं।`;
    }

    // Send credentials to user's registered WhatsApp via Admin WhatsApp
    const sender = getLiveAdminWhatsAppSender();
    let sentOnWhatsApp = false;
    if (sender) {
      try {
        await sender(
          mobile,
          `*WA Control Center Account Created!* 🎉\n\nLogin ID: *${username}*\nPassword: *${password}*\n${demoSummary}\n\nकृपया लॉगिन करने के बाद Dashboard से सर्विस का उपयोग करें। सुरक्षा के लिए आप Settings से पासवर्ड बदल सकते हैं।`
        );
        sentOnWhatsApp = true;
      } catch (sendErr) {
        console.error('Failed to send credentials via WhatsApp:', sendErr.message);
      }
    }

    // Do NOT return password on screen — credentials sent to WhatsApp!
    res.json({
      success: true,
      message: 'Account सफलतापूर्वक बन गया है! Login ID और Password आपके WhatsApp नंबर पर भेज दिया गया है।',
      sentOnWhatsApp,
      selectedServices,
      user: {
        userId,
        username,
        mobile,
        plan: user.plan || '',
        smsPlan: user.smsPlan || '',
        planApiPlan: user.planApiPlan || '',
        gstPlan: user.gstPlan || '',
        usedDemos: user.usedDemos || []
      }
    });
  } catch (error) {
    console.error('Signup verify error:', error);
    res.status(500).json({ success: false, message: error.message || 'Account creation failed' });
  }
});

/* =========================================================
   FORGOT PASSWORD VIA WHATSAPP OTP
========================================================= */

router.post('/api/auth/forgot-password/request-otp', otpLimiter, async (req, res) => {
  try {
    const mobile = cleanMobile(req.body?.mobile);
    if (!/^\d{10}$/.test(mobile)) {
      return res.status(400).json({ success: false, message: '10 अंकों का पंजीकृत मोबाइल नंबर डालें।' });
    }

    const user = await User.findOne({
      $or: [{ mobile }, { username: mobile }],
      status: 'active'
    });
    if (!user) {
      return res.status(404).json({ success: false, message: 'इस मोबाइल नंबर से कोई सक्रिय खाता नहीं मिला।' });
    }

    const latest = await Otp.findOne({ mobile }).sort({ createdAt: -1 });
    if (latest?.lastSentAt && Date.now() - latest.lastSentAt.getTime() < 60000) {
      return res.status(429).json({ success: false, message: 'OTP दोबारा भेजने से पहले 60 सेकंड प्रतीक्षा करें।' });
    }

    const sender = await waitForAdminWhatsAppSender(8000);
    if (!sender) {
      return res.status(503).json({ 
        success: false, 
        message: 'Admin WhatsApp अभी connected नहीं है। कृपया कुछ देर बाद प्रयास करें।' 
      });
    }

    const otp = randomDigits(Number(process.env.OTP_LENGTH || 6));
    const expiresAt = new Date(Date.now() + Math.max(1, Number(process.env.OTP_EXPIRY_MINUTES || 5)) * 60000);
    await Otp.deleteMany({ mobile });
    await Otp.create({ mobile, otpHash: hashText(otp), expiresAt, lastSentAt: new Date() });

    await sender(mobile, `*WA Control Center Password Reset* 🔐\n\nआपका OTP है: *${otp}*\nयह OTP ${process.env.OTP_EXPIRY_MINUTES || 5} मिनट तक valid है।\nयदि आपने यह अनुरोध नहीं किया था, तो कृपया इसे अनदेखा करें।`);
    res.json({ success: true, message: 'OTP आपके WhatsApp नंबर पर भेज दिया गया है।' });
  } catch (error) {
    console.error('Forgot password OTP error:', error);
    res.status(500).json({ success: false, message: error.message || 'OTP भेजने में समस्या हुई।' });
  }
});

router.post('/api/auth/forgot-password/verify', otpLimiter, async (req, res) => {
  try {
    const mobile = cleanMobile(req.body?.mobile);
    const otp = String(req.body?.otp || '').trim();
    const newPassword = String(req.body?.newPassword || req.body?.password || '').trim();

    if (!/^\d{10}$/.test(mobile) || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'मोबाइल और 6 अंकों का OTP सही डालें।' });
    }
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'नया पासवर्ड कम से कम 6 अक्षरों का होना चाहिए।' });
    }

    const record = await Otp.findOne({ mobile });
    if (!record || record.expiresAt <= new Date() || record.verified) {
      return res.status(400).json({ success: false, message: 'OTP expired या invalid है।' });
    }
    if (record.attempts >= 5) {
      return res.status(429).json({ success: false, message: 'OTP attempts की सीमा समाप्त हो गई है।' });
    }

    record.attempts += 1;
    if (hashText(otp) !== record.otpHash) {
      await record.save();
      return res.status(400).json({ success: false, message: 'OTP गलत है।' });
    }
    record.verified = true;
    await record.save();

    const user = await User.findOne({
      $or: [{ mobile }, { username: mobile }],
      status: 'active'
    });
    if (!user) {
      return res.status(404).json({ success: false, message: 'उपयोगकर्ता खाता नहीं मिला।' });
    }

    user.passwordHash = await hashPassword(newPassword);
    user.sessions = [];
    user.updatedAt = new Date();
    await user.save();

    await Otp.deleteMany({ mobile });

    const sender = getLiveAdminWhatsAppSender();
    if (sender) {
      sender(mobile, `*Password Reset Successful* ✅\n\nआपके WA Control Center खाते का पासवर्ड सफलतापूर्वक बदल दिया गया है। अब आप नए पासवर्ड से लॉगिन कर सकते हैं।`).catch(() => {});
    }

    res.json({ success: true, message: 'पासवर्ड सफलतापूर्वक बदल दिया गया है! अब नए पासवर्ड से लॉगिन करें।' });
  } catch (error) {
    console.error('Forgot password reset error:', error);
    res.status(500).json({ success: false, message: error.message || 'पासवर्ड रीसेट करने में समस्या हुई।' });
  }
});

/* =========================================================
   USER & ADMIN PASSWORD CHANGE
========================================================= */

const changePasswordHandler = async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || req.body?.oldPassword || '');
    const newPassword = String(req.body?.newPassword || req.body?.password || '').trim();

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'वर्तमान और नया पासवर्ड दोनों आवश्यक हैं।' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'नया पासवर्ड कम से कम 6 अक्षरों का होना चाहिए।' });
    }

    const isValid = await verifyPassword(currentPassword, req.user.passwordHash);
    if (!isValid) {
      return res.status(400).json({ success: false, message: 'वर्तमान पासवर्ड गलत है।' });
    }

    req.user.passwordHash = await hashPassword(newPassword);

    // Keep current active session, revoke all other active sessions for security
    const currentHeader = req.headers.authorization || '';
    const currentBearerToken = currentHeader.startsWith('Bearer ') ? currentHeader.slice(7).trim() : '';
    const currentHash = currentBearerToken ? tokenHash(currentBearerToken) : null;

    if (currentHash && Array.isArray(req.user.sessions)) {
      req.user.sessions = req.user.sessions.filter(s => s && s.tokenHash === currentHash && new Date(s.expiresAt) > new Date());
    } else {
      req.user.sessions = [];
    }

    req.user.updatedAt = new Date();
    await req.user.save();

    res.json({ success: true, message: 'पासवर्ड सफलतापूर्वक बदल दिया गया है।' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ success: false, message: error.message || 'पासवर्ड बदलने में समस्या हुई।' });
  }
};

router.post('/api/auth/change-password', passwordLimiter, authRequired, changePasswordHandler);
router.post('/api/user/change-password', passwordLimiter, authRequired, changePasswordHandler);
router.post('/api/admin/change-password', passwordLimiter, authRequired, changePasswordHandler);

/* =========================================================
   USER PROFILE MANAGEMENT APIs (All users)
========================================================= */

router.get('/api/user/profile', authRequired, async (req, res) => {
  try {
    const user = req.user;
    res.json({
      success: true,
      profile: {
        userId: user.userId,
        username: user.username,
        name: user.name || '',
        email: user.email || '',
        mobile: user.mobile || null,
        role: user.role,
        plan: user.plan || 'Demo Plan',
        planExpiresAt: user.planExpiresAt || null,
        createdAt: user.createdAt
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/user/profile', authRequired, async (req, res) => {
  try {
    const user = req.user;
    const { name, email } = req.body || {};
    
    if (name !== undefined) {
      user.name = String(name).trim();
    }
    
    const wasEmailEmpty = !user.email;
    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ success: false, message: 'कृपया एक मान्य ईमेल आईडी (Valid Email Address) दर्ज करें।' });
      }
      user.email = cleanEmail;
    }
    
    user.updatedAt = new Date();
    await user.save();

    // Send welcome / confirmation notification if email was just registered
    if (wasEmailEmpty && user.email) {
      sendNotificationEmail(user.email, {
        type: 'welcome',
        title: 'Welcome to WhatsApp Automation Portal',
        details: {
          name: user.name || user.username,
          username: user.username,
          mobile: user.mobile,
          plan: user.plan || 'Demo Plan'
        }
      }).catch(e => console.warn('[EmailService] Profile update welcome email error:', e.message));
    }

    res.json({
      success: true,
      message: 'Profile सफलतापूर्वक अपडेट हो गई!',
      profile: {
        userId: user.userId,
        username: user.username,
        name: user.name || '',
        email: user.email || '',
        mobile: user.mobile || null,
        role: user.role,
        plan: user.plan,
        planExpiresAt: user.planExpiresAt
      }
    });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ success: false, message: error.message || 'Profile update failed' });
  }
});

/* =========================================================
   ADMIN USER MANAGEMENT APIs (Admin only)
========================================================= */

function adminRequired(req, res, next) {
  if (req.user && req.user.role === 'admin' && req.user.status === 'active') {
    return next();
  }
  return res.status(403).json({ success: false, message: 'केवल एडमिन को यह अनुमति है।' });
}

// 1. Get list of all registered users with their details and WhatsApp status
router.get('/api/admin/users', authRequired, adminRequired, async (req, res) => {
  try {
    const users = await User.find({ role: { $ne: 'admin' }, userId: { $ne: 'ADMIN' } }).sort({ createdAt: -1 });
    const { sessions } = require('./userSessions');
    const dbSessions = await WhatsAppSession.find({ role: 'user', ownerUserId: { $ne: 'ADMIN' } });
    const sessionMap = new Map();
    for (const s of dbSessions) {
      if (s.ownerUserId) sessionMap.set(s.ownerUserId, s);
    }

    let planUsersMap = new Map();
    try {
      const { getAllUsers } = require('./plan API/services/userService');
      if (typeof getAllUsers === 'function') {
        const pus = await getAllUsers();
        if (Array.isArray(pus)) {
          for (const pu of pus) {
            if (pu.mobile) planUsersMap.set(String(pu.mobile), pu);
            if (pu.id) planUsersMap.set(String(pu.id), pu);
          }
        }
      }
    } catch (e) {}

    const list = users.map(u => {
      const active = sessions?.get(u.userId);
      const dbS = sessionMap.get(u.userId);
      
      let waStatus = 'not_scanned';
      if (active && active.status === 'connected') {
        waStatus = 'connected';
      } else if (dbS && dbS.status) {
        waStatus = dbS.status;
      }

      const rawPhone = active?.connectedNumber || dbS?.phone || null;
      const cleanMob = u.mobile ? String(u.mobile).replace(/\D/g, '').slice(-10) : '';
      const planUser = planUsersMap.get(cleanMob) || planUsersMap.get(u.userId);

      return {
        userId: u.userId,
        username: u.username,
        name: u.name || u.username || 'User',
        mobile: u.mobile || '',
        role: u.role,
        plan: u.plan || '',
        planExpiresAt: u.planExpiresAt || null,
        dailyMessageCount: Number(u.dailyMessageCount || 0),
        smsPlan: u.smsPlan || '',
        smsPlanExpiresAt: u.smsPlanExpiresAt || null,
        planApiPlan: u.planApiPlan || '',
        planApiExpiresAt: u.planApiExpiresAt || null,
        planApiHits: planUser ? (planUser.remainingHits !== undefined ? planUser.remainingHits : 0) : 0,
        gstPlan: u.gstPlan || '',
        gstPlanExpiresAt: u.gstPlanExpiresAt || null,
        walletBalance: Number(u.walletBalance || 0),
        usedDemos: Array.isArray(u.usedDemos) ? u.usedDemos : [],
        demoOverrides: (u.demoOverrides && typeof u.demoOverrides === 'object') ? u.demoOverrides : {},
        status: u.status || 'active',
        whatsappStatus: waStatus,
        whatsappPhone: rawPhone ? String(rawPhone).replace(/\D/g, '').slice(-10) : null,
        lastConnectedAt: dbS?.lastConnectedAt || null,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt
      };
    });

    res.json({ success: true, users: list });
  } catch (err) {
    console.error('Admin fetch users error:', err);
    res.status(500).json({ success: false, message: err.message || 'Users load failed' });
  }
});

// 2. Update user profile (name, mobile, plans, role, status)
router.put('/api/admin/users/:userId', authRequired, adminRequired, async (req, res) => {
  try {
    if (String(req.params.userId || '').toUpperCase() === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin account cannot be managed via user endpoints.' });
    }
    const { 
      name, mobile, plan, planExpiresAt, 
      smsPlan, smsPlanExpiresAt, 
      planApiPlan, planApiExpiresAt, planApiHits,
      gstPlan, gstPlanExpiresAt, walletBalance,
      role, status 
    } = req.body || {};
    const user = await User.findOne({ userId: req.params.userId, role: { $ne: 'admin' } });
    if (!user) return res.status(404).json({ success: false, message: 'यूजर नहीं मिला।' });

    if (name !== undefined) user.name = String(name).trim();
    if (mobile !== undefined) user.mobile = String(mobile).replace(/\D/g, '').slice(-10);
    
    // WhatsApp Plan
    if (plan !== undefined) {
      user.plan = String(plan).trim();
      if (planExpiresAt) {
        user.planExpiresAt = new Date(planExpiresAt);
      } else if (user.plan) {
        const planDoc = await Plan.findOne({ name: new RegExp(`^${user.plan}$`, 'i') });
        if (planDoc?.isUnlimitedValidity) {
          user.planExpiresAt = new Date('2099-12-31T23:59:59.999Z');
        } else {
          const validityDays = planDoc?.validityDays || 30;
          const expiresDate = new Date();
          expiresDate.setDate(expiresDate.getDate() + validityDays);
          user.planExpiresAt = expiresDate;
        }
      }
    }
    if (planExpiresAt !== undefined && plan === undefined) {
      user.planExpiresAt = planExpiresAt ? new Date(planExpiresAt) : null;
    }

    // SMS Plan
    if (smsPlan !== undefined) {
      user.smsPlan = String(smsPlan).trim();
      if (smsPlanExpiresAt) {
        user.smsPlanExpiresAt = new Date(smsPlanExpiresAt);
      } else if (user.smsPlan && !user.smsPlanExpiresAt) {
        const smsPlanDoc = await Plan.findOne({ service: 'sms', name: new RegExp(`^${user.smsPlan}$`, 'i') }).catch(() => null);
        if (smsPlanDoc?.isUnlimitedValidity) {
          user.smsPlanExpiresAt = new Date('2099-12-31T23:59:59.999Z');
        } else {
          const exp = new Date(); exp.setDate(exp.getDate() + (smsPlanDoc?.validityDays || 30));
          user.smsPlanExpiresAt = exp;
        }
      }
    }
    if (smsPlanExpiresAt !== undefined && smsPlan === undefined) {
      user.smsPlanExpiresAt = smsPlanExpiresAt ? new Date(smsPlanExpiresAt) : null;
    }

    // Plan API Plan & Hits
    if (planApiPlan !== undefined) {
      user.planApiPlan = String(planApiPlan).trim();
      if (planApiExpiresAt) {
        user.planApiExpiresAt = new Date(planApiExpiresAt);
      } else if (user.planApiPlan && !user.planApiExpiresAt) {
        const exp = new Date(); exp.setDate(exp.getDate() + 30);
        user.planApiExpiresAt = exp;
      }
    }
    if (planApiExpiresAt !== undefined && planApiPlan === undefined) {
      user.planApiExpiresAt = planApiExpiresAt ? new Date(planApiExpiresAt) : null;
    }
    if (planApiHits !== undefined) {
      try {
        const { saveUser, findUser } = require('./plan API/services/userService');
        const cleanMob = user.mobile || user.username;
        const pu = await findUser(cleanMob);
        if (pu) {
          pu.remainingHits = Math.max(0, parseInt(planApiHits, 10) || 0);
          await saveUser(pu);
        }
      } catch (e) {}
    }

    // GST Plan & Wallet Balance
    if (gstPlan !== undefined) {
      user.gstPlan = String(gstPlan).trim();
      if (gstPlanExpiresAt) {
        user.gstPlanExpiresAt = new Date(gstPlanExpiresAt);
      } else if (user.gstPlan && !user.gstPlanExpiresAt) {
        const exp = new Date(); exp.setDate(exp.getDate() + 30);
        user.gstPlanExpiresAt = exp;
      }
    }
    if (gstPlanExpiresAt !== undefined && gstPlan === undefined) {
      user.gstPlanExpiresAt = gstPlanExpiresAt ? new Date(gstPlanExpiresAt) : null;
    }
    if (walletBalance !== undefined) {
      user.walletBalance = Math.max(0, parseFloat(walletBalance) || 0);
    }

    if (role && ['admin', 'user'].includes(role)) user.role = role;
    if (status && ['active', 'inactive', 'blocked'].includes(status)) {
      user.status = status;
      if (status === 'blocked' || status === 'inactive') {
        user.sessions = [];
        try {
          const { stopUserSession } = require('./userSessions');
          if (typeof stopUserSession === 'function') {
            stopUserSession(user.userId).catch(() => {});
          }
        } catch (e) {}
        try {
          const { invalidateApiTokenCache } = require('./index');
          if (typeof invalidateApiTokenCache === 'function') {
            invalidateApiTokenCache(user.userId);
            if (user.apiToken) invalidateApiTokenCache(user.apiToken);
          }
        } catch (e) {}
      }
    }
    user.updatedAt = new Date();
    await user.save();

    res.json({ success: true, message: 'यूजर प्रोफाइल सफलतापूर्वक अपडेट हो गया।', user: sanitizeUser(user) });
  } catch (err) {
    console.error('Admin update user error:', err);
    res.status(500).json({ success: false, message: err.message || 'User update failed' });
  }
});

// 2b. Admin: Get/Update per-user Demo settings & quotas (केवल इसी यूज़र के लिए)
router.get('/api/admin/users/:userId/demo', authRequired, adminRequired, async (req, res) => {
  try {
    if (String(req.params.userId || '').toUpperCase() === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin account cannot be managed here.' });
    }
    const user = await User.findOne({ userId: req.params.userId, role: { $ne: 'admin' } });
    if (!user) return res.status(404).json({ success: false, message: 'यूजर नहीं मिला।' });

    const globalDemo = await getDemoSettings();
    let planApiHits = 0;
    try {
      const { findUser } = require('./plan API/services/userService');
      const pu = await findUser(user.mobile || user.username || user.userId);
      if (pu && typeof pu.remainingHits === 'number') {
        planApiHits = pu.remainingHits;
      }
    } catch (e) {}

    res.json({
      success: true,
      user: {
        userId: user.userId,
        name: user.name || user.username || 'User',
        mobile: user.mobile || '',
        plan: user.plan || '',
        planExpiresAt: user.planExpiresAt || null,
        smsPlan: user.smsPlan || '',
        smsPlanExpiresAt: user.smsPlanExpiresAt || null,
        planApiPlan: user.planApiPlan || '',
        planApiExpiresAt: user.planApiExpiresAt || null,
        planApiHits,
        gstPlan: user.gstPlan || '',
        gstPlanExpiresAt: user.gstPlanExpiresAt || null,
        walletBalance: Number(user.walletBalance || 0),
        usedDemos: Array.isArray(user.usedDemos) ? user.usedDemos : [],
        demoOverrides: (user.demoOverrides && typeof user.demoOverrides === 'object') ? user.demoOverrides : {}
      },
      globalDefaults: globalDemo
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/api/admin/users/:userId/demo', authRequired, adminRequired, async (req, res) => {
  try {
    if (String(req.params.userId || '').toUpperCase() === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin account cannot be modified here.' });
    }
    const user = await User.findOne({ userId: req.params.userId, role: { $ne: 'admin' } });
    if (!user) return res.status(404).json({ success: false, message: 'यूजर नहीं मिला।' });

    const globalDemo = await getDemoSettings();
    const payload = req.body?.services || req.body || {};
    const curOv = (user.demoOverrides && typeof user.demoOverrides === 'object') ? { ...user.demoOverrides } : {};
    const usedSet = new Set(Array.isArray(user.usedDemos) ? user.usedDemos : []);

    const serviceConfigs = [
      { key: 'whatsapp', planField: 'plan', expField: 'planExpiresAt', defaultName: globalDemo.whatsapp?.planName || 'Demo Plan' },
      { key: 'sms', planField: 'smsPlan', expField: 'smsPlanExpiresAt', defaultName: globalDemo.sms?.planName || 'SMS Demo Plan' },
      { key: 'plan', planField: 'planApiPlan', expField: 'planApiExpiresAt', defaultName: globalDemo.plan?.planName || 'Plan API Demo' },
      { key: 'gst', planField: 'gstPlan', expField: 'gstPlanExpiresAt', defaultName: globalDemo.gst?.planName || 'GST Demo' }
    ];

    for (const srv of serviceConfigs) {
      const patch = payload[srv.key];
      if (!patch || typeof patch !== 'object') continue;

      const prevOv = curOv[srv.key] && typeof curOv[srv.key] === 'object' ? curOv[srv.key] : {};
      const gCfg = globalDemo[srv.key] || {};
      const activeFlag = patch.active !== undefined ? Boolean(patch.active) : (patch.enabled !== undefined ? Boolean(patch.enabled) : Boolean(user[srv.planField]));
      const validityMode = normalizeValidityMode(patch.validityMode ?? prevOv.validityMode ?? gCfg.validityMode);
      const demoDays = Math.max(0, parseInt(patch.demoDays ?? prevOv.demoDays ?? gCfg.demoDays ?? 7, 10) || 0);
      const rawHits = patch.remainingHits !== undefined ? patch.remainingHits : (patch.hits !== undefined ? patch.hits : (prevOv.remainingHits ?? prevOv.hits ?? gCfg.hits ?? 0));
      const hitsVal = Math.max(0, parseInt(rawHits, 10) || 0);
      const maxHitsVal = Math.max(hitsVal, parseInt(patch.hits ?? prevOv.hits ?? gCfg.hits ?? hitsVal, 10) || 0);
      const planName = String(patch.planName || user[srv.planField] || prevOv.planName || srv.defaultName).trim();

      let nextExpires = user[srv.expField] ? new Date(user[srv.expField]) : null;
      if (patch.expiresAt) {
        nextExpires = new Date(patch.expiresAt);
      } else if (activeFlag) {
        if (validityMode === 'till_hits') {
          nextExpires = new Date(TILL_HITS_SENTINEL_ISO);
        } else if (patch.demoDays !== undefined) {
          const d = new Date();
          d.setDate(d.getDate() + Math.max(0, demoDays));
          nextExpires = d;
        } else if (!nextExpires || nextExpires.getTime() < Date.now()) {
          nextExpires = computeDemoExpiresAt({ validityMode, demoDays: Math.max(1, demoDays || 7) });
        }
      } else {
        // Admin disabled/revoked this user's demo
        nextExpires = new Date(Date.now() - 1000);
      }

      const srvOverride = {
        ...prevOv,
        isDemo: true,
        enabled: activeFlag,
        planName,
        validityMode,
        demoDays: Math.max(1, demoDays || 7),
        hits: maxHitsVal,
        remainingHits: hitsVal,
        updatedAt: new Date().toISOString()
      };
      if (srv.key === 'whatsapp') {
        srvOverride.devices = Math.min(10, Math.max(1, parseInt(patch.devices ?? prevOv.devices ?? gCfg.devices ?? 1, 10) || 1));
      }
      if (srv.key === 'gst') {
        srvOverride.trialBalance = hitsVal;
      }
      curOv[srv.key] = srvOverride;

      if (activeFlag || patch.planName !== undefined) {
        user[srv.planField] = planName;
      }
      user[srv.expField] = nextExpires;

      if (patch.claimed === false) {
        usedSet.delete(srv.key);
      } else if (patch.claimed === true || activeFlag) {
        usedSet.add(srv.key);
      }

      if (srv.key === 'plan') {
        try {
          const { saveUser, findUser } = require('./plan API/services/userService');
          const cleanMob = user.mobile || user.username || user.userId;
          const pu = await findUser(cleanMob);
          await saveUser({
            ...(pu || {}),
            id: pu?.id || user.userId,
            name: user.name || user.username || 'User',
            mobile: cleanMob,
            remainingHits: hitsVal,
            totalHits: Math.max(pu?.totalHits || 0, maxHitsVal),
            status: 'Active'
          });
        } catch (e) {}
      }
    }

    user.demoOverrides = curOv;
    user.usedDemos = Array.from(usedSet);
    user.updatedAt = new Date();
    await user.save();

    res.json({
      success: true,
      message: `यूज़र ${user.name || user.userId} का Demo प्लान सफलतापूर्वक अपडेट हो गया।`,
      user: {
        userId: user.userId,
        plan: user.plan || '',
        planExpiresAt: user.planExpiresAt || null,
        smsPlan: user.smsPlan || '',
        smsPlanExpiresAt: user.smsPlanExpiresAt || null,
        planApiPlan: user.planApiPlan || '',
        planApiExpiresAt: user.planApiExpiresAt || null,
        gstPlan: user.gstPlan || '',
        gstPlanExpiresAt: user.gstPlanExpiresAt || null,
        usedDemos: user.usedDemos,
        demoOverrides: user.demoOverrides
      }
    });
  } catch (err) {
    console.error('Admin update user demo error:', err);
    res.status(500).json({ success: false, message: err.message || 'User demo update failed' });
  }
});

// 3. Toggle user active / inactive status
router.post('/api/admin/users/:userId/toggle-status', authRequired, adminRequired, async (req, res) => {
  try {
    if (String(req.params.userId || '').toUpperCase() === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin account status cannot be toggled.' });
    }
    const user = await User.findOne({ userId: req.params.userId, role: { $ne: 'admin' } });
    if (!user) return res.status(404).json({ success: false, message: 'यूजर नहीं मिला।' });

    const newStatus = user.status === 'active' ? 'inactive' : 'active';
    user.status = newStatus;
    if (newStatus !== 'active') {
      user.sessions = [];
      try {
        const { stopUserSession } = require('./userSessions');
        if (typeof stopUserSession === 'function') {
          stopUserSession(user.userId).catch(() => {});
        }
      } catch (e) {}
      try {
        const { invalidateApiTokenCache } = require('./index');
        if (typeof invalidateApiTokenCache === 'function') {
          invalidateApiTokenCache(user.userId);
          if (user.apiToken) invalidateApiTokenCache(user.apiToken);
        }
      } catch (e) {}
    }
    user.updatedAt = new Date();
    await user.save();

    res.json({ 
      success: true, 
      status: newStatus, 
      message: `यूजर अब ${newStatus === 'active' ? 'सक्रिय (Active)' : 'निष्क्रिय (Inactive)'} है।` 
    });
  } catch (err) {
    console.error('Admin toggle status error:', err);
    res.status(500).json({ success: false, message: err.message || 'Status toggle failed' });
  }
});

// 4. Send new generated password to user's registered WhatsApp
router.post('/api/admin/users/:userId/send-password', authRequired, adminRequired, async (req, res) => {
  try {
    if (String(req.params.userId || '').toUpperCase() === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin password cannot be reset via user endpoints.' });
    }
    const user = await User.findOne({ userId: req.params.userId, role: { $ne: 'admin' } });
    if (!user) return res.status(404).json({ success: false, message: 'यूजर नहीं मिला।' });

    const targetMobile = user.mobile || user.username;
    const clean10 = targetMobile ? String(targetMobile).replace(/\D/g, '').slice(-10) : '';
    if (!clean10 || clean10.length !== 10) {
      return res.status(400).json({ success: false, message: 'यूजर का कोई वैध 10-अंकीय मोबाइल नंबर नहीं मिला।' });
    }

    const sender = getLiveAdminWhatsAppSender();
    if (!sender) {
      return res.status(503).json({ 
        success: false, 
        message: 'Admin WhatsApp कनेक्टेड नहीं है। कृपया पहले Admin WhatsApp कनेक्ट करें।' 
      });
    }

    const newPassword = makePassword();

    // Send WhatsApp notification FIRST. If dispatch fails, user's current password & sessions remain intact (preventing lockout).
    await sender(
      clean10,
      `*WA Control Center - Password Reset* 🔐\n\nUser ID: *${user.userId}*\nLogin ID: *${user.username || clean10}*\nNew Password: *${newPassword}*\n\nकृपया पोर्टल में लॉगिन करें और Settings से पासवर्ड बदलें।`
    );

    // Delivery succeeded: now safely commit new password hash and revoke old sessions
    user.passwordHash = await hashPassword(newPassword);
    user.sessions = []; // Revoke all old sessions
    user.updatedAt = new Date();
    await user.save();

    res.json({ 
      success: true, 
      message: `नया पासवर्ड यूजर (+91 ${clean10}) के WhatsApp पर सफलतापूर्वक भेज दिया गया!`
    });
  } catch (err) {
    console.error('Admin send password error:', err);
    res.status(500).json({ success: false, message: err.message || 'Password send failed' });
  }
});

/* =========================================================
   USER WHATSAPP SESSION APIs (auth-protected)
========================================================= */

// Get user's own WhatsApp connection status
router.get('/api/user/whatsapp/status', authRequired, async (req, res) => {
  try {
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    if (isRoleAdmin) {
      const indexMod = require('./index');
      const activeSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
      const connStatus = typeof indexMod.getConnectionStatus === 'function' ? indexMod.getConnectionStatus() : indexMod.connectionStatus;
      const isConn = Boolean(activeSock && connStatus === 'connected' && Boolean(activeSock.user?.id) && (activeSock.ws?.readyState === 1 || activeSock.ws?.isOpen));

      const adminPhone = isConn && activeSock?.user?.id
        ? String(activeSock.user.id).split(':')[0].split('@')[0].replace(/\D/g, '')
        : null;

      let profilePicUrl = isConn ? (activeSock?.profilePicUrl || null) : null;
      if (isConn && !profilePicUrl && activeSock) {
        try {
          const adminJid = adminPhone ? `${adminPhone}@s.whatsapp.net` : activeSock.user?.id;
          if (adminJid && typeof activeSock.profilePictureUrl === 'function') {
            profilePicUrl = await activeSock.profilePictureUrl(adminJid, 'image').catch(() => null);
            activeSock.profilePicUrl = profilePicUrl;
          }
        } catch (e) {}
      }

      return res.json({
        success: true,
        status: isConn ? 'connected' : (connStatus === 'qr' ? 'waiting' : (connStatus || 'disconnected')),
        number: isConn && adminPhone ? adminPhone.slice(-10) : null,
        profileName: isConn ? (activeSock?.user?.name || `+${adminPhone}`) : 'Admin WhatsApp',
        profilePicUrl: profilePicUrl,
        ready: isConn,
        lastConnected: null,
      });
    }

    const { getUserSession, startUserSession } = require('./userSessions');
    let session = getUserSession(req.user.userId);
    const dbSession = await WhatsAppSession.findOne({ 
      $or: [{ ownerUserId: req.user.userId }, { sessionId: `user-${req.user.userId}` }] 
    });

    // Proactively wake up/reconnect session if not in memory and user hasn't logged out
    if ((!session || session.status === 'disconnected') && dbSession && dbSession.status !== 'logged_out') {
      console.log(`[AutoWake] Proactively starting session for user ${req.user.userId}`);
      startUserSession(req.user.userId).catch(err => console.error('[AutoWake] Session error:', err.message));
      session = getUserSession(req.user.userId);
    }

    let profilePicUrl = session?.profilePicUrl || dbSession?.profilePicUrl || null;
    if (session?.socket && session?.status === 'connected' && !profilePicUrl) {
      try {
        const rawId = session.socket.user?.id || '';
        const cleanNum = (session.connectedNumber || rawId.split(':')[0].split('@')[0]).replace(/\D/g, '');
        const jid = cleanNum ? `${cleanNum}@s.whatsapp.net` : rawId;
        if (jid && typeof session.socket.profilePictureUrl === 'function') {
          // Asynchronously fetch profile picture in background without blocking status response
          session.socket.profilePictureUrl(jid, 'image')
            .then(dp => {
              if (dp) {
                session.profilePicUrl = dp;
                WhatsAppSession.updateOne(
                  { $or: [{ ownerUserId: req.user.userId }, { sessionId: `user-${req.user.userId}` }] },
                  { profilePicUrl: dp, updatedAt: new Date() }
                ).catch(() => {});
              }
            })
            .catch(() => {});
        }
      } catch (e) {}
    }

    const currentStatus = session?.status || (dbSession?.status === 'connected' ? 'connecting' : (dbSession?.status || 'waiting'));

    res.json({
      success: true,
      status: currentStatus,
      number: session?.connectedNumber || dbSession?.phone || null,
      profileName: session?.profileName || (session?.connectedNumber ? `+${session.connectedNumber}` : (dbSession?.phone ? `+${dbSession.phone}` : 'WhatsApp Account')),
      profilePicUrl: profilePicUrl,
      ready: session?.status === 'connected',
      lastConnected: dbSession?.lastConnectedAt || null,
    });
  } catch (error) {
    console.error('User WhatsApp status error:', error);
    res.status(500).json({ success: false, message: 'Status check failed' });
  }
});

// Get QR code for user to scan their own WhatsApp
router.get('/api/user/whatsapp/qr', authRequired, async (req, res) => {
  try {
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    if (isRoleAdmin) {
      const indexMod = require('./index');
      const activeSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
      const connStatus = typeof indexMod.getConnectionStatus === 'function' ? indexMod.getConnectionStatus() : indexMod.connectionStatus;
      const isConn = Boolean(activeSock && connStatus === 'connected' && Boolean(activeSock.user?.id) && (activeSock.ws?.readyState === 1 || activeSock.ws?.isOpen));

      if (isConn) {
        const num = (activeSock?.user?.id?.split(':')[0]?.replace(/\D/g, '') || null);
        return res.json({
          success: true,
          status: 'connected',
          qr: null,
          connectedNumber: num
        });
      }
      try {
        const latestQR = typeof indexMod.getLatestQR === 'function' ? indexMod.getLatestQR() : indexMod.latestQR;
        if (latestQR) {
          const QRCode = require('qrcode');
          const qrDataUrl = await QRCode.toDataURL(latestQR);
          return res.json({ success: true, status: 'qr', qr: qrDataUrl, connectedNumber: null });
        }
      } catch (e) {}
      return res.json({
        success: true,
        status: 'waiting',
        qr: null,
        connectedNumber: null
      });
    }

    const { getUserQR, getUserSession, startUserSession } = require('./userSessions');
    let session = getUserSession(req.user.userId);
    if (!session || session.status === 'disconnected') {
      await startUserSession(req.user.userId).catch(() => {});
    }
    let result = await getUserQR(req.user.userId);
    if (!result?.qr && result?.status !== 'connected') {
      let waited = 0;
      while (waited < 2000) {
        await new Promise(r => setTimeout(r, 200));
        waited += 200;
        result = await getUserQR(req.user.userId);
        if (result?.qr || result?.status === 'connected') break;
      }
    }
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('User WhatsApp QR error:', error);
    res.status(500).json({ success: false, message: 'QR generation failed' });
  }
});

// Start/connect user's WhatsApp session
router.post('/api/user/whatsapp/connect', authRequired, async (req, res) => {
  try {
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    if (isRoleAdmin) {
      const indexMod = require('./index');
      const forceNew = Boolean(req.body?.force);
      const existingAdminSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
      if (existingAdminSock && !forceNew) {
        const existingPhone = existingAdminSock.user?.id ? String(existingAdminSock.user.id).split(':')[0].replace(/\D/g, '') : null;
        return res.json({
          success: true,
          message: 'Admin WhatsApp session is already connected.',
          status: 'connected',
          connectedNumber: existingPhone,
          qr: null
        });
      }
      if (typeof indexMod.startBot === 'function') {
        indexMod.startBot(forceNew).catch(e => console.warn('[Admin Connect] startBot error:', e.message));
      }
      let qrDataUrl = null;
      let waited = 0;
      while (waited < 2500) {
        const latestQR = typeof indexMod.getLatestQR === 'function' ? indexMod.getLatestQR() : indexMod.latestQR;
        if (latestQR) {
          const QRCode = require('qrcode');
          qrDataUrl = await QRCode.toDataURL(latestQR).catch(() => null);
          break;
        }
        await new Promise(r => setTimeout(r, 250));
        waited += 250;
      }
      return res.json({
        success: true,
        message: 'Admin WhatsApp session started.',
        status: qrDataUrl ? 'qr' : 'connecting',
        qr: qrDataUrl
      });
    }

    const forceNew = Boolean(req.body?.force);
    const { startUserSession, getUserQR } = require('./userSessions');
    await startUserSession(req.user.userId, forceNew);
    let result = await getUserQR(req.user.userId);
    if (!result?.qr && result?.status !== 'connected') {
      let waited = 0;
      while (waited < 2500) {
        await new Promise(r => setTimeout(r, 200));
        waited += 200;
        result = await getUserQR(req.user.userId);
        if (result?.qr || result?.status === 'connected') break;
      }
    }
    res.json({ success: true, message: 'WhatsApp session started.', ...result });
  } catch (error) {
    console.error('User WhatsApp connect error:', error);
    res.status(500).json({ success: false, message: error.message || 'WhatsApp connect failed' });
  }
});

// Disconnect user's WhatsApp session
router.post('/api/user/whatsapp/disconnect', authRequired, async (req, res) => {
  try {
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    if (isRoleAdmin) {
      const indexMod = require('./index');
      if (global.__waAdminSocket) {
        try {
          if (typeof global.__waAdminSocket.logout === 'function') {
            await global.__waAdminSocket.logout().catch(() => {});
          }
          global.__waAdminSocket.ev?.removeAllListeners?.();
          global.__waAdminSocket.end?.();
        } catch (e) {}
        global.__waAdminSocket = null;
      }
      try {
        if (typeof indexMod.clearAdminWhatsAppCredentials === 'function') {
          await indexMod.clearAdminWhatsAppCredentials();
        } else {
          const SessionAuth = require('./models/SessionAuth');
          await SessionAuth.deleteMany({
            $or: [
              { id: 'admin' },
              { id: 'admin_creds.json' },
              { id: { $regex: '^admin_[^0-9]' } }
            ]
          });
          const { connection } = require('./db');
          if (connection?.pool) {
            await connection.pool.query(
              `DELETE FROM session_auth WHERE id = 'admin' OR id = 'admin_creds.json' OR id ~ '^admin_[^0-9]'`
            ).catch(() => {});
          }
        }
      } catch (e) {}
      if (typeof indexMod.clearUserIncomingMessages === 'function') {
        indexMod.clearUserIncomingMessages('admin');
      }
      if (typeof indexMod.recordAdminWhatsAppSession === 'function') {
        indexMod.recordAdminWhatsAppSession({ status: 'disconnected', phone: null }).catch(() => {});
      }
      if (typeof indexMod.broadcastIncomingEvent === 'function') {
        indexMod.broadcastIncomingEvent('connection_status', { status: 'disconnected', number: null, role: 'admin' });
      }
      return res.json({ success: true, message: 'Admin WhatsApp disconnected and session cleared.' });
    }

    const { stopUserSession } = require('./userSessions');
    await stopUserSession(req.user.userId);
    const indexMod = require('./index');
    if (typeof indexMod.clearUserIncomingMessages === 'function') {
      indexMod.clearUserIncomingMessages(req.user.userId);
    }
    res.json({ success: true, message: 'WhatsApp disconnected.' });
  } catch (error) {
    console.error('User WhatsApp disconnect error:', error);
    res.status(500).json({ success: false, message: error.message || 'Disconnect failed' });
  }
});

// =========================================================
// MULTI-DEVICE MANAGEMENT APIS (/api/devices)
// =========================================================

router.get('/api/devices', authRequired, async (req, res) => {
  try {
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const { getUserSession, getUserQR } = require('./userSessions');
    const indexMod = require('./index');
    const QRCode = require('qrcode');

    if (isRoleAdmin) {
      const slots = [];
      
      // Slot 1: Primary Admin Bot
      const activeSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
      const connStatus = typeof indexMod.getConnectionStatus === 'function' ? indexMod.getConnectionStatus() : indexMod.connectionStatus;
      const isConn1 = Boolean(activeSock && connStatus === 'connected' && Boolean(activeSock.user?.id) && (activeSock.ws?.readyState === 1 || activeSock.ws?.isOpen));

      const adminPhone1 = isConn1 && activeSock?.user?.id
        ? String(activeSock.user.id).split(':')[0].split('@')[0].replace(/\D/g, '')
        : null;

      let profilePicUrl1 = isConn1 ? (activeSock?.profilePicUrl || null) : null;
      if (isConn1 && !profilePicUrl1 && activeSock) {
        try {
          const adminJid = adminPhone1 ? `${adminPhone1}@s.whatsapp.net` : activeSock.user?.id;
          if (adminJid && typeof activeSock.profilePictureUrl === 'function') {
            profilePicUrl1 = await activeSock.profilePictureUrl(adminJid, 'image').catch(() => null);
            activeSock.profilePicUrl = profilePicUrl1;
          }
        } catch (e) {}
      }
      let qr1 = null;
      if (!isConn1) {
        try {
          const latestQR = typeof indexMod.getLatestQR === 'function' ? indexMod.getLatestQR() : indexMod.latestQR;
          if (latestQR) {
            qr1 = await QRCode.toDataURL(latestQR).catch(() => null);
          }
        } catch (e) {}
      }
      slots.push({
        slot: 1,
        status: isConn1 ? 'connected' : (qr1 ? 'waiting' : (connStatus === 'connecting' ? 'connecting' : 'disconnected')),
        number: isConn1 && adminPhone1 ? adminPhone1.slice(-10) : null,
        profileName: isConn1 ? (activeSock?.user?.name || `+${adminPhone1}`) : 'Admin Device 01',
        profilePicUrl: profilePicUrl1,
        qr: qr1,
        ready: isConn1,
        role: 'admin'
      });

      // Slots 2, 3, 4: Admin Slots admin_2, admin_3, admin_4
      for (let sIdx = 2; sIdx <= 4; sIdx++) {
        const slotKey = `admin_${sIdx}`;
        const session = getUserSession(slotKey);
        const dbS = await WhatsAppSession.findOne({ 
          $or: [{ ownerUserId: slotKey }, { sessionId: slotKey }] 
        }).lean().catch(() => null);

        const isConnSlot = Boolean(session?.status === 'connected' && session?.socket && Boolean(session.socket.user?.id) && (session.socket.ws?.readyState === 1 || session.socket.ws?.isOpen));
        const numSlot = isConnSlot ? (session?.connectedNumber || dbS?.phone || null) : null;
        let dpSlot = isConnSlot ? (session?.profilePicUrl || dbS?.profilePicUrl || null) : null;

        if (isConnSlot && !dpSlot && session.socket) {
          try {
            const rawId = session.socket.user?.id || '';
            const cleanNum = (numSlot || rawId.split(':')[0].split('@')[0]).replace(/\D/g, '');
            const jid = cleanNum ? `${cleanNum}@s.whatsapp.net` : rawId;
            if (jid && typeof session.socket.profilePictureUrl === 'function') {
              dpSlot = await session.socket.profilePictureUrl(jid, 'image').catch(() => null);
              session.profilePicUrl = dpSlot;
            }
          } catch (e) {}
        }

        let qrSlot = null;
        if (!isConnSlot) {
          const qrRes = await getUserQR(slotKey).catch(() => null);
          qrSlot = qrRes?.qr || null;
        }

        slots.push({
          slot: sIdx,
          status: isConnSlot ? 'connected' : (qrSlot ? 'waiting' : (session?.status === 'connecting' ? 'connecting' : 'disconnected')),
          number: isConnSlot && numSlot ? String(numSlot).replace(/\D/g, '').slice(-10) : null,
          profileName: isConnSlot ? (session?.profileName || (numSlot ? `+${numSlot}` : `Admin Device 0${sIdx}`)) : `Admin Device 0${sIdx}`,
          profilePicUrl: dpSlot,
          qr: qrSlot,
          ready: isConnSlot,
          role: 'admin'
        });
      }

      return res.json({
        success: true,
        allowedDevices: 4,
        devices: slots
      });
    }

    // Regular User
    const user = req.user;
    const allowedDevices = await getWhatsAppAllowedDevices(user);

    const slots = [];
    for (let sIdx = 1; sIdx <= allowedDevices; sIdx++) {
      const uKey = sIdx === 1 ? req.user.userId : `${req.user.userId}_${sIdx}`;
      const session = getUserSession(uKey);
      const dbS = await WhatsAppSession.findOne({ 
        $or: [{ ownerUserId: uKey }, { sessionId: `user-${uKey}` }] 
      }).lean().catch(() => null);

      const isConn = Boolean(session?.status === 'connected' && session?.socket && Boolean(session.socket.user?.id) && (session.socket.ws?.readyState === 1 || session.socket.ws?.isOpen));
      const num = isConn ? (session?.connectedNumber || dbS?.phone || null) : null;
      let dp = isConn ? (session?.profilePicUrl || dbS?.profilePicUrl || null) : null;

      if (isConn && !dp && session.socket) {
        try {
          const rawId = session.socket.user?.id || '';
          const cleanNum = (num || rawId.split(':')[0].split('@')[0]).replace(/\D/g, '');
          const jid = cleanNum ? `${cleanNum}@s.whatsapp.net` : rawId;
          if (jid && typeof session.socket.profilePictureUrl === 'function') {
            dp = await session.socket.profilePictureUrl(jid, 'image').catch(() => null);
            session.profilePicUrl = dp;
          }
        } catch (e) {}
      }

      let qr = null;
      if (!isConn) {
        let qrRes = await getUserQR(uKey).catch(() => null);
        qr = qrRes?.qr || null;
        if (!qr && session?.status === 'connecting') {
          let waited = 0;
          while (waited < 1500) {
            await new Promise(r => setTimeout(r, 200));
            waited += 200;
            qrRes = await getUserQR(uKey).catch(() => null);
            if (qrRes?.qr) {
              qr = qrRes.qr;
              break;
            }
          }
        }
      }

      slots.push({
        slot: sIdx,
        status: isConn ? 'connected' : (qr ? 'waiting' : (session?.status === 'connecting' ? 'connecting' : 'disconnected')),
        number: isConn && num ? String(num).replace(/\D/g, '').slice(-10) : null,
        profileName: isConn ? (session?.profileName || (num ? `+${num}` : (sIdx === 1 ? (user.username || 'WhatsApp Account') : `Device 0${sIdx}`))) : (sIdx === 1 ? (user.username || 'WhatsApp Account') : `Device 0${sIdx}`),
        profilePicUrl: dp,
        qr: qr,
        ready: isConn,
        role: 'user'
      });
    }

    res.json({
      success: true,
      allowedDevices,
      devices: slots
    });
  } catch (err) {
    console.error('Fetch devices error:', err);
    res.status(500).json({ success: false, message: err.message || 'Fetch devices failed' });
  }
});

router.post('/api/devices/connect', authRequired, async (req, res) => {
  try {
    const slot = parseInt(req.body?.slot || 1, 10);
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const { startUserSession, getUserQR } = require('./userSessions');
    const QRCode = require('qrcode');

    if (isRoleAdmin) {
      if (slot === 1) {
        const indexMod = require('./index');
        const forceNew = Boolean(req.body?.force);
        const existingAdminSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
        if (existingAdminSock && !forceNew) {
          const existingPhone = existingAdminSock.user?.id ? String(existingAdminSock.user.id).split(':')[0].replace(/\D/g, '') : null;
          return res.json({
            success: true,
            slot: 1,
            status: 'connected',
            connectedNumber: existingPhone,
            qr: null,
            message: 'Admin Device 01 is already connected.'
          });
        }
        if (typeof indexMod.startBot === 'function') {
          indexMod.startBot(forceNew).catch(() => {});
        }
        let qrDataUrl = null;
        let waited = 0;
        while (waited < 2500) {
          const latestQR = typeof indexMod.getLatestQR === 'function' ? indexMod.getLatestQR() : indexMod.latestQR;
          if (latestQR) {
            qrDataUrl = await QRCode.toDataURL(latestQR).catch(() => null);
            break;
          }
          await new Promise(r => setTimeout(r, 250));
          waited += 250;
        }
        return res.json({
          success: true,
          slot: 1,
          status: qrDataUrl ? 'qr' : 'connecting',
          qr: qrDataUrl,
          message: 'Admin Device 01 session initiated.'
        });
      } else {
        const slotKey = `admin_${slot}`;
        await startUserSession(slotKey).catch(e => console.warn(`Admin slot ${slot} connect error:`, e.message));
        let qrRes = null;
        let waited = 0;
        while (waited < 2500) {
          qrRes = await getUserQR(slotKey).catch(() => null);
          if (qrRes?.qr) break;
          await new Promise(r => setTimeout(r, 250));
          waited += 250;
        }
        return res.json({
          success: true,
          slot,
          status: qrRes?.qr ? 'qr' : (qrRes?.status || 'connecting'),
          qr: qrRes?.qr || null,
          message: `Admin Device 0${slot} session initiated.`
        });
      }
    }

    // User session connect — enforce allowedDevices
    const userAllowed = await getWhatsAppAllowedDevices(req.user);
    if (isNaN(slot) || slot < 1 || slot > userAllowed) {
      return res.status(403).json({
        success: false,
        message: `आपके वर्तमान प्लान में अधिकतम ${userAllowed} WhatsApp डिवाइस ही अनुमत हैं।`
      });
    }
    const forceNew = Boolean(req.body?.force);
    const uKey = slot === 1 ? req.user.userId : `${req.user.userId}_${slot}`;
    await startUserSession(uKey, forceNew);
    let qrRes = null;
    let waited = 0;
    while (waited < 3000) {
      qrRes = await getUserQR(uKey).catch(() => null);
      if (qrRes?.qr) break;
      await new Promise(r => setTimeout(r, 200));
      waited += 200;
    }

    res.json({
      success: true,
      slot,
      status: qrRes?.qr ? 'qr' : (qrRes?.status || 'connecting'),
      qr: qrRes?.qr || null,
      message: `Device 0${slot} session initiated.`
    });
  } catch (err) {
    console.error('Device connect error:', err);
    res.status(500).json({ success: false, message: err.message || 'Device connect failed' });
  }
});

router.post('/api/devices/pairing-code', authRequired, async (req, res) => {
  try {
    const slot = parseInt(req.body?.slot || 1, 10);
    const rawPhone = String(req.body?.phoneNumber || '').replace(/\D/g, '');
    if (!isRoleAdmin) {
      const userAllowed = await getWhatsAppAllowedDevices(req.user);
      if (isNaN(slot) || slot < 1 || slot > userAllowed) {
        return res.status(403).json({
          success: false,
          message: `आपके वर्तमान प्लान में अधिकतम ${userAllowed} WhatsApp डिवाइस ही अनुमत हैं।`
        });
      }
    }
    if (!rawPhone || rawPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'कृपया 10 अंकों का वैध मोबाइल नंबर दर्ज करें।' });
    }
    const cleanPhone = rawPhone.length === 10 ? `91${rawPhone}` : (rawPhone.startsWith('91') && rawPhone.length === 12 ? rawPhone : rawPhone);
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const { getUserSession, startUserSession } = require('./userSessions');
    const { isWsOpen } = require('./utils/waSocketHelper');

    let sock = null;
    if (isRoleAdmin && slot === 1) {
      const indexMod = require('./index');
      const getCandidateAdminSock = () => (typeof indexMod.getPairingAdminSocket === 'function' ? indexMod.getPairingAdminSocket() : null) || global.__waAdminSocket;
      sock = getCandidateAdminSock();
      const needsFreshAdminSock = !sock || sock.__waClosed || Boolean(sock.user?.id) || !sock.ws || !isWsOpen(sock.ws) || typeof sock.requestPairingCode !== 'function';
      if (needsFreshAdminSock) {
        if (typeof indexMod.startBot === 'function') await indexMod.startBot(true);
        let waited = 0;
        while (waited < 6000) {
          sock = getCandidateAdminSock();
          if (sock && !sock.__waClosed && typeof sock.requestPairingCode === 'function' && sock.ws && isWsOpen(sock.ws)) break;
          await new Promise(r => setTimeout(r, 200));
          waited += 200;
        }
      }
      if (!sock || sock.__waClosed || !sock.ws || !isWsOpen(sock.ws)) {
        sock = null;
      }
    } else {
      const uKey = isRoleAdmin ? `admin_${slot}` : (slot === 1 ? req.user.userId : `${req.user.userId}_${slot}`);
      let session = getUserSession(uKey);
      const existingSock = session?.socket;
      const needsFreshUserSock = !existingSock || existingSock.__waClosed || session?.status === 'connected' || Boolean(existingSock.user?.id) || !existingSock.ws || !isWsOpen(existingSock.ws) || typeof existingSock.requestPairingCode !== 'function';
      if (needsFreshUserSock) {
        await startUserSession(uKey, true);
        let waited = 0;
        while (waited < 6000) {
          session = getUserSession(uKey);
          const sObj = session?.socket;
          if (sObj && !sObj.__waClosed && typeof sObj.requestPairingCode === 'function' && sObj.ws && isWsOpen(sObj.ws)) break;
          await new Promise(r => setTimeout(r, 200));
          waited += 200;
        }
      }
      sock = session?.socket;
      if (!sock || sock.__waClosed || !sock.ws || !isWsOpen(sock.ws)) {
        sock = null;
      }
    }

    if (!sock || typeof sock.requestPairingCode !== 'function') {
      return res.status(500).json({ success: false, message: 'WhatsApp सॉकेट तैयार नहीं हो सका। कृपया 2 सेकंड बाद पुनः प्रयास करें।' });
    }

    const code = await sock.requestPairingCode(cleanPhone);
    res.json({
      success: true,
      code,
      message: 'Pairing code सफलतापूर्वक प्राप्त हो गया।'
    });
  } catch (err) {
    console.error('Request pairing code error:', err);
    res.status(500).json({ success: false, message: err.message || 'Pairing code failed' });
  }
});

router.post('/api/devices/disconnect', authRequired, async (req, res) => {
  try {
    const slot = parseInt(req.body?.slot || 1, 10);
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const { stopUserSession } = require('./userSessions');

    if (isRoleAdmin) {
      if (slot === 1) {
        const indexMod = require('./index');
        if (global.__waAdminSocket) {
          try {
            if (typeof global.__waAdminSocket.logout === 'function') {
              await global.__waAdminSocket.logout().catch(() => {});
            }
            global.__waAdminSocket.ev?.removeAllListeners?.();
            global.__waAdminSocket.end?.();
          } catch (e) {}
          global.__waAdminSocket = null;
        }
        try {
          if (typeof indexMod.clearAdminWhatsAppCredentials === 'function') {
            await indexMod.clearAdminWhatsAppCredentials();
          }
        } catch (e) {}
        if (typeof indexMod.clearUserIncomingMessages === 'function') {
          indexMod.clearUserIncomingMessages('admin');
        }
        if (typeof indexMod.recordAdminWhatsAppSession === 'function') {
          indexMod.recordAdminWhatsAppSession({ status: 'disconnected', phone: null }).catch(() => {});
        }
        if (typeof indexMod.broadcastIncomingEvent === 'function') {
          indexMod.broadcastIncomingEvent('connection_status', { status: 'disconnected', number: null, role: 'admin' });
        }
        return res.json({ success: true, slot: 1, message: 'Admin Device 01 disconnected.' });
      } else {
        const slotKey = `admin_${slot}`;
        await stopUserSession(slotKey);
        const indexMod = require('./index');
        if (typeof indexMod.clearUserIncomingMessages === 'function') {
          indexMod.clearUserIncomingMessages(slotKey);
        }
        return res.json({ success: true, slot, message: `Admin Device 0${slot} disconnected.` });
      }
    }

    const uKey = slot === 1 ? req.user.userId : `${req.user.userId}_${slot}`;
    await stopUserSession(uKey);
    const indexMod = require('./index');
    if (typeof indexMod.clearUserIncomingMessages === 'function') {
      indexMod.clearUserIncomingMessages(uKey);
    }
    res.json({ success: true, slot, message: `Device 0${slot} disconnected.` });
  } catch (err) {
    console.error('Device disconnect error:', err);
    res.status(500).json({ success: false, message: err.message || 'Device disconnect failed' });
  }
});

router.get('/api/devices/qr', authRequired, async (req, res) => {
  try {
    const slot = parseInt(req.query?.slot || 1, 10);
    const isRoleAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const { getUserQR } = require('./userSessions');
    const indexMod = require('./index');
    const QRCode = require('qrcode');

    if (isRoleAdmin) {
      if (slot === 1) {
        const activeSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
        const connStatus = typeof indexMod.getConnectionStatus === 'function' ? indexMod.getConnectionStatus() : indexMod.connectionStatus;
        const isConn = Boolean(activeSock && connStatus === 'connected' && Boolean(activeSock.user?.id) && (activeSock.ws?.readyState === 1 || activeSock.ws?.isOpen));

        if (isConn) {
          const num = (activeSock?.user?.id?.split(':')[0]?.replace(/\D/g, '') || null);
          return res.json({ success: true, slot: 1, status: 'connected', qr: null, connectedNumber: num });
        }
        const latestQR = typeof indexMod.getLatestQR === 'function' ? indexMod.getLatestQR() : indexMod.latestQR;
        if (latestQR) {
          const qrDataUrl = await QRCode.toDataURL(latestQR).catch(() => null);
          return res.json({ success: true, slot: 1, status: 'qr', qr: qrDataUrl, connectedNumber: null });
        }
        return res.json({ success: true, slot: 1, status: 'waiting', qr: null, connectedNumber: null });
      } else {
        const slotKey = `admin_${slot}`;
        const qrRes = await getUserQR(slotKey);
        return res.json({ success: true, slot, ...qrRes });
      }
    }

    const uKey = slot === 1 ? req.user.userId : `${req.user.userId}_${slot}`;
    const qrRes = await getUserQR(uKey);
    res.json({ success: true, slot, ...qrRes });
  } catch (err) {
    console.error('Device QR error:', err);
    res.status(500).json({ success: false, message: err.message || 'QR fetch failed' });
  }
});

// Get list of active / scanned WhatsApp sessions available to the user
router.get('/api/user/whatsapp/sessions', authRequired, async (req, res) => {
  try {
    const { getUserSession, sessions } = require('./userSessions');
    const list = [];

    if (req.user.role === 'admin') {
      const dbAdminS = await WhatsAppSession.findOne({ sessionId: 'admin' });
      const adminPhone = global.__waAdminSocket?.user?.id
        ? String(global.__waAdminSocket.user.id).split(':')[0].split('@')[0].replace(/\D/g, '')
        : (dbAdminS?.phone || CONFIG_ADMIN_PHONE);
      let isAdminConnected = Boolean(global.__waAdminSocket && typeof global.__waAdminSocket.sendMessage === 'function');
      if (!isAdminConnected) {
        const { getSessionByPhoneOrUserId } = require('./userSessions');
        const match = CONFIG_ADMIN_PHONE ? getSessionByPhoneOrUserId(CONFIG_ADMIN_PHONE) : null;
        if (match?.session?.socket && match?.session?.status === 'connected') {
          global.__waAdminSocket = match.session.socket;
          isAdminConnected = true;
        } else {
          const userS = sessions?.get(CONFIG_ADMIN_DEFAULT_USER_ID);
          if (userS?.socket && userS?.status === 'connected') {
            global.__waAdminSocket = userS.socket;
            isAdminConnected = true;
          }
        }
      }
      list.push({
        id: 'admin',
        sessionId: 'admin',
        name: 'Admin WhatsApp (Device 01)' + (adminPhone ? ` (+${adminPhone})` : ''),
        number: adminPhone ? adminPhone.slice(-10) : null,
        display: `Admin Device 01 ${adminPhone ? `(+${adminPhone})` : ''} - ${isAdminConnected ? 'Connected ✓' : 'Offline'}`,
        status: isAdminConnected ? 'connected' : 'disconnected',
        isDefault: true,
        role: 'admin'
      });

      // Include other admin slots (admin_2, admin_3, admin_4)
      for (let sIdx = 2; sIdx <= 4; sIdx++) {
        const slotKey = `admin_${sIdx}`;
        const slotS = sessions?.get(slotKey);
        const dbSlotS = await WhatsAppSession.findOne({ sessionId: slotKey }).lean().catch(() => null);
        const sPhone = slotS?.connectedNumber || dbSlotS?.phone || null;
        const isConn = slotS?.status === 'connected';
        list.push({
          id: slotKey,
          sessionId: slotKey,
          name: `Admin WhatsApp (Device 0${sIdx})` + (sPhone ? ` (+${sPhone})` : ''),
          number: sPhone ? String(sPhone).replace(/\D/g, '').slice(-10) : null,
          display: `Admin Device 0${sIdx} ${sPhone ? `(+${sPhone})` : ''} - ${isConn ? 'Connected ✓' : 'Offline'}`,
          status: isConn ? 'connected' : 'disconnected',
          role: 'admin'
        });
      }

      const dbSessions = await WhatsAppSession.find({});
      for (const s of dbSessions) {
        if (s.sessionId === 'admin' || s.sessionId?.startsWith('admin_') || s.role === 'admin' || String(s.ownerUserId || '').toUpperCase() === 'ADMIN') continue;
        const active = sessions?.get(s.ownerUserId);
        const num = active?.connectedNumber || s.phone || null;
        const clean10 = num ? String(num).replace(/\D/g, '').slice(-10) : null;
        const isConn = (active?.status === 'connected') || (s.status === 'connected');
        list.push({
          id: s.sessionId || `user-${s.ownerUserId}`,
          sessionId: s.sessionId || `user-${s.ownerUserId}`,
          userId: s.ownerUserId,
          name: `User: ${s.ownerUserId}${clean10 ? ` (+91${clean10})` : ''}`,
          number: clean10,
          display: `User (${s.ownerUserId}) ${clean10 ? `+91 ${clean10}` : ''} - ${isConn ? 'Connected ✓' : 'Offline'}`,
          status: isConn ? 'connected' : 'disconnected',
          role: s.role || 'user'
        });
      }
    } else {
      const active = getUserSession(req.user.userId);
      const dbSession = await WhatsAppSession.findOne({ ownerUserId: req.user.userId });
      const rawNum = active?.connectedNumber || dbSession?.phone || req.user.mobile || null;
      const clean10 = rawNum ? String(rawNum).replace(/\D/g, '').slice(-10) : null;
      const isConn = active?.status === 'connected';

      list.push({
        id: `user-${req.user.userId}`,
        sessionId: `user-${req.user.userId}`,
        userId: req.user.userId,
        name: clean10 ? `My WhatsApp (+91${clean10})` : `My WhatsApp (${req.user.username || req.user.userId})`,
        number: clean10,
        display: clean10 ? `+91 ${clean10} (${isConn ? 'Connected ✓' : 'Not Connected'})` : `My WhatsApp (${isConn ? 'Connected ✓' : 'Not Connected'})`,
        status: isConn ? 'connected' : (active?.status || dbSession?.status || 'waiting'),
        isDefault: true,
        role: 'user'
      });
    }

    res.json({ success: true, sessions: list });
  } catch (error) {
    console.error('Fetch whatsapp sessions error:', error);
    res.status(500).json({ success: false, message: error.message || 'Sessions fetch failed' });
  }
});

// Send message from selected WhatsApp (single or sequential)
router.post('/api/user/send', sendLimiter, authRequired, async (req, res) => {
  try {
    const { to, text, attachment, session, sendAsVoice, voiceLang, numberMode } = req.body || {};
    if (!to) return res.status(400).json({ success: false, message: 'Recipient number (to) is required.' });
    if (!text && !attachment) return res.status(400).json({ success: false, message: 'Message text or attachment is required.' });

    // Format destination: Group vs Individual
    const toClean = String(to).trim();
    const isGroup = toClean.endsWith('@g.us') || toClean.includes('@g.us') || (toClean.startsWith('120363') && toClean.replace(/\D/g, '').length >= 15);

    // Plan Feature Enforcement (403 Forbidden)
    const features = await getUserPlanFeatures(req.user);
    if (features.isExpired) {
      return res.status(403).json({
        success: false,
        message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
      });
    }
    if (features.webAccess === false) {
      return res.status(403).json({
        success: false,
        message: 'Web messaging आपके वर्तमान प्लान में अनुमत नहीं है। कृपया प्लान अपग्रेड करें।'
      });
    }
    if (isGroup && !features.groupOption) {
      return res.status(403).json({
        success: false,
        message: 'Group messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
      });
    }

    // Resolve socket
    let activeSocket = null;
    let fromNumber = null;
    let sessionName = '';

    const { findOrLoadSession, getUserSession } = require('./userSessions');

    if (req.user.role === 'admin') {
      const match = await findOrLoadSession(session || 'admin', req.user);
      if (match && match.session?.status === 'connected' && match.session?.socket && Boolean(match.session.socket.user?.id)) {
        activeSocket = match.session.socket;
        fromNumber = match.session.connectedNumber || match.userId;
        sessionName = String(fromNumber).replace(/\D/g, '').slice(-10);
      }
      if (!activeSocket) {
        if (global.__waAdminSocket && typeof global.__waAdminSocket.sendMessage === 'function' && Boolean(global.__waAdminSocket.user?.id)) {
          activeSocket = global.__waAdminSocket;
          fromNumber = activeSocket?.user?.id ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') : 'Admin';
          sessionName = 'admin';
        } else {
          // Check fallback: get active session for adminPhone or CONFIG_ADMIN_DEFAULT_USER_ID
          const { getSessionByPhoneOrUserId, sessions } = require('./userSessions');
          const adminPhone = CONFIG_ADMIN_PHONE;
          const phoneMatch = adminPhone ? getSessionByPhoneOrUserId(adminPhone) : null;
          if (phoneMatch?.session?.socket && phoneMatch?.session?.status === 'connected' && Boolean(phoneMatch.session.socket.user?.id)) {
            activeSocket = phoneMatch.session.socket;
            global.__waAdminSocket = activeSocket;
            fromNumber = phoneMatch.session.connectedNumber || adminPhone;
            sessionName = String(fromNumber).replace(/\D/g, '').slice(-10);
          } else {
            const userS = sessions?.get(CONFIG_ADMIN_DEFAULT_USER_ID);
            if (userS?.socket && userS?.status === 'connected' && Boolean(userS.socket.user?.id)) {
              activeSocket = userS.socket;
              global.__waAdminSocket = activeSocket;
              fromNumber = userS.connectedNumber || adminPhone;
              sessionName = String(fromNumber).replace(/\D/g, '').slice(-10);
            }
          }
        }
      }
    } else {
      const match = await findOrLoadSession(session, req.user);
      if (match && match.session?.status === 'connected' && match.session?.socket) {
        activeSocket = match.session.socket;
        fromNumber = match.session.connectedNumber || req.user.mobile || req.user.userId;
        sessionName = String(fromNumber).replace(/\D/g, '').slice(-10);
      } else {
        const uSession = getUserSession(req.user.userId);
        if (uSession && uSession.status === 'connected' && uSession.socket) {
          activeSocket = uSession.socket;
          fromNumber = uSession.connectedNumber || req.user.mobile || req.user.userId;
          sessionName = String(fromNumber).replace(/\D/g, '').slice(-10);
        }
      }
    }

    if (!activeSocket) {
      return res.status(400).json({
        success: false,
        message: 'चयनित WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard पर जाकर QR कोड स्कैन करें।'
      });
    }
    let normalized = '';
    let jid = '';

    if (isGroup) {
      jid = toClean.includes('@g.us') ? toClean : `${toClean.replace(/\D/g, '')}@g.us`;
      normalized = jid;
    } else {
      const cleanDigits = toClean.replace(/\D/g, '');
      normalized = cleanDigits;
      if (cleanDigits.length === 10) normalized = '91' + cleanDigits;
      else if (cleanDigits.length === 12 && cleanDigits.startsWith('91')) normalized = cleanDigits;
      else if (cleanDigits.length === 11 && cleanDigits.startsWith('0')) normalized = '91' + cleanDigits.slice(1);

      if (normalized.length < 10) {
        return res.status(400).json({ success: false, message: `अमान्य मोबाइल नंबर या ग्रुप ID: ${to}` });
      }
      jid = `${normalized}@s.whatsapp.net`;
    }

    // Construct message payload
    let messageContent = {};
    let mediaUrl = null;
    let mediaType = null;
    let fileName = null;

    // 1. Google Text-to-Speech (TTS) Conversion: User text -> WhatsApp Universal Voice Note (OGG Opus)
    if (sendAsVoice && text && String(text).trim()) {
      try {
        const targetLang = String(voiceLang || 'hi').trim().toLowerCase();
        const MEDIA_DIR = path.join(__dirname, 'media_storage');
        if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
        const savedName = `tts_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.ogg`;
        const filePath = path.join(MEDIA_DIR, savedName);

        const { buffer, mimetype } = await generateWhatsAppVoiceNote(String(text).trim(), targetLang, filePath, numberMode || 'full');

        // Universal WhatsApp Voice Note: OGG Opus, Mono, 48kHz works 100% on Mobile (Android & iOS) and Desktop
        messageContent = { audio: buffer, mimetype: mimetype || 'audio/ogg; codecs=opus', ptt: true };
        mediaType = 'audio';
        fileName = savedName;
        mediaUrl = `/media/${savedName}`;
      } catch (ttsErr) {
        console.error('TTS generation error in /api/user/send:', ttsErr.message);
        return res.status(500).json({ success: false, message: 'Voice generation failed: ' + ttsErr.message });
      }
    } else if (attachment && attachment.data) {
      const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
      const validation = validateAndProcessMediaUpload(attachment.data, {
        claimedMimeType: attachment.type,
        claimedFileName: attachment.name,
        prefix: `out_${req.user.userId}`
      });
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          message: validation.error || 'अमान्य अटैचमेंट फ़ाइल।'
        });
      }

      const buffer = validation.buffer;
      const mimeType = validation.mimeType;
      fileName = validation.originalName || validation.safeFilename;

      const savedName = validation.safeFilename;
      await mediaStorage.saveMedia(savedName, buffer, {
        mimetype: mimeType,
        ownerUserId: req.user?.userId,
        metadata: { originalName: fileName }
      });
      mediaUrl = `/media/${savedName}`;

      if (mimeType.startsWith('image/')) {
        messageContent = { image: buffer, caption: text ? String(text) : undefined, mimetype: mimeType };
        mediaType = 'image';
      } else if (mimeType.startsWith('video/')) {
        messageContent = { video: buffer, caption: text ? String(text) : undefined, mimetype: mimeType };
        mediaType = 'video';
      } else if (mimeType.startsWith('audio/')) {
        let audioBuf = buffer;
        let finalMime = mimeType;
        if (Boolean(attachment.isVoice)) {
          try {
            const converted = await convertAudioToWhatsAppVoice(buffer);
            audioBuf = converted.buffer;
            finalMime = converted.mimetype;
          } catch (e) {}
        }
        messageContent = { audio: audioBuf, mimetype: finalMime, ptt: Boolean(attachment.isVoice) };
        mediaType = 'audio';
      } else {
        messageContent = { document: buffer, fileName: fileName, caption: text ? String(text) : undefined, mimetype: mimeType };
        mediaType = 'document';
      }
    } else {
      messageContent = { text: String(text || '') };
    }

    const result = await activeSocket.sendMessage(jid, messageContent);
    const messageId = result?.key?.id || ('msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6));

    // Log to message_reports & incoming_messages
    try {
      const { appendMessageReport, appendIncomingMessage, broadcastIncomingEvent } = require('./index');
      const sPhone = fromNumber ? String(fromNumber).replace(/\D/g, '') : null;
      const reportText = sendAsVoice ? `[VOICE NOTE] ${text || ''}`.trim() : (attachment ? `[${mediaType?.toUpperCase() || 'ATTACHMENT'}] ${text || ''}`.trim() : String(text || ''));
      appendMessageReport({
        id: messageId,
        date: new Date().toISOString(),
        ownerUserId: req.user.userId,
        from: fromNumber || sessionName || 'User',
        to: normalized,
        message: reportText,
        status: 'sent',
        session: sessionName || 'default',
        type: mediaType || 'text',
        source: 'web'
      });

      appendIncomingMessage({
        id: messageId,
        chatJid: jid,
        ownerUserId: req.user.userId,
        sessionPhone: sPhone,
        from: fromNumber || sessionName || 'User',
        fromMe: true,
        message: reportText,
        mediaType: mediaType,
        mediaUrl: mediaUrl,
        fileName: fileName,
        date: new Date().toISOString(),
        timestamp: Date.now(),
        isRead: true
      });

      broadcastIncomingEvent('new_message', {
        id: messageId,
        chatJid: jid,
        ownerUserId: req.user.userId,
        sessionPhone: sPhone,
        from: fromNumber || sessionName || 'User',
        fromMe: true,
        message: reportText
      }, req.user.userId, sPhone);
    } catch (logErr) {
      console.warn('[User Send] Report log warning:', logErr.message);
    }

    res.json({
      success: true,
      message: isGroup ? 'ग्रुप में मैसेज सफलतापूर्वक भेज दिया गया।' : 'मैसेज सफलतापूर्वक भेज दिया गया।',
      messageId,
      recipientType: isGroup ? 'group' : 'user',
      to: normalized
    });
  } catch (error) {
    console.error('User send error:', error);
    res.status(500).json({ success: false, message: error.message || 'Message sending failed' });
  }
});

/* =========================================================
   USER API TOKEN & INTEGRATION
========================================================= */

router.get('/api/user/api-token', authRequired, async (req, res) => {
  try {
    let rawToken = req.user.apiToken || null;
    let newlyCreated = false;

    if (!req.user.apiTokenHash && !req.user.apiToken) {
      const tokenData = generateApiTokenData();
      req.user.apiToken = tokenData.rawToken;
      req.user.apiTokenHash = tokenData.hash;
      req.user.apiTokenPrefix = tokenData.prefix;
      req.user.apiTokenLast4 = tokenData.last4;
      await req.user.save();
      rawToken = tokenData.rawToken;
      newlyCreated = true;
    } else if (req.user.apiToken && !req.user.apiTokenHash) {
      // Migrate legacy plaintext token
      req.user.apiTokenHash = hashText(req.user.apiToken);
      req.user.apiTokenPrefix = String(req.user.apiToken).slice(0, 7);
      req.user.apiTokenLast4 = String(req.user.apiToken).slice(-4);
      await req.user.save();
      rawToken = req.user.apiToken;
    }

    const { getUserSession } = require('./userSessions');
    const active = getUserSession(req.user.userId);
    const dbSession = await WhatsAppSession.findOne({ ownerUserId: req.user.userId });
    
    const adminPhone = global.__waAdminSocket?.user?.id 
      ? String(global.__waAdminSocket.user.id).split(':')[0].replace(/\D/g, '') 
      : CONFIG_ADMIN_PHONE;

    const rawNumber = req.user.role === 'admin' 
      ? (adminPhone || active?.connectedNumber || dbSession?.phone || req.user.mobile || '') 
      : (active?.connectedNumber || dbSession?.phone || req.user.mobile || '');
    const session10 = String(rawNumber).replace(/\D/g, '').slice(-10);

    const isConnected = req.user.role === 'admin'
      ? Boolean(global.__waAdminSocket && typeof global.__waAdminSocket.sendMessage === 'function')
      : (active?.status === 'connected');

    const host = req.get('host') || 'local-whatsapp.onrender.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const baseUrl = `${protocol}://${host}`;
    
    const displayToken = rawToken || (
      (req.user.apiTokenPrefix && req.user.apiTokenLast4)
        ? `${req.user.apiTokenPrefix}••••••••••••${req.user.apiTokenLast4}`
        : 'wa_••••••••••••••••'
    );
    const sampleToken = rawToken || (req.user.apiTokenPrefix ? `${req.user.apiTokenPrefix}...` : 'YOUR_API_TOKEN');
    const sampleUrl = `${baseUrl}/send-text?token=${sampleToken}&to=9876543210&message=Hello&session=${session10 || 'YOUR_10_DIGIT_NUMBER'}`;

    res.json({
      success: true,
      token: displayToken,
      isMasked: !rawToken,
      hasToken: Boolean(req.user.apiTokenHash || req.user.apiToken),
      session: session10 || null,
      connectedNumber: rawNumber || null,
      status: isConnected ? 'connected' : (active?.status || dbSession?.status || 'disconnected'),
      baseUrl,
      sampleUrl,
      sampleProductionUrl: `https://local-whatsapp.onrender.com/send-text?token=${sampleToken}&to=9876543210&message=Hello&session=${session10 || 'YOUR_10_DIGIT_NUMBER'}`
    });
  } catch (error) {
    console.error('Fetch user api-token error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/user/api-token/regenerate', authRequired, async (req, res) => {
  try {
    const oldToken = req.user.apiToken;
    const tokenData = generateApiTokenData();
    req.user.apiToken = tokenData.rawToken;
    req.user.apiTokenHash = tokenData.hash;
    req.user.apiTokenPrefix = tokenData.prefix;
    req.user.apiTokenLast4 = tokenData.last4;
    req.user.updatedAt = new Date();
    await req.user.save();

    // Immediately evict old token from memory cache so old token stops working instantly
    try {
      const { invalidateApiTokenCache } = require('./index');
      if (typeof invalidateApiTokenCache === 'function') {
        invalidateApiTokenCache(req.user.userId);
        if (oldToken) invalidateApiTokenCache(oldToken);
      }
    } catch (e) {}

    res.json({
      success: true,
      token: tokenData.rawToken,
      isMasked: false,
      message: 'नया API Token सफलतापूर्वक जनरेट हो गया है। पुराना टोकन तुरंत अमान्य कर दिया गया है।'
    });
  } catch (error) {
    console.error('Regenerate API token error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/api/auth/me', authRequired, async (req, res) => {
  const user = req.user;
  // Legacy migration: If user has no usedDemos field and role is user, initialize from existing plans
  if (!Array.isArray(user.usedDemos)) {
    const legacyUsed = [];
    if (user.plan) legacyUsed.push('whatsapp');
    if (user.smsPlan) legacyUsed.push('sms');
    if (user.planApiPlan) legacyUsed.push('plan');
    if (user.gstPlan) legacyUsed.push('gst');
    user.usedDemos = legacyUsed.length > 0 ? legacyUsed : ['whatsapp'];
    await user.save().catch(() => {});
  }
  
  let planApiHits = 0;
  try {
    const { findUser } = require('./plan API/services/userService');
    const pu = await findUser(user.mobile || user.username || user.userId);
    if (pu && typeof pu.remainingHits === 'number') planApiHits = pu.remainingHits;
  } catch (e) {}

  res.json({ 
    success: true, 
    user: { 
      userId: user.userId, 
      username: user.username, 
      name: user.name || '',
      email: user.email || '',
      mobile: user.mobile || null, 
      role: user.role,
      plan: user.plan || '',
      planExpiresAt: user.planExpiresAt || null,
      walletBalance: Number(user.walletBalance || 0),
      smsPlan: user.smsPlan || '',
      smsPlanExpiresAt: user.smsPlanExpiresAt || null,
      planApiPlan: user.planApiPlan || '',
      planApiExpiresAt: user.planApiExpiresAt || null,
      planApiHits,
      gstPlan: user.gstPlan || '',
      gstPlanExpiresAt: user.gstPlanExpiresAt || null,
      usedDemos: Array.isArray(user.usedDemos) ? user.usedDemos : [],
      demoOverrides: (user.demoOverrides && typeof user.demoOverrides === 'object') ? user.demoOverrides : {}
    } 
  });
});

// User: Activate 1-time Free Demo for a service
router.post(['/api/user/activate-demo', '/api/services/activate-demo'], authRequired, async (req, res) => {
  try {
    const user = await User.findOne({ userId: req.user.userId });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User नहीं मिला।' });
    }

    const service = String(req.body?.service || '').trim().toLowerCase();
    const validMap = {
      whatsapp: 'whatsapp',
      wa: 'whatsapp',
      sms: 'sms',
      'mobile-sms': 'sms',
      mobilesms: 'sms',
      plan: 'plan',
      'plan-api': 'plan',
      planapi: 'plan',
      gst: 'gst',
      gstin: 'gst'
    };

    const normService = validMap[service];
    if (!normService) {
      return res.status(400).json({ 
        success: false, 
        message: 'कृपया वैध सर्विस चुनें (whatsapp, mobile-sms, plan-api, gst).' 
      });
    }

    const serviceDisplayNames = {
      whatsapp: 'WhatsApp Automation',
      sms: 'Mobile SMS Gateway',
      plan: 'Plan API',
      gst: 'GST+ Verification'
    };
    const sName = serviceDisplayNames[normService];

    const usedDemos = Array.isArray(user.usedDemos)
      ? Array.from(new Set(user.usedDemos.map(s => validMap[String(s).toLowerCase()] || String(s).toLowerCase())))
      : [];

    const existingPlanVal = normService === 'whatsapp' ? user.plan
      : normService === 'sms' ? user.smsPlan
      : normService === 'plan' ? user.planApiPlan
      : user.gstPlan;
    const hasAlreadyClaimedDemo = usedDemos.includes(normService) ||
      Boolean(existingPlanVal && String(existingPlanVal).toLowerCase().includes('demo')) ||
      Boolean(user.demoOverrides && user.demoOverrides[normService]?.isDemo);

    if (hasAlreadyClaimedDemo) {
      if (!usedDemos.includes(normService)) {
        user.usedDemos = [...usedDemos, normService];
        await user.save().catch(() => {});
      }
      return res.status(400).json({
        success: false,
        code: 'DEMO_ALREADY_USED',
        message: `आप ${sName} का 1-Time फ्री डेमो पहले ही ले चुके हैं (साइनअप या डैशबोर्ड पर)। डेमो केवल 1 बार उपलब्ध है।`
      });
    }

    const demoSet = await getDemoSettings();
    const srvCfg = demoSet[normService] || {};
    if (srvCfg.enabled === false) {
      return res.status(403).json({
        success: false,
        code: 'DEMO_DISABLED',
        message: `${sName} के लिए फ्री डेमो अभी एडमिन द्वारा बंद किया गया है।`
      });
    }

    const expiresDate = computeDemoExpiresAt(srvCfg);
    const demoDays = Math.max(1, parseInt(srvCfg.demoDays, 10) || 7);
    const overrideObj = buildUserServiceDemoOverride(normService, srvCfg);
    const curOverrides = (user.demoOverrides && typeof user.demoOverrides === 'object') ? { ...user.demoOverrides } : {};
    curOverrides[normService] = overrideObj;
    user.demoOverrides = curOverrides;

    if (normService === 'whatsapp') {
      user.plan = srvCfg.planName || 'Demo Plan';
      user.planExpiresAt = expiresDate;
    } else if (normService === 'sms') {
      user.smsPlan = srvCfg.planName || 'SMS Demo Plan';
      user.smsPlanExpiresAt = expiresDate;
    } else if (normService === 'plan') {
      user.planApiPlan = srvCfg.planName || 'Plan API Demo';
      user.planApiExpiresAt = expiresDate;
      try {
        const { saveUser, findUser } = require('./plan API/services/userService');
        const cleanMobile = user.mobile || user.username;
        const pu = await findUser(cleanMobile);
        const trialHits = Math.max(0, parseInt(srvCfg.hits !== undefined ? srvCfg.hits : 100, 10) || 0);
        await saveUser({
          ...(pu || {}),
          id: pu?.id || user.userId,
          name: user.name || user.username || 'User',
          mobile: cleanMobile,
          remainingHits: trialHits,
          totalHits: trialHits,
          status: 'Active'
        });
      } catch (e) {}
    } else if (normService === 'gst') {
      user.gstPlan = srvCfg.planName || 'GST Demo';
      user.gstPlanExpiresAt = expiresDate;
      const trialBal = Math.max(0, parseFloat(srvCfg.hits ?? srvCfg.trialBalance ?? 20) || 0);
      if (Number(user.walletBalance || 0) < trialBal) {
        user.walletBalance = Number(user.walletBalance || 0) + trialBal;
      }
    }

    usedDemos.push(normService);
    user.usedDemos = usedDemos;
    user.updatedAt = new Date();
    await user.save();

    const validityLabel = overrideObj.validityMode === 'till_hits'
      ? `${overrideObj.hits} Hits (जब तक Hits समाप्त न हों)`
      : `${demoDays} दिन (${overrideObj.hits} Hits)`;

    res.json({
      success: true,
      message: `🎉 ${sName} का फ्री डेमो (${validityLabel}) एक्टिव हो गया है!`,
      service: normService,
      serviceName: sName,
      expiresAt: expiresDate.toISOString(),
      user: {
        userId: user.userId,
        username: user.username,
        role: user.role,
        plan: user.plan || '',
        planExpiresAt: user.planExpiresAt || null,
        smsPlan: user.smsPlan || '',
        smsPlanExpiresAt: user.smsPlanExpiresAt || null,
        planApiPlan: user.planApiPlan || '',
        planApiExpiresAt: user.planApiExpiresAt || null,
        gstPlan: user.gstPlan || '',
        gstPlanExpiresAt: user.gstPlanExpiresAt || null,
        walletBalance: Number(user.walletBalance || 0),
        usedDemos: user.usedDemos,
        demoOverrides: user.demoOverrides
      }
    });
  } catch (error) {
    console.error('Activate demo error:', error);
    res.status(500).json({ success: false, message: error.message || 'डेमो एक्टिवेशन में त्रुटि हुई।' });
  }
});

// User Wallet API Endpoints
router.get('/api/user/wallet', authRequired, async (req, res) => {
  try {
    const user = await User.findOne({ userId: req.user.userId });
    res.json({
      success: true,
      walletBalance: Number(user?.walletBalance || 0)
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Submit Wallet Top-up Payment Request
router.post('/api/wallet/topup-request', authRequired, async (req, res) => {
  try {
    const { amount, paymentDate, bankDetails, screenshot, notes } = req.body;
    if (!amount || Number(amount) <= 0 || !bankDetails) {
      return res.status(400).json({ success: false, message: 'कृपया वैध राशि (Amount) और Payment / Bank Details भरें।' });
    }

    let finalScreenshot = (typeof screenshot === 'string' ? screenshot.trim() : '');
    if (finalScreenshot && finalScreenshot.startsWith('data:')) {
      const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
      const validation = validateAndProcessMediaUpload(finalScreenshot, {
        claimedFileName: 'wallet_topup.jpg',
        prefix: `wallet_${req.user.userId}`
      });
      if (validation.valid && validation.mimeType?.startsWith('image/')) {
        await mediaStorage.saveMedia(validation.safeFilename, validation.buffer, {
          mimetype: validation.mimeType,
          ownerUserId: req.user?.userId,
          metadata: { type: 'wallet_topup' }
        });
        finalScreenshot = `/media/${validation.safeFilename}`;
      }
    }

    const requestId = 'WAL' + randomDigits(7);
    const topupReq = await PlanPurchaseRequest.create({
      requestId,
      userId: req.user.userId,
      userName: req.user.name || req.user.username || 'User',
      userMobile: req.user.mobile || req.user.username || '',
      service: 'wallet',
      requestType: 'wallet_topup',
      planId: 'wallet_topup',
      planName: 'Wallet Top-up',
      amount: Number(amount),
      paymentDate: paymentDate || new Date().toISOString().slice(0, 10),
      bankDetails: String(bankDetails).trim(),
      screenshot: finalScreenshot,
      adminNotes: notes || '',
      status: 'pending'
    });

    res.json({
      success: true,
      message: 'वॉलेट टॉप-अप रिक्वेस्ट सफलतापूर्वक सबमिट हो गई है! एडमिन द्वारा सत्यापन के बाद फंड आपके वॉलेट में जोड़ दिया जाएगा।',
      request: topupReq
    });
  } catch (error) {
    console.error('Wallet topup request error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Purchase Plan Directly via Wallet Balance (Instant Activation)
router.post('/api/plans/purchase-wallet', authRequired, async (req, res) => {
  try {
    const { planId, service: reqService } = req.body;
    if (!planId) return res.status(400).json({ success: false, message: 'Plan ID आवश्यक है।' });

    const plan = await findOrCreatePlan(planId);
    if (!plan) return res.status(404).json({ success: false, message: 'चुना हुआ Plan उपलब्ध नहीं है।' });

    const user = await User.findOne({ userId: req.user.userId });
    if (!user) return res.status(404).json({ success: false, message: 'User नहीं मिला।' });

    const price = Number(plan.price);
    const curBalance = Number(user.walletBalance || 0);
    if (curBalance < price) {
      return res.status(400).json({
        success: false,
        message: `अपर्याप्त वॉलेट बैलेंस! प्लान की कीमत ₹${price} है और आपका वर्तमान वॉलेट बैलेंस ₹${curBalance} है। कृपया पहले वॉलेट में फंड जोड़ें।`
      });
    }

    // Deduct balance
    user.walletBalance = curBalance - price;

    const expiresDate = plan.isUnlimitedValidity
      ? new Date('2099-12-31T23:59:59.999Z')
      : (() => {
          const d = new Date();
          d.setDate(d.getDate() + (Number(plan.validityDays) || 30));
          return d;
        })();

    const srv = plan.service || reqService || 'whatsapp';
    if (srv === 'whatsapp') {
      user.plan = plan.name;
      user.planExpiresAt = expiresDate;
    } else if (srv === 'sms') {
      user.smsPlan = plan.name;
      user.smsPlanExpiresAt = expiresDate;
    } else if (srv === 'plan') {
      user.planApiPlan = plan.name;
      user.planApiExpiresAt = expiresDate;
    } else if (srv === 'gst') {
      user.gstPlan = plan.name;
      user.gstPlanExpiresAt = expiresDate;
    }

    user.updatedAt = new Date();
    await user.save();

    // Create automatically approved purchase request in daybook
    const requestId = 'REQ' + randomDigits(7);
    await PlanPurchaseRequest.create({
      requestId,
      userId: user.userId,
      userName: user.name || user.username || 'User',
      userMobile: user.mobile || user.username || '',
      service: srv,
      requestType: 'plan',
      planId: plan.planId,
      planName: plan.name,
      amount: price,
      paymentDate: new Date().toISOString().slice(0, 10),
      bankDetails: `Paid instantly via Wallet Balance (Remaining: ₹${user.walletBalance})`,
      status: 'approved',
      adminNotes: 'Instant activation via user wallet',
      approvedAt: new Date()
    });

    res.json({
      success: true,
      message: `प्लान '${plan.name}' सफलतापूर्वक एक्टिवेट हो गया है! आपके वॉलेट से ₹${price} काट लिए गए हैं।`,
      walletBalance: user.walletBalance,
      plan: plan.name
    });
  } catch (error) {
    console.error('Wallet plan purchase error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/api/user/plan-status', authRequired, async (req, res) => {
  try {
    const user = req.user;
    const planName = String(user.plan || '').trim();
    const hasWaPlan = Boolean(planName);

    const planDoc = hasWaPlan ? await Plan.findOne({ 
      $or: [
        { name: new RegExp(`^${planName}$`, 'i') },
        { planId: planName.toLowerCase() }
      ] 
    }) : null;

    const demoSet = await getDemoSettings();
    const isDemo = isUserServiceOnDemo(user, 'whatsapp');
    const waOverride = user.demoOverrides?.whatsapp;
    const waCfg = isDemo ? { ...demoSet.whatsapp, ...(waOverride || {}) } : null;
    const validityMode = isDemo ? normalizeValidityMode(waCfg?.validityMode) : 'days';
    const defaultValidityDays = isDemo ? (waCfg?.demoDays || 7) : 30;

    const validityDays = planDoc?.validityDays || defaultValidityDays;
    const validityText = validityMode === 'till_hits'
      ? `Till ${waCfg?.hits ?? 100} Hits`
      : (planDoc?.validity || `${validityDays} Days`);
    const dailyLimit = planDoc?.dailyLimit || (isDemo ? `${waCfg?.hits ?? 100} Hits` : '500/Day');

    let expiresAt = user.planExpiresAt;
    // Only backfill legacy pre-multi-service users who have no usedDemos field at all
    if (!expiresAt && !Array.isArray(user.usedDemos) && user.role !== 'admin') {
      const baseDate = user.createdAt ? new Date(user.createdAt) : new Date();
      expiresAt = computeDemoExpiresAt(waCfg || demoSet.whatsapp, baseDate);
      user.planExpiresAt = expiresAt;
      if (!user.plan) user.plan = demoSet.whatsapp?.planName || 'Demo Plan';
      await user.save().catch(() => {});
    }

    const now = Date.now();
    const expiryTime = expiresAt ? new Date(expiresAt).getTime() : 0;
    const msLeft = expiryTime ? (expiryTime - now) : 0;
    const daysLeft = validityMode === 'till_hits' ? 999 : Math.max(0, Math.ceil(msLeft / (1000 * 60 * 60 * 24)));
    const features = await getUserPlanFeatures(user);
    const isExpired = !hasWaPlan || features.isExpired;
    const allowedDevices = await getWhatsAppAllowedDevices(user);

    res.json({
      success: true,
      plan: {
        planName: planName || '',
        isDemo,
        validityMode,
        remainingHits: isDemo ? (features.remainingHits ?? waCfg?.remainingHits ?? waCfg?.hits ?? 100) : null,
        totalDemoHits: isDemo ? (waCfg?.hits ?? 100) : null,
        price: planDoc?.price || 0,
        currency: planDoc?.currency || 'INR',
        validity: validityText,
        validityDays,
        dailyLimit,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        daysLeft: isExpired ? 0 : daysLeft,
        isExpired,
        hitsExhausted: Boolean(features.hitsExhausted),
        description: planDoc?.description || (isDemo ? 'Demo trial validity plan' : ''),
        deviceLimit: isDemo ? `${allowedDevices} Device(s)` : (planDoc?.deviceLimit || '1 Free + 1 Add-on'),
        allowedDevices: allowedDevices || 1,
        apiAccess: features.apiAccess,
        webAccess: features.webAccess,
        bulkMsg: features.bulkMsg,
        groupOption: features.groupOption,
        walletBalance: Number(user.walletBalance || 0)
      },
      walletBalance: Number(user.walletBalance || 0),
      usedDemos: Array.isArray(user.usedDemos) ? user.usedDemos : [],
      demoOverrides: user.demoOverrides || {}
    });
  } catch (error) {
    console.error('Fetch user plan-status error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/auth/logout', authRequired, async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (token) {
    req.user.sessions = (req.user.sessions || []).filter(s => s.tokenHash !== tokenHash(token));
  }
  await req.user.save();
  res.clearCookie('wa_login', { httpOnly: true, sameSite: 'lax', path: '/' });
  res.json({ success: true, message: 'सफलतापूर्वक लॉगआउट हो गया।' });
});

async function recordAdminWhatsAppSession(info = {}) {
  try {
    const admin = await User.findOne({ role: 'admin' });
    if (!admin) return;
    const updateFields = {
      ownerUserId: admin.userId,
      role: 'admin',
      status: info.status || 'waiting',
      ...(info.status === 'connected' ? { lastConnectedAt: new Date() } : {}),
      updatedAt: new Date()
    };
    if (info.phone !== undefined) {
      updateFields.phone = info.phone;
    }
    await WhatsAppSession.updateOne(
      { sessionId: process.env.ADMIN_WHATSAPP_SESSION_ID || 'admin' },
      { $set: updateFields, $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
  } catch (error) {
    console.error('WhatsApp session record error:', error.message);
  }
}

// =========================================================
// PLAN MANAGEMENT & SUBSCRIPTION PURCHASE APIS
// =========================================================

// 1. Get active plans for user pricing table
router.get('/api/plans', authRequired, async (req, res) => {
  try {
    await ensureDefaultPlans().catch(() => {});
    const plans = await Plan.find({ active: true }).sort({ sortOrder: 1, price: 1 });
    const userRequests = await PlanPurchaseRequest.find({ userId: req.user.userId }).sort({ createdAt: -1 });
    res.json({
      success: true,
      plans,
      currentPlan: req.user.plan || 'Standard',
      walletBalance: Number(req.user.walletBalance || 0),
      smsPlan: req.user.smsPlan || null,
      smsPlanExpiresAt: req.user.smsPlanExpiresAt || null,
      planApiPlan: req.user.planApiPlan || null,
      planApiExpiresAt: req.user.planApiExpiresAt || null,
      gstPlan: req.user.gstPlan || null,
      gstPlanExpiresAt: req.user.gstPlanExpiresAt || null,
      myRequests: userRequests
    });
  } catch (error) {
    console.error('Fetch active plans error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 2. Admin: Get all plans (active & inactive)
router.get('/api/admin/plans', authRequired, adminRequired, async (req, res) => {
  try {
    const plans = await Plan.find().sort({ sortOrder: 1, createdAt: 1 });
    res.json({ success: true, plans });
  } catch (error) {
    console.error('Admin fetch plans error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 3. Admin: Create a new plan
router.post('/api/admin/plans', authRequired, adminRequired, async (req, res) => {
  try {
    const {
      service = 'whatsapp',
      name, price, currency, description, dailyLimit, validity, validityDays,
      deviceLimit, apiAccess, webAccess, bulkMsg, groupOption, scheduleMsg,
      ipSecurity, incomingAllowed, outgoingAllowed, hits, isUnlimitedValidity, pricePerHit,
      headerColor, badgeText, active, sortOrder
    } = req.body;

    if (!name || price === undefined || price === null) {
      return res.status(400).json({ success: false, message: 'Plan Name और Price आवश्यक हैं।' });
    }

    const planId = 'plan_' + randomDigits(6);
    const plan = await Plan.create({
      planId,
      service: String(service || 'whatsapp').toLowerCase(),
      name: String(name).trim(),
      price: Number(price),
      currency: currency || 'INR',
      description: description || '',
      dailyLimit: dailyLimit || '500/Day',
      validity: validity || '30 Days',
      validityDays: Number(validityDays) || 30,
      deviceLimit: deviceLimit || '1 Free + 1 Add-on',
      apiAccess: Boolean(apiAccess),
      webAccess: webAccess !== undefined ? Boolean(webAccess) : true,
      bulkMsg: Boolean(bulkMsg),
      groupOption: Boolean(groupOption),
      scheduleMsg: Boolean(scheduleMsg),
      ipSecurity: Boolean(ipSecurity),
      incomingAllowed: incomingAllowed !== undefined ? Boolean(incomingAllowed) : true,
      outgoingAllowed: outgoingAllowed !== undefined ? Boolean(outgoingAllowed) : true,
      hits: Number(hits) || 0,
      isUnlimitedValidity: Boolean(isUnlimitedValidity),
      pricePerHit: Number(pricePerHit) || 1.0,
      headerColor: headerColor || '#705ec8',
      badgeText: badgeText || '',
      active: active !== undefined ? Boolean(active) : true,
      sortOrder: Number(sortOrder) || 0,
    });

    res.json({ success: true, message: 'नया प्लान सफलतापूर्वक बनाया गया!', plan });
  } catch (error) {
    console.error('Admin create plan error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 4. Admin: Update an existing plan
router.put('/api/admin/plans/:planId', authRequired, adminRequired, async (req, res) => {
  try {
    const plan = await Plan.findOne({ planId: req.params.planId });
    if (!plan) return res.status(404).json({ success: false, message: 'Plan नहीं मिला।' });

    const fields = [
      'service', 'name', 'price', 'currency', 'description', 'dailyLimit', 'validity',
      'validityDays', 'deviceLimit', 'apiAccess', 'webAccess', 'bulkMsg',
      'groupOption', 'scheduleMsg', 'ipSecurity', 'incomingAllowed', 'outgoingAllowed',
      'hits', 'isUnlimitedValidity', 'pricePerHit', 'headerColor', 'badgeText',
      'active', 'sortOrder'
    ];

    for (const f of fields) {
      if (req.body[f] !== undefined) {
        if (f === 'price' || f === 'validityDays' || f === 'sortOrder' || f === 'hits' || f === 'pricePerHit') {
          plan[f] = Number(req.body[f]);
        } else if (f === 'apiAccess' || f === 'webAccess' || f === 'bulkMsg' || f === 'groupOption' || f === 'scheduleMsg' || f === 'ipSecurity' || f === 'incomingAllowed' || f === 'outgoingAllowed' || f === 'isUnlimitedValidity' || f === 'active') {
          plan[f] = Boolean(req.body[f]);
        } else {
          plan[f] = req.body[f];
        }
      }
    }
    plan.updatedAt = new Date();
    await plan.save();

    res.json({ success: true, message: 'Plan सफलतापूर्वक अपडेट किया गया!', plan });
  } catch (error) {
    console.error('Admin update plan error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 5. Admin: Delete a plan
router.delete('/api/admin/plans/:planId', authRequired, adminRequired, async (req, res) => {
  try {
    const plan = await Plan.findOneAndDelete({ planId: req.params.planId });
    if (!plan) return res.status(404).json({ success: false, message: 'Plan नहीं मिला।' });
    res.json({ success: true, message: 'Plan हटा दिया गया है।' });
  } catch (error) {
    console.error('Admin delete plan error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Admin: Get GST price per hit
router.get('/api/admin/plans/gst-price', authRequired, async (req, res) => {
  try {
    const gstPlan = await Plan.findOne({ service: 'gst', active: true });
    const price = gstPlan ? (gstPlan.pricePerHit ?? gstPlan.price ?? 1.0) : 1.0;
    res.json({ success: true, pricePerHit: Number(price) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Admin: Set GST price per hit
router.post('/api/admin/plans/gst-price', authRequired, adminRequired, async (req, res) => {
  try {
    const priceVal = Number(req.body.pricePerHit ?? req.body.price);
    if (isNaN(priceVal) || priceVal < 0) {
      return res.status(400).json({ success: false, message: 'कृपया मान्य GST मूल्य भरें।' });
    }

    let gstPlan = await Plan.findOne({ service: 'gst' });
    if (!gstPlan) {
      gstPlan = await Plan.create({
        planId: 'plan_gst_hit',
        name: 'GST Pay-Per-Hit',
        service: 'gst',
        price: priceVal,
        pricePerHit: priceVal,
        validity: 'Pay-per-hit',
        validityDays: 365,
        description: `Pay ₹${priceVal} per lookup deducted directly from user wallet balance.`,
        headerColor: '#7c3aed',
        active: true,
        sortOrder: 1
      });
    } else {
      gstPlan.price = priceVal;
      gstPlan.pricePerHit = priceVal;
      gstPlan.description = `Pay ₹${priceVal} per lookup deducted directly from user wallet balance.`;
      gstPlan.active = true;
      gstPlan.updatedAt = new Date();
      await gstPlan.save();
    }

    res.json({
      success: true,
      message: `GST प्रति सर्च हिट शुल्क ₹${priceVal} सफलतापूर्वक सेव कर दिया गया!`,
      pricePerHit: priceVal,
      plan: gstPlan
    });
  } catch (error) {
    console.error('Admin set GST price error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 6. User: Submit plan purchase request
router.post('/api/plans/purchase', authRequired, async (req, res) => {
  try {
    const { planId, service: reqService, amount, paymentDate, bankDetails, screenshot, notes } = req.body;
    if (!planId || !bankDetails) {
      return res.status(400).json({ success: false, message: 'Plan और Payment / Bank Details भरना आवश्यक है।' });
    }

    const plan = await findOrCreatePlan(planId);
    if (!plan) return res.status(404).json({ success: false, message: 'चुना हुआ Plan उपलब्ध नहीं है।' });

    let finalScreenshot = (typeof screenshot === 'string' ? screenshot.trim() : '');
    if (finalScreenshot && finalScreenshot.startsWith('data:')) {
      const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
      const validation = validateAndProcessMediaUpload(finalScreenshot, {
        claimedFileName: 'screenshot.jpg',
        prefix: `proof_${req.user.userId}`
      });
      if (!validation.valid || !validation.mimeType?.startsWith('image/')) {
        return res.status(400).json({ success: false, message: validation.error || 'अमान्य स्क्रीनशॉट फ़ाइल।' });
      }
      await mediaStorage.saveMedia(validation.safeFilename, validation.buffer, {
        mimetype: validation.mimeType,
        ownerUserId: req.user?.userId,
        metadata: { type: 'plan_screenshot', planId: plan.planId }
      });
      finalScreenshot = `/media/${validation.safeFilename}`;
    }

    const targetService = plan.service || reqService || 'whatsapp';
    const requestId = 'REQ' + randomDigits(7);
    const purchaseReq = await PlanPurchaseRequest.create({
      requestId,
      userId: req.user.userId,
      userName: req.user.name || req.user.username || 'User',
      userMobile: req.user.mobile || req.user.username || '',
      service: targetService,
      requestType: 'plan',
      planId: plan.planId,
      planName: plan.name,
      amount: Number(amount) || plan.price,
      paymentDate: paymentDate || new Date().toISOString().slice(0, 10),
      bankDetails: String(bankDetails).trim(),
      screenshot: finalScreenshot,
      adminNotes: notes || '',
      status: 'pending'
    });

    res.json({
      success: true,
      message: 'आपकी पेमेंट रिक्वेस्ट सफलतापूर्वक सबमिट हो गई है! एडमिन द्वारा अप्रूवल के बाद प्लान एक्टिवेट हो जाएगा।',
      request: purchaseReq
    });
  } catch (error) {
    console.error('Plan purchase submit error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 7. User: Get my plan purchase requests
router.get('/api/user/my-plan-requests', authRequired, async (req, res) => {
  try {
    const requests = await PlanPurchaseRequest.find({ userId: req.user.userId }).sort({ createdAt: -1 });
    res.json({
      success: true,
      currentPlan: req.user.plan || 'Standard',
      requests
    });
  } catch (error) {
    console.error('User fetch my plan requests error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 8. Admin: Get all purchase requests
router.get('/api/admin/plan-requests', authRequired, adminRequired, async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status && status !== 'all') {
      filter.status = status;
    }
    const requests = await PlanPurchaseRequest.find(filter).sort({ createdAt: -1 });
    const counts = {
      total: await PlanPurchaseRequest.countDocuments(),
      pending: await PlanPurchaseRequest.countDocuments({ status: 'pending' }),
      approved: await PlanPurchaseRequest.countDocuments({ status: 'approved' }),
      rejected: await PlanPurchaseRequest.countDocuments({ status: 'rejected' }),
    };

    res.json({ success: true, requests, counts });
  } catch (error) {
    console.error('Admin fetch plan requests error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 9. Admin: Approve purchase request
router.post('/api/admin/plan-requests/:requestId/approve', authRequired, adminRequired, async (req, res) => {
  try {
    const request = await PlanPurchaseRequest.findOne({ requestId: req.params.requestId });
    if (!request) return res.status(404).json({ success: false, message: 'Request नहीं मिली।' });
    if (request.status === 'approved') {
      return res.status(400).json({ success: false, message: 'यह रिक्वेस्ट पहले ही अप्रूव हो चुकी है।' });
    }

    const user = await User.findOne({ userId: request.userId });
    if (!user) return res.status(404).json({ success: false, message: 'User नहीं मिला।' });

    // Handle Wallet Top-up requests
    if (request.requestType === 'wallet_topup' || request.service === 'wallet') {
      user.walletBalance = Number(user.walletBalance || 0) + Number(request.amount || 0);
      user.updatedAt = new Date();
      await user.save();

      request.status = 'approved';
      request.approvedAt = new Date();
      if (req.body.notes) request.adminNotes = req.body.notes;
      await request.save();

      return res.json({
        success: true,
        message: `User ${user.name || user.userId} (${user.mobile || user.username}) के वॉलेट में ₹${request.amount} जोड़ दिए गए हैं! नया बैलेंस: ₹${user.walletBalance}`
      });
    }

    // Normal plan activation for specific service
    const planDoc = await Plan.findOne({ 
      $or: [
        { planId: request.planId }, 
        { name: new RegExp(`^${request.planName}$`, 'i') }
      ] 
    });

    const targetService = request.service || planDoc?.service || 'whatsapp';
    const validityDays = planDoc?.validityDays || 30;
    const expiresDate = new Date();
    expiresDate.setDate(expiresDate.getDate() + validityDays);

    if (targetService === 'whatsapp') {
      user.plan = request.planName;
      user.planExpiresAt = expiresDate;
    } else if (targetService === 'sms') {
      user.smsPlan = request.planName;
      user.smsPlanExpiresAt = expiresDate;
    } else if (targetService === 'plan') {
      user.planApiPlan = request.planName;
      user.planApiExpiresAt = planDoc?.isUnlimitedValidity ? null : expiresDate;
    } else if (targetService === 'gst') {
      user.gstPlan = request.planName;
      user.gstPlanExpiresAt = expiresDate;
    } else {
      user.plan = request.planName;
      user.planExpiresAt = expiresDate;
    }

    user.updatedAt = new Date();
    await user.save();

    // Mark request approved
    request.status = 'approved';
    request.approvedAt = new Date();
    if (req.body.notes) request.adminNotes = req.body.notes;
    await request.save();

    // Send email notification to user if email exists
    if (user.email) {
      sendNotificationEmail(user.email, {
        type: 'plan_approved',
        title: `Plan Activated: ${request.planName} (${targetService.toUpperCase()})`,
        details: {
          userName: user.name || user.username,
          service: targetService,
          planName: request.planName,
          amount: request.amount || 0,
          dailyLimit: planDoc?.dailyLimit || 'Active',
          validity: planDoc?.isUnlimitedValidity ? 'Unlimited' : (planDoc?.validity || `${validityDays} Days`),
          planExpiresAt: planDoc?.isUnlimitedValidity ? 'Unlimited' : expiresDate
        }
      }).catch(err => console.warn('[EmailNotification] Plan approved email send warning:', err.message));
    }

    res.json({
      success: true,
      message: `User ${user.name || user.userId} (${user.mobile || user.username}) का ${targetService.toUpperCase()} प्लान '${request.planName}' एक्टिवेट कर दिया गया है!`
    });
  } catch (error) {
    console.error('Admin approve plan request error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 10. Admin: Reject purchase request
router.post('/api/admin/plan-requests/:requestId/reject', authRequired, adminRequired, async (req, res) => {
  try {
    const request = await PlanPurchaseRequest.findOne({ requestId: req.params.requestId });
    if (!request) return res.status(404).json({ success: false, message: 'Request नहीं मिली।' });

    request.status = 'rejected';
    request.rejectedAt = new Date();
    if (req.body.notes) request.adminNotes = req.body.notes;
    await request.save();

    // Send email notification to user if email exists
    const user = await User.findOne({ userId: request.userId });
    if (user && user.email) {
      sendNotificationEmail(user.email, {
        type: 'plan_rejected',
        title: `Plan Request Update: ${request.planName}`,
        details: {
          userName: user.name || user.username,
          planName: request.planName,
          notes: req.body.notes || ''
        }
      }).catch(err => console.warn('[EmailNotification] Plan rejected email send warning:', err.message));
    }

    res.json({ success: true, message: 'रिक्वेस्ट अस्वीकार (Reject) कर दी गई है।' });
  } catch (error) {
    console.error('Admin reject plan request error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 11. Public: Get company branding and website settings (Company Name, Favicon, Logo, Hero, Contact Us, Footer, Social)
router.get('/api/settings/company', async (req, res) => {
  try {
    let settings = null;
    if (connection.readyState === 1) {
      const doc = await CompanySettings.findOne({ key: 'company' });
      if (doc) {
        settings = {
          companyName: doc.companyName || '',
          faviconUrl: doc.faviconUrl || '',
          logoUrl: doc.logoUrl || '',
          bannerUrl: doc.bannerUrl || '',
          roboticsBannerUrl: doc.roboticsBannerUrl || '',
          websiteTitle: doc.websiteTitle || '',
          websiteTagline: doc.websiteTagline || '',
          heroBadge: doc.heroBadge || '',
          heroTitle: doc.heroTitle || '',
          heroSubtitle: doc.heroSubtitle || '',
          heroDescription: doc.heroDescription || '',
          ctaText: doc.ctaText || '',
          ctaLink: doc.ctaLink || '',
          contactEmail: doc.contactEmail || '',
          contactPhone: doc.contactPhone || '',
          contactWhatsApp: doc.contactWhatsApp || '',
          contactAddress: doc.contactAddress || '',
          contactBusinessEnquiry: doc.contactBusinessEnquiry || '',
          workingHours: doc.workingHours || '',
          footerAbout: doc.footerAbout || '',
          footerCopyright: doc.footerCopyright || '',
          developerCredit: doc.developerCredit || '',
          socialFacebook: doc.socialFacebook || '',
          socialTwitter: doc.socialTwitter || '',
          socialInstagram: doc.socialInstagram || '',
          socialLinkedin: doc.socialLinkedin || '',
          socialYoutube: doc.socialYoutube || '',
          customCss: doc.customCss || '',
          customJs: doc.customJs || ''
        };
      }
    }
    if (!settings) {
      const fileSettings = getCompanySettingsFile();
      settings = {
        companyName: fileSettings.companyName || '',
        faviconUrl: fileSettings.faviconUrl || '',
        logoUrl: fileSettings.logoUrl || '',
        bannerUrl: fileSettings.bannerUrl || '',
        roboticsBannerUrl: fileSettings.roboticsBannerUrl || '',
        websiteTitle: fileSettings.websiteTitle || '',
        websiteTagline: fileSettings.websiteTagline || '',
        heroBadge: fileSettings.heroBadge || '',
        heroTitle: fileSettings.heroTitle || '',
        heroSubtitle: fileSettings.heroSubtitle || '',
        heroDescription: fileSettings.heroDescription || '',
        ctaText: fileSettings.ctaText || '',
        ctaLink: fileSettings.ctaLink || '',
        contactEmail: fileSettings.contactEmail || '',
        contactPhone: fileSettings.contactPhone || '',
        contactWhatsApp: fileSettings.contactWhatsApp || '',
        contactAddress: fileSettings.contactAddress || '',
        contactBusinessEnquiry: fileSettings.contactBusinessEnquiry || '',
        workingHours: fileSettings.workingHours || '',
        footerAbout: fileSettings.footerAbout || '',
        footerCopyright: fileSettings.footerCopyright || '',
        developerCredit: fileSettings.developerCredit || '',
        socialFacebook: fileSettings.socialFacebook || '',
        socialTwitter: fileSettings.socialTwitter || '',
        socialInstagram: fileSettings.socialInstagram || '',
        socialLinkedin: fileSettings.socialLinkedin || '',
        socialYoutube: fileSettings.socialYoutube || '',
        customCss: fileSettings.customCss || '',
        customJs: fileSettings.customJs || ''
      };
      if (connection.readyState === 1 && (settings.companyName || settings.faviconUrl || settings.logoUrl || settings.bannerUrl)) {
        CompanySettings.findOneAndUpdate(
          { key: 'company' },
          { $set: { ...settings, updatedAt: new Date() } },
          { upsert: true }
        ).catch(() => {});
      }
    }
    res.json({ success: true, settings });
  } catch (error) {
    console.error('Get company settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

async function resizeBrandingImage(dataUrl, { maxWidth = 512, maxHeight = 512, format = 'png' } = {}) {
  const str = String(dataUrl || '').trim();
  if (!str || !str.startsWith('data:image/') || str.startsWith('data:image/svg+xml')) {
    return str;
  }
  const match = str.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
  if (!match) return str;
  try {
    const sharp = require('sharp');
    const inputBuf = Buffer.from(match[1], 'base64');
    let pipeline = sharp(inputBuf).rotate().resize({
      width: maxWidth,
      height: maxHeight,
      fit: 'inside',
      withoutEnlargement: true
    });
    let outBuf;
    let outMime = 'image/png';
    if (format === 'webp') {
      outBuf = await pipeline.webp({ quality: 88 }).toBuffer();
      outMime = 'image/webp';
    } else {
      outBuf = await pipeline.png({ compressionLevel: 8 }).toBuffer();
      outMime = 'image/png';
    }
    return `data:${outMime};base64,${outBuf.toString('base64')}`;
  } catch (e) {
    console.warn('[BrandingResize] Fallback to original image:', e.message);
    return str;
  }
}

// 12. Admin: Update company branding & website settings
router.post('/api/settings/company', express.json({ limit: '50mb' }), authRequired, adminRequired, async (req, res) => {
  try {
    const body = req.body || {};
    const [faviconUrl, logoUrl, bannerUrl, roboticsBannerUrl] = await Promise.all([
      body.faviconUrl !== undefined ? resizeBrandingImage(body.faviconUrl, { maxWidth: 128, maxHeight: 128, format: 'png' }) : Promise.resolve(''),
      body.logoUrl !== undefined ? resizeBrandingImage(body.logoUrl, { maxWidth: 512, maxHeight: 256, format: 'png' }) : Promise.resolve(''),
      body.bannerUrl !== undefined ? resizeBrandingImage(body.bannerUrl, { maxWidth: 1600, maxHeight: 700, format: 'webp' }) : Promise.resolve(''),
      body.roboticsBannerUrl !== undefined ? resizeBrandingImage(body.roboticsBannerUrl, { maxWidth: 1600, maxHeight: 700, format: 'webp' }) : Promise.resolve('')
    ]);

    const updated = {
      companyName: body.companyName !== undefined ? String(body.companyName).trim() : '',
      faviconUrl,
      logoUrl,
      bannerUrl,
      roboticsBannerUrl,
      websiteTitle: body.websiteTitle !== undefined ? String(body.websiteTitle).trim() : '',
      websiteTagline: body.websiteTagline !== undefined ? String(body.websiteTagline).trim() : '',
      heroBadge: body.heroBadge !== undefined ? String(body.heroBadge).trim() : '',
      heroTitle: body.heroTitle !== undefined ? String(body.heroTitle).trim() : '',
      heroSubtitle: body.heroSubtitle !== undefined ? String(body.heroSubtitle).trim() : '',
      heroDescription: body.heroDescription !== undefined ? String(body.heroDescription).trim() : '',
      ctaText: body.ctaText !== undefined ? String(body.ctaText).trim() : '',
      ctaLink: body.ctaLink !== undefined ? String(body.ctaLink).trim() : '',
      contactEmail: body.contactEmail !== undefined ? String(body.contactEmail).trim() : '',
      contactPhone: body.contactPhone !== undefined ? String(body.contactPhone).trim() : '',
      contactWhatsApp: body.contactWhatsApp !== undefined ? String(body.contactWhatsApp).trim() : '',
      contactAddress: body.contactAddress !== undefined ? String(body.contactAddress).trim() : '',
      contactBusinessEnquiry: body.contactBusinessEnquiry !== undefined ? String(body.contactBusinessEnquiry).trim() : '',
      workingHours: body.workingHours !== undefined ? String(body.workingHours).trim() : '',
      footerAbout: body.footerAbout !== undefined ? String(body.footerAbout).trim() : '',
      footerCopyright: body.footerCopyright !== undefined ? String(body.footerCopyright).trim() : '',
      developerCredit: body.developerCredit !== undefined ? String(body.developerCredit).trim() : '',
      socialFacebook: body.socialFacebook !== undefined ? String(body.socialFacebook).trim() : '',
      socialTwitter: body.socialTwitter !== undefined ? String(body.socialTwitter).trim() : '',
      socialInstagram: body.socialInstagram !== undefined ? String(body.socialInstagram).trim() : '',
      socialLinkedin: body.socialLinkedin !== undefined ? String(body.socialLinkedin).trim() : '',
      socialYoutube: body.socialYoutube !== undefined ? String(body.socialYoutube).trim() : '',
      customCss: body.customCss !== undefined ? String(body.customCss).trim() : '',
      customJs: body.customJs !== undefined ? String(body.customJs).trim() : '',
      updatedAt: new Date()
    };

    if (connection.readyState === 1) {
      await CompanySettings.findOneAndUpdate(
        { key: 'company' },
        { $set: updated },
        { upsert: true, new: true }
      );
    }
    saveCompanySettingsFile(updated);

    res.json({
      success: true,
      settings: updated,
      message: 'Company & Website settings saved successfully!'
    });
  } catch (error) {
    console.error('Save company settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 12b. Admin: Upload / Remove Robotics Dashboard Center-Top Banner Image
router.post('/api/admin/robotics/banner', express.json({ limit: '50mb' }), authRequired, adminRequired, async (req, res) => {
  try {
    const rawBanner = req.body?.roboticsBannerUrl !== undefined ? String(req.body.roboticsBannerUrl).trim() : '';
    const roboticsBannerUrl = rawBanner ? await resizeBrandingImage(rawBanner, { maxWidth: 1600, maxHeight: 700, format: 'webp' }) : '';
    let existing = getCompanySettingsFile() || {};
    if (connection.readyState === 1) {
      const doc = await CompanySettings.findOne({ key: 'company' }).lean().catch(() => null);
      if (doc) existing = { ...existing, ...doc };
    }
    const updated = {
      ...existing,
      key: 'company',
      roboticsBannerUrl,
      updatedAt: new Date()
    };
    if (connection.readyState === 1) {
      await CompanySettings.findOneAndUpdate(
        { key: 'company' },
        { $set: { roboticsBannerUrl, updatedAt: new Date() } },
        { upsert: true, new: true }
      );
    }
    saveCompanySettingsFile(updated);
    res.json({
      success: true,
      roboticsBannerUrl,
      settings: updated,
      message: roboticsBannerUrl ? 'Robotics banner uploaded successfully!' : 'Robotics banner removed.'
    });
  } catch (error) {
    console.error('Save robotics banner error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 13. User / Admin: Get Auto Send Image settings
router.get('/api/user/settings/auto-image', authRequired, async (req, res) => {
  try {
    const user = req.user;
    const autoSendImage = user.autoSendImage || {
      enabled: false,
      imageUrl: '',
      fileName: '',
      updatedAt: null
    };
    res.json({ success: true, autoSendImage });
  } catch (error) {
    console.error('Get auto-image settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 14. User / Admin: Save / Update Auto Send Image settings
router.post('/api/user/settings/auto-image', express.json({ limit: '15mb' }), authRequired, async (req, res) => {
  try {
    const user = req.user;
    const { enabled, imageUrl, fileData, fileName } = req.body || {};

    let finalImageUrl = (typeof imageUrl === 'string' ? imageUrl.trim() : '');
    let finalFileName = (typeof fileName === 'string' ? fileName.trim() : '');

    // If base64 file data is provided, validate and save it to media_storage
    if (fileData && typeof fileData === 'string') {
      const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
      const validation = validateAndProcessMediaUpload(fileData, {
        claimedFileName: fileName || 'image.jpg',
        prefix: `auto_img_${user.userId || 'usr'}`
      });
      if (!validation.valid || !validation.mimeType?.startsWith('image/')) {
        return res.status(400).json({
          success: false,
          message: validation.error || 'अमान्य छवि फ़ाइल। केवल JPG, PNG, WebP या GIF स्वीकार्य हैं।'
        });
      }

      await mediaStorage.saveMedia(validation.safeFilename, validation.buffer, {
        mimetype: validation.mimeType,
        ownerUserId: user?.userId,
        metadata: { type: 'auto_image', originalName: fileName }
      });
      finalImageUrl = `/media/${validation.safeFilename}`;
      if (!finalFileName) finalFileName = validation.originalName || validation.safeFilename;
    }

    user.autoSendImage = {
      enabled: Boolean(enabled),
      imageUrl: finalImageUrl,
      fileName: finalFileName,
      updatedAt: new Date()
    };

    await user.save();

    // Invalidate API Token cache in index.js so incoming /send-text uses new settings immediately
    try {
      const { invalidateApiTokenCache } = require('./index');
      if (typeof invalidateApiTokenCache === 'function') {
        invalidateApiTokenCache(user.apiToken);
      }
    } catch (cacheErr) {}

    res.json({
      success: true,
      autoSendImage: user.autoSendImage,
      message: 'Auto Send Image settings saved successfully!'
    });
  } catch (error) {
    console.error('Save auto-image settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 15. User / Admin: Remove / Disable Auto Send Image
router.delete('/api/user/settings/auto-image', authRequired, async (req, res) => {
  try {
    const user = req.user;
    user.autoSendImage = {
      enabled: false,
      imageUrl: '',
      fileName: '',
      updatedAt: new Date()
    };
    await user.save();

    try {
      const { invalidateApiTokenCache } = require('./index');
      if (typeof invalidateApiTokenCache === 'function') {
        invalidateApiTokenCache(user.apiToken);
      }
    } catch (cacheErr) {}

    res.json({
      success: true,
      autoSendImage: user.autoSendImage,
      message: 'Auto Send Image removed successfully.'
    });
  } catch (error) {
    console.error('Delete auto-image settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 16. User: Convert Text to Speech (Google TTS MP3 Preview)
router.post('/api/user/tts-convert', authRequired, async (req, res) => {
  try {
    const { text, lang = 'hi', numberMode = 'full' } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, message: 'Voice conversion के लिए टेक्स्ट अनिवार्य है।' });
    }

    const cleanText = String(text).trim();
    const targetLang = String(lang || 'hi').trim().toLowerCase();

    const fileName = `tts_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.mp3`;
    const filePath = path.join(MEDIA_DIR, fileName);

    const { buffer } = await generateTTS(cleanText, targetLang, filePath, numberMode);
    await mediaStorage.saveMedia(fileName, buffer, {
      mimetype: 'audio/mpeg',
      ownerUserId: req.user?.userId,
      metadata: { type: 'tts' }
    });
    const base64Data = `data:audio/mp3;base64,${buffer.toString('base64')}`;

    res.json({
      success: true,
      audioUrl: `/media/${fileName}`,
      fileName: fileName,
      data: base64Data,
      message: 'Text converted to MP3 voice note successfully!'
    });
  } catch (error) {
    console.error('TTS Convert Route error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// =================== EXTENDED SETTINGS ROUTES ===================

// Helper to get AppSetting from PostgreSQL with JSON file fallback and auto-migration
async function getSettingWithFallback(key, fallbackFileFn) {
  if (connection.readyState === 1) {
    try {
      const doc = await AppSettings.findOne({ key }).lean();
      if (doc && doc.data && Object.keys(doc.data).length > 0) {
        return { ...doc.data };
      }
    } catch (err) {
      console.warn(`[PostgreSQL Settings] Error reading '${key}':`, err.message);
    }
  }
  const fileData = typeof fallbackFileFn === 'function' ? fallbackFileFn() : {};
  if (connection.readyState === 1 && fileData && (Array.isArray(fileData) ? fileData.length > 0 : Object.keys(fileData).length > 0)) {
    AppSettings.findOneAndUpdate(
      { key },
      { $set: { key, data: fileData, updatedAt: new Date() } },
      { upsert: true }
    ).catch(err => console.warn(`[PostgreSQL Settings] Auto-migrate '${key}' warning:`, err.message));
  }
  return fileData || {};
}

async function saveSettingToDbAndFile(key, data, saveFileFn) {
  if (connection.readyState === 1) {
    try {
      await AppSettings.findOneAndUpdate(
        { key },
        { $set: { key, data, updatedAt: new Date() } },
        { upsert: true }
      );
    } catch (err) {
      console.warn(`[PostgreSQL Settings] Error saving '${key}':`, err.message);
    }
  }
  if (typeof saveFileFn === 'function') {
    saveFileFn(data);
  }
}

// 17. Admin: Get/Save API Setting (IP + Callback URL)
const API_IP_SETTINGS_FILE = path.join(__dirname, 'api_ip_settings.json');
const API_SETTINGS_FILE = path.join(__dirname, 'api_settings.json');
function getApiIpSettingsFile() {
  try {
    if (fs.existsSync(API_IP_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(API_IP_SETTINGS_FILE, 'utf-8') || '{}');
    }
    // Backward compatibility fallback: check legacy api_settings.json
    if (fs.existsSync(API_SETTINGS_FILE)) {
      const legacy = JSON.parse(fs.readFileSync(API_SETTINGS_FILE, 'utf-8') || '{}');
      if (legacy.allowedIp || legacy.callbackUrl) {
        return { allowedIp: legacy.allowedIp || '', callbackUrl: legacy.callbackUrl || '' };
      }
    }
  } catch (e) {}
  return {};
}
function saveApiIpSettingsFile(data) {
  try { fs.writeFileSync(API_IP_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

let apiIpSettingCache = null;
let apiIpSettingCacheExpires = 0;

async function getApiIpSetting() {
  const now = Date.now();
  if (apiIpSettingCache && apiIpSettingCacheExpires > now) {
    return apiIpSettingCache;
  }
  let data = null;
  try {
    data = await getSettingWithFallback('api_setting', getApiIpSettingsFile);
  } catch (err) {
    console.warn('[API IP Settings] Error fetching api_setting:', err.message);
  }
  if (!data || Object.keys(data).length === 0) {
    data = getApiIpSettingsFile();
  }
  apiIpSettingCache = data || { allowedIp: '', callbackUrl: '' };
  apiIpSettingCacheExpires = now + 15000;
  return apiIpSettingCache;
}

router.get('/api/settings/api-setting', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getApiIpSetting();
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/api-setting', authRequired, adminRequired, async (req, res) => {
  try {
    const { allowedIp, callbackUrl } = req.body || {};
    const data = { allowedIp: String(allowedIp || '').trim(), callbackUrl: String(callbackUrl || '').trim(), updatedAt: new Date().toISOString() };
    await saveSettingToDbAndFile('api_setting', data, saveApiIpSettingsFile);
    apiIpSettingCache = data;
    apiIpSettingCacheExpires = Date.now() + 15000;
    res.json({ success: true, message: 'API Setting saved.', data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 18. Admin: Get/Save G Drive Settings
const GDRIVE_SETTINGS_FILE = path.join(__dirname, 'gdrive_settings.json');
function getGDriveSettingsFile() {
  try {
    if (fs.existsSync(GDRIVE_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(GDRIVE_SETTINGS_FILE, 'utf-8') || '{}');
    }
  } catch (e) {}
  return {};
}
function saveGDriveSettingsFile(data) {
  try { fs.writeFileSync(GDRIVE_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

router.get('/api/settings/gdrive', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getSettingWithFallback('gdrive', getGDriveSettingsFile);
    if (data.clientSecret) data.clientSecret = '***';
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/gdrive', authRequired, adminRequired, async (req, res) => {
  try {
    const { clientId, clientSecret, redirectUri } = req.body || {};
    const existing = await getSettingWithFallback('gdrive', getGDriveSettingsFile);
    const data = {
      clientId: String(clientId || '').trim(),
      clientSecret: clientSecret && clientSecret !== '***' ? String(clientSecret).trim() : (existing.clientSecret || ''),
      redirectUri: String(redirectUri || '').trim(),
      updatedAt: new Date().toISOString()
    };
    await saveSettingToDbAndFile('gdrive', data, saveGDriveSettingsFile);
    res.json({ success: true, message: 'G Drive settings saved.', data: { ...data, clientSecret: '***' } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 19. Admin: Get/Save Gmail Settings & Send Test Email
router.get('/api/settings/gmail', authRequired, adminRequired, async (req, res) => {
  try {
    const config = await getSmtpConfig();
    res.json({
      success: true,
      data: {
        gmail: config.gmail || config.user || '',
        gmailAddress: config.gmail || config.user || '',
        smtp: config.smtp || config.host || 'smtp.gmail.com',
        smtpHost: config.smtp || config.host || 'smtp.gmail.com',
        port: config.port || 465,
        smtpPort: String(config.port || 465),
        ssl: config.ssl !== undefined ? config.ssl : true,
        password: config.password ? '••••••••' : '',
        appPassword: config.password ? '••••••••' : '',
        fromName: config.fromName || 'WhatsApp Automation Portal',
        isEnabled: config.isEnabled !== undefined ? config.isEnabled : true
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/gmail', authRequired, adminRequired, async (req, res) => {
  try {
    const { 
      gmail, 
      gmailAddress, 
      smtp, 
      smtpHost, 
      port, 
      smtpPort, 
      ssl, 
      password, 
      appPassword, 
      fromName, 
      senderName, 
      isEnabled 
    } = req.body || {};

    const existing = await getSmtpConfig();
    const rawPass = password !== undefined ? password : appPassword;
    const finalPass = (rawPass && rawPass !== '••••••••' && rawPass !== '***')
      ? String(rawPass).trim()
      : (existing.password || '');

    const saved = await saveSmtpConfig({
      gmail: String(gmail || gmailAddress || '').trim(),
      smtp: String(smtp || smtpHost || 'smtp.gmail.com').trim(),
      port: parseInt(port || smtpPort || 465, 10),
      ssl: ssl !== undefined ? Boolean(ssl) : (parseInt(port || smtpPort || 465, 10) === 465),
      password: finalPass,
      fromName: String(fromName || senderName || 'WhatsApp Automation Portal').trim(),
      isEnabled: isEnabled !== undefined ? Boolean(isEnabled) : true
    });

    res.json({
      success: true,
      message: 'Gmail & SMTP settings saved successfully!',
      data: {
        ...saved,
        password: saved.password ? '••••••••' : '',
        appPassword: saved.password ? '••••••••' : ''
      }
    });
  } catch (error) {
    console.error('Save Gmail settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/gmail/test', authRequired, adminRequired, async (req, res) => {
  try {
    const { testEmail, config } = req.body || {};
    const existing = await getSmtpConfig();
    const target = String(testEmail || req.user?.email || existing?.gmail || '').trim();

    if (!target || !target.includes('@')) {
      return res.status(400).json({ success: false, message: 'कृपया एक वैध टेस्ट ईमेल आईडी (Test Email Address) दर्ज करें।' });
    }

    let customConfig = null;
    if (config) {
      const rawPass = config.password || config.appPassword;
      const finalPass = (rawPass && rawPass !== '••••••••' && rawPass !== '***')
        ? String(rawPass).trim()
        : existing.password;

      const p = parseInt(config.port || config.smtpPort || 465, 10);
      customConfig = {
        gmail: String(config.gmail || config.gmailAddress || existing.gmail).trim(),
        smtp: String(config.smtp || config.smtpHost || existing.smtp).trim(),
        port: p,
        ssl: config.ssl !== undefined ? Boolean(config.ssl) : (p === 465),
        password: finalPass,
        fromName: String(config.fromName || existing.fromName || 'WhatsApp Automation Portal').trim(),
        isEnabled: true
      };
    }

    const result = await sendTestEmail(target, customConfig);
    if (result.success) {
      res.json({ 
        success: true, 
        message: `✅ Test email successfully sent to ${target}! (Message ID: ${result.messageId || 'OK'})` 
      });
    } else {
      res.status(400).json({ 
        success: false, 
        message: result.message || result.error || 'Failed to send test email. Please check SMTP host, port and App Password.' 
      });
    }
  } catch (error) {
    console.error('Test email error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 20. Admin: Get/Save Gemini API Keys (multiple)
const GEMINI_SETTINGS_FILE = path.join(__dirname, 'gemini_settings.json');
function getGeminiSettingsFile() {
  try {
    if (fs.existsSync(GEMINI_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(GEMINI_SETTINGS_FILE, 'utf-8') || '{"keys":[]}');
    }
  } catch (e) {}
  return { keys: [] };
}
function saveGeminiSettingsFile(data) {
  try { fs.writeFileSync(GEMINI_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

router.get('/api/settings/gemini', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getSettingWithFallback('gemini', getGeminiSettingsFile);
    const masked = (data.keys || []).map(k => ({ ...k, apiKey: k.apiKey ? '***' + k.apiKey.slice(-4) : '' }));
    res.json({ success: true, keys: masked });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/gemini', authRequired, adminRequired, async (req, res) => {
  try {
    const { keys } = req.body || {};
    if (!Array.isArray(keys)) return res.status(400).json({ success: false, message: 'keys array required' });
    const existing = await getSettingWithFallback('gemini', getGeminiSettingsFile);
    const processed = keys.map((k, i) => ({
      id: k.id || `gemini_${Date.now()}_${i}`,
      apiKey: k.apiKey && !k.apiKey.startsWith('***') ? String(k.apiKey).trim() : (existing.keys?.[i]?.apiKey || ''),
      model: String(k.model || 'Gemini Flash').trim()
    }));
    const data = { keys: processed, updatedAt: new Date().toISOString() };
    await saveSettingToDbAndFile('gemini', data, saveGeminiSettingsFile);
    const masked = processed.map(k => ({ ...k, apiKey: k.apiKey ? '***' + k.apiKey.slice(-4) : '' }));
    res.json({ success: true, message: 'Gemini settings saved.', keys: masked });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 21. Admin: Get/Save Email Template
const EMAIL_TEMPLATE_FILE = path.join(__dirname, 'email_template.json');
function getEmailTemplateFile() {
  try {
    if (fs.existsSync(EMAIL_TEMPLATE_FILE)) {
      return JSON.parse(fs.readFileSync(EMAIL_TEMPLATE_FILE, 'utf-8') || '{}');
    }
  } catch (e) {}
  return {};
}
function saveEmailTemplateFile(data) {
  try { fs.writeFileSync(EMAIL_TEMPLATE_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

router.get('/api/settings/email-template', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getSettingWithFallback('email_template', getEmailTemplateFile);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/email-template', authRequired, adminRequired, async (req, res) => {
  try {
    const { subject, htmlTemplate, availableVariables } = req.body || {};
    const data = {
      subject: String(subject || '').trim(),
      htmlTemplate: String(htmlTemplate || '').trim(),
      availableVariables: String(availableVariables || '{{name}}, {{number}}, {{message}}').trim(),
      updatedAt: new Date().toISOString()
    };
    await saveSettingToDbAndFile('email_template', data, saveEmailTemplateFile);
    res.json({ success: true, message: 'Email template saved.', data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 22. Admin: Get/Save Message Queue Delay
const WA_QUEUE_SETTINGS_FILE = path.join(__dirname, 'wa_queue_settings.json');
function getWaQueueSettingsFile() {
  try {
    if (fs.existsSync(WA_QUEUE_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(WA_QUEUE_SETTINGS_FILE, 'utf-8') || '{}');
    }
  } catch (e) {}
  return { minDelay: 3, maxDelay: 8 };
}
function saveWaQueueSettingsFile(data) {
  try { fs.writeFileSync(WA_QUEUE_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

router.get('/api/settings/wa-queue', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getSettingWithFallback('wa_queue', getWaQueueSettingsFile);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/wa-queue', authRequired, adminRequired, async (req, res) => {
  try {
    const { minDelay, maxDelay } = req.body || {};
    const min = Number(minDelay);
    const max = Number(maxDelay);
    if (isNaN(min) || isNaN(max) || min < 0 || max < min) {
      return res.status(400).json({ success: false, message: 'Invalid delay values.' });
    }
    const data = { minDelay: min, maxDelay: max, updatedAt: new Date().toISOString() };
    await saveSettingToDbAndFile('wa_queue', data, saveWaQueueSettingsFile);
    res.json({ success: true, message: 'Queue delay saved.', data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 22. Admin: Get/Save Demo Plan & Trial Validity Settings (डेमो सेटिंग - All Services)
const DEMO_SETTINGS_FILE = path.join(__dirname, 'demo_settings.json');
function getDemoSettingsFile() {
  try {
    if (fs.existsSync(DEMO_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(DEMO_SETTINGS_FILE, 'utf-8') || '{}');
    }
  } catch (e) {}
  return {
    enabled: true,
    demoDays: 7,
    planName: 'Demo Plan',
    dailyLimit: '100/Day',
    whatsapp: { enabled: true, validityMode: 'days', demoDays: 7, hits: 100, devices: 1, planName: 'Demo Plan', dailyLimit: '100/Day' },
    sms: { enabled: true, validityMode: 'days', demoDays: 7, hits: 50, planName: 'SMS Demo Plan', dailyLimit: '50/Day' },
    plan: { enabled: true, validityMode: 'days', demoDays: 7, hits: 100, planName: 'Plan API Demo' },
    gst: { enabled: true, validityMode: 'days', demoDays: 7, hits: 20, planName: 'GST Demo', trialBalance: 20 }
  };
}
function saveDemoSettingsFile(data) {
  try { fs.writeFileSync(DEMO_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf-8'); } catch (e) {}
}

function parseHitsFallback(rawHits, rawDailyLimit, defaultVal) {
  if (rawHits !== undefined && rawHits !== null && rawHits !== '') {
    const n = parseInt(rawHits, 10);
    if (!isNaN(n)) return Math.max(0, n);
  }
  if (rawDailyLimit !== undefined && rawDailyLimit !== null) {
    const m = String(rawDailyLimit).match(/\d+/);
    if (m && m[0]) return Math.max(0, parseInt(m[0], 10));
  }
  return defaultVal;
}

async function getDemoSettings() {
  const data = await getSettingWithFallback('demo_setting', getDemoSettingsFile);
  const wa = data?.whatsapp || {};
  const sms = data?.sms || {};
  const plan = data?.plan || {};
  const gst = data?.gst || {};

  const topDemoDays = Math.max(1, parseInt(data?.demoDays, 10) || 7);
  const topPlanName = String(data?.planName || 'Demo Plan').trim();
  const topDailyLimit = String(data?.dailyLimit || '100/Day').trim();
  const topEnabled = data?.enabled !== false;

  const waHits = parseHitsFallback(wa.hits, wa.dailyLimit || topDailyLimit, 100);
  const smsHits = parseHitsFallback(sms.hits, sms.dailyLimit, 50);
  const planHits = parseHitsFallback(plan.hits, undefined, 100);
  const gstHits = parseHitsFallback(gst.hits !== undefined ? gst.hits : gst.trialBalance, undefined, 20);

  return {
    whatsapp: {
      enabled: wa.enabled !== false,
      validityMode: normalizeValidityMode(wa.validityMode),
      demoDays: Math.max(1, parseInt(wa.demoDays || topDemoDays, 10) || 7),
      hits: waHits,
      devices: Math.min(10, Math.max(1, parseInt(wa.devices, 10) || 1)),
      planName: String(wa.planName || topPlanName || 'Demo Plan').trim(),
      dailyLimit: String(wa.dailyLimit || `${waHits}/Day`).trim()
    },
    sms: {
      enabled: sms.enabled !== false,
      validityMode: normalizeValidityMode(sms.validityMode),
      demoDays: Math.max(1, parseInt(sms.demoDays || topDemoDays, 10) || 7),
      hits: smsHits,
      planName: String(sms.planName || 'SMS Demo Plan').trim(),
      dailyLimit: String(sms.dailyLimit || `${smsHits}/Day`).trim()
    },
    plan: {
      enabled: plan.enabled !== false,
      validityMode: normalizeValidityMode(plan.validityMode),
      demoDays: Math.max(1, parseInt(plan.demoDays || topDemoDays, 10) || 7),
      hits: planHits,
      planName: String(plan.planName || 'Plan API Demo').trim()
    },
    gst: {
      enabled: gst.enabled !== false,
      validityMode: normalizeValidityMode(gst.validityMode),
      demoDays: Math.max(1, parseInt(gst.demoDays || topDemoDays, 10) || 7),
      hits: gstHits,
      planName: String(gst.planName || 'GST Demo').trim(),
      trialBalance: Math.max(0, parseFloat(gst.trialBalance !== undefined ? gst.trialBalance : gstHits))
    },
    // Top-level compatibility fields
    enabled: topEnabled,
    demoDays: topDemoDays,
    planName: topPlanName,
    dailyLimit: topDailyLimit
  };
}

// Public read-only summary for signup checkboxes & demo banner
router.get('/api/demo/config', async (req, res) => {
  try {
    const s = await getDemoSettings();
    res.json({
      success: true,
      config: {
        whatsapp: { enabled: s.whatsapp.enabled, validityMode: s.whatsapp.validityMode, demoDays: s.whatsapp.demoDays, hits: s.whatsapp.hits, devices: s.whatsapp.devices, planName: s.whatsapp.planName },
        sms: { enabled: s.sms.enabled, validityMode: s.sms.validityMode, demoDays: s.sms.demoDays, hits: s.sms.hits, planName: s.sms.planName },
        plan: { enabled: s.plan.enabled, validityMode: s.plan.validityMode, demoDays: s.plan.demoDays, hits: s.plan.hits, planName: s.plan.planName },
        gst: { enabled: s.gst.enabled, validityMode: s.gst.validityMode, demoDays: s.gst.demoDays, hits: s.gst.hits, planName: s.gst.planName }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/api/settings/demo', authRequired, adminRequired, async (req, res) => {
  try {
    const data = await getDemoSettings();
    res.json({ success: true, settings: data, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post('/api/settings/demo', authRequired, adminRequired, async (req, res) => {
  try {
    const wa = req.body.whatsapp || {};
    const sms = req.body.sms || {};
    const plan = req.body.plan || {};
    const gst = req.body.gst || {};

    const waHits = parseHitsFallback(wa.hits, wa.dailyLimit || req.body.dailyLimit, 100);
    const smsHits = parseHitsFallback(sms.hits, sms.dailyLimit, 50);
    const planHits = parseHitsFallback(plan.hits, undefined, 100);
    const gstHits = parseHitsFallback(gst.hits !== undefined ? gst.hits : gst.trialBalance, undefined, 20);

    const whatsappData = {
      enabled: wa.enabled !== false,
      validityMode: normalizeValidityMode(wa.validityMode),
      demoDays: Math.max(1, parseInt(wa.demoDays || req.body.demoDays, 10) || 7),
      hits: waHits,
      devices: Math.min(10, Math.max(1, parseInt(wa.devices, 10) || 1)),
      planName: String(wa.planName || req.body.planName || 'Demo Plan').trim(),
      dailyLimit: String(wa.dailyLimit || `${waHits}/Day`).trim()
    };

    const smsData = {
      enabled: sms.enabled !== false,
      validityMode: normalizeValidityMode(sms.validityMode),
      demoDays: Math.max(1, parseInt(sms.demoDays || whatsappData.demoDays, 10) || 7),
      hits: smsHits,
      planName: String(sms.planName || 'SMS Demo Plan').trim(),
      dailyLimit: String(sms.dailyLimit || `${smsHits}/Day`).trim()
    };

    const planData = {
      enabled: plan.enabled !== false,
      validityMode: normalizeValidityMode(plan.validityMode),
      demoDays: Math.max(1, parseInt(plan.demoDays || whatsappData.demoDays, 10) || 7),
      hits: planHits,
      planName: String(plan.planName || 'Plan API Demo').trim()
    };

    const gstData = {
      enabled: gst.enabled !== false,
      validityMode: normalizeValidityMode(gst.validityMode),
      demoDays: Math.max(1, parseInt(gst.demoDays || whatsappData.demoDays, 10) || 7),
      hits: gstHits,
      planName: String(gst.planName || 'GST Demo').trim(),
      trialBalance: Math.max(0, parseFloat(gst.trialBalance !== undefined ? gst.trialBalance : gstHits))
    };

    const data = {
      whatsapp: whatsappData,
      sms: smsData,
      plan: planData,
      gst: gstData,
      // Top-level compatibility
      enabled: whatsappData.enabled,
      demoDays: whatsappData.demoDays,
      planName: whatsappData.planName,
      dailyLimit: whatsappData.dailyLimit,
      updatedAt: new Date().toISOString()
    };

    await saveSettingToDbAndFile('demo_setting', data, saveDemoSettingsFile);

    res.json({ success: true, message: 'सभी 4 सर्विसेज की डेमो सेटिंग्स सफलतापूर्वक सेव हो गईं!', settings: data, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 23. Admin: Manage EzyTM Accounts Pool (Rotation Pool)
const ezytmAccountService = require('./plan API/services/ezytmAccountService');

router.get(['/api/settings/ezytm', '/api/admin/ezytm-accounts', '/api/admin/plan-pool'], authRequired, adminRequired, async (req, res) => {
  try {
    const accounts = await ezytmAccountService.getAllAccounts();
    res.json({ success: true, accounts, data: accounts });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post(['/api/settings/ezytm', '/api/admin/ezytm-accounts', '/api/admin/plan-pool'], authRequired, adminRequired, async (req, res) => {
  try {
    const username = String(req.body.username || req.body.userId || '').trim();
    const password = String(req.body.password || '').trim();
    const label = req.body.label ? String(req.body.label).trim() : `Pool (${username})`;

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'User ID (Mobile No) and Password are required.' });
    }

    const account = await ezytmAccountService.addAccount({ username, password, label });
    res.json({ success: true, message: 'Pool Account added to rotation pool successfully!', account });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.all(['/api/settings/ezytm/:id/toggle', '/api/admin/ezytm-accounts/:id/toggle', '/api/admin/plan-pool/:id/toggle'], authRequired, adminRequired, async (req, res) => {
  try {
    const updated = await ezytmAccountService.toggleAccountStatus(req.params.id);
    res.json({ success: true, message: 'Pool Account status updated!', account: updated });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

router.delete(['/api/settings/ezytm/:id', '/api/admin/ezytm-accounts/:id', '/api/admin/plan-pool/:id'], authRequired, adminRequired, async (req, res) => {
  try {
    await ezytmAccountService.deleteAccount(req.params.id);
    res.json({ success: true, message: 'Pool Account removed from rotation pool.' });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

module.exports = { 
  router, 
  authRequired, 
  authenticateToken,
  adminRequired, 
  ensureAdminUser, 
  recordAdminWhatsAppSession, 
  getUserPlanFeatures,
  checkAndIncrementDailyUsage,
  refundDailyUsage,
  consumeServiceDemoHit,
  refundServiceDemoHit,
  isUserServiceOnDemo,
  getWhatsAppAllowedDevices,
  computeDemoExpiresAt,
  buildUserServiceDemoOverride,
  withUserQuotaLock,
  userQuotaLocks,
  sanitizeUser,
  getTodayDateIST,
  getDemoSettings,
  getSessionTokenTtlMs,
  generateApiTokenData,
  getApiIpSetting,
  getClientIp,
  isClientIpAllowed,
  getCandidateTokens,
  CONFIG_ADMIN_PHONE,
  CONFIG_ADMIN_DEFAULT_USER_ID,
  User, 
  WhatsAppSession, 
  Plan, 
  PlanPurchaseRequest,
  CompanySettings,
  ApiSettings,
  AppSettings
};