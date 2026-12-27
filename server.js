const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const { connection: dbConnection, connectPostgres } = require('./db');

dbConnection.on('connected', () => console.log('[PostgreSQL] Connected'));
dbConnection.on('open', () => console.log('[PostgreSQL] Connection open'));
dbConnection.on('disconnected', () => console.error('[PostgreSQL] Disconnected'));
dbConnection.on('error', (err) => console.error('[PostgreSQL] Connection error:', err?.name || 'Error', err?.message || err));


/* =========================================================
   BAILEYS ADMIN WHATSAPP BRIDGE
   ========================================================= */
try {
  const baileysModulePath = require.resolve('@whiskeysockets/baileys');
  const originalBaileys = require(baileysModulePath);
  const originalMakeWASocket = originalBaileys.default;
  const wrappedBaileys = Object.create(originalBaileys);

  function normalizeIndianWhatsAppNumber(value) {
    let digits = String(value ?? '').trim().replace(/\D/g, '');
    if (digits.startsWith('0091')) digits = digits.slice(4);
    if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
    if (digits.length === 10) return `91${digits}`;
    if (digits.length === 12 && digits.startsWith('91')) return digits;
    if (digits.length >= 10) return digits;
    throw new Error('Invalid WhatsApp mobile number: ' + value);
  }

  // Robust helper to send message through active Baileys socket with deduplication & retry safety
  async function sendAdminText(number, text, retries = 3) {
    const { messageDeduplicator } = require('./utils/messageDeduplicator');
    const digits = normalizeIndianWhatsAppNumber(number);
    const dedupKey = messageDeduplicator.generateKey('admin', digits, text);

    // Check if duplicate request is in-flight or recently completed
    const existing = messageDeduplicator.check(dedupKey);
    if (existing) {
      if (existing.status === 'completed' && existing.result) {
        console.log(`[Auth WhatsApp] Deduplicating admin message to ${digits} (already sent)`);
        return existing.result;
      }
      if (existing.status === 'in_flight' && existing.promise) {
        console.log(`[Auth WhatsApp] Waiting for in-flight admin send to ${digits}`);
        return await existing.promise;
      }
    }

    const opMessageId = messageDeduplicator.generateBaileysMessageId(dedupKey);

    const executeSend = async () => {
      let lastError = null;
      let socketWasAvailable = false;

      for (let attempt = 1; attempt <= retries; attempt++) {
        let current = global.__waAdminSocket;
        if (!current || typeof current.sendMessage !== 'function') {
          try {
            const { getSessionByPhoneOrUserId, sessions } = require('./userSessions');
            const adminPhone = process.env.ADMIN_PHONE ? String(process.env.ADMIN_PHONE).trim() : '';
            const match = adminPhone ? getSessionByPhoneOrUserId(adminPhone) : null;
            if (match?.session?.socket && match?.session?.status === 'connected') {
              current = match.session.socket;
              global.__waAdminSocket = current;
            } else {
              const fallbackUser = process.env.ADMIN_DEFAULT_USER_ID ? String(process.env.ADMIN_DEFAULT_USER_ID).trim() : '';
              if (fallbackUser) {
                const userS = sessions?.get(fallbackUser);
                if (userS?.socket && userS?.status === 'connected') {
                  current = userS.socket;
                  global.__waAdminSocket = current;
                }
              }
            }
          } catch (e) {}
        }

        if (current && typeof current.sendMessage === 'function') {
          socketWasAvailable = true;
          try {
            const jid = `${digits}@s.whatsapp.net`;
            // Pass deterministic messageId so WhatsApp server deduplicates if packet arrived
            const result = await current.sendMessage(jid, { text: String(text) }, { messageId: opMessageId });
            console.log(`[Auth WhatsApp] Message sent successfully to ${digits} (id: ${opMessageId})`);
            return result;
          } catch (error) {
            lastError = error;
            console.error(`[Auth WhatsApp] Attempt ${attempt}/${retries} failed:`, error?.message || error);
          }
        } else {
          console.warn(`[Auth WhatsApp] Attempt ${attempt}/${retries}: Admin socket not available (socket=${!!current}, sendMessage=${typeof current?.sendMessage})`);
        }

        if (attempt < retries) {
          console.log(`[Auth WhatsApp] Waiting 2s before retry (${attempt}/${retries})...`);
          await new Promise(res => setTimeout(res, 2000));
        }
      }

      // If the socket was available but sending failed, throw the actual error
      if (socketWasAvailable && lastError) {
        console.error('[Auth WhatsApp] All retries exhausted. Last error:', lastError?.message || lastError);
        throw new Error(`WhatsApp message भेजने में error: ${lastError?.message || 'Unknown error'}`);
      }

      throw new Error('Admin WhatsApp अभी connected नहीं है। कृपया कुछ देर, फिर प्रयास करें।');
    };

    const sendPromise = executeSend();
    messageDeduplicator.setInFlight(dedupKey, sendPromise, opMessageId);
    return await sendPromise;
  }

  global.__waSendAdminText = sendAdminText;
  console.log('[Baileys bridge] Admin send text helper initialized');
} catch (error) {
  console.error('[Baileys bridge] Setup failed:', error?.message || error);
}

const { router: authRouter, ensureAdminUser, authRequired, adminRequired } = require('./auth');
const cors = require('cors');

let botApp = null;
let botStartup = null;
const originalListen = express.application.listen;
express.application.listen = function (...args) {
  botApp = this;
  const lastArg = args[args.length - 1];
  if (typeof lastArg === 'function') botStartup = lastArg;
  return { close(callback) { if (typeof callback === 'function') callback(); } };
};

let indexModule = null;
try { 
  indexModule = require('./index'); 
} finally { 
  express.application.listen = originalListen; 
}

if (!botApp && indexModule) {
  botApp = indexModule.app || (typeof indexModule === 'function' ? indexModule : null);
  if (!botStartup && typeof indexModule.startBot === 'function') {
    botStartup = indexModule.startBot;
  }
}
if (!botApp) throw new Error('WhatsApp backend app could not be loaded from index.js');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY || 1);

// Strict CORS Configuration
const defaultAllowedOrigins = [
  'https://services.easyrechargesolution.com',
  'https://local-whatsapp-eq4i.onrender.com',
  'https://wp.easyrechargesolution.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173'
];

const envAllowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

const allowedOrigins = Array.from(new Set([...defaultAllowedOrigins, ...envAllowedOrigins]));

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/$/, '');
  if (allowedOrigins.some(ao => ao.replace(/\/$/, '') === normalized)) {
    return true;
  }
  if (process.env.RENDER_EXTERNAL_URL && normalized === process.env.RENDER_EXTERNAL_URL.trim().replace(/\/$/, '')) {
    return true;
  }
  if (process.env.APP_URL && normalized === process.env.APP_URL.trim().replace(/\/$/, '')) {
    return true;
  }
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized)) {
    return true;
  }
  return false;
};

const corsOptions = {
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Api-Token']
};
app.use(cors(corsOptions));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(self), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' data: blob:; connect-src 'self' ws: wss: https:; frame-ancestors 'self';"
  );
  res.removeHeader('X-Powered-By');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));
const cron = require('node-cron');

/* =========================================================
   AUTO-PING / KEEP-ALIVE SYSTEM (PREVENT RENDER SLEEP)
========================================================= */

const autoPingStats = {
  enabled: true,
  url: '',
  intervalMinutes: 5,
  cronSchedule: '*/5 * * * *',
  lastPingTime: null,
  lastPingStatus: null,
  totalPings: 0,
  failures: 0
};

function getAutoPingUrl() {
  if (process.env.AUTOPING_URL) return process.env.AUTOPING_URL.trim();
  if (process.env.APP_URL) return `${process.env.APP_URL.trim().replace(/\/$/, '')}/ping`;
  if (process.env.RENDER_EXTERNAL_URL) return `${process.env.RENDER_EXTERNAL_URL.trim().replace(/\/$/, '')}/ping`;
  return 'https://services.easyrechargesolution.com/ping';
}

function getAutoPingCandidates() {
  const candidates = [];
  if (process.env.AUTOPING_URL) candidates.push(process.env.AUTOPING_URL.trim());
  candidates.push('https://services.easyrechargesolution.com/ping');
  if (process.env.APP_URL) candidates.push(`${process.env.APP_URL.trim().replace(/\/$/, '')}/ping`);
  if (process.env.RENDER_EXTERNAL_URL) candidates.push(`${process.env.RENDER_EXTERNAL_URL.trim().replace(/\/$/, '')}/ping`);
  candidates.push(`http://127.0.0.1:${PORT}/ping`);
  return Array.from(new Set(candidates.filter(Boolean)));
}

async function performAutoPing() {
  const candidates = getAutoPingCandidates();
  autoPingStats.url = candidates[0] || getAutoPingUrl();
  autoPingStats.totalPings += 1;
  const started = Date.now();
  let lastErr = null;

  for (const pingUrl of candidates) {
    try {
      const res = await fetch(pingUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'WA-Control-AutoPing-Cron/1.0 (Keep-Alive)'
        },
        signal: AbortSignal.timeout(15000)
      });
      const elapsed = Date.now() - started;
      autoPingStats.url = pingUrl;
      autoPingStats.lastPingTime = new Date().toISOString();
      autoPingStats.lastPingStatus = `${res.status} ${res.statusText} (${elapsed}ms)`;
      console.log(`[AutoPing Cron] Keep-Alive Ping -> ${pingUrl} [${autoPingStats.lastPingStatus}]`);
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  autoPingStats.failures += 1;
  autoPingStats.lastPingTime = new Date().toISOString();
  autoPingStats.lastPingStatus = `Error: ${lastErr ? lastErr.message : 'All candidates failed'}`;
  console.warn('[AutoPing Cron] Keep-Alive Ping failed across candidates:', autoPingStats.lastPingStatus);
}

function startAutoPing() {
  const minutes = Math.max(1, Number(process.env.AUTOPING_INTERVAL_MINUTES || 5));
  const cronSchedule = process.env.AUTOPING_CRON_SCHEDULE || `*/${minutes} * * * *`;
  autoPingStats.intervalMinutes = minutes;
  autoPingStats.cronSchedule = cronSchedule;
  autoPingStats.url = getAutoPingUrl();

  console.log(`[AutoPing] Render Keep-Alive active. Registered cron job "${cronSchedule}" to ping ${autoPingStats.url}`);

  // Initial warmup ping after 15 seconds
  setTimeout(performAutoPing, 15000);

  // Setup cronjob with node-cron
  if (cron.validate(cronSchedule)) {
    cron.schedule(cronSchedule, () => {
      performAutoPing();
    });
    console.log(`[AutoPing] node-cron active on schedule: "${cronSchedule}"`);
  } else {
    console.warn(`[AutoPing] Invalid cron schedule "${cronSchedule}", falling back to setInterval (${minutes}m)`);
    setInterval(performAutoPing, minutes * 60 * 1000);
  }
}


const distPath = path.join(__dirname, 'whatsapp-dashboard', 'dist');
const websitePath = fs.existsSync(path.join(__dirname, 'frontend design', 'WP-UI-design-main', 'index.html'))
  ? path.join(__dirname, 'frontend design', 'WP-UI-design-main')
  : path.join(__dirname, 'frontend design');

app.get('/ping', (req, res) => {
  res.status(200).json({
    status: 'alive',
    message: 'OK - Alive',
    serverTime: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    autoping: {
      enabled: autoPingStats.enabled,
      interval: `${autoPingStats.intervalMinutes}m`,
      lastPingTime: autoPingStats.lastPingTime,
      lastPingStatus: autoPingStats.lastPingStatus,
      totalPings: autoPingStats.totalPings
    }
  });
});

app.get('/api/system/autoping', authRequired, adminRequired, (req, res) => {
  res.json({
    success: true,
    stats: autoPingStats,
    targetUrl: getAutoPingUrl()
  });
});

app.post('/api/system/autoping/trigger', authRequired, adminRequired, async (req, res) => {
  await performAutoPing();
  res.json({
    success: true,
    stats: autoPingStats
  });
});

// 1. Serve static files from React dashboard (priority) and marketing assets
app.use(express.static(distPath, { index: false }));
app.use(express.static(websitePath, { index: false }));

// 2. Marketing website subpages (privacy, refund, security, terms)
const marketingSubpages = ['privacy', 'refund', 'security', 'terms'];
marketingSubpages.forEach(sp => {
  app.get(`/${sp}`, (req, res) => {
    const cleanPath = req.originalUrl.split('?')[0];
    if (!cleanPath.endsWith('/')) {
      const query = req.url.slice(req.path.length);
      return res.redirect(301, `/${sp}/${query}`);
    }
    const file = path.join(websitePath, sp, 'index.html');
    if (fs.existsSync(file)) return res.sendFile(file);
    const indexPath = path.join(distPath, 'index.html');
    return res.sendFile(indexPath);
  });
});

// 2.5 Tools direct downloads & userscript install routes
app.get(['/install-sync', '/install', '/tools/install'], (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="hi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>iHacker Auto-Sync 1-Click Install</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #fff; text-align: center; padding: 40px 20px; }
    .card { max-width: 450px; margin: 0 auto; background: #1e293b; border-radius: 16px; padding: 30px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); border: 1px solid #334155; }
    h2 { color: #38bdf8; margin-top: 0; }
    p { color: #94a3b8; font-size: 15px; line-height: 1.5; }
    .btn { display: block; background: #16a34a; color: #fff; text-decoration: none; font-size: 18px; font-weight: bold; padding: 18px; border-radius: 12px; margin: 25px 0 10px; box-shadow: 0 4px 15px rgba(22,163,74,0.4); }
    .badge { display: inline-block; background: #3b82f6; color: #fff; padding: 4px 10px; border-radius: 20px; font-size: 12px; margin-bottom: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">Version 1.3 (HttpOnly Supported)</span>
    <h2>iHacker Auto-Sync</h2>
    <p>नीचे दिए गए हरे बटन पर टैप करें। Tampermonkey खुद खुल जाएगा और <b>Update / Install</b> का विकल्प दिखाएगा।</p>
    <a href="/ihacker-auto-sync.user.js" class="btn">🚀 यहाँ टैप करके अपडेट करें</a>
    <p style="font-size: 13px; color: #64748b; margin-top: 20px;">इंस्टॉल होने के बाद ihacker.in/phonelookup/ खोलें।</p>
  </div>
</body>
</html>`);
});

app.get(['/tools/ihacker-auto-sync.user.js', '/ihacker-auto-sync.user.js'], (req, res) => {
  res.setHeader('Content-Type', 'text/javascript');
  res.sendFile(path.join(__dirname, 'tools', 'ihacker-auto-sync.user.js'));
});
app.get(['/tools/ihacker-extension.zip', '/ihacker-extension.zip'], (req, res) => {
  res.sendFile(path.join(__dirname, 'tools', 'ihacker-auto-sync-extension.zip'));
});

// 3. Main home page (React Multi-Service 3D Portal)
app.get(['/', '/index.html'], (req, res) => {
  const reactIndex = path.join(distPath, 'index.html');
  if (fs.existsSync(reactIndex)) return res.sendFile(reactIndex);
  const homeFile = path.join(websitePath, 'index.html');
  return res.sendFile(homeFile);
});

// 4. API and backend routers
app.use('/api/settings/company', express.json({ limit: '15mb' }));
app.use('/api/user/settings/auto-image', express.json({ limit: '15mb' }));
app.use(authRouter);
app.use(require('./smsRouter'));
app.use(require('./voiceRouter'));
app.use(require('./planRouter'));
app.use(require('./gstRouter'));
app.use(botApp);

// Direct Download Route for ERS SMS Gateway Android App APK
app.get(['/download/ERS-SMS-Gateway.apk', '/downloads/ERS-SMS-Gateway.apk', '/api/sms/download-apk'], (req, res) => {
  const possiblePaths = [
    path.join(__dirname, 'whatsapp-dashboard', 'public', 'downloads', 'ERS-SMS-Gateway.apk'),
    path.join(__dirname, 'whatsapp-dashboard', 'dist', 'downloads', 'ERS-SMS-Gateway.apk'),
    path.join(__dirname, 'mobile SMS app', 'ERS-SMS-Gateway.apk')
  ];
  for (const apkPath of possiblePaths) {
    if (fs.existsSync(apkPath)) {
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="ERS-SMS-Gateway.apk"');
      return res.sendFile(apkPath);
    }
  }
  return res.status(404).json({ success: false, message: 'ERS-SMS-Gateway.apk file not found on server.' });
});

// 5. React Dashboard SPA fallback (/login, /signup, /dashboard, /subscription, /admin, etc.)
app.use((req, res, next) => {
  if (
    req.method === 'GET' &&
    !req.path.startsWith('/api/') &&
    !req.path.startsWith('/media') &&
    !req.path.startsWith('/send-text') &&
    req.path !== '/ping'
  ) {
    const ext = path.extname(req.path);
    if (ext && ext !== '.html') {
      return next();
    }
    const indexPath = path.join(distPath, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
  }
  next();
});

// 5. Centralized Express Error Handling Middleware
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  console.error(`[Express Error] [${req.method} ${req.originalUrl || req.path}] [Status ${status}]:`, err.message || err);

  if (res.headersSent) {
    return next(err);
  }

  const isClientError = status >= 400 && status < 500;
  const safeMessage = isClientError 
    ? (err.message || 'अमान्य अनुरोध (Bad Request)')
    : 'आंतरिक सर्वर त्रुटि (Internal Server Error)। कृपया कुछ देर बाद प्रयास करें।';

  res.status(status).json({
    success: false,
    message: safeMessage
  });
});

// Global Process Unhandled Promise Rejection & Uncaught Exception Handlers
process.on('unhandledRejection', (reason) => {
  const errMsg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  console.error('[Process] Unhandled Promise Rejection:', errMsg);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err?.stack || err?.message || err);
});

const PORT = process.env.PORT || 10000;
const DATABASE_URL = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.MONGO_URI || '').trim();

async function startServer() {
  if (!DATABASE_URL) {
    console.error('FATAL: DATABASE_URL (or POSTGRES_URL) is not configured.');
    process.exit(1);
  }

  const encryptionKey = process.env.SESSION_ENCRYPTION_KEY ? String(process.env.SESSION_ENCRYPTION_KEY).trim() : '';
  if (!encryptionKey || encryptionKey.length < 16) {
    console.error('FATAL: SESSION_ENCRYPTION_KEY is missing or too short (min 16 chars). Required for secure WhatsApp credentials storage.');
    process.exit(1);
  }

  try {
    await connectPostgres(DATABASE_URL);

    console.log('PostgreSQL Connected Successfully');
    try {
      const { initSchema, syncFromPostgres } = require('./utils/smsDb');
      if (typeof initSchema === 'function') initSchema();
      if (typeof syncFromPostgres === 'function') {
        await syncFromPostgres();
      }
    } catch (smsSyncErr) {
      console.warn('[SMS Gateway] PostgreSQL sync notice:', smsSyncErr.message);
    }
    await ensureAdminUser();
    try {
      const { migrateUnencryptedSessionAuth } = require('./pgAuthState');
      await migrateUnencryptedSessionAuth();
    } catch (migAuthErr) {
      console.warn('[SessionAuth] Encryption migration warning:', migAuthErr.message);
    }
    try {
      const { initPostgresDataSync, initMongoDataSync } = require('./index');
      const syncFn = initPostgresDataSync || initMongoDataSync;
      if (typeof syncFn === 'function') {
        await syncFn();
      }
    } catch (syncErr) {
      console.warn('[Server] Data sync warning:', syncErr.message);
    }
    try {
      const { mediaStorage } = require('./mediaStorage');
      await mediaStorage.syncLocalDiskToDatabase();
    } catch (mediaSyncErr) {
      console.warn('[Server] Media sync warning:', mediaSyncErr.message);
    }

    const serverInstance = app.listen(PORT, '0.0.0.0', () => {
      console.log(`Unified Server running and listening on 0.0.0.0:${PORT}`);

      // Attach SMS WebSocket Gateway for Android Mobile App
      try {
        const smsRouterMod = require('./smsRouter');
        if (typeof smsRouterMod.initSmsWebSocket === 'function') {
          smsRouterMod.initSmsWebSocket(serverInstance);
          console.log(`[SMS Gateway] WebSocket server mounted on port ${PORT}`);
        }
      } catch (wsErr) {
        console.warn('[SMS Gateway] WebSocket mount warning:', wsErr.message);
      }

      if (botStartup) {
        try { botStartup(); } catch (err) { console.error('WhatsApp bot startup failed:', err); }
      }
      try {
        const { restoreAllSessions, startUserSessionWatchdog } = require('./userSessions');
        restoreAllSessions().catch(e => console.error('[UserSessions] Restore error:', e));
        if (typeof startUserSessionWatchdog === 'function') {
          startUserSessionWatchdog();
        }
      } catch (err) {
        console.error('[UserSessions] Load error:', err);
      }
      // Start Auto-Ping keep-alive to keep Render awake 24/7
      try {
        startAutoPing();
      } catch (pingErr) {
        console.error('[AutoPing] Initialization error:', pingErr);
      }
    });
  } catch (err) {
    console.error('FATAL: PostgreSQL connection failed:', err?.message || err);
    process.exit(1);
  }
}

startServer();