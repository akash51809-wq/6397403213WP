const {
    default: makeWASocket,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    Browsers
} = require('@whiskeysockets/baileys');
const { usePgAuthState, clearSessionCache, getLinkedSessionInfo, isSessionLinked } = require('./pgAuthState');
const { isWsOpen, isSocketReady, getFastBaileysVersion, invalidateBaileysVersionCache } = require('./utils/waSocketHelper');

const { Boom } = require('@hapi/boom');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const express = require('express');
const cors = require('cors');
const { 
    authRequired, 
    adminRequired, 
    getUserPlanFeatures, 
    checkAndIncrementDailyUsage,
    getTodayDateIST,
    CONFIG_ADMIN_PHONE, 
    CONFIG_ADMIN_DEFAULT_USER_ID 
} = require('./auth');
const { connection: dbConnection } = require('./db');

const MessageReportModel = require('./models/MessageReport');
const IncomingMessageModel = require('./models/IncomingMessage');
const ContactModel = require('./models/Contact');
const ApiSettingsModel = require('./models/ApiSettings');
const { generateTTS, generateWhatsAppVoiceNote } = require('./ttsHelper');
const { messageDeduplicator } = require('./utils/messageDeduplicator');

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

// Security Headers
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

// Standard secure limits: 1MB default JSON / Form limit (replaces 100MB open limit)
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));

// Dedicated body parser for attachments (up to 15MB)
const attachmentBodyParser = express.json({ limit: '15mb' });

const fs = require('fs');
const path = require('path');

// Protected Persistent Media Storage Architecture
const { mediaStorage, MEDIA_DIR, inferMimeType, sanitizeFilename } = require('./mediaStorage');

// Media Storage Route: allows auto_img and company assets preview, protects against path traversal & restores from persistent DB
app.get('/media/:filename', async (req, res, next) => {
    try {
        const rawFilename = String(req.params.filename || '').trim();
        if (!rawFilename || rawFilename.includes('\0') || rawFilename.includes('..') || rawFilename.includes('/') || rawFilename.includes('\\')) {
            return res.status(400).json({ success: false, message: 'Invalid media filename parameter.' });
        }
        const safeFilename = sanitizeFilename(rawFilename);
        if (!safeFilename || safeFilename.includes('..')) {
            return res.status(400).json({ success: false, message: 'Invalid media filename parameter.' });
        }

        // Get media file from local cache or restore from PostgreSQL persistent store
        const media = await mediaStorage.getMedia(safeFilename);
        if (!media.found || !media.filePath) {
            return res.status(404).json({ success: false, message: 'Media file not found.' });
        }

        // Existing required public assets: company branding (logo, favicon, banner) for unauthenticated UI
        if (safeFilename.startsWith('company_')) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            if (media.mimetype) res.setHeader('Content-Type', media.mimetype);
            return res.sendFile(media.filePath);
        }

        // All user-generated sensitive media requires authentication + ownership validation
        return authRequired(req, res, async () => {
            // Admins have access to all media files
            if (req.user && req.user.role === 'admin') {
                if (media.mimetype) res.setHeader('Content-Type', media.mimetype);
                return res.sendFile(media.filePath);
            }

            // Check if user owns this media file
            const userId = req.user?.userId;
            let isOwner = false;

            // If media DB record has ownerUserId
            if (media.ownerUserId && String(media.ownerUserId) === String(userId)) {
                isOwner = true;
            }

            // 1. Check in user's autoSendImage configuration
            if (!isOwner && req.user?.autoSendImage?.imageUrl && String(req.user.autoSendImage.imageUrl).includes(safeFilename)) {
                isOwner = true;
            }

            // 2. Check in user's incoming/outgoing messages
            if (!isOwner) {
                const userMessages = getIncomingMessages(req.user);
                isOwner = userMessages.some(m => 
                    (m.mediaUrl && m.mediaUrl.includes(safeFilename)) || 
                    (m.fileName && m.fileName === safeFilename)
                );
            }

            // 3. Check in Database models (IncomingMessageModel, MessageReportModel, PlanPurchaseRequest)
            if (!isOwner && dbConnection.readyState === 1 && userId) {
                try {
                    const matchMsg = await IncomingMessageModel.exists({
                        ownerUserId: userId,
                        $or: [
                            { mediaUrl: new RegExp(safeFilename) },
                            { fileName: safeFilename }
                        ]
                    });
                    if (matchMsg) isOwner = true;

                    if (!isOwner) {
                        const matchReport = await MessageReportModel.exists({
                            ownerUserId: userId,
                            message: new RegExp(safeFilename)
                        });
                        if (matchReport) isOwner = true;
                    }

                    if (!isOwner) {
                        const { PlanPurchaseRequest } = require('./db');
                        const matchPlan = await PlanPurchaseRequest.exists({
                            userId: userId,
                            screenshot: new RegExp(safeFilename)
                        });
                        if (matchPlan) isOwner = true;
                    }
                } catch (dbCheckErr) {
                    console.warn('[Media Security] Ownership DB check notice:', dbCheckErr.message);
                }
            }

            if (!isOwner) {
                return res.status(403).json({
                    success: false,
                    message: 'सुरक्षा उल्लंघन: आपके पास इस मीडिया फ़ाइल को एक्सेस करने की अनुमति नहीं है।'
                });
            }

            if (media.mimetype) res.setHeader('Content-Type', media.mimetype);
            return res.sendFile(media.filePath);
        });
    } catch (err) {
        console.error('Media fetch error:', err.message);
        return res.status(500).json({ success: false, message: 'Error retrieving media file.' });
    }
});

// Global Group Metadata Cache
const groupMetaCache = new Map();

// Server-Sent Events (SSE) clients map: res -> user object
const sseClients = new Map();

function broadcastIncomingEvent(type, data, ownerUserId = null, sessionPhone = null) {
    const payload = `data: ${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n\n`;
    const targetOwner = ownerUserId ? String(ownerUserId).toUpperCase() : null;

    for (const [clientRes, user] of sseClients.entries()) {
        try {
            if (!user) continue;

            const isClientAdmin = user.role === 'admin' || String(user.userId || '').toUpperCase() === 'ADMIN';

            if (targetOwner === 'ADMIN') {
                if (isClientAdmin) clientRes.write(payload);
            } else if (targetOwner) {
                if (String(user.userId || '') === String(ownerUserId)) {
                    clientRes.write(payload);
                }
            } else if (sessionPhone && user.mobile && String(sessionPhone).includes(String(user.mobile).slice(-10))) {
                clientRes.write(payload);
            } else if (!targetOwner && !sessionPhone) {
                // Global event without target owner
                clientRes.write(payload);
            }
        } catch {
            sseClients.delete(clientRes);
        }
    }
}

const PORT = process.env.PORT || 3001;

let sock = null;
let latestQR = null;
let connectionStatus = 'waiting';
let connectedNumber = null;
let lastConnectedTime = new Date().toISOString();

// Per-user queue architecture for fair processing and DoS / OOM protection
const userQueues = new Map(); // userId -> Array of jobs
const userSendingState = new Map(); // userId -> boolean (isSending)
const activeJobsMap = new Map(); // jobId -> job (for /api/send-status/:jobId)
const MAX_USER_QUEUE_JOBS = 50; // max queued jobs per user
const MAX_USER_QUEUED_RECIPIENTS = 500; // max queued recipient phone numbers per user
const MAX_GLOBAL_QUEUED_JOBS = 500; // global RAM protection limit

let sendingQueue = []; // backward-compatibility reference

/* =========================================================
   REPORTS STORAGE (POSTGRESQL AS PRIMARY WITH JSON BACKUP)
========================================================= */

// ── Cache size constants ──────────────────────────────────────────────────────
// These are RAM guards for the hot in-memory caches.
// PostgreSQL holds the FULL dataset — records beyond these limits are never deleted,
// they are just not kept in memory and are fetched from DB on demand via pagination.
const MAX_INCOMING_CACHE = 5000;  // max messages kept in incomingMessagesCache
const MAX_REPORTS_CACHE  = 5000;  // max reports loaded into messageReportsCache on startup
// ─────────────────────────────────────────────────────────────────────────────

const REPORTS_FILE = path.join(__dirname, 'message_reports.json');
let messageReportsCache = null;
let isPostgresDataSynced = false;
let apiSettingsCache = null;

let reportsSaveTimer = null;
function persistMessageReports() {
    if (reportsSaveTimer) clearTimeout(reportsSaveTimer);
    reportsSaveTimer = setTimeout(() => {
        try {
            if (messageReportsCache) {
                fs.writeFileSync(REPORTS_FILE, JSON.stringify(messageReportsCache.slice(0, 5000), null, 2), 'utf-8');
            }
        } catch (e) {
            console.warn('[persistMessageReports] Local file write warning:', e.message);
        }
    }, 1500);
}

async function initPostgresDataSync() {
    if (dbConnection.readyState !== 1 || isPostgresDataSynced) return;
    try {
        console.log('[PostgreSQL Data Sync] Initializing PostgreSQL persistence for reports, messages, contacts, and settings...');

        // 1. Sync Message Reports
        const reportCount = await MessageReportModel.countDocuments();
        if (reportCount === 0 && fs.existsSync(REPORTS_FILE)) {
            try {
                const data = fs.readFileSync(REPORTS_FILE, 'utf-8');
                const list = JSON.parse(data || '[]');
                if (list.length > 0) {
                    const ops = list.filter(r => r && r.id).map(r => ({
                        updateOne: {
                            filter: { id: r.id },
                            update: { $set: r },
                            upsert: true
                        }
                    }));
                    if (ops.length > 0) {
                        await MessageReportModel.bulkWrite(ops, { ordered: false });
                        console.log(`[PostgreSQL Data Sync] Migrated ${ops.length} message reports from JSON to PostgreSQL.`);
                    }
                }
            } catch (err) {
                console.warn('[PostgreSQL Data Sync] Message reports migration warning:', err.message);
            }
        }
        // Seed hot cache with the most recent MAX_REPORTS_CACHE records.
        // Older records are NOT deleted — they remain in PostgreSQL and are queried on demand.
        const dbReports = await MessageReportModel.find().sort({ date: -1 }).limit(MAX_REPORTS_CACHE).lean();
        messageReportsCache = dbReports;

        // 2. Sync Incoming Messages
        const msgCount = await IncomingMessageModel.countDocuments();
        if (msgCount === 0 && fs.existsSync(INCOMING_FILE)) {
            try {
                const data = fs.readFileSync(INCOMING_FILE, 'utf-8');
                const list = JSON.parse(data || '[]');
                if (list.length > 0) {
                    const ops = list.filter(m => m && m.id).map(m => ({
                        updateOne: {
                            filter: { id: m.id },
                            update: { $set: m },
                            upsert: true
                        }
                    }));
                    if (ops.length > 0) {
                        await IncomingMessageModel.bulkWrite(ops, { ordered: false });
                        console.log(`[PostgreSQL Data Sync] Migrated ${ops.length} incoming messages from JSON to PostgreSQL.`);
                    }
                }
            } catch (err) {
                console.warn('[PostgreSQL Data Sync] Incoming messages migration warning:', err.message);
            }
        }
        // Seed hot cache with the most recent MAX_INCOMING_CACHE messages.
        // Older messages are NOT deleted — they remain in PostgreSQL for history sync and pagination.
        const dbIncoming = await IncomingMessageModel.find().sort({ timestamp: -1 }).limit(MAX_INCOMING_CACHE).lean();
        if (dbIncoming.length > 0) {
            incomingMessagesCache = dbIncoming;
        }

        // 3. Sync Contacts
        const contactCount = await ContactModel.countDocuments();
        if (contactCount === 0 && fs.existsSync(CONTACTS_FILE)) {
            try {
                const raw = fs.readFileSync(CONTACTS_FILE, 'utf-8');
                const list = JSON.parse(raw || '[]');
                if (list.length > 0) {
                    const ops = list.filter(c => c && c.id).map(c => ({
                        updateOne: {
                            filter: { id: c.id },
                            update: { $set: c },
                            upsert: true
                        }
                    }));
                    if (ops.length > 0) {
                        await ContactModel.bulkWrite(ops, { ordered: false });
                        console.log(`[PostgreSQL Data Sync] Migrated ${ops.length} contacts from JSON to PostgreSQL.`);
                    }
                }
            } catch (err) {
                console.warn('[PostgreSQL Data Sync] Contacts migration warning:', err.message);
            }
        }
        const dbContacts = await ContactModel.find().lean();
        for (const c of dbContacts) {
            if (c && c.id) {
                contactsMap.set(c.id, c);
                const clean = c.id.split('@')[0];
                if (clean) contactsMap.set(clean, c);
                if (c.lid && c.phone) {
                    lidReverseCache.set(c.lid.replace(/@lid$/, ''), c.phone);
                }
            }
        }

        // 4. Sync API Settings
        const apiSettingsDoc = await ApiSettingsModel.findOne({ key: 'default' }).lean();
        if (apiSettingsDoc) {
            apiSettingsCache = apiSettingsDoc;
        } else if (fs.existsSync(API_SETTINGS_FILE)) {
            try {
                const data = fs.readFileSync(API_SETTINGS_FILE, 'utf-8');
                const parsed = JSON.parse(data || '{}');
                if (Object.keys(parsed).length > 0) {
                    await ApiSettingsModel.findOneAndUpdate({ key: 'default' }, { $set: { ...parsed, key: 'default' } }, { upsert: true });
                    apiSettingsCache = parsed;
                    console.log('[PostgreSQL Data Sync] Migrated API settings from JSON to PostgreSQL.');
                }
            } catch {}
        }

        // 5. Sync Company Settings
        try {
            const { CompanySettings } = require('./db');
            const compDoc = await CompanySettings.findOne({ key: 'company' }).lean();
            const COMPANY_SETTINGS_FILE = path.join(__dirname, 'company_settings.json');
            if (!compDoc && fs.existsSync(COMPANY_SETTINGS_FILE)) {
                const compData = fs.readFileSync(COMPANY_SETTINGS_FILE, 'utf-8');
                const parsedComp = JSON.parse(compData || '{}');
                if (Object.keys(parsedComp).length > 0) {
                    await CompanySettings.findOneAndUpdate(
                        { key: 'company' },
                        { $set: { ...parsedComp, key: 'company' } },
                        { upsert: true }
                    );
                    console.log('[PostgreSQL Data Sync] Migrated company settings from JSON to PostgreSQL.');
                }
            }
        } catch (compErr) {
            console.warn('[PostgreSQL Data Sync] Company settings sync warning:', compErr.message);
        }

        isPostgresDataSynced = true;
        console.log('[PostgreSQL Data Sync] All database data successfully synced with PostgreSQL.');
    } catch (err) {
        console.error('[PostgreSQL Data Sync] Error:', err.message);
    }
}

// Backward-compatibility alias
const initMongoDataSync = initPostgresDataSync;

if (dbConnection.readyState === 1) {
    initPostgresDataSync();
}
dbConnection.on('connected', () => {
    initPostgresDataSync();
});

function getMessageReports(user = null) {
    try {
        let list = [];
        if (messageReportsCache && messageReportsCache.length > 0) {
            list = [...messageReportsCache];
        } else if (fs.existsSync(REPORTS_FILE)) {
            const data = fs.readFileSync(REPORTS_FILE, 'utf-8');
            list = JSON.parse(data || '[]');
        }

        // Only include system sent messages (Panel / API / Bulk / Group / Campaign / TTS)
        // Strictly exclude mobile phone direct messages or un-sourced history syncs
        const VALID_SYSTEM_SOURCES = ['web', 'api', 'group', 'campaign', 'schedule', 'scheduler', 'panel', 'bulk', 'tts'];
        list = list.filter(r => r && r.source && VALID_SYSTEM_SOURCES.includes(String(r.source).toLowerCase()) && r.source !== 'direct');

        list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

        if (!user || user.role === 'admin') {
            return list;
        }

        const userMobile10 = user.mobile ? String(user.mobile).replace(/\D/g, '').slice(-10) : '';
        const userUsername = user.username ? String(user.username).toLowerCase() : '';
        const userId = user.userId || user.id || user._id;

        let userConnectedNum10 = '';
        try {
            const { getUserSession } = require('./userSessions');
            const sess = getUserSession(userId);
            if (sess && sess.connectedNumber) {
                userConnectedNum10 = String(sess.connectedNumber).replace(/\D/g, '').slice(-10);
            }
        } catch {}

        return list.filter(r => {
            if (r.ownerUserId && (r.ownerUserId === userId || r.ownerUserId === user.userId || r.ownerUserId === userUsername)) return true;
            const sClean = r.session ? String(r.session).replace(/\D/g, '').slice(-10) : '';
            const fClean = r.from ? String(r.from).replace(/\D/g, '').slice(-10) : '';
            if (userMobile10 && (sClean === userMobile10 || fClean === userMobile10)) return true;
            if (userConnectedNum10 && (sClean === userConnectedNum10 || fClean === userConnectedNum10)) return true;
            return false;
        });
    } catch (e) {
        console.error('Error reading message reports:', e);
        return [];
    }
}

function appendMessageReport(record) {
    try {
        if (!record || !record.id) return;

        // 1. Save permanently to PostgreSQL as primary persistent store
        if (dbConnection.readyState === 1) {
            MessageReportModel.findOneAndUpdate(
                { id: record.id },
                { $set: record },
                { upsert: true, new: true }
            ).catch(mErr => console.warn('[PostgreSQL] MessageReport save warning:', mErr.message));
        }

        // 2. Update in-memory cache for instant real-time access
        if (!messageReportsCache) messageReportsCache = [];
        const existingIdx = messageReportsCache.findIndex(r => r.id === record.id);
        if (existingIdx >= 0) {
            messageReportsCache[existingIdx] = { ...messageReportsCache[existingIdx], ...record };
        } else {
            messageReportsCache.unshift(record);
        }
        if (messageReportsCache.length > MAX_REPORTS_CACHE) {
            // Evict oldest from RAM — the record is permanently stored in PostgreSQL
            messageReportsCache = messageReportsCache.slice(0, MAX_REPORTS_CACHE);
        }

        // 3. Debounced fallback write to local JSON file
        persistMessageReports();
    } catch (e) {
        console.error('Error appending message report:', e);
    }
}

/* =========================================================
   LID RESOLUTION & CONTACTS STORE
========================================================= */

const lidReverseCache = new Map();

function getPhoneNumberFromLid(lid) {
    if (!lid) return null;
    const cleanLid = String(lid).replace(/@lid$/, '').split(':')[0];
    if (lidReverseCache.has(cleanLid)) {
        return lidReverseCache.get(cleanLid);
    }
    return null;
}

function resolveJidAndNumber(jid, altJid = null) {
    if (!jid) return { jid: '', number: '' };

    if (altJid && altJid.endsWith('@s.whatsapp.net')) {
        const num = altJid.split('@')[0].split(':')[0];
        return { jid: `${num}@s.whatsapp.net`, number: num };
    }

    if (jid.endsWith('@g.us')) {
        const num = jid.split('@')[0].split(':')[0];
        return { jid: `${num}@g.us`, number: num };
    }

    if (jid.endsWith('@lid')) {
        const phone = getPhoneNumberFromLid(jid);
        if (phone) {
            return { jid: `${phone}@s.whatsapp.net`, number: phone };
        }
    }

    const num = jid.split('@')[0].split(':')[0];
    const domain = jid.includes('@') ? jid.split('@') : 's.whatsapp.net';
    return { jid: `${num}@${domain}`, number: num };
}

const CONTACTS_FILE = path.join(__dirname, 'contacts_store.json');
const contactsMap = new Map();

function loadContacts() {
    try {
        if (fs.existsSync(CONTACTS_FILE)) {
            const raw = fs.readFileSync(CONTACTS_FILE, 'utf-8');
            const list = JSON.parse(raw || '[]');
            for (const c of list) {
                if (c && c.id) {
                    contactsMap.set(c.id, c);
                    const clean = c.id.split('@')[0];
                    if (clean) contactsMap.set(clean, c);
                    if (c.lid && c.phone) {
                        lidReverseCache.set(c.lid.replace(/@lid$/, ''), c.phone);
                    }
                }
            }
        }
    } catch (e) {
        console.error('Error loading contacts:', e.message);
    }
}
loadContacts();

let saveContactsTimer = null;
function saveContact(c) {
    if (!c || !c.id) return;
    const cleanNum = c.id.split('@')[0];
    const existing = contactsMap.get(c.id) || contactsMap.get(cleanNum) || {};
    const updated = {
        ...existing,
        id: c.id,
        name: c.name || existing.name || null,
        notify: c.notify || existing.notify || null,
        verifiedName: c.verifiedName || existing.verifiedName || null,
        phone: c.id.includes('@s.whatsapp.net') ? cleanNum : (existing.phone || null),
        lid: c.lid || existing.lid || null
    };
    contactsMap.set(c.id, updated);
    if (cleanNum) contactsMap.set(cleanNum, updated);
    if (updated.lid && updated.phone) {
        lidReverseCache.set(updated.lid.replace(/@lid$/, ''), updated.phone);
    }

    if (saveContactsTimer) clearTimeout(saveContactsTimer);
    saveContactsTimer = setTimeout(() => {
        try {
            const unique = Array.from(new Set(contactsMap.values()));
            fs.writeFileSync(CONTACTS_FILE, JSON.stringify(unique, null, 2), 'utf-8');
        } catch {}
    }, 2000);

    if (dbConnection.readyState === 1) {
        ContactModel.findOneAndUpdate(
            { id: c.id },
            { $set: updated },
            { upsert: true }
        ).catch(err => console.warn('[PostgreSQL] Save contact warning:', err.message));
    }
}

function unwrapMessage(msg) {
    if (!msg) return null;
    let m = msg.message || msg;
    let depth = 0;
    while (m && depth < 5) {
        depth++;
        if (m.ephemeralMessage?.message) {
            m = m.ephemeralMessage.message;
        } else if (m.viewOnceMessage?.message) {
            m = m.viewOnceMessage.message;
        } else if (m.viewOnceMessageV2?.message) {
            m = m.viewOnceMessageV2.message;
        } else if (m.viewOnceMessageV2Extension?.message) {
            m = m.viewOnceMessageV2Extension.message;
        } else if (m.documentWithCaptionMessage?.message) {
            m = m.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return m;
}

function extractMessageText(m) {
    if (!m) return '';
    if (typeof m === 'string') return m;
    const text =
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.documentWithCaptionMessage?.message?.documentMessage?.caption ||
        m.templateMessage?.hydratedTemplate?.hydratedContentText ||
        m.templateMessage?.hydratedFourRowTemplate?.hydratedContentText ||
        m.interactiveMessage?.body?.text ||
        m.interactiveMessage?.header?.title ||
        m.buttonsMessage?.contentText ||
        m.listMessage?.description ||
        m.listMessage?.title ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.templateButtonReplyMessage?.selectedDisplayText ||
        m.listResponseMessage?.title ||
        m.listResponseMessage?.singleSelectReply?.selectedRowId ||
        m.interactiveResponseMessage?.body?.text ||
        (m.imageMessage ? '📷 Photo' : '') ||
        (m.videoMessage ? '🎥 Video' : '') ||
        (m.documentMessage ? `📄 Document: ${m.documentMessage.fileName || 'file'}` : '') ||
        (m.audioMessage ? (m.audioMessage.ptt ? '🎤 Voice message' : '🎵 Audio') : '') ||
        (m.stickerMessage ? '🏷️ Sticker' : '') ||
        (m.contactMessage ? `👤 Contact: ${m.contactMessage.displayName || ''}` : '') ||
        (m.contactsArrayMessage ? `👥 Contacts: ${m.contactsArrayMessage.contacts?.map(c => c.displayName).filter(Boolean).join(', ') || 'Contacts'}` : '') ||
        (m.pollCreationMessage ? `📊 Poll: ${m.pollCreationMessage.name || 'Poll'}` : '') ||
        (m.locationMessage ? `📍 Location${m.locationMessage.name ? ': ' + m.locationMessage.name : ''}` : '') ||
        (m.liveLocationMessage ? '📍 Live Location' : '') ||
        (m.reactionMessage ? `Reaction: ${m.reactionMessage.text || ''}` : '') ||
        '';
    return text || '';
}

/* =========================================================
   INCOMING MESSAGES STORAGE & BATCH ENGINE
========================================================= */

const INCOMING_FILE = path.join(__dirname, 'incoming_messages.json');
let incomingMessagesCache = null;

function getIncomingMessages(user = null) {
    let all = [];
    if (incomingMessagesCache) {
        all = incomingMessagesCache;
    } else {
        try {
            if (!fs.existsSync(INCOMING_FILE)) {
                fs.writeFileSync(INCOMING_FILE, JSON.stringify([], null, 2), 'utf-8');
                incomingMessagesCache = [];
                all = [];
            } else {
                const data = fs.readFileSync(INCOMING_FILE, 'utf-8');
                const list = JSON.parse(data || '[]');
                const realOnly = list.filter(m => m.from !== '919876543210' && m.from !== '919123456789' && !(m.message === 'Message' && !m.mediaUrl && !m.mediaType));
                realOnly.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
                incomingMessagesCache = realOnly;
                all = realOnly;
            }
        } catch (e) {
            console.error('Error reading incoming messages:', e);
            all = [];
        }
    }

    // If internal call without user context, return raw list
    if (!user) {
        return all;
    }

    const isRoleAdmin = user.role === 'admin' || String(user.userId || '').toUpperCase() === 'ADMIN';

    if (isRoleAdmin) {
        // ADMIN INBOX: ONLY data from Admin's active scanned WhatsApp
        const activeSock = getActiveAdminSocket();
        const isAdminConn = connectionStatus === 'connected' && Boolean(activeSock && typeof activeSock.sendMessage === 'function');
        if (!isAdminConn) {
            // Admin WhatsApp is disconnected / removed -> show no data
            return [];
        }

        const rawAdminPhone = (connectedNumber || (activeSock?.user?.id ? activeSock.user.id.split(':')[0].split('@')[0] : CONFIG_ADMIN_PHONE));
        const adminClean10 = rawAdminPhone ? String(rawAdminPhone).replace(/\D/g, '').slice(-10) : '';
        if (!adminClean10) {
            return [];
        }

        return all.filter(m => {
            // Strictly exclude any regular user's data
            const owner = String(m.ownerUserId || '').toUpperCase();
            if (owner && owner !== 'ADMIN') {
                return false;
            }

            // Must match Admin's currently scanned number
            if (m.sessionPhone) {
                const sClean10 = String(m.sessionPhone).replace(/\D/g, '').slice(-10);
                return sClean10 === adminClean10;
            }

            return owner === 'ADMIN';
        });
    }

    // REGULAR USER INBOX: ONLY data from this specific user's active scanned WhatsApp
    const { getUserSession } = require('./userSessions');
    const uSess = getUserSession(user.userId);
    const isUserConn = Boolean(uSess && uSess.status === 'connected' && uSess.socket && uSess.connectedNumber);
    if (!isUserConn) {
        // User's WhatsApp is disconnected / removed -> show no data
        return [];
    }

    const userPhoneClean10 = String(uSess.connectedNumber).replace(/\D/g, '').slice(-10);
    if (!userPhoneClean10) {
        return [];
    }

    return all.filter(m => {
        // Strictly only this user's data
        if (!m.ownerUserId || m.ownerUserId !== user.userId) {
            return false;
        }

        // Must match this user's active scanned number
        if (m.sessionPhone) {
            const sClean10 = String(m.sessionPhone).replace(/\D/g, '').slice(-10);
            return sClean10 === userPhoneClean10;
        }

        return true;
    });
}

function clearUserIncomingMessages(ownerUserId) {
    if (!ownerUserId) return;
    const isTargetAdmin = String(ownerUserId).toUpperCase() === 'ADMIN';

    if (incomingMessagesCache) {
        incomingMessagesCache = incomingMessagesCache.filter(m => {
            const mOwner = String(m.ownerUserId || '').toUpperCase();
            if (isTargetAdmin) {
                return mOwner !== 'ADMIN' && mOwner !== '';
            }
            return mOwner !== String(ownerUserId);
        });
        persistIncomingMessages();
    }

    if (dbConnection.readyState === 1) {
        const filter = isTargetAdmin
            ? { $or: [{ ownerUserId: 'admin' }, { ownerUserId: 'ADMIN' }, { ownerUserId: null }] }
            : { ownerUserId: String(ownerUserId) };
        IncomingMessageModel.deleteMany(filter).catch(err =>
            console.warn('[PostgreSQL] Clear user incoming messages warning:', err.message)
        );
    }

    broadcastIncomingEvent('refresh', { cleared: true }, isTargetAdmin ? 'admin' : ownerUserId);
}

let incomingSaveTimer = null;
function persistIncomingMessages() {
    if (incomingSaveTimer) clearTimeout(incomingSaveTimer);
    incomingSaveTimer = setTimeout(() => {
        try {
            if (incomingMessagesCache) {
                fs.writeFileSync(INCOMING_FILE, JSON.stringify(incomingMessagesCache, null, 2), 'utf-8');
            }
        } catch (e) {
            console.error('Error persisting incoming messages:', e);
        }
    }, 1000);
}

function appendIncomingMessage(record) {
    const messages = getIncomingMessages();
    if (record.id && messages.some(m => m.id === record.id)) {
        return false;
    }
    messages.unshift(record);
    persistIncomingMessages();

    if (dbConnection.readyState === 1) {
        IncomingMessageModel.findOneAndUpdate(
            { id: record.id },
            { $set: record },
            { upsert: true }
        ).catch(err => console.warn('[PostgreSQL] Save incoming message error:', err.message));
    }

    return true;
}

function appendIncomingMessagesBatch(records) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    const messages = getIncomingMessages();
    const existingIds = new Set(messages.map(m => m.id));
    let added = 0;
    for (const r of records) {
        if (r.id && !existingIds.has(r.id)) {
            existingIds.add(r.id);
            messages.unshift(r);
            added++;
        }
    }
    if (added > 0) {
        messages.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
        persistIncomingMessages();
    }

    if (dbConnection.readyState === 1 && records.length > 0) {
        const ops = records.filter(r => r && r.id).map(r => ({
            updateOne: {
                filter: { id: r.id },
                update: { $set: r },
                upsert: true
            }
        }));
        if (ops.length > 0) {
            IncomingMessageModel.bulkWrite(ops, { ordered: false })
                .catch(err => console.warn('[PostgreSQL] Batch incoming save error:', err.message));
        }
    }

    return added;
}

function normalizeExistingMessages() {
    try {
        let messages = getIncomingMessages();
        const initialCount = messages.length;
        messages = messages.filter(m => !(m.message === 'Message' && !m.mediaUrl && !m.mediaType));
        let modified = messages.length !== initialCount;
        for (const m of messages) {
            if (m.chatJid && m.chatJid.includes('@lid')) {
                const resolved = resolveJidAndNumber(m.chatJid);
                if (resolved.jid && !resolved.jid.includes('@lid')) {
                    m.chatJid = resolved.jid;
                    modified = true;
                }
            }
            if (m.from && m.from.length > 13 && !m.from.startsWith('91') && !m.isGroup) {
                const num = getPhoneNumberFromLid(m.from);
                if (num) {
                    m.from = num;
                    modified = true;
                }
            }
            if (!m.fromMe && m.pushName === 'You') {
                m.pushName = null;
                modified = true;
            }
        }
        if (modified) {
            incomingMessagesCache = messages;
            persistIncomingMessages();
            console.log('✅ Normalized existing WhatsApp messages and purged bogus protocol messages.');
        }
    } catch (e) {
        console.error('Error normalizing messages:', e);
    }
}
normalizeExistingMessages();

function updateIncomingReadStatus(id, isRead = true, callerUser = null) {
    try {
        const messages = getIncomingMessages();
        const msg = messages.find(m => m.id === id);
        if (msg) {
            if (callerUser && callerUser.role !== 'admin') {
                const userMessages = getIncomingMessages(callerUser);
                if (!userMessages.some(m => m.id === id)) {
                    return false;
                }
            }
            msg.isRead = isRead;
            persistIncomingMessages();
            if (dbConnection.readyState === 1) {
                IncomingMessageModel.updateOne({ id }, { $set: { isRead } })
                    .catch(err => console.warn('[PostgreSQL] update read status error:', err.message));
            }
            return true;
        }
        return false;
    } catch (e) {
        console.error('Error updating read status:', e);
        return false;
    }
}

function markChatAsRead(chatJid, callerUser = null) {
    try {
        const messages = getIncomingMessages();
        const callerUserId = callerUser && callerUser.role !== 'admin' ? callerUser.userId : null;
        let changed = false;
        messages.forEach(m => {
            if (callerUserId && m.ownerUserId && m.ownerUserId !== callerUserId) return;
            if ((m.chatJid === chatJid || m.from === chatJid) && !m.isRead) {
                m.isRead = true;
                changed = true;
            }
        });
        if (changed) {
            persistIncomingMessages();
            if (dbConnection.readyState === 1) {
                const filter = {
                    $or: [{ chatJid: chatJid }, { from: chatJid }],
                    isRead: false
                };
                if (callerUserId) filter.ownerUserId = callerUserId;
                IncomingMessageModel.updateMany(filter, { $set: { isRead: true } })
                    .catch(err => console.warn('[PostgreSQL] markChatAsRead error:', err.message));
            }
        }
        return changed;
    } catch (e) {
        console.error('Error marking chat as read:', e);
        return false;
    }
}

function markAllIncomingRead(callerUser = null) {
    try {
        const messages = getIncomingMessages();
        const callerUserId = callerUser && callerUser.role !== 'admin' ? callerUser.userId : null;
        let changed = false;
        messages.forEach(m => { 
            if (callerUserId && m.ownerUserId && m.ownerUserId !== callerUserId) return;
            if (!m.isRead) {
                m.isRead = true; 
                changed = true;
            }
        });
        if (changed) {
            persistIncomingMessages();
            if (dbConnection.readyState === 1) {
                const filter = { isRead: false };
                if (callerUserId) filter.ownerUserId = callerUserId;
                IncomingMessageModel.updateMany(filter, { $set: { isRead: true } })
                    .catch(err => console.warn('[PostgreSQL] markAllIncomingRead error:', err.message));
            }
        }
        return true;
    } catch (e) {
        console.error('Error marking all incoming read:', e);
        return false;
    }
}

function deleteChatMessages(chatJid, callerUser = null) {
    try {
        const messages = getIncomingMessages();
        const callerUserId = callerUser && callerUser.role !== 'admin' ? callerUser.userId : null;
        const filtered = messages.filter(m => {
            const matchesChat = (m.chatJid === chatJid || m.from === chatJid);
            if (!matchesChat) return true;
            if (callerUserId && m.ownerUserId && m.ownerUserId !== callerUserId) {
                return true; // Preserve other users' messages
            }
            return false;
        });
        incomingMessagesCache = filtered;
        persistIncomingMessages();
        if (dbConnection.readyState === 1) {
            const filter = {
                $or: [{ chatJid: chatJid }, { from: chatJid }]
            };
            if (callerUserId) filter.ownerUserId = callerUserId;
            IncomingMessageModel.deleteMany(filter)
                .catch(err => console.warn('[PostgreSQL] deleteChatMessages error:', err.message));
        }
        return true;
    } catch (e) {
        console.error('Error deleting chat messages:', e);
        return false;
    }
}

/* =========================================================
   API SETTINGS & 12-CHARACTER TOKEN SYSTEM
========================================================= */

const API_SETTINGS_FILE = path.join(__dirname, 'api_settings.json');

function generateToken12() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let token = '';
    for (let i = 0; i < 12; i++) {
        token += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return token;
}

function getApiSettings() {
    const envToken = process.env.API_MASTER_TOKEN ? String(process.env.API_MASTER_TOKEN).trim() : '';
    let settings = {
        token: envToken || generateToken12(),
        isEnabled: true,
        webhookUrl: '',
        webhookEnabled: false,
        createdAt: new Date().toISOString(),
        lastUsed: null,
        totalSent: 0
    };
    if (apiSettingsCache) {
        settings = { ...settings, ...apiSettingsCache };
    } else {
        try {
            if (fs.existsSync(API_SETTINGS_FILE)) {
                const data = fs.readFileSync(API_SETTINGS_FILE, 'utf-8');
                const parsed = JSON.parse(data || '{}');
                settings = { ...settings, ...parsed };
                apiSettingsCache = parsed;
            }
        } catch (e) {
            console.error('Error reading API settings:', e);
        }
    }
    if (envToken) {
        settings.token = envToken;
    } else if (!settings.token || settings.token.length !== 12) {
        settings.token = generateToken12();
        if (settings.isEnabled === undefined) settings.isEnabled = true;
    }
    return settings;
}

function saveApiSettings(settings) {
    try {
        const toSave = { ...settings };
        // If master token is managed via environment, do not write raw token to disk file
        if (process.env.API_MASTER_TOKEN) {
            toSave.token = '';
        }
        apiSettingsCache = { ...toSave };
        try {
            fs.writeFileSync(API_SETTINGS_FILE, JSON.stringify(toSave, null, 2), 'utf-8');
        } catch (fErr) {
            console.warn('[saveApiSettings] Local file write warning:', fErr.message);
        }

        if (dbConnection.readyState === 1) {
            ApiSettingsModel.findOneAndUpdate(
                { key: 'default' },
                { $set: { ...toSave, key: 'default' } },
                { upsert: true }
            ).catch(err => console.warn('[PostgreSQL] Save API settings error:', err.message));
        }

        return true;
    } catch (e) {
        console.error('Error saving API settings:', e);
        return false;
    }
}

let isSending = false;

/* =========================================================
   BASIC API
========================================================= */

function isSocketOpen(s) {
    return isSocketReady(s);
}

function getActiveAdminSocket() {
    if (isSocketOpen(sock)) {
        return sock;
    }
    if (isSocketOpen(global.__waAdminSocket)) {
        return global.__waAdminSocket;
    }
    try {
        const { getSessionByPhoneOrUserId, sessions } = require('./userSessions');

        // Check explicit admin slots (admin_2, admin_3, admin_4)
        for (const slotKey of ['admin_2', 'admin_3', 'admin_4']) {
            const aS = sessions?.get(slotKey);
            if (aS?.status === 'connected' && isSocketOpen(aS?.socket)) {
                global.__waAdminSocket = aS.socket;
                return aS.socket;
            }
        }

        const adminPhone = connectedNumber || global.__waAdminPhone || CONFIG_ADMIN_PHONE;
        const match = adminPhone ? getSessionByPhoneOrUserId(adminPhone) : null;
        if (match?.session?.status === 'connected' && isSocketOpen(match?.session?.socket)) {
            global.__waAdminSocket = match.session.socket;
            return match.session.socket;
        }

        if (CONFIG_ADMIN_DEFAULT_USER_ID) {
            const userS = sessions?.get(CONFIG_ADMIN_DEFAULT_USER_ID);
            if (userS?.status === 'connected' && isSocketOpen(userS?.socket)) {
                global.__waAdminSocket = userS.socket;
                return userS.socket;
            }
        }

        // Fallback to ANY active connected admin slot session in sessions map (never mix with regular user sessions)
        if (sessions && sessions.size > 0) {
            for (const [key, sess] of sessions.entries()) {
                if (String(key).startsWith('admin_') && sess?.status === 'connected' && isSocketOpen(sess?.socket)) {
                    global.__waAdminSocket = sess.socket;
                    return sess.socket;
                }
            }
        }
    } catch (e) {}
    return null;
}

app.get('/api/status', authRequired, adminRequired, async (req, res) => {
    let profilePicUrl = null;
    let profileName = null;
    const activeSock = getActiveAdminSocket();
    const isConn = Boolean(activeSock && connectionStatus === 'connected');

    if (isConn && activeSock?.user) {
        profileName = activeSock.user.name || activeSock.user.notify || null;
        try {
            if (activeSock.user.id) {
                profilePicUrl = await activeSock.profilePictureUrl(activeSock.user.id, 'image').catch(() => null);
            }
        } catch {}
    }
    const cleanNumber = isConn ? (connectedNumber || (activeSock?.user?.id ? activeSock.user.id.split(':')[0].split('@')[0] : '')).replace(/\D/g, '') : null;
    const jid = cleanNumber ? `${cleanNumber}@s.whatsapp.net` : null;

    res.json({
        status: isConn ? 'connected' : (connectionStatus || 'disconnected'),
        number: cleanNumber,
        profileName: profileName || (cleanNumber ? `+${cleanNumber}` : 'Admin WhatsApp'),
        profilePicUrl: profilePicUrl,
        jid: jid,
        lastConnected: isConn ? (lastConnectedTime || new Date().toISOString()) : null,
        device: 'Chrome (Windows) / WhatsApp Web',
        ready: isConn
    });
});

app.get('/api/qr', authRequired, adminRequired, async (req, res) => {
    const activeSock = getActiveAdminSocket();
    if (connectionStatus === 'connected' || (activeSock && typeof activeSock.sendMessage === 'function')) {
        const num = (connectedNumber || (activeSock?.user?.id ? activeSock.user.id.split(':')[0].split('@')[0] : CONFIG_ADMIN_PHONE)).replace(/\D/g, '');
        return res.json({ status: 'connected', number: num });
    }
    if (!latestQR) {
        if (!isStartingBot && connectionStatus === 'disconnected') {
            startBot().catch(() => {});
        }
        return res.json({ status: 'waiting' });
    }
    try {
        const qrImage = await QRCode.toDataURL(latestQR);
        res.json({ status: 'qr', qr: qrImage });
    } catch (error) {
        res.status(500).json({ status: 'error', message: error.message });
    }
});

app.get('/api/whatsapp/qr', authRequired, adminRequired, async (req, res) => {
    const activeSock = getActiveAdminSocket();
    if (connectionStatus === 'connected' || (activeSock && typeof activeSock.sendMessage === 'function')) {
        const num = (connectedNumber || (activeSock?.user?.id ? activeSock.user.id.split(':')[0].split('@')[0] : CONFIG_ADMIN_PHONE)).replace(/\D/g, '');
        return res.json({ success: true, status: 'connected', number: num });
    }
    if (!latestQR) {
        if (!isStartingBot && connectionStatus === 'disconnected') {
            startBot().catch(() => {});
        }
        return res.json({ success: true, status: 'waiting', qr: null });
    }
    try {
        const qrImage = await QRCode.toDataURL(latestQR);
        res.json({ success: true, status: 'qr', qr: qrImage });
    } catch (error) {
        res.status(500).json({ success: false, status: 'error', message: error.message });
    }
});

app.post('/api/whatsapp/connect', authRequired, adminRequired, async (req, res) => {
    try {
        const activeSock = getActiveAdminSocket();
        if (connectionStatus === 'connected' && activeSock && typeof activeSock.sendMessage === 'function') {
            const num = (connectedNumber || (activeSock?.user?.id ? activeSock.user.id.split(':')[0].split('@')[0] : CONFIG_ADMIN_PHONE)).replace(/\D/g, '');
            return res.json({ success: true, status: 'connected', number: num, message: 'Admin WhatsApp is already connected.' });
        }

        // Only clear stored credentials if an explicit reset/re-scan is requested
        const force = Boolean(req.body?.reset === true);
        isStartingBot = false;
        startBot(force).catch(e => console.error('[Admin WhatsApp] Connect error:', e.message));

        let waited = 0;
        while (!latestQR && connectionStatus !== 'connected' && waited < 2500) {
            await new Promise(r => setTimeout(r, 250));
            waited += 250;
        }

        let qrImage = null;
        if (latestQR) {
            try {
                qrImage = await QRCode.toDataURL(latestQR);
            } catch (e) {}
        }

        res.json({
            success: true,
            status: qrImage ? 'qr' : connectionStatus,
            qr: qrImage,
            number: connectedNumber || null,
            message: qrImage ? 'QR code generated.' : 'WhatsApp connection initiated.'
        });
    } catch (err) {
        console.error('Admin WhatsApp connect error:', err);
        res.status(500).json({ success: false, message: err.message || 'WhatsApp connect failed' });
    }
});

async function clearAdminWhatsAppCredentials() {
    try {
        clearSessionCache('admin');
        const SessionAuth = require('./models/SessionAuth');
        // 1. Delete canonical Slot 1 admin session and Baileys creds ONLY (never touch multi-device slots admin_2..admin_4)
        await SessionAuth.deleteMany({
            $or: [
                { id: 'admin' },
                { id: 'admin_creds.json' },
                { id: { $regex: '^admin_[^0-9]' } }
            ]
        });

        // 2. Direct SQL cleanup ensuring canonical Slot 1 'admin' and 'admin_creds.json' structure is wiped without touching admin_2..4
        const { query } = require('./db');
        if (typeof query === 'function') {
            await query(
                `DELETE FROM session_auth WHERE id = 'admin' OR id = 'admin_creds.json' OR id ~ '^admin_[^0-9]'`
            ).catch(() => {});
        }
        console.log('[Admin WhatsApp] Cleared canonical admin credentials (admin, admin_creds.json, admin_*) from database.');
    } catch (e) {
        console.error('[Admin WhatsApp] Error clearing admin credentials:', e.message);
    }
}

app.post('/api/whatsapp/disconnect', authRequired, adminRequired, async (req, res) => {
    try {
        if (adminReconnectTimer) {
            clearTimeout(adminReconnectTimer);
            adminReconnectTimer = null;
        }

        // 1. Explicitly log out and end admin socket
        if (sock) {
            try {
                sock.ev?.removeAllListeners?.();
                if (typeof sock.logout === 'function') {
                    await sock.logout().catch(() => {});
                }
                sock.end?.();
            } catch (e) {}
            sock = null;
        }

        // 2. Disconnect global admin socket if separate
        if (global.__waAdminSocket && global.__waAdminSocket !== sock) {
            try {
                global.__waAdminSocket.ev?.removeAllListeners?.();
                if (typeof global.__waAdminSocket.logout === 'function') {
                    await global.__waAdminSocket.logout().catch(() => {});
                }
                global.__waAdminSocket.end?.();
            } catch (e) {}
            global.__waAdminSocket = null;
        }

        connectionStatus = 'disconnected';
        connectedNumber = null;
        latestQR = null;

        // 3. Clear canonical admin WhatsApp credentials without affecting any user sessions
        await clearAdminWhatsAppCredentials();

        clearUserIncomingMessages('admin');

        const { recordAdminWhatsAppSession } = require('./auth');
        recordAdminWhatsAppSession({ status: 'disconnected', phone: null }).catch(() => {});

        broadcastIncomingEvent('connection_status', { status: 'disconnected', number: null, role: 'admin' });

        res.json({ success: true, message: 'Admin WhatsApp disconnected and session cleared.' });
    } catch (err) {
        console.error('Admin WhatsApp disconnect error:', err);
        res.status(500).json({ success: false, message: err.message || 'Disconnect failed' });
    }
});

app.get('/api/admin/system-info', authRequired, adminRequired, (req, res) => {
    try {
        const memoryUsage = process.memoryUsage();
        const reports = getMessageReports();
        const uptimeSeconds = process.uptime();
        const hours = Math.floor(uptimeSeconds / 3600);
        const minutes = Math.floor((uptimeSeconds % 3600) / 60);

        res.json({
            success: true,
            info: {
                platform: process.platform,
                nodeVersion: process.version,
                uptime: `${hours}h ${minutes}m`,
                memoryRssMB: Math.round(memoryUsage.rss / 1024 / 1024),
                memoryHeapMB: Math.round(memoryUsage.heapUsed / 1024 / 1024),
                connectedWhatsApp: connectedNumber || null,
                whatsappStatus: connectionStatus,
                totalMessagesLogged: reports.length,
                serverPort: PORT,
                timestamp: new Date().toISOString()
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

/* =========================================================
   INCOMING MESSAGES API & REALTIME SSE
========================================================= */

app.get('/api/incoming/events', authRequired, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    res.write(`data: ${JSON.stringify({ type: 'connected', connectedNumber, connectionStatus })}\n\n`);
    sseClients.set(res, req.user);

    const pingInterval = setInterval(() => {
        try {
            res.write(': ping\n\n');
        } catch {
            clearInterval(pingInterval);
            sseClients.delete(res);
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(pingInterval);
        sseClients.delete(res);
    });
});

app.get('/api/incoming/messages', authRequired, (req, res) => {
    try {
        const { filter, search, chatJid } = req.query;
        let messages = getIncomingMessages(req.user);

        if (chatJid) {
            messages = messages.filter(m => m.chatJid === chatJid || m.from === chatJid);
        }

        if (filter === 'unread') {
            messages = messages.filter(m => !m.isRead);
        } else if (filter === 'read') {
            messages = messages.filter(m => m.isRead);
        } else if (filter === 'group') {
            messages = messages.filter(m => m.isGroup);
        } else if (filter === 'non_contact' || filter === 'direct') {
            messages = messages.filter(m => !m.isGroup);
        }

        if (search) {
            const q = search.toLowerCase();
            messages = messages.filter(m => 
                (m.from && m.from.toLowerCase().includes(q)) ||
                (m.pushName && m.pushName.toLowerCase().includes(q)) ||
                (m.groupName && m.groupName.toLowerCase().includes(q)) ||
                (m.message && m.message.toLowerCase().includes(q)) ||
                (m.fileName && m.fileName.toLowerCase().includes(q))
            );
        }

        const all = getIncomingMessages(req.user);
        const total = all.length;
        const unreadCount = all.filter(m => !m.isRead && !m.fromMe).length;
        const groupCount = all.filter(m => m.isGroup).length;
        const nonContactCount = all.filter(m => !m.isGroup).length;

        if (chatJid) {
            messages.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
        }

        res.json({
            success: true,
            messages,
            stats: {
                total,
                unread: unreadCount,
                read: total - unreadCount,
                group: groupCount,
                nonContact: nonContactCount
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/incoming/mark-read', authRequired, async (req, res) => {
    try {
        const { id, chatJid, isRead, all } = req.body || {};
        const isAdmin = req.user && req.user.role === 'admin';
        if (all) {
            markAllIncomingRead(req.user);
            broadcastIncomingEvent('read_update', { all: true }, isAdmin ? null : req.user.userId);
            return res.json({ success: true, message: 'All messages marked as read' });
        }
        if (chatJid) {
            if (!isAdmin) {
                const userMessages = getIncomingMessages(req.user);
                const ownsChat = userMessages.some(m => m.chatJid === chatJid || m.from === chatJid);
                if (!ownsChat) {
                    return res.status(403).json({
                        success: false,
                        message: 'सुरक्षा उल्लंघन: आप दूसरे यूजर की चैट का स्टेटस नहीं बदल सकते।'
                    });
                }
            }
            markChatAsRead(chatJid, req.user);
            if (sock && connectionStatus === 'connected' && isAdmin) {
                try {
                    const unreadList = getIncomingMessages(req.user).filter(m => (m.chatJid === chatJid || m.from === chatJid) && !m.fromMe);
                    if (unreadList.length > 0) {
                        const target = unreadList[0];
                        await sock.readMessages([{ remoteJid: chatJid, id: target.id, participant: target.isGroup ? (target.from + '@s.whatsapp.net') : undefined }]);
                    }
                } catch {}
            }
            broadcastIncomingEvent('read_update', { chatJid }, isAdmin ? null : req.user.userId);
            return res.json({ success: true, message: 'Chat marked as read' });
        }
        if (id) {
            const allMessages = getIncomingMessages();
            const targetMsg = allMessages.find(m => m.id === id);
            if (!targetMsg) {
                return res.status(404).json({ success: false, message: 'Message not found' });
            }

            if (!isAdmin) {
                const userMessages = getIncomingMessages(req.user);
                const isOwned = userMessages.some(m => m.id === id);
                if (!isOwned) {
                    return res.status(403).json({
                        success: false,
                        message: 'सुरक्षा उल्लंघन: आप दूसरे यूजर के मैसेज का स्टेटस नहीं बदल सकते।'
                    });
                }
            }

            const ok = updateIncomingReadStatus(id, isRead !== undefined ? Boolean(isRead) : true, req.user);
            broadcastIncomingEvent('read_update', { id }, isAdmin ? null : req.user.userId);
            return res.json({ success: ok, message: ok ? 'Read status updated' : 'Message not found' });
        }
        return res.status(400).json({ success: false, message: 'id, chatJid or all:true required' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/incoming/chats', authRequired, (req, res) => {
    try {
        const { filter, search } = req.query;
        const allMessages = getIncomingMessages(req.user);
        const chatsMap = new Map();

        for (const msg of allMessages) {
            let jid = msg.chatJid || msg.from;
            if (!jid) continue;

            if (jid.includes('@lid')) {
                const resolved = resolveJidAndNumber(jid);
                if (resolved.jid && !resolved.jid.includes('@lid')) {
                    jid = resolved.jid;
                    msg.chatJid = jid;
                }
            }

            const isGroup = Boolean(msg.isGroup || jid.endsWith('@g.us'));
            const cleanNum = jid.split('@')[0].split(':')[0];

            if (!chatsMap.has(jid)) {
                let displayName = null;

                if (isGroup) {
                    displayName = msg.groupName || groupMetaCache.get(jid) || 'WhatsApp Group';
                } else {
                    const contact = contactsMap.get(jid) || contactsMap.get(cleanNum);
                    displayName = contact?.name || contact?.notify || contact?.verifiedName;

                    if (!displayName) {
                        const incomingFromContact = allMessages.find(m => 
                            (m.chatJid === jid || m.from === cleanNum) && 
                            !m.fromMe && 
                            m.pushName && 
                            m.pushName !== 'You'
                        );
                        if (incomingFromContact) {
                            displayName = incomingFromContact.pushName;
                        }
                    }

                    const isAdminU = req.user && (req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN');
                    let activeScannedNum = null;
                    if (isAdminU) {
                        const aSock = getActiveAdminSocket();
                        activeScannedNum = (connectedNumber || (aSock?.user?.id ? aSock.user.id.split(':')[0].split('@')[0] : CONFIG_ADMIN_PHONE));
                    } else {
                        const { getUserSession } = require('./userSessions');
                        const uS = getUserSession(req.user.userId);
                        activeScannedNum = uS?.connectedNumber || null;
                    }
                    const activeClean10 = activeScannedNum ? String(activeScannedNum).replace(/\D/g, '').slice(-10) : '';

                    if (activeClean10 && cleanNum.slice(-10) === activeClean10) {
                        displayName = `+${cleanNum} (You / Notes)`;
                    } else if (!displayName || displayName === 'You') {
                        displayName = '+' + cleanNum;
                    }
                }

                chatsMap.set(jid, {
                    chatJid: jid,
                    name: displayName,
                    from: isGroup ? jid : cleanNum,
                    pushName: displayName,
                    isGroup: isGroup,
                    groupName: isGroup ? displayName : null,
                    lastMessage: msg.message,
                    lastMediaType: msg.mediaType || null,
                    lastTimestamp: msg.date,
                    lastFromMe: Boolean(msg.fromMe),
                    unreadCount: 0,
                    mediaCount: 0,
                    messages: []
                });
            }

            const chat = chatsMap.get(jid);
            chat.messages.unshift(msg);
            if (!msg.isRead && !msg.fromMe) {
                chat.unreadCount++;
            }
            if (msg.mediaUrl || msg.mediaType) {
                chat.mediaCount++;
            }
        }

        let chats = Array.from(chatsMap.values());

        if (filter === 'unread') {
            chats = chats.filter(c => c.unreadCount > 0);
        } else if (filter === 'group') {
            chats = chats.filter(c => c.isGroup);
        } else if (filter === 'non_contact' || filter === 'direct') {
            chats = chats.filter(c => !c.isGroup);
        }

        if (search) {
            const q = search.toLowerCase();
            chats = chats.filter(c =>
                c.name.toLowerCase().includes(q) ||
                (c.from && c.from.toLowerCase().includes(q)) ||
                (c.lastMessage && c.lastMessage.toLowerCase().includes(q))
            );
        }

        chats.sort((a, b) => new Date(b.lastTimestamp).getTime() - new Date(a.lastTimestamp).getTime());

        const allChats = Array.from(chatsMap.values());
        res.json({
            success: true,
            chats,
            stats: {
                total: allChats.length,
                unread: allChats.filter(c => c.unreadCount > 0).length,
                group: allChats.filter(c => c.isGroup).length,
                nonContact: allChats.filter(c => !c.isGroup).length
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/incoming/sync-chats', authRequired, async (req, res) => {
    try {
        normalizeExistingMessages();
        const all = getIncomingMessages(req.user);
        if (req.user.role === 'admin' && sock && connectionStatus === 'connected') {
            try {
                const groupJids = Array.from(new Set(all.filter(m => m.isGroup && m.chatJid?.endsWith('@g.us')).map(m => m.chatJid)));
                for (const gJid of groupJids) {
                    try {
                        const meta = await sock.groupMetadata(gJid);
                        if (meta && meta.subject) {
                            groupMetaCache.set(gJid, meta.subject);
                            all.forEach(m => {
                                if (m.chatJid === gJid) m.groupName = meta.subject;
                            });
                        }
                    } catch {}
                }
                persistIncomingMessages();
            } catch (gErr) {
                console.error('Group sync error:', gErr.message);
            }
        }
        const uniqueChats = new Set(all.map(m => m.chatJid || m.from));
        broadcastIncomingEvent('refresh', { timestamp: new Date().toISOString(), chatCount: uniqueChats.size }, req.user.userId);
        res.json({ success: true, message: 'WhatsApp chats synchronized successfully', chatCount: uniqueChats.size });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// ── Request full history sync without rescanning QR ──────────────────
app.post('/api/incoming/request-history', authRequired, async (req, res) => {
    try {
        const userId = req.user?.userId;
        const isAdmin = req.user?.role === 'admin';

        // Query database messages instead of disconnecting live socket (preventing 503 drops & zombie states)
        const messages = await getIncomingMessages(userId, isAdmin);

        res.json({
            success: true,
            message: 'WhatsApp history synced cleanly from database.',
            count: messages.length,
            messages: messages.slice(0, 50)
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/incoming/reply', authRequired, attachmentBodyParser, async (req, res) => {
    try {
        const { chatJid, text, attachment, quotedMsgId } = req.body || {};
        if (!chatJid) {
            return res.status(400).json({ success: false, message: 'chatJid is required' });
        }
        if (!text && !attachment) {
            return res.status(400).json({ success: false, message: 'Message text or attachment is required' });
        }

        const { findOrLoadSession } = require('./userSessions');
        const sessionMatch = await findOrLoadSession(null, req.user);
        let activeSocket = null;
        let fromNumber = null;

        if (sessionMatch && sessionMatch.session?.status === 'connected' && sessionMatch.session?.socket) {
            activeSocket = sessionMatch.session.socket;
            fromNumber = sessionMatch.session.connectedNumber || sessionMatch.userId;
        } else if (req.user.role === 'admin') {
            activeSocket = getActiveAdminSocket();
            fromNumber = activeSocket?.user?.id ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') : (connectedNumber || 'Admin');
        }

        if (!activeSocket) {
            return res.status(400).json({
                success: false,
                message: 'WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard से QR कोड स्कैन करें।'
            });
        }

        let sendPayload = {};
        let mediaUrl = null;
        let mediaType = null;
        let fileName = null;
        let fileSize = 0;
        let mimetype = null;

        if (attachment && attachment.data) {
            const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
            const validation = validateAndProcessMediaUpload(attachment.data, {
                claimedMimeType: attachment.type,
                claimedFileName: attachment.name,
                prefix: `out_${req.user.userId || 'usr'}`,
                maxSizeBytes: 15 * 1024 * 1024
            });

            if (!validation.valid) {
                return res.status(400).json({ success: false, message: validation.error });
            }

            const buffer = validation.buffer;
            mimetype = validation.mimeType;
            fileName = validation.originalName || validation.safeFilename;
            fileSize = validation.fileSize;
            await mediaStorage.saveMedia(savedName, buffer, { 
                mimetype, 
                ownerUserId: req.user?.userId, 
                metadata: { originalName: fileName } 
            });
            mediaUrl = `/media/${savedName}`;

            if (mimetype.startsWith('image/')) {
                sendPayload = { image: buffer, caption: text || '', mimetype };
                mediaType = 'image';
            } else if (mimetype.startsWith('video/')) {
                sendPayload = { video: buffer, caption: text || '', mimetype };
                mediaType = 'video';
            } else if (mimetype.startsWith('audio/')) {
                sendPayload = { audio: buffer, mimetype, ptt: false };
                mediaType = 'audio';
            } else {
                sendPayload = { document: buffer, fileName: fileName, caption: text || '', mimetype };
                mediaType = 'document';
            }
        } else {
            sendPayload = { text: text || '' };
        }

        let sendOptions = {};
        if (quotedMsgId) {
            const existingMsgs = getIncomingMessages(req.user);
            const targetMsg = existingMsgs.find(m => m.id === quotedMsgId);
            if (targetMsg) {
                sendOptions.quoted = {
                    key: {
                        remoteJid: chatJid,
                        id: targetMsg.id,
                        fromMe: Boolean(targetMsg.fromMe),
                        participant: targetMsg.isGroup ? (targetMsg.from + '@s.whatsapp.net') : undefined
                    },
                    message: { conversation: targetMsg.message || '' }
                };
            }
        }

        const result = await activeSocket.sendMessage(chatJid, sendPayload, sendOptions);
        const sentId = result?.key?.id || ('out_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6));

        const myNumber = fromNumber || (req.user?.mobile ? String(req.user.mobile) : 'User');
        const sPhoneClean = myNumber ? String(myNumber).replace(/\D/g, '') : null;
        const outRecord = {
            id: sentId,
            date: new Date().toISOString(),
            ownerUserId: req.user.userId,
            sessionPhone: sPhoneClean,
            from: myNumber,
            fromMe: true,
            pushName: req.user.username || 'You',
            chatJid: chatJid,
            isGroup: chatJid.endsWith('@g.us'),
            groupName: null,
            message: text || (mediaType ? `[${mediaType.toUpperCase()}]` : ''),
            mediaType: mediaType,
            mediaUrl: mediaUrl,
            fileName: fileName,
            fileSize: fileSize,
            mimetype: mimetype,
            isRead: true,
            quotedMsgId: quotedMsgId || null,
            quotedText: sendOptions.quoted ? (sendOptions.quoted.message?.conversation || 'Quoted Message') : null
        };

        appendIncomingMessage(outRecord);
        appendMessageReport({
            id: sentId,
            date: new Date().toISOString(),
            ownerUserId: req.user.userId,
            from: myNumber,
            to: chatJid.split('@')[0],
            message: text || (mediaType ? `[${mediaType.toUpperCase()}]` : ''),
            status: 'sent',
            session: myNumber,
            type: mediaType || 'text',
            source: 'web'
        });

        broadcastIncomingEvent('new_message', outRecord, req.user.userId, myNumber);

        res.json({ success: true, message: 'Reply sent successfully', data: outRecord });
    } catch (e) {
        console.error('Error sending reply:', e);
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/incoming/chat-info', authRequired, async (req, res) => {
    try {
        const { chatJid } = req.query;
        if (!chatJid) {
            return res.status(400).json({ success: false, message: 'chatJid is required' });
        }

        const isAdmin = req.user && req.user.role === 'admin';
        const userMessages = getIncomingMessages(req.user);
        const userHasChat = userMessages.some(m => m.chatJid === chatJid || m.from === chatJid);

        let userSocket = null;
        if (!isAdmin) {
            const { getUserSession } = require('./userSessions');
            const uSess = getUserSession(req.user.userId);
            if (uSess && uSess.status === 'connected' && uSess.socket) {
                userSocket = uSess.socket;
            }
            // Strict ownership verification: Non-admin must own messages in this chat or have connected session
            if (!userHasChat && !userSocket) {
                return res.status(403).json({
                    success: false,
                    message: 'सुरक्षा उल्लंघन: आपके पास इस चैट या ग्रुप की जानकारी देखने की अनुमति नहीं है।'
                });
            }
        }

        const isGroup = chatJid.endsWith('@g.us');
        let groupMeta = null;

        // Isolate socket query: Admin uses admin socket, user uses their own socket
        const activeTargetSocket = isAdmin ? (sock || global.__waAdminSocket) : userSocket;
        if (isGroup && activeTargetSocket && typeof activeTargetSocket.groupMetadata === 'function') {
            try {
                groupMeta = await activeTargetSocket.groupMetadata(chatJid);
            } catch (err) {
                // If non-admin fails to query group metadata on their socket, they don't belong to the group
                if (!isAdmin && !userHasChat) {
                    return res.status(403).json({
                        success: false,
                        message: 'सुरक्षा उल्लंघन: आप इस ग्रुप के सदस्य नहीं हैं।'
                    });
                }
            }
        } else if (isGroup && !isAdmin && !userHasChat) {
            return res.status(403).json({
                success: false,
                message: 'सुरक्षा उल्लंघन: आपके पास इस ग्रुप की जानकारी देखने की अनुमति नहीं है।'
            });
        }

        const all = userMessages.filter(m => m.chatJid === chatJid || m.from === chatJid);
        const mediaItems = all.filter(m => m.mediaUrl).map(m => ({
            id: m.id,
            date: m.date,
            type: m.mediaType,
            url: m.mediaUrl,
            fileName: m.fileName,
            fileSize: m.fileSize
        }));

        res.json({
            success: true,
            chatJid,
            isGroup,
            groupMetadata: groupMeta ? {
                subject: groupMeta.subject,
                desc: groupMeta.desc?.toString() || null,
                owner: groupMeta.owner,
                creation: groupMeta.creation,
                size: groupMeta.size || groupMeta.participants?.length || 0,
                participants: (groupMeta.participants || []).map(p => ({
                    id: p.id,
                    admin: p.admin || null,
                    number: p.id.split('@')[0]
                }))
            } : null,
            stats: {
                totalMessages: all.length,
                mediaCount: mediaItems.length
            },
            sharedMedia: mediaItems
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/incoming/chat', authRequired, (req, res) => {
    try {
        const chatJid = req.body?.chatJid || req.query?.chatJid;
        if (!chatJid) {
            return res.status(400).json({ success: false, message: 'chatJid is required' });
        }
        if (req.user && req.user.role !== 'admin') {
            const userMessages = getIncomingMessages(req.user);
            const ownsChat = userMessages.some(m => m.chatJid === chatJid || m.from === chatJid);
            if (!ownsChat) {
                return res.status(403).json({
                    success: false,
                    message: 'सुरक्षा उल्लंघन: आप दूसरे यूजर की चैट को डिलीट नहीं कर सकते।'
                });
            }
        }
        deleteChatMessages(chatJid, req.user);
        broadcastIncomingEvent('chat_deleted', { chatJid }, req.user.role === 'admin' ? null : req.user.userId);
        res.json({ success: true, message: 'Chat messages cleared successfully' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

/* =========================================================
   MESSAGE REPORTS API
========================================================= */

app.get('/api/reports/messages', authRequired, async (req, res) => {
    try {
        const { 
            startDate, fromDate, 
            endDate, toDate, 
            status, search,
            from, fromNumber,
            to, toNumber,
            type, source,
            scope // 'admin' | 'users' | 'all'
        } = req.query;

        const VALID_SYSTEM_SOURCES = ['web', 'api', 'group', 'campaign', 'schedule', 'scheduler', 'panel', 'bulk', 'tts'];

        let rawUserReports = [];
        if (dbConnection.readyState === 1) {
            try {
                let dbQuery = {};
                // Strictly filter only messages generated by system/panel/API
                dbQuery.source = { $in: VALID_SYSTEM_SOURCES };

                if (req.user.role !== 'admin') {
                    const userMobile10 = req.user.mobile ? String(req.user.mobile).replace(/\D/g, '').slice(-10) : '';
                    const userUsername = req.user.username ? String(req.user.username).toLowerCase() : '';
                    const userId = req.user.userId || req.user.id || req.user._id;

                    let userConnectedNum10 = '';
                    try {
                        const { getUserSession } = require('./userSessions');
                        const sess = getUserSession(userId);
                        if (sess && sess.connectedNumber) {
                            userConnectedNum10 = String(sess.connectedNumber).replace(/\D/g, '').slice(-10);
                        }
                    } catch {}

                    const orConditions = [
                        { ownerUserId: userId },
                        { ownerUserId: req.user.userId },
                        { ownerUserId: userUsername }
                    ];
                    if (userMobile10) {
                        orConditions.push({ from: new RegExp(userMobile10) });
                        orConditions.push({ session: new RegExp(userMobile10) });
                    }
                    if (userConnectedNum10) {
                        orConditions.push({ from: new RegExp(userConnectedNum10) });
                        orConditions.push({ session: new RegExp(userConnectedNum10) });
                    }
                    dbQuery.$or = orConditions;
                } else if (scope === 'admin') {
                    dbQuery.$or = [
                        { ownerUserId: 'admin' },
                        { ownerUserId: 'ADMIN' },
                        { ownerUserId: req.user.userId },
                        { ownerUserId: null },
                        { ownerUserId: '' }
                    ];
                } else if (scope === 'users' || scope === 'user') {
                    dbQuery.$and = [
                        { ownerUserId: { $ne: 'admin' } },
                        { ownerUserId: { $ne: 'ADMIN' } },
                        { ownerUserId: { $ne: req.user.userId } }
                    ];
                }
                rawUserReports = await MessageReportModel.find(dbQuery).sort({ date: -1 }).limit(5000).lean();
            } catch (dbErr) {
                console.warn('[Reports API] PostgreSQL query warning:', dbErr.message);
            }
        }

        if (!rawUserReports || rawUserReports.length === 0) {
            rawUserReports = getMessageReports(req.user);
            if (req.user.role === 'admin') {
                if (scope === 'admin') {
                    rawUserReports = rawUserReports.filter(r => !r.ownerUserId || r.ownerUserId === 'admin' || r.ownerUserId === 'ADMIN' || r.ownerUserId === req.user.userId);
                } else if (scope === 'users' || scope === 'user') {
                    rawUserReports = rawUserReports.filter(r => r.ownerUserId && r.ownerUserId !== 'admin' && r.ownerUserId !== 'ADMIN' && r.ownerUserId !== req.user.userId);
                }
            }
        }

        // Strictly exclude direct messages sent from mobile phone or without valid system source
        rawUserReports = (rawUserReports || []).filter(r => 
            r && 
            r.source && 
            VALID_SYSTEM_SOURCES.includes(String(r.source).toLowerCase()) && 
            r.source !== 'direct'
        );

        const allUserReports = rawUserReports.map(r => {
            // Infer or normalize type
            let msgType = r.type;
            if (!msgType) {
                const m = (r.message || '').toLowerCase();
                if (m.startsWith('[image') || m.includes('.jpg') || m.includes('.png') || m.includes('.jpeg') || m.includes('.webp')) {
                    msgType = 'image';
                } else if (m.startsWith('[video') || m.includes('.mp4') || m.includes('.mov')) {
                    msgType = 'video';
                } else if (m.startsWith('[audio') || m.includes('.mp3') || m.includes('.ogg') || m.includes('.opus')) {
                    msgType = 'audio';
                } else if (m.startsWith('[document') || m.startsWith('[file') || m.includes('.pdf') || m.includes('.docx') || m.includes('.xlsx')) {
                    msgType = 'document';
                } else if (m.startsWith('[sticker')) {
                    msgType = 'sticker';
                } else {
                    msgType = 'text';
                }
            }

            const msgSource = String(r.source || 'web').toLowerCase();

            return {
                ...r,
                type: msgType,
                source: msgSource
            };
        });

        let reports = [...allUserReports];

        // Date range filtering
        const startFilter = fromDate || startDate;
        if (startFilter) {
            const start = new Date(startFilter).getTime();
            reports = reports.filter(r => new Date(r.date).getTime() >= start);
        }
        const endFilter = toDate || endDate;
        if (endFilter) {
            const end = new Date(endFilter);
            end.setHours(23, 59, 59, 999);
            reports = reports.filter(r => new Date(r.date).getTime() <= end.getTime());
        }

        // Status filtering
        if (status && status !== 'all') {
            reports = reports.filter(r => String(r.status || '').toLowerCase() === String(status).toLowerCase());
        }

        // From Number filtering
        const fNum = fromNumber || from;
        if (fNum && fNum !== 'all') {
            const cleanFrom = String(fNum).replace(/\D/g, '');
            reports = reports.filter(r => {
                const rFrom = String(r.from || r.session || '').replace(/\D/g, '');
                return cleanFrom ? rFrom.includes(cleanFrom) : String(r.from || '').toLowerCase().includes(String(fNum).toLowerCase());
            });
        }

        // To Number filtering
        const tNum = toNumber || to;
        if (tNum) {
            const cleanTo = String(tNum).replace(/\D/g, '');
            reports = reports.filter(r => {
                const rTo = String(r.to || r.recipient || '').replace(/\D/g, '');
                return cleanTo ? rTo.includes(cleanTo) : String(r.to || '').toLowerCase().includes(String(tNum).toLowerCase());
            });
        }

        // Type filtering
        if (type && type !== 'all') {
            reports = reports.filter(r => String(r.type || '').toLowerCase() === String(type).toLowerCase());
        }

        // Source filtering
        if (source && source !== 'all') {
            reports = reports.filter(r => String(r.source || '').toLowerCase() === String(source).toLowerCase());
        }

        // Search text filtering
        if (search) {
            const q = search.toLowerCase();
            reports = reports.filter(r => 
                (r.to && r.to.toLowerCase().includes(q)) ||
                (r.from && r.from.toLowerCase().includes(q)) ||
                (r.message && r.message.toLowerCase().includes(q)) ||
                (r.type && r.type.toLowerCase().includes(q)) ||
                (r.source && r.source.toLowerCase().includes(q))
            );
        }

        const stats = {
            total: allUserReports.length,
            read: allUserReports.filter(r => r.status === 'read').length,
            delivered: allUserReports.filter(r => r.status === 'delivered').length,
            sent: allUserReports.filter(r => r.status === 'sent').length,
            failed: allUserReports.filter(r => r.status === 'failed').length,
            pending: allUserReports.filter(r => r.status === 'pending' || r.status === 'queued').length,
            filtered: reports.length
        };

        res.json({
            success: true,
            total: reports.length,
            stats,
            reports
        });
    } catch (error) {
        console.error('Reports fetch error:', error);
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

/* =========================================================
   USER DASHBOARD LIVE STATS
========================================================= */

app.get('/api/dashboard/stats', authRequired, async (req, res) => {
    try {
        const user = req.user;
        const userId = user.userId;
        const isAdmin = user.role === 'admin' || String(userId).toUpperCase() === 'ADMIN';

        // 1. Devices: live connected vs allowed
        let connected = 0;
        const { sessions } = require('./userSessions');
        const userSession = sessions.get(userId);
        if (userSession && userSession.status === 'connected' && userSession.socket) {
            connected = 1;
        } else if (isAdmin && global.__waAdminSocket && global.__waAdminSocket.user?.id) {
            connected = 1;
        }

        let allowedDevices = 1;
        try {
            const features = await getUserPlanFeatures(user);
            allowedDevices = features.deviceLimit || 1;
        } catch {}

        // 2. Messages Today: total sent count today from DB
        let today = '2026-11-28';
        try {
            today = typeof getTodayDateIST === 'function' ? getTodayDateIST() : new Date().toISOString().slice(0, 10);
        } catch {
            today = new Date().toISOString().slice(0, 10);
        }
        let todayCount = 0;
        let scheduledCount = 0;
        let savedContacts = 0;
        let totalGroups = 0;

        const { query: dbQuery } = require('./db');
        try {
            const todayRes = await dbQuery(
                isAdmin 
                    ? `SELECT COUNT(*) AS count FROM message_reports WHERE "date" LIKE $1`
                    : `SELECT COUNT(*) AS count FROM message_reports WHERE "ownerUserId" = $1 AND "date" LIKE $2`,
                isAdmin ? [`${today}%`] : [userId, `${today}%`]
            );
            todayCount = parseInt(todayRes.rows[0]?.count || 0, 10);
        } catch (e) {
            console.warn('[DashboardStats] todayCount error:', e.message);
        }

        // 3. Number of Groups: live from connected socket
        let activeSocket = userSession?.socket;
        if (isAdmin && (!activeSocket || !activeSocket.user?.id)) {
            activeSocket = getActiveAdminSocket();
        }
        if (activeSocket && activeSocket.user?.id) {
            try {
                const groups = await Promise.race([
                    activeSocket.groupFetchAllParticipating(),
                    new Promise(resolve => setTimeout(() => resolve(null), 2500))
                ]);
                if (groups) {
                    totalGroups = Object.keys(groups).length;
                }
            } catch {
                if (activeSocket.chats) {
                    totalGroups = Object.keys(activeSocket.chats).filter(k => k.endsWith('@g.us')).length;
                }
            }
        }

        // 4. Saved Contacts: count from contacts table in DB
        try {
            const cntRes = await dbQuery(
                isAdmin
                    ? `SELECT COUNT(*) AS count FROM contacts`
                    : `SELECT COUNT(*) AS count FROM contacts WHERE "ownerUserId" = $1 OR "ownerUserId" IS NULL`,
                isAdmin ? [] : [userId]
            );
            savedContacts = parseInt(cntRes.rows[0]?.count || 0, 10);
        } catch (e) {
            console.warn('[DashboardStats] savedContacts error:', e.message);
        }

        // 5. Scheduled Messages: live count from DB
        try {
            const schedRes = await dbQuery(
                isAdmin
                    ? `SELECT COUNT(*) AS count FROM scheduled_messages WHERE "status" = 'pending' AND "scheduledAt" >= NOW()`
                    : `SELECT COUNT(*) AS count FROM scheduled_messages WHERE "ownerUserId" = $1 AND "status" = 'pending' AND "scheduledAt" >= NOW()`,
                isAdmin ? [] : [userId]
            );
            scheduledCount = parseInt(schedRes.rows[0]?.count || 0, 10);
        } catch (e) {
            console.warn('[DashboardStats] scheduledCount error:', e.message);
        }

        // 6. 12-Month Activity: Jan-Dec for current year
        const currentYear = new Date().getFullYear();
        const monthlyActivity = new Array(12).fill(0);
        try {
            const monthlyRes = await dbQuery(
                isAdmin
                    ? `SELECT SUBSTRING("date" FROM 1 FOR 7) AS ym, COUNT(*) AS count 
                       FROM message_reports 
                       WHERE "date" LIKE $1 
                       GROUP BY ym`
                    : `SELECT SUBSTRING("date" FROM 1 FOR 7) AS ym, COUNT(*) AS count 
                       FROM message_reports 
                       WHERE "ownerUserId" = $1 AND "date" LIKE $2 
                       GROUP BY ym`,
                isAdmin ? [`${currentYear}-%`] : [userId, `${currentYear}-%`]
            );
            for (const row of (monthlyRes.rows || [])) {
                if (row.ym) {
                    const monthNum = parseInt(row.ym.split('-')[1], 10);
                    if (monthNum >= 1 && monthNum <= 12) {
                        monthlyActivity[monthNum - 1] = parseInt(row.count, 10);
                    }
                }
            }
        } catch (e) {
            console.warn('[DashboardStats] monthlyActivity error:', e.message);
        }

        res.json({
            success: true,
            devices: {
                connected,
                allowed: allowedDevices
            },
            messagesToday: todayCount,
            totalGroups,
            savedContacts,
            scheduledMessages: scheduledCount,
            monthlyActivity
        });
    } catch (error) {
        console.error('Dashboard stats fetch error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

/* =========================================================
   CONTACTS & CONTACT GROUPS APIS
========================================================= */

app.get('/api/contacts', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const groupFilter = req.query.group;

        // Strictly return only real contacts owned by this user
        let sql = `SELECT * FROM contacts WHERE "ownerUserId" = $1`;
        const params = [userId];

        if (groupFilter && groupFilter !== 'All') {
            params.push(groupFilter);
            sql += ` AND "group" = $${params.length}`;
        }

        sql += ` ORDER BY "updatedAt" DESC LIMIT 1000`;
        const result = await dbQuery(sql, params);

        res.json({
            success: true,
            contacts: result.rows.map(r => ({
                id: r.id,
                name: r.name || 'Unknown',
                mobile: r.phone ? (r.phone.startsWith('+') ? r.phone : `+91 ${r.phone}`) : '',
                cleanNumber: r.phone ? r.phone.replace(/\D/g, '').slice(-10) : '',
                group: r.group || 'General',
                type: r.type || 'Customer',
                status: r.status || 'Active',
                email: r.email || '',
                addedDate: r.updatedAt ? new Date(r.updatedAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
            }))
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/contacts', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const isAdmin = req.user.role === 'admin';
        const { id, name, mobile, group, type, status, email } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: 'Contact name is required' });
        }
        const cleanPhone = String(mobile || '').replace(/\D/g, '').slice(-10);
        if (!cleanPhone) {
            return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required' });
        }

        // Cross-Tenant / IDOR Protection: If updating existing contact by ID, ensure user owns it
        if (id && !isAdmin) {
            const existingRes = await dbQuery(`SELECT "ownerUserId" FROM contacts WHERE "id" = $1`, [id]);
            if (existingRes.rows.length > 0) {
                const owner = existingRes.rows[0].ownerUserId;
                if (!owner || owner !== userId) {
                    return res.status(403).json({
                        success: false,
                        message: 'Forbidden: You do not have permission to modify another user\'s contact.'
                    });
                }
            }
        }

        const contactId = id || `cnt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const groupName = (group && String(group).trim()) || 'General';

        await dbQuery(`
            INSERT INTO contacts ("id", "name", "phone", "group", "ownerUserId", "type", "status", "email", "updatedAt")
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
            ON CONFLICT ("id") DO UPDATE SET
                "name" = EXCLUDED."name",
                "phone" = EXCLUDED."phone",
                "group" = EXCLUDED."group",
                "type" = EXCLUDED."type",
                "status" = EXCLUDED."status",
                "email" = EXCLUDED."email",
                "updatedAt" = NOW()
            WHERE contacts."ownerUserId" = EXCLUDED."ownerUserId" OR $9 = true
        `, [contactId, name.trim(), cleanPhone, groupName, userId, type || 'Customer', status || 'Active', email || '', isAdmin]);

        // Auto ensure group exists in contact_groups
        await dbQuery(`
            INSERT INTO contact_groups ("id", "ownerUserId", "name", "createdAt")
            VALUES ($1, $2, $3, NOW())
            ON CONFLICT DO NOTHING
        `, [`grp_${userId}_${groupName.toLowerCase().replace(/\s+/g, '_')}`, userId, groupName]).catch(() => {});

        res.json({
            success: true,
            message: 'Contact saved successfully',
            contact: {
                id: contactId,
                name: name.trim(),
                mobile: `+91 ${cleanPhone}`,
                cleanNumber: cleanPhone,
                group: groupName,
                type: type || 'Customer',
                status: status || 'Active',
                email: email || ''
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/contacts/:id', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const isAdmin = req.user.role === 'admin';
        const contactId = req.params.id;

        if (isAdmin) {
            await dbQuery(`DELETE FROM contacts WHERE "id" = $1`, [contactId]);
        } else {
            await dbQuery(`DELETE FROM contacts WHERE "id" = $1 AND "ownerUserId" = $2`, [contactId, userId]);
        }

        res.json({ success: true, message: 'Contact deleted' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/contact-groups', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const isAdmin = req.user.role === 'admin';

        const sql = isAdmin
            ? `SELECT "group", COUNT(*) as count FROM contacts WHERE "group" IS NOT NULL AND "group" != '' GROUP BY "group" ORDER BY "group" ASC`
            : `SELECT "group", COUNT(*) as count FROM contacts WHERE "ownerUserId" = $1 AND "group" IS NOT NULL AND "group" != '' GROUP BY "group" ORDER BY "group" ASC`;
        const result = await dbQuery(sql, isAdmin ? [] : [userId]);

        const groupsList = result.rows.map(r => ({
            name: r.group,
            count: parseInt(r.count || 0, 10)
        }));

        if (!groupsList.some(g => g.name.toLowerCase() === 'general')) {
            groupsList.unshift({ name: 'General', count: 0 });
        }

        res.json({
            success: true,
            groups: groupsList
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/contact-groups', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: 'Group name is required' });
        }
        const groupName = name.trim();
        const grpId = `grp_${userId}_${groupName.toLowerCase().replace(/\s+/g, '_')}`;

        await dbQuery(`
            INSERT INTO contact_groups ("id", "ownerUserId", "name", "createdAt")
            VALUES ($1, $2, $3, NOW())
            ON CONFLICT DO NOTHING
        `, [grpId, userId, groupName]);

        res.json({ success: true, message: 'Contact group created', group: { name: groupName, count: 0 } });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/contact-groups/:name', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const groupName = req.params.name;

        await dbQuery(`DELETE FROM contact_groups WHERE "ownerUserId" = $1 AND LOWER("name") = LOWER($2)`, [userId, groupName]);
        await dbQuery(`UPDATE contacts SET "group" = 'General' WHERE "ownerUserId" = $1 AND LOWER("group") = LOWER($2)`, [userId, groupName]);

        res.json({ success: true, message: 'Contact group deleted' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

/* =========================================================
   SCHEDULED MESSAGES APIS & EXECUTION ENGINE
========================================================= */

app.post('/api/user/schedule', authRequired, async (req, res) => {
    try {
        const features = await getUserPlanFeatures(req.user);
        if (features.isExpired) {
            return res.status(403).json({
                success: false,
                message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
            });
        }
        if (!features.scheduleMsg && req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'Scheduled messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
            });
        }

        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const { recipients, message, scheduledDate, scheduledTime, session, attachment } = req.body;

        if (!recipients || !recipients.trim()) {
            return res.status(400).json({ success: false, message: 'Recipients are required' });
        }
        if (!scheduledDate || !scheduledTime) {
            return res.status(400).json({ success: false, message: 'Scheduled date and time are required' });
        }

        const scheduledAt = new Date(`${scheduledDate}T${scheduledTime}`);
        if (isNaN(scheduledAt.getTime())) {
            return res.status(400).json({ success: false, message: 'Invalid schedule date or time format' });
        }

        // Deduplicate recipients
        const rawList = String(recipients || '').split(/[\n,;]+/);
        const seen = new Set();
        const validRecipients = [];
        for (const r of rawList) {
            const norm = normalizeIndianNumber(r);
            if (norm && !seen.has(norm)) {
                seen.add(norm);
                validRecipients.push(norm);
            }
        }
        if (validRecipients.length === 0) {
            return res.status(400).json({ success: false, message: 'कम से कम एक मान्य 10-अंकीय मोबाइल नंबर (Recipient) आवश्यक है।' });
        }

        // Validate attachment upfront if provided
        if (attachment) {
            if (!attachment.data) {
                return res.status(400).json({ success: false, message: 'अमान्य अटैचमेंट: attachment data अनुपलब्ध है।' });
            }
            const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
            const validation = validateAndProcessMediaUpload(attachment.data, {
                claimedMimeType: attachment.type,
                claimedFileName: attachment.name,
                prefix: `sched_${userId}`
            });
            if (!validation.valid) {
                return res.status(400).json({ success: false, message: validation.error || 'अमान्य अटैचमेंट फ़ाइल।' });
            }
        } else if (!message || !message.trim()) {
            return res.status(400).json({ success: false, message: 'Message text या attachment आवश्यक है।' });
        }

        const scheduleId = `sched_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        await dbQuery(`
            INSERT INTO scheduled_messages ("id", "ownerUserId", "recipients", "message", "scheduledAt", "status", "session", "attachment", "createdAt")
            VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, NOW())
        `, [
            scheduleId,
            userId,
            validRecipients.join(','),
            message || '',
            scheduledAt.toISOString(),
            session || '',
            attachment ? JSON.stringify(attachment) : null
        ]);

        res.json({
            success: true,
            message: 'Message scheduled successfully!',
            scheduleId,
            recipientCount: validRecipients.length
        });
    } catch (e) {
        console.error('[Schedule] Error saving schedule:', e);
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/user/schedule', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const isAdmin = req.user.role === 'admin';

        const sql = isAdmin
            ? `SELECT * FROM scheduled_messages ORDER BY "scheduledAt" DESC LIMIT 100`
            : `SELECT * FROM scheduled_messages WHERE "ownerUserId" = $1 ORDER BY "scheduledAt" DESC LIMIT 100`;

        const result = await dbQuery(sql, isAdmin ? [] : [userId]);
        res.json({ success: true, schedules: result.rows });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/user/schedule/:id', authRequired, async (req, res) => {
    try {
        const { query: dbQuery } = require('./db');
        const userId = req.user.userId;
        const isAdmin = req.user.role === 'admin';
        const scheduleId = req.params.id;

        const checkSql = isAdmin
            ? `SELECT * FROM scheduled_messages WHERE "id" = $1`
            : `SELECT * FROM scheduled_messages WHERE "id" = $1 AND "ownerUserId" = $2`;
        const checkRes = await dbQuery(checkSql, isAdmin ? [scheduleId] : [scheduleId, userId]);
        if (!checkRes?.rows || checkRes.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Scheduled message not found or unauthorized' });
        }

        await dbQuery(`DELETE FROM scheduled_messages WHERE "id" = $1`, [scheduleId]);
        res.json({ success: true, message: 'Scheduled message cancelled and deleted successfully' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

let isProcessingScheduledMessages = false;

async function processScheduledMessages() {
    if (isProcessingScheduledMessages) return;
    isProcessingScheduledMessages = true;

    try {
        const { query: dbQuery } = require('./db');
        const { refundDailyUsage } = require('./auth');

        // 1. Stale job recovery (jobs stuck in processing for > 10 minutes)
        try {
            await dbQuery(`
                UPDATE scheduled_messages
                SET "status" = CASE WHEN COALESCE("retryCount", 0) < 3 THEN 'pending' ELSE 'failed' END,
                    "retryCount" = COALESCE("retryCount", 0) + 1,
                    "error" = CASE WHEN COALESCE("retryCount", 0) >= 3 THEN 'Max retries exceeded after worker timeout' ELSE 'Recovered from stuck processing' END
                WHERE "status" = 'processing'
                  AND ("processingStartedAt" IS NULL OR "processingStartedAt" < NOW() - INTERVAL '10 minutes')
            `);
        } catch (recoverErr) {
            console.warn('[Scheduler] Stale job recovery notice:', recoverErr.message);
        }

        // 2. Concurrency-safe atomic job claim using CTE FOR UPDATE SKIP LOCKED
        let claimedJobs = [];
        try {
            const claimRes = await dbQuery(`
                WITH next_jobs AS (
                    SELECT "id" FROM scheduled_messages
                    WHERE "status" = 'pending' AND "scheduledAt" <= NOW()
                    ORDER BY "scheduledAt" ASC
                    LIMIT 5
                    FOR UPDATE SKIP LOCKED
                )
                UPDATE scheduled_messages
                SET "status" = 'processing', "processingStartedAt" = NOW()
                WHERE "id" IN (SELECT "id" FROM next_jobs)
                RETURNING *;
            `);
            if (claimRes?.rows && claimRes.rows.length > 0) {
                claimedJobs = claimRes.rows;
            }
        } catch (cteErr) {
            // Fallback for mock or SQLite environments
            const fallbackRes = await dbQuery(`
                SELECT * FROM scheduled_messages 
                WHERE "status" = 'pending' AND "scheduledAt" <= NOW() 
                ORDER BY "scheduledAt" ASC 
                LIMIT 5
            `);
            if (fallbackRes?.rows && fallbackRes.rows.length > 0) {
                for (const row of fallbackRes.rows) {
                    await dbQuery(`UPDATE scheduled_messages SET "status" = 'processing', "processingStartedAt" = NOW() WHERE "id" = $1 AND "status" = 'pending'`, [row.id]);
                    claimedJobs.push(row);
                }
            }
        }

        if (claimedJobs.length === 0) {
            return;
        }

        for (const item of claimedJobs) {
            try {
                const ownerUserId = item.ownerUserId;
                const isAdmin = String(ownerUserId).toUpperCase() === 'ADMIN';
                let userObj = null;

                if (isAdmin) {
                    userObj = { userId: 'ADMIN', role: 'admin' };
                } else {
                    userObj = await User.findOne({ userId: ownerUserId });
                }

                if (!userObj) {
                    await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = 'Owner user not found' WHERE "id" = $1`, [item.id]);
                    continue;
                }

                const features = await getUserPlanFeatures(userObj);
                if (features.isExpired || (!features.scheduleMsg && !isAdmin)) {
                    await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = 'Plan expired or scheduled messaging not allowed' WHERE "id" = $1`, [item.id]);
                    continue;
                }

                // Deduplicate recipients
                const rawList = String(item.recipients || '').split(/[\n,;]+/);
                const seenRecipients = new Set();
                const validNumbers = [];
                for (const r of rawList) {
                    const norm = normalizeIndianNumber(r);
                    if (norm && !seenRecipients.has(norm)) {
                        seenRecipients.add(norm);
                        validNumbers.push(norm);
                    }
                }

                if (validNumbers.length === 0) {
                    await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = 'No valid recipients' WHERE "id" = $1`, [item.id]);
                    continue;
                }

                const { findOrLoadSession } = require('./userSessions');
                let activeSocket = null;
                let fromNumber = null;

                if (isAdmin) {
                    activeSocket = getActiveAdminSocket();
                    fromNumber = activeSocket?.user?.id ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') : (connectedNumber || 'Admin');
                } else {
                    const sessionMatch = await findOrLoadSession(item.session || null, userObj);
                    if (sessionMatch && sessionMatch.session?.status === 'connected' && sessionMatch.session?.socket && Boolean(sessionMatch.session.socket.user?.id)) {
                        activeSocket = sessionMatch.session.socket;
                        fromNumber = sessionMatch.session.connectedNumber || sessionMatch.userId;
                    }
                }

                if (!activeSocket || !activeSocket.user?.id) {
                    const ageMs = Date.now() - new Date(item.scheduledAt).getTime();
                    if (ageMs < 2 * 60 * 60 * 1000) {
                        await dbQuery(`UPDATE scheduled_messages SET "status" = 'pending' WHERE "id" = $1`, [item.id]);
                    } else {
                        await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = 'WhatsApp session disconnected after max wait time' WHERE "id" = $1`, [item.id]);
                    }
                    continue;
                }

                // Attachment Validation & payload construction
                let payload = null;
                let attachment = null;
                if (item.attachment) {
                    attachment = typeof item.attachment === 'string' ? JSON.parse(item.attachment) : item.attachment;
                }

                if (attachment && attachment.data) {
                    const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
                    const validation = validateAndProcessMediaUpload(attachment.data, {
                        claimedMimeType: attachment.type,
                        claimedFileName: attachment.name,
                        prefix: `sched_${ownerUserId}`
                    });
                    if (validation.valid) {
                        const buffer = validation.buffer;
                        const mimeType = validation.mimeType;
                        const fileName = validation.originalName || validation.safeFilename;
                        if (mimeType.startsWith('image/')) {
                            payload = { image: buffer, caption: item.message || undefined, mimetype: mimeType };
                        } else if (mimeType.startsWith('video/')) {
                            payload = { video: buffer, caption: item.message || undefined, mimetype: mimeType };
                        } else if (mimeType.startsWith('audio/')) {
                            payload = { audio: buffer, mimetype: mimeType, ptt: false };
                        } else {
                            payload = { document: buffer, fileName: fileName, caption: item.message || undefined, mimetype: mimeType };
                        }
                    } else {
                        // Invalid attachment
                        if (!item.message || !item.message.trim()) {
                            // Attachment was invalid and there is no text message: fail cleanly, never send empty text!
                            await dbQuery(`
                                UPDATE scheduled_messages 
                                SET "status" = 'failed', "sentAt" = NOW(), "error" = $1 
                                WHERE "id" = $2
                            `, [validation.error || 'Invalid media attachment and no text message', item.id]);
                            continue;
                        }
                        payload = { text: item.message.trim() };
                    }
                } else if (item.message && item.message.trim()) {
                    payload = { text: item.message.trim() };
                } else {
                    await dbQuery(`
                        UPDATE scheduled_messages 
                        SET "status" = 'failed', "sentAt" = NOW(), "error" = 'Empty message and no attachment' 
                        WHERE "id" = $1
                    `, [item.id]);
                    continue;
                }

                // Check and reserve daily usage quota
                const quotaCheck = await checkAndIncrementDailyUsage(userObj, validNumbers.length);
                if (!quotaCheck.allowed) {
                    await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = $1 WHERE "id" = $2`, [quotaCheck.message || 'Daily limit exceeded', item.id]);
                    continue;
                }

                let deliveredCount = 0;
                let failedCount = 0;
                const recipientResults = [];

                for (const num of validNumbers) {
                    try {
                        const jid = `${num}@s.whatsapp.net`;
                        const resMsg = await activeSocket.sendMessage(jid, payload);
                        const msgId = resMsg?.key?.id || `sched_m_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
                        deliveredCount++;
                        recipientResults.push({ recipient: num, status: 'sent', messageId: msgId, timestamp: new Date().toISOString() });

                        appendMessageReport({
                            id: msgId,
                            date: new Date().toISOString(),
                            ownerUserId: ownerUserId,
                            from: fromNumber || String(userObj.mobile || 'User'),
                            to: num,
                            message: item.message || (attachment?.name ? `[${attachment.name}]` : '[Attachment]'),
                            status: 'sent',
                            session: fromNumber || 'default',
                            type: attachment ? (attachment.type?.split('/')[0] || 'media') : 'text',
                            source: 'schedule'
                        });
                    } catch (sendErr) {
                        failedCount++;
                        recipientResults.push({ recipient: num, status: 'failed', error: sendErr.message, timestamp: new Date().toISOString() });
                        console.warn(`[Scheduler] Failed sending scheduled message to ${num}:`, sendErr.message);
                    }
                    if (validNumbers.length > 1) {
                        await new Promise(r => setTimeout(r, 1200));
                    }
                }

                // Reconciliation: refund quota for failed dispatches
                if (failedCount > 0 && typeof refundDailyUsage === 'function') {
                    await refundDailyUsage(userObj, failedCount).catch(e => console.warn('[Scheduler] Quota refund warning:', e.message));
                }

                // Determine accurate final status
                let finalStatus = 'sent';
                if (deliveredCount === 0) {
                    finalStatus = 'failed';
                } else if (failedCount > 0) {
                    finalStatus = 'partial';
                }

                await dbQuery(`
                    UPDATE scheduled_messages 
                    SET "status" = $1, 
                        "sentAt" = NOW(),
                        "deliveredCount" = $2,
                        "failedCount" = $3,
                        "recipientResults" = $4
                    WHERE "id" = $5
                `, [
                    finalStatus,
                    deliveredCount,
                    failedCount,
                    JSON.stringify(recipientResults),
                    item.id
                ]);

                console.log(`[Scheduler] Completed scheduled message #${item.id} with status=${finalStatus} (${deliveredCount} delivered, ${failedCount} failed)`);
            } catch (jobErr) {
                console.error(`[Scheduler] Error processing scheduled message ${item.id}:`, jobErr);
                await dbQuery(`UPDATE scheduled_messages SET "status" = 'failed', "sentAt" = NOW(), "error" = $1 WHERE "id" = $2`, [jobErr.message, item.id]).catch(() => {});
            }
        }
    } catch (schedErr) {
        console.error('[Scheduler] Engine poll notice:', schedErr.message);
    } finally {
        isProcessingScheduledMessages = false;
    }
}

const scheduledMessagesTimer = setInterval(() => {
    processScheduledMessages().catch(err => {
        console.error('[Scheduler] Interval error:', err.message);
    });
}, 25000);
if (typeof scheduledMessagesTimer?.unref === 'function') scheduledMessagesTimer.unref();

/* =========================================================
   WHATSAPP LIST
========================================================= */

app.get('/api/whatsapp/list', authRequired, adminRequired, (req, res) => {
    if (connectionStatus !== 'connected' || !connectedNumber) {
        return res.json({
            success: true,
            whatsapp: []
        });
    }

    res.json({
        success: true,
        whatsapp: [
            {
                id: 'default',
                number: connectedNumber,
                name: 'Connected WhatsApp',
                status: 'connected'
            }
        ]
    });
});

/* =========================================================
   WHATSAPP GROUPS APIs
========================================================= */

app.get('/api/whatsapp/groups', authRequired, async (req, res) => {
    try {
        const features = await getUserPlanFeatures(req.user);
        if (features.isExpired) {
            return res.status(403).json({
                success: false,
                message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
            });
        }
        if (!features.groupOption) {
            return res.status(403).json({
                success: false,
                message: 'Group messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
            });
        }

        const { findOrLoadSession } = require('./userSessions');
        const sessionParam = req.query.session || null;
        const match = await findOrLoadSession(sessionParam, req.user);
        let activeSocket = null;

        if (match && match.session?.status === 'connected' && match.session?.socket && Boolean(match.session.socket.user?.id)) {
            activeSocket = match.session.socket;
        } else if (req.user.role === 'admin') {
            activeSocket = getActiveAdminSocket();
        }

        if (!activeSocket || !activeSocket.user?.id) {
            return res.status(400).json({ 
                success: false, 
                message: 'WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard से QR कोड स्कैन करें।' 
            });
        }

        let groups = {};
        try {
            groups = await activeSocket.groupFetchAllParticipating();
        } catch (err) {
            console.log('groupFetchAllParticipating failed, trying store/chats fallback:', err.message);
            if (activeSocket.chats) {
                const allChats = Object.values(activeSocket.chats);
                allChats.forEach(chat => {
                    if (chat.id && chat.id.endsWith('@g.us')) {
                        groups[chat.id] = chat;
                    }
                });
            }
        }

        const myJid = activeSocket.user?.id?.split(':')[0]?.split('@')[0] || '';

        // Extract metadata for all participating groups
        const rawGroups = Object.values(groups);
        const groupList = await Promise.all(rawGroups.map(async (group) => {
            const gid = group.id || group.jid;
            let dp = null;
            try {
                if (typeof activeSocket.profilePictureUrl === 'function') {
                    // Quick timeout attempt for group picture
                    dp = await Promise.race([
                        activeSocket.profilePictureUrl(gid, 'image').catch(() => null),
                        new Promise(resolve => setTimeout(() => resolve(null), 1000))
                    ]);
                }
            } catch (e) {}

            const participants = (group.participants || []).map(p => {
                const phone = String(p.id || '').split(':')[0].split('@')[0].replace(/\D/g, '');
                const isAdmin = p.admin === 'admin' || p.admin === 'superadmin';
                return {
                    id: p.id,
                    phone: phone,
                    role: p.admin === 'superadmin' ? 'Super Admin' : (p.admin === 'admin' ? 'Admin' : 'Member'),
                    isAdmin: isAdmin,
                    isSuperAdmin: p.admin === 'superadmin'
                };
            });

            const myParticipant = participants.find(p => p.phone === myJid);
            const myRole = myParticipant?.isSuperAdmin ? 'Super Admin' : (myParticipant?.isAdmin ? 'Admin' : 'Member');

            return {
                id: gid,
                subject: group.subject || group.name || 'Unnamed Group',
                size: participants.length || group.size || 0,
                desc: group.desc?.toString() || '',
                creation: group.creation ? new Date(group.creation * 1000).toISOString() : null,
                owner: group.owner ? String(group.owner).split(':')[0].split('@')[0] : null,
                dp: dp,
                myRole: myRole,
                participants: participants
            };
        }));

        res.json({ 
            success: true, 
            groups: groupList,
            total: groupList.length 
        });
    } catch (error) {
        console.error('Fetch groups error:', error);
        res.status(500).json({ 
            success: false, 
            message: error.message || 'ग्रुप्स लोड करने में समस्या हुई।' 
        });
    }
});

app.post('/api/send-group-message', authRequired, attachmentBodyParser, async (req, res) => {
    let reservedQuotaCount = 0;
    try {
        const features = await getUserPlanFeatures(req.user);
        if (features.isExpired) {
            return res.status(403).json({
                success: false,
                message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
            });
        }
        if (!features.webAccess && req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'Web messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
            });
        }
        if (!features.groupOption) {
            return res.status(403).json({
                success: false,
                message: 'Group messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
            });
        }

        const { message, session, attachment } = req.body;
        const rawGroupIds = req.body?.groupIds;

        if (!Array.isArray(rawGroupIds) || rawGroupIds.length === 0) {
            return res.status(400).json({ 
                success: false, 
                message: 'कम से कम एक group चुनें' 
            });
        }

        // Deduplicate group IDs
        const groupIds = Array.from(new Set(rawGroupIds.filter(Boolean)));
        if (groupIds.length === 0) {
            return res.status(400).json({ 
                success: false, 
                message: 'कम से कम एक मान्य group चुनें' 
            });
        }

        const maxGroupsAllowed = req.user.role === 'admin' ? 100 : 25;
        if (groupIds.length > maxGroupsAllowed) {
            return res.status(400).json({
                success: false,
                message: `सुरक्षा सीमा: एक बार में अधिकतम ${maxGroupsAllowed} ग्रुप्स पर ही मैसेज भेजा जा सकता है।`
            });
        }

        if (!message && !attachment) {
            return res.status(400).json({ 
                success: false, 
                message: 'Message या attachment आवश्यक है।' 
            });
        }

        // 1. Validate active WhatsApp socket FIRST (before reserving quota)
        const { findOrLoadSession } = require('./userSessions');
        const match = await findOrLoadSession(session || null, req.user);
        let activeSocket = null;
        let fromNumber = null;

        if (match && match.session?.status === 'connected' && match.session?.socket && Boolean(match.session.socket.user?.id)) {
            activeSocket = match.session.socket;
            fromNumber = match.session.connectedNumber || match.userId;
        } else if (req.user.role === 'admin') {
            activeSocket = getActiveAdminSocket();
            fromNumber = activeSocket?.user?.id ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') : (connectedNumber || 'Admin');
        }

        if (!activeSocket || !activeSocket.user?.id) {
            return res.status(400).json({ 
                success: false, 
                message: 'WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard से QR कोड स्कैन करें।' 
            });
        }

        // 2. Validate attachment/payload FIRST (before reserving quota)
        let messagePayload = {};
        if (attachment && attachment.data) {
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
            const fileName = validation.originalName || validation.safeFilename;

            if (mimeType.startsWith('image/')) {
                messagePayload = { image: buffer, caption: message ? String(message) : undefined, mimetype: mimeType };
            } else if (mimeType.startsWith('video/')) {
                messagePayload = { video: buffer, caption: message ? String(message) : undefined, mimetype: mimeType };
            } else if (mimeType.startsWith('audio/')) {
                messagePayload = { audio: buffer, mimetype: mimeType, ptt: false };
            } else {
                messagePayload = { document: buffer, fileName: fileName, caption: message ? String(message) : undefined, mimetype: mimeType };
            }
        } else {
            messagePayload = { text: String(message || '') };
        }

        // 3. Pre-flight checks passed: Now check and reserve daily plan limit quota
        const quotaCheck = await checkAndIncrementDailyUsage(req.user, groupIds.length);
        if (!quotaCheck.allowed) {
            return res.status(403).json({
                success: false,
                message: quotaCheck.message || 'आज की मैसेज भेजने की दैनिक सीमा (Daily Limit) समाप्त हो चुकी है।'
            });
        }
        reservedQuotaCount = groupIds.length;

        const results = [];
        let failedCount = 0;

        for (const groupId of groupIds) {
            try {
                const sendRes = await activeSocket.sendMessage(groupId, messagePayload);
                const msgId = sendRes?.key?.id || ('grp_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6));
                results.push({ 
                    groupId, 
                    status: 'sent', 
                    messageId: msgId,
                    time: new Date().toISOString() 
                });
                appendMessageReport({
                    id: msgId,
                    date: new Date().toISOString(),
                    ownerUserId: req.user.userId,
                    from: fromNumber || String(req.user.mobile || 'User'),
                    to: groupId,
                    message: String(message || (attachment?.name ? `[${attachment.name}]` : '[Attachment]')),
                    status: 'sent',
                    session: fromNumber || 'default',
                    type: attachment ? (attachment.mimetype?.split('/')[0] || 'media') : 'text',
                    source: 'group'
                });
            } catch (err) {
                failedCount++;
                results.push({ 
                    groupId, 
                    status: 'failed', 
                    error: err.message, 
                    time: new Date().toISOString() 
                });
                appendMessageReport({
                    id: Date.now().toString() + '_' + Math.random().toString(36).substring(2, 6),
                    date: new Date().toISOString(),
                    ownerUserId: req.user.userId,
                    from: fromNumber || String(req.user.mobile || 'User'),
                    to: groupId,
                    message: String(message || (attachment?.name ? `[${attachment.name}]` : '[Attachment]')),
                    status: 'failed',
                    session: fromNumber || 'default',
                    type: attachment ? (attachment.mimetype?.split('/')[0] || 'media') : 'text',
                    source: 'group'
                });
            }
            // Anti-spam delay between groups
            if (uniqueGroupIds.length > 1) {
                await new Promise(resolve => setTimeout(resolve, 1200));
            }
        }

        // 4. Reconciliation: refund quota for failed group deliveries
        if (failedCount > 0) {
            const { refundDailyUsage } = require('./auth');
            if (typeof refundDailyUsage === 'function') {
                await refundDailyUsage(req.user, failedCount).catch(e => console.warn('[GroupSend] Refund error:', e.message));
            }
        }

        res.json({ 
            success: true, 
            results 
        });
    } catch (error) {
        console.error('Send group message error:', error);
        if (reservedQuotaCount > 0) {
            const { refundDailyUsage } = require('./auth');
            if (typeof refundDailyUsage === 'function') {
                await refundDailyUsage(req.user, reservedQuotaCount).catch(e => console.warn('[GroupSend] Full refund error:', e.message));
            }
        }
        res.status(500).json({ 
            success: false, 
            message: error.message 
        });
    }
});

app.post('/api/whatsapp/extract-members', authRequired, async (req, res) => {
    try {
        const features = await getUserPlanFeatures(req.user);
        if (features.isExpired) {
            return res.status(403).json({
                success: false,
                message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
            });
        }
        if (!features.groupOption) {
            return res.status(403).json({
                success: false,
                message: 'Group member extraction आपके वर्तमान प्लान में उपलब्ध नहीं है।'
            });
        }

        const { groupIds } = req.body;

        const { findOrLoadSession } = require('./userSessions');
        const match = await findOrLoadSession(null, req.user);
        let activeSocket = null;

        if (match && match.session?.status === 'connected' && match.session?.socket) {
            activeSocket = match.session.socket;
        } else if (req.user.role === 'admin') {
            activeSocket = getActiveAdminSocket();
        }

        if (!activeSocket) {
            return res.status(400).json({ 
                success: false, 
                message: 'WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard से QR कोड स्कैन करें।' 
            });
        }

        if (!Array.isArray(groupIds) || groupIds.length === 0) {
            return res.status(400).json({ 
                success: false, 
                message: 'कम से कम एक group चुनें' 
            });
        }

        let allMembers = [];

        for (const groupId of groupIds) {
            try {
                const metadata = await activeSocket.groupMetadata(groupId);
                const groupName = metadata.subject;

                metadata.participants.forEach(p => {
                    allMembers.push({
                        groupName: groupName,
                        groupId: groupId,
                        userNumber: p.id.split('@')[0],
                        jid: p.id,
                        admin: p.admin || 'member'
                    });
                });
            } catch (err) {
                console.error(`Failed to fetch metadata for group ${groupId}:`, err.message);
            }
        }

        res.json({ 
            success: true, 
            members: allMembers 
        });
    } catch (error) {
        console.error('Extract members error:', error);
        res.status(500).json({ 
            success: false, 
            message: error.message 
        });
    }
});

/* =========================================================
   NORMALIZE INDIAN NUMBER
========================================================= */

function normalizeIndianNumber(number) {
    if (!number) {
        return null;
    }

    let value = String(number)
        .trim()
        .replace(/\s+/g, '')
        .replace(/-/g, '')
        .replace(/\(/g, '')
        .replace(/\)/g, '');

    if (value.startsWith('+91')) {
        value = value.substring(3);
    }

    if (value.startsWith('91') && value.length === 12) {
        value = value.substring(2);
    }

    value = value.replace(/\D/g, '');

    if (!/^[6-9]\d{9}$/.test(value)) {
        return null;
    }

    return `91${value}`;
}

/* =========================================================
   SEND SINGLE WHATSAPP MESSAGE (WITH ATTACHMENT & BUTTONS)
========================================================= */

async function sendWhatsAppMessage(targetSocket, number, message, attachment = null, buttons = [], options = {}) {
    const s = targetSocket || (global.__waAdminSocket || sock);
    if (!s || typeof s.sendMessage !== 'function') {
        throw new Error('WhatsApp socket is not available');
    }

    const jid = `${number}@s.whatsapp.net`;
    let textToSend = String(message || '').trim();

    if (Array.isArray(buttons) && buttons.length > 0) {
        const validButtons = buttons.filter(b => b && b.label && String(b.label).trim());
        if (validButtons.length > 0) {
            textToSend += (textToSend ? '\n\n' : '') + validButtons.map((b) => {
                if (b.type === 'url') {
                    return `🔗 ${b.label}: ${b.value || ''}`;
                } else if (b.type === 'call') {
                    return `📞 ${b.label}: ${b.value || ''}`;
                } else {
                    return `🔘 [${b.label}]`;
                }
            }).join('\n');
        }
    }

    if (attachment && attachment.data) {
        const { validateAndProcessMediaUpload } = require('./utils/mediaValidator');
        const validation = validateAndProcessMediaUpload(attachment.data, {
            claimedMimeType: attachment.type,
            claimedFileName: attachment.name,
            prefix: 'out'
        });
        if (!validation.valid) {
            throw new Error(`Media validation failed: ${validation.error}`);
        }

        const buffer = validation.buffer;
        const mimeType = validation.mimeType || attachment.type || 'application/octet-stream';
        const fileName = validation.originalName || validation.safeFilename || attachment.name || 'document';

        if (mimeType.startsWith('image/')) {
            return await s.sendMessage(jid, { image: buffer, caption: textToSend || undefined, mimetype: mimeType }, options);
        } else if (mimeType.startsWith('video/')) {
            return await s.sendMessage(jid, { video: buffer, caption: textToSend || undefined, mimetype: mimeType }, options);
        } else if (mimeType.startsWith('audio/')) {
            const audioRes = await s.sendMessage(jid, { audio: buffer, mimetype: mimeType, ptt: false }, options);
            if (textToSend) {
                await s.sendMessage(jid, { text: textToSend }, options);
            }
            return audioRes;
        } else {
            return await s.sendMessage(jid, { document: buffer, fileName: fileName, caption: textToSend || undefined, mimetype: mimeType }, options);
        }
    }

    if (!textToSend) {
        throw new Error('Message or attachment is required');
    }

    return await s.sendMessage(jid, { text: textToSend }, options);
}

/* =========================================================
   SEND MESSAGE API
========================================================= */

app.post('/api/send-message', authRequired, attachmentBodyParser, async (req, res) => {
    try {
        const { whatsappId, numbers, message, attachment, buttons } = req.body;

        const { findOrLoadSession } = require('./userSessions');
        const sessionMatch = await findOrLoadSession(whatsappId, req.user);
        let activeSocket = null;
        let fromNumber = null;

        if (sessionMatch && sessionMatch.session?.status === 'connected' && sessionMatch.session?.socket) {
            activeSocket = sessionMatch.session.socket;
            fromNumber = sessionMatch.session.connectedNumber || sessionMatch.userId;
        } else if (req.user.role === 'admin' && (!whatsappId || whatsappId === 'default' || whatsappId === 'admin')) {
            activeSocket = getActiveAdminSocket();
            fromNumber = activeSocket?.user?.id ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') : (connectedNumber || 'Admin');
        }

        if (!activeSocket) {
            return res.status(400).json({
                success: false,
                message: 'चयनित WhatsApp कनेक्टेड नहीं है। कृपया पहले Dashboard से QR कोड स्कैन करें।'
            });
        }

        const hasMessage = message && String(message).trim();
        const hasAttachment = attachment && attachment.data;

        if (!hasMessage && !hasAttachment) {
            return res.status(400).json({
                success: false,
                message: 'कम से कम Message या Attachment देना आवश्यक है'
            });
        }

        if (hasAttachment) {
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
            attachment.data = validation.buffer;
            attachment.type = validation.mimeType;
            attachment.name = validation.originalName || validation.safeFilename;
        }

        if (!Array.isArray(numbers) || numbers.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'कम से कम एक mobile number दीजिए'
            });
        }

        const validNumbers = [];
        const invalidNumbers = [];

        for (const item of numbers) {
            const normalized = normalizeIndianNumber(item);
            if (normalized) {
                validNumbers.push(normalized);
            } else {
                invalidNumbers.push(item);
            }
        }

        if (validNumbers.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'कोई valid 10 digit Indian number नहीं मिला',
                invalidNumbers
            });
        }

        const features = await getUserPlanFeatures(req.user);
        if (features.isExpired) {
            return res.status(403).json({
                success: false,
                message: 'आपका सब्सक्रिप्शन प्लान समाप्त हो चुका है। कृपया प्लान रिन्यू या अपग्रेड करें।'
            });
        }

        if (validNumbers.length > 1 && !features.bulkMsg) {
            return res.status(403).json({
                success: false,
                message: 'Bulk messaging आपके वर्तमान प्लान में उपलब्ध नहीं है। कृपया प्लान अपग्रेड करें।'
            });
        }

        // Anti-spam campaign limit check for standard users (validate BEFORE deducting quota)
        const maxAllowed = req.user.role === 'admin' ? 1000 : 50;
        if (validNumbers.length > maxAllowed) {
            return res.status(400).json({
                success: false,
                message: `सुरक्षा सीमा: एक बार में अधिकतम ${maxAllowed} नंबरों पर ही मैसेज भेजा जा सकता है।`
            });
        }

        // Queue RAM / DoS Protection Check (validate BEFORE deducting quota)
        const uId = req.user.userId;
        const currentUQueue = userQueues.get(uId) || [];
        const queuedRecipientsCount = currentUQueue.reduce((acc, j) => acc + (j.numbers?.length || 0), 0);
        
        let globalQueueTotal = 0;
        for (const q of userQueues.values()) {
            globalQueueTotal += q.length;
        }

        if (globalQueueTotal >= MAX_GLOBAL_QUEUED_JOBS) {
            return res.status(429).json({
                success: false,
                message: 'सिस्टम सर्वर वर्तमान में अत्यधिक व्यस्त है। कृपया कुछ क्षण बाद पुनः प्रयास करें।'
            });
        }

        if (currentUQueue.length >= MAX_USER_QUEUE_JOBS || (queuedRecipientsCount + validNumbers.length) > MAX_USER_QUEUED_RECIPIENTS) {
            return res.status(429).json({
                success: false,
                message: `आपकी मैसेज कतार (Queue) भर चुकी है (अधिकतम ${MAX_USER_QUEUED_RECIPIENTS} संदेश)। कृपया पिछले संदेश पूरे होने की प्रतीक्षा करें।`
            });
        }

        // Daily plan limit enforcement (deduct only after all acceptance validations pass)
        const quotaCheck = await checkAndIncrementDailyUsage(req.user, validNumbers.length);
        if (!quotaCheck.allowed) {
            return res.status(403).json({
                success: false,
                message: quotaCheck.message || 'आज की मैसेज भेजने की दैनिक सीमा (Daily Limit) समाप्त हो चुकी है।'
            });
        }

        // Extract customizable delay per user/job (fallback: 1500ms, min 500ms, max 10000ms)
        const requestedDelay = Number(req.body.delay || req.body.delayMs || req.body.timerDelay);
        const effectiveDelay = (!isNaN(requestedDelay) && requestedDelay >= 500 && requestedDelay <= 10000) 
            ? requestedDelay 
            : 1500;

        const job = {
            id: Date.now().toString(),
            ownerUserId: req.user.userId,
            fromNumber: fromNumber || String(req.user.mobile || 'User'),
            socket: activeSocket,
            numbers: validNumbers,
            message: String(message || ''),
            attachment: attachment || null,
            buttons: Array.isArray(buttons) ? buttons : [],
            invalidNumbers,
            delayMs: effectiveDelay,
            results: [],
            createdAt: new Date().toISOString()
        };

        if (!userQueues.has(uId)) {
            userQueues.set(uId, []);
        }
        userQueues.get(uId).push(job);
        activeJobsMap.set(job.id, job);

        // Keep sendingQueue updated for backward compatibility inspection
        sendingQueue.push(job);

        processUserQueue(uId);

        res.json({
            success: true,
            jobId: job.id,
            total: validNumbers.length,
            invalidNumbers,
            delayMs: effectiveDelay,
            hasAttachment: Boolean(job.attachment),
            message: 'Message sending queue में डाल दिया गया है'
        });
    } catch (error) {
        console.error('Send message error:', error);
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

/* =========================================================
   PER-USER QUEUE PROCESSOR (FAIR MULTI-QUEUE ARCHITECTURE)
========================================================= */

async function processUserQueue(userId) {
    if (userSendingState.get(userId)) {
        return;
    }
    const queue = userQueues.get(userId);
    if (!queue || queue.length === 0) {
        return;
    }

    // Dynamically resolve live connected socket for user
    let liveSocket = null;
    let liveConnectedNumber = null;
    try {
        const { sessions } = require('./userSessions');
        const userSession = sessions.get(userId);
        if (userSession?.socket && userSession?.status === 'connected') {
            liveSocket = userSession.socket;
            liveConnectedNumber = userSession.connectedNumber;
        } else if (String(userId).toUpperCase() === 'ADMIN') {
            const adminSock = getActiveAdminSocket();
            if (adminSock) {
                liveSocket = adminSock;
                liveConnectedNumber = connectedNumber;
            }
        }
    } catch (e) {}

    // Check if socket is currently available and open (Baileys v7 ws.isOpen / readyState)
    if (!liveSocket || !isWsOpen(liveSocket.ws)) {
        console.warn(`[UserQueue ${userId}] Session socket is not open (isOpen=${liveSocket?.ws?.isOpen}). Holding queue until reconnection.`);
        return;
    }

    userSendingState.set(userId, true);
    const job = queue.shift();

    // Also remove from backward-compatibility sendingQueue array
    const sqIdx = sendingQueue.findIndex(j => j.id === job.id);
    if (sqIdx >= 0) sendingQueue.splice(sqIdx, 1);

    // Update job socket to live socket
    job.socket = liveSocket;
    if (liveConnectedNumber) job.fromNumber = liveConnectedNumber;

    console.log(`\n[UserQueue ${userId}] Starting job: ${job.id} (Delay: ${job.delayMs}ms, Attachment: ${Boolean(job.attachment)}, Buttons: ${job.buttons?.length || 0})`);

    try {
        for (const number of job.numbers) {
            const reportContent = job.attachment
                ? `[${job.attachment.name || 'Attachment'}] ${job.message || ''}`.trim()
                : job.message;

            const msgType = job.attachment ? (job.attachment.mimetype?.split('/')[0] || 'media') : 'text';

            // Check if socket got disconnected in the middle of sending loop
            if (!isWsOpen(job.socket?.ws)) {
                console.warn(`[UserQueue ${userId}] Socket disconnected during sending loop. Re-queueing remaining recipients.`);
                const remainingNumbers = job.numbers.slice(job.results.length);
                if (remainingNumbers.length > 0) {
                    const remainingJob = { ...job, numbers: remainingNumbers };
                    queue.unshift(remainingJob);
                }
                break;
            }

            try {
                const dedupKey = messageDeduplicator.generateKey(userId, number, job.message || job.attachment?.name || '');
                const opMessageId = messageDeduplicator.generateBaileysMessageId(dedupKey);
                console.log(`[UserQueue ${userId}] Sending message to ${number} (msgId: ${opMessageId})`);
                const sendRes = await sendWhatsAppMessage(job.socket, number, job.message, job.attachment, job.buttons, { messageId: opMessageId });
                const messageId = sendRes?.key?.id || opMessageId;

                job.results.push({
                    number,
                    status: 'sent',
                    messageId,
                    message: 'Message sent successfully',
                    time: new Date().toISOString()
                });

                appendMessageReport({
                    id: messageId,
                    date: new Date().toISOString(),
                    ownerUserId: job.ownerUserId,
                    from: job.fromNumber || connectedNumber || 'Admin',
                    to: number,
                    message: reportContent,
                    status: 'sent',
                    session: job.fromNumber || 'default',
                    type: msgType,
                    source: 'web'
                });

                console.log(`✅ [UserQueue ${userId}] Sent: ${number} (ID: ${messageId})`);
            } catch (error) {
                job.results.push({
                    number,
                    status: 'failed',
                    message: error.message,
                    time: new Date().toISOString()
                });

                appendMessageReport({
                    id: Date.now().toString() + '_' + Math.random().toString(36).substring(2, 6),
                    date: new Date().toISOString(),
                    ownerUserId: job.ownerUserId,
                    from: job.fromNumber || connectedNumber || 'Admin',
                    to: number,
                    message: reportContent,
                    status: 'failed',
                    session: job.fromNumber || 'default',
                    type: msgType,
                    source: 'web'
                });

                console.log(`❌ [UserQueue ${userId}] Failed: ${number}`, error.message);
            }

            // Per-job custom user delay (defaults to 1500ms)
            const waitTime = Number(job.delayMs) || 1500;
            await new Promise(resolve => setTimeout(resolve, waitTime));
        }
    } finally {
        console.log(`[UserQueue ${userId}] Job completed: ${job.id}`);
        userSendingState.set(userId, false);
        // Clean activeJobsMap after 10 minutes to prevent memory leak
        setTimeout(() => activeJobsMap.delete(job.id), 10 * 60 * 1000);

        if (queue.length > 0) {
            setTimeout(() => processUserQueue(userId), 100);
        }
    }
}

function resumeUserQueue(userId) {
    if (!userId) return;
    const queue = userQueues.get(userId);
    if (queue && queue.length > 0 && !userSendingState.get(userId)) {
        console.log(`[UserQueue ${userId}] Resuming pending queue (${queue.length} jobs in queue)`);
        setImmediate(() => processUserQueue(userId));
    }
}

// Backward-compatibility wrapper
async function processQueue() {
    for (const uId of userQueues.keys()) {
        processUserQueue(uId);
    }
}

/* =========================================================
   JOB STATUS
========================================================= */

app.get('/api/send-status/:jobId', authRequired, (req, res) => {
    const jobId = req.params.jobId;
    const activeJob = activeJobsMap.get(jobId) || sendingQueue.find(job => job.id === jobId);

    if (activeJob) {
        if (req.user.role !== 'admin' && activeJob.ownerUserId !== req.user.userId) {
            return res.status(403).json({ success: false, message: 'Access denied to this job.' });
        }
        return res.json({
            success: true,
            status: activeJob.results?.length >= activeJob.numbers?.length ? 'completed' : 'processing',
            job: activeJob
        });
    }

    res.json({
        success: true,
        status: 'completed',
        jobId
    });
});

/* =========================================================
   API & WEBHOOKS SYSTEM (EXTERNAL /send-text ENDPOINTS)
========================================================= */

app.get('/api/settings/api-token', authRequired, async (req, res) => {
    try {
        const host = req.get('host') || `localhost:${PORT}`;
        const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
        const localBaseUrl = `${protocol}://${host}`;

        if (!req.user || req.user.role !== 'admin') {
            const { getUserSession } = require('./userSessions');
            const { WhatsAppSession } = require('./db');
            const active = getUserSession ? getUserSession(req.user.userId) : null;
            const dbSession = WhatsAppSession ? await WhatsAppSession.findOne({ ownerUserId: req.user.userId }).catch(() => null) : null;
            const rawNumber = active?.connectedNumber || dbSession?.phone || req.user.mobile || '';
            const session10 = String(rawNumber).replace(/\D/g, '').slice(-10);
            const isConnected = active?.status === 'connected';
            const userToken = req.user.apiToken || (req.user.apiTokenPrefix && req.user.apiTokenLast4 ? `${req.user.apiTokenPrefix}••••••••••••${req.user.apiTokenLast4}` : 'wa_••••••••••••••••');

            return res.json({
                success: true,
                settings: {
                    token: userToken,
                    isEnabled: true,
                    webhookUrl: '',
                    webhookEnabled: false,
                    totalSent: 0
                },
                token: userToken,
                isMasked: !req.user.apiToken,
                session: session10 || null,
                connectedNumber: rawNumber || null,
                connectionStatus: isConnected ? 'connected' : (active?.status || dbSession?.status || 'disconnected'),
                status: isConnected ? 'connected' : (active?.status || dbSession?.status || 'disconnected'),
                localBaseUrl,
                baseUrl: localBaseUrl,
                sampleUrl: `${localBaseUrl}/send-text?token=${userToken}&to=9876543210&message=Hello${session10 ? `&session=${session10}` : ''}`,
                sampleLocalUrl: `${localBaseUrl}/send-text?token=${userToken}&to=9876543210&message=Hello${session10 ? `&session=${session10}` : ''}`,
                sampleProductionUrl: `https://local-whatsapp.onrender.com/send-text?token=${userToken}&to=9876543210&message=Hello${session10 ? `&session=${session10}` : ''}`
            });
        }

        const settings = getApiSettings();
        const activeSession = connectedNumber ? String(connectedNumber).replace(/\D/g, '').slice(-10) : '';

        res.json({
            success: true,
            settings: {
                token: settings.token,
                isEnabled: settings.isEnabled !== false,
                webhookUrl: settings.webhookUrl || '',
                webhookEnabled: Boolean(settings.webhookEnabled),
                createdAt: settings.createdAt,
                lastUsed: settings.lastUsed,
                totalSent: settings.totalSent || 0
            },
            token: settings.token,
            session: activeSession,
            connectedNumber: connectedNumber,
            connectionStatus: connectionStatus,
            localBaseUrl,
            sampleUrl: `${localBaseUrl}/send-text?token=${settings.token}&to=XXXXXXXXXX&message=Hello${activeSession ? `&session=${activeSession}` : ''}`,
            sampleLocalUrl: `${localBaseUrl}/send-text?token=${settings.token}&to=9876543210&message=Hello${activeSession ? `&session=${activeSession}` : ''}`,
            sampleProductionUrl: `https://chatagent.in/send-text?token=${settings.token}&to=9876543210&message=Hello${activeSession ? `&session=${activeSession}` : ''}`
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/settings/api-token/regenerate', authRequired, async (req, res) => {
    try {
        if (!req.user || req.user.role !== 'admin') {
            const { generateApiTokenData } = require('./auth');
            const tokenData = generateApiTokenData();
            req.user.apiToken = tokenData.rawToken;
            req.user.apiTokenHash = tokenData.hash;
            req.user.apiTokenPrefix = tokenData.prefix;
            req.user.apiTokenLast4 = tokenData.last4;
            req.user.updatedAt = new Date();
            await req.user.save();

            return res.json({
                success: true,
                token: tokenData.rawToken,
                isMasked: false,
                message: 'नया API Token सफलतापूर्वक जनरेट हो गया है।'
            });
        }

        const settings = getApiSettings();
        const newToken = generateToken12();
        settings.token = newToken;
        settings.createdAt = new Date().toISOString();
        saveApiSettings(settings);

        console.log(`[API Settings] Token regenerated`);
        res.json({
            success: true,
            token: newToken,
            message: 'New 12-character API token generated successfully'
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/settings/api-token/toggle', authRequired, adminRequired, (req, res) => {
    try {
        const settings = getApiSettings();
        settings.isEnabled = !settings.isEnabled;
        saveApiSettings(settings);

        res.json({
            success: true,
            isEnabled: settings.isEnabled,
            message: settings.isEnabled ? 'API is now active' : 'API has been paused'
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/settings/webhook', authRequired, adminRequired, (req, res) => {
    try {
        const { webhookUrl, webhookEnabled } = req.body || {};
        const settings = getApiSettings();
        if (webhookUrl !== undefined) settings.webhookUrl = String(webhookUrl).trim();
        if (webhookEnabled !== undefined) settings.webhookEnabled = Boolean(webhookEnabled);
        saveApiSettings(settings);

        res.json({
            success: true,
            webhookUrl: settings.webhookUrl,
            webhookEnabled: settings.webhookEnabled,
            message: 'Webhook settings saved successfully'
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// Dual-index token cache: Map of token -> entry, and Map of userId -> Set of tokens
const apiTokenCache = new Map();
const userTokenIndex = new Map(); // userId -> Set of cached tokens

function invalidateApiTokenCache(identifier) {
    if (!identifier) {
        apiTokenCache.clear();
        userTokenIndex.clear();
        return;
    }
    const idStr = String(identifier).trim();
    // If it's a token directly cached
    if (apiTokenCache.has(idStr)) {
        const entry = apiTokenCache.get(idStr);
        if (entry?.user?.userId) {
            const uTokens = userTokenIndex.get(entry.user.userId);
            if (uTokens) uTokens.delete(idStr);
        }
        apiTokenCache.delete(idStr);
    }
    // If it's a userId, delete all associated tokens
    if (userTokenIndex.has(idStr)) {
        const tokens = userTokenIndex.get(idStr);
        if (tokens) {
            for (const t of tokens) {
                apiTokenCache.delete(t);
            }
        }
        userTokenIndex.delete(idStr);
    }
}

/**
 * Resolves whether the caller has any genuinely linked WhatsApp credentials in PostgreSQL
 * (checking admin Slots 1-4, paired WhatsAppSession rows, user sessions, and active memory fallback).
 */
/**
 * Wraps Baileys socket.sendMessage in a fresh per-attempt timeout so retries never race
 * against an already-rejected timeout promise and hung sends cannot leak forever.
 */
function sendWithTimeout(targetSocket, jid, messagePayload, options, timeoutMs = 15000) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`WhatsApp socket send timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    return Promise.race([
        Promise.resolve().then(() => targetSocket.sendMessage(jid, messagePayload, options)),
        timeoutPromise
    ]).finally(() => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    });
}

const TRANSIENT_WA_ERR_REGEX = /closed|timed out|etimedout|econnreset|connection|reset|not open|stream|428|515|408|hang up|destroyed|unavailable|socket/i;

function isTransientWhatsAppError(err) {
    const msg = String(err?.message || err || '');
    const statusCode = err?.output?.statusCode || err?.statusCode || null;
    if (statusCode === 428 || statusCode === 515 || statusCode === 408 || statusCode === 503) return true;
    return TRANSIENT_WA_ERR_REGEX.test(msg);
}

/**
 * Marks a zombie/closed Baileys socket dead so getActiveAdminSocket() stops returning it,
 * tears down its stale WebSocket cleanly, and triggers immediate background reconnect.
 */
function markSocketDeadAndReconnect(deadSocket, isAdmin = true) {
    if (!deadSocket) return;
    try {
        deadSocket.__waClosed = true;
        deadSocket.__waConnecting = false;
    } catch {}

    try {
        const isAdminSock = deadSocket === sock || deadSocket === global.__waAdminSocket;
        if (isAdminSock) {
            if (sock === deadSocket) sock = null;
            if (global.__waAdminSocket === deadSocket) global.__waAdminSocket = null;
            if (!adminManuallyDisconnected) {
                connectionStatus = 'connecting';
            }
            try {
                if (typeof deadSocket.end === 'function') {
                    deadSocket.end(new Error('Stale socket replaced after connection close'));
                }
            } catch {}
            if (!isStartingBot && !adminManuallyDisconnected) {
                console.warn('[Admin WhatsApp] Dead/closed socket detected during send. Triggering immediate reconnect...');
                startBot().catch(e => console.warn('[Admin WhatsApp] Immediate reconnect warning:', e.message));
            }
        } else {
            try {
                const { sessions, startUserSession } = require('./userSessions');
                if (sessions) {
                    for (const [key, sess] of sessions.entries()) {
                        if (sess?.socket === deadSocket) {
                            sess.status = 'connecting';
                            sess.socket = null;
                            try {
                                if (typeof deadSocket.end === 'function') {
                                    deadSocket.end(new Error('Stale socket replaced after connection close'));
                                }
                            } catch {}
                            startUserSession(key).catch(() => {});
                            break;
                        }
                    }
                }
            } catch {}
        }
    } catch (e) {
        console.warn('[markSocketDeadAndReconnect] notice:', e.message);
    }
}

async function resolvePairedSlotsAndCredentials({ isAdminAuthorized, callerUserId, targetSessionParam }) {
    const slotsToWake = [];
    let hasValidCredentialsInDb = false;

    if (isAdminAuthorized) {
        for (const adminSlot of ['admin', 'admin_2', 'admin_3', 'admin_4']) {
            try {
                const info = await getLinkedSessionInfo(adminSlot);
                if (info.linked) {
                    if (info.phone && !global.__waAdminPhone) {
                        global.__waAdminPhone = info.phone;
                    }
                    slotsToWake.push(adminSlot);
                    hasValidCredentialsInDb = true;
                }
            } catch {}
        }

        // Direct SQL fallback on session_auth in case ORM/cache skipped a paired creds row
        if (!hasValidCredentialsInDb) {
            try {
                const { query: dbQuery } = require('./db');
                if (typeof dbQuery === 'function') {
                    const sqlRes = await dbQuery(
                        `SELECT id FROM session_auth WHERE id = 'admin_creds.json' OR id ~ '^admin_[0-9]+_creds\\.json$' LIMIT 4`
                    );
                    for (const row of (sqlRes?.rows || [])) {
                        const rowId = String(row?.id || '');
                        if (rowId === 'admin_creds.json') {
                            hasValidCredentialsInDb = true;
                            if (!slotsToWake.includes('admin')) slotsToWake.push('admin');
                        } else {
                            const slotMatch = rowId.match(/^(admin_\d+)_creds\.json$/);
                            if (slotMatch) {
                                hasValidCredentialsInDb = true;
                                if (!slotsToWake.includes(slotMatch[1])) slotsToWake.push(slotMatch[1]);
                            }
                        }
                    }
                }
            } catch {}
        }

        if (!hasValidCredentialsInDb) {
            try {
                const { WhatsAppSession } = require('./auth');
                const adminDocs = await WhatsAppSession.find({
                    $or: [
                        { role: 'admin', status: { $ne: 'logged_out' } },
                        { sessionId: { $regex: /^admin(_\d+)?$/ }, status: { $ne: 'logged_out' } },
                        { sessionId: 'admin' },
                        { ownerUserId: 'ADMIN' },
                        ...(CONFIG_ADMIN_DEFAULT_USER_ID ? [{ ownerUserId: CONFIG_ADMIN_DEFAULT_USER_ID, status: { $ne: 'logged_out' } }] : [])
                    ]
                }).lean();
                if (Array.isArray(adminDocs) && adminDocs.length > 0) {
                    hasValidCredentialsInDb = true;
                    for (const doc of adminDocs) {
                        if (doc.phone && !global.__waAdminPhone) {
                            global.__waAdminPhone = String(doc.phone).replace(/\D/g, '');
                        }
                        if (doc.sessionId === 'admin' || doc.ownerUserId === 'ADMIN') {
                            if (!slotsToWake.includes('admin')) slotsToWake.push('admin');
                        } else if (doc.sessionId && doc.sessionId.startsWith('admin_')) {
                            if (!slotsToWake.includes(doc.sessionId)) slotsToWake.push(doc.sessionId);
                        } else if (doc.ownerUserId && !slotsToWake.includes(doc.ownerUserId)) {
                            slotsToWake.push(doc.ownerUserId);
                        }
                    }
                }
            } catch (wsErr) {
                console.warn('[API /send-text] Admin WhatsAppSession lookup warning:', wsErr.message);
            }
        }

        // In-memory safety net: if admin socket is connecting or already connected earlier and hasn't manually logged out, don't fail on transient DB hiccup
        const hasConnectingAdminSocket = Boolean(
            sock?.__waConnecting ||
            global.__waAdminSocket?.__waConnecting ||
            connectionStatus === 'connecting' ||
            isStartingBot ||
            adminReconnectTimer ||
            connectedNumber ||
            global.__waAdminPhone ||
            lastConnectedTime
        );
        if (!hasValidCredentialsInDb && !adminManuallyDisconnected && hasConnectingAdminSocket) {
            hasValidCredentialsInDb = true;
            if (!slotsToWake.includes('admin')) slotsToWake.push('admin');
        }

        // Universal Admin Guarantee: A verified Admin API caller is never blocked with 503 unless manually logged out.
        // Auto-wake admin session and queue message for reliable delivery.
        if (!hasValidCredentialsInDb && !adminManuallyDisconnected) {
            hasValidCredentialsInDb = true;
            if (!slotsToWake.includes('admin')) slotsToWake.push('admin');
        }
    }

    if (!hasValidCredentialsInDb && callerUserId && String(callerUserId).toUpperCase() !== 'ADMIN') {
        try {
            if (await isSessionLinked(`user-${callerUserId}`)) {
                hasValidCredentialsInDb = true;
                slotsToWake.push(callerUserId);
            } else {
                const { WhatsAppSession } = require('./auth');
                const userDoc = await WhatsAppSession.findOne({
                    $or: [{ ownerUserId: callerUserId }, { sessionId: `user-${callerUserId}` }],
                    status: { $ne: 'logged_out' },
                    phone: { $ne: null }
                }).lean();
                if (userDoc) {
                    hasValidCredentialsInDb = true;
                    slotsToWake.push(callerUserId);
                }
            }
        } catch {}
    }

    if (!hasValidCredentialsInDb && targetSessionParam && isAdminAuthorized) {
        const cleanTarget = String(targetSessionParam).replace(/\D/g, '').slice(-10);
        if (cleanTarget.length === 10) {
            try {
                const { WhatsAppSession } = require('./auth');
                const targetDoc = await WhatsAppSession.findOne({
                    phone: { $regex: cleanTarget + '$' },
                    status: { $ne: 'logged_out' }
                }).lean();
                if (targetDoc?.ownerUserId) {
                    hasValidCredentialsInDb = true;
                    slotsToWake.push(targetDoc.ownerUserId);
                }
            } catch {}
        }
    }

    return { hasValidCredentialsInDb, slotsToWake };
}

/**
 * Triggers startBot / startUserSession for offline paired slots so reconnecting happens immediately.
 */
function wakeRequiredSessions({ isAdminAuthorized, slotsToWake, callerUserId, sessions }) {
    try {
        const { startUserSession } = require('./userSessions');
        if (isAdminAuthorized) {
            const uniqueSlots = slotsToWake.length > 0 ? Array.from(new Set(slotsToWake)) : ['admin'];
            for (const slot of uniqueSlots) {
                if (slot === 'admin') {
                    if (!isStartingBot && !isSocketOpen(sock)) {
                        console.log('[API /send-text] Triggering startBot() to wake Admin Slot 1...');
                        startBot().catch(e => console.warn('[API /send-text] startBot wake error:', e.message));
                    }
                } else if (!isSocketOpen(sessions.get(slot)?.socket)) {
                    console.log(`[API /send-text] Triggering startUserSession(${slot}) to wake session...`);
                    startUserSession(slot).catch(e => console.warn(`[API /send-text] startUserSession(${slot}) wake error:`, e.message));
                }
            }
        } else if (callerUserId && !isSocketOpen(sessions.get(callerUserId)?.socket)) {
            startUserSession(callerUserId).catch(e => console.warn(`[API /send-text] User ${callerUserId} wake error:`, e.message));
        }
    } catch (wakeErr) {
        console.warn('[API /send-text] Wake sessions notice:', wakeErr.message);
    }
}

/**
 * Responds HTTP 200 (queued: true) and delivers the message reliably in the background once socket opens.
 */
function dispatchQueuedApiMessage({
    res, isGroup, normalizedTo, messageText, resolvedSession, deterministicMsgId,
    fallbackPhone, isAdminAuthorized, slotsToWake, callerUserId, targetSessionParam, caller,
    jid, messagePayload, dedupKey, ownerUserId, messageType, isGlobalAdmin, findOrLoadSession, sessions
}) {
    if (!res.headersSent) {
        res.status(200).json({
            status: true,
            queued: true,
            message: isGroup ? 'Group message accepted and queued for immediate delivery' : 'Message accepted and queued for immediate delivery',
            data: {
                to: normalizedTo,
                recipientType: isGroup ? 'group' : 'user',
                message: messageText,
                session: resolvedSession,
                queued: true,
                messageId: deterministicMsgId
            }
        });
    }

    setImmediate(async () => {
        try {
            let bgSocket = null;
            let bgFromNumber = fallbackPhone;

            for (let attempt = 0; attempt < 3; attempt++) {
                for (let bgWait = 0; bgWait < 60; bgWait++) {
                    if (bgWait > 0 && bgWait % 30 === 0) {
                        wakeRequiredSessions({ isAdminAuthorized, slotsToWake, callerUserId, sessions });
                    }
                    if (isAdminAuthorized) {
                        const cand = getActiveAdminSocket();
                        if (cand && isSocketOpen(cand)) {
                            bgSocket = cand;
                            bgFromNumber = cand.user?.id ? String(cand.user.id).split(':')[0].replace(/\D/g, '') : fallbackPhone;
                            break;
                        }
                        if (sessions && sessions.size > 0) {
                            for (const [k, sess] of sessions.entries()) {
                                if (sess?.status === 'connected' && isSocketOpen(sess?.socket)) {
                                    bgSocket = sess.socket;
                                    bgFromNumber = sess.connectedNumber || k;
                                    break;
                                }
                            }
                            if (bgSocket) break;
                        }
                    } else if (callerUserId) {
                        const directSess = sessions?.get(callerUserId);
                        if (directSess?.status === 'connected' && isSocketOpen(directSess?.socket)) {
                            bgSocket = directSess.socket;
                            bgFromNumber = directSess.connectedNumber || callerUserId;
                            break;
                        }
                    }
                    if (bgWait === 0 || bgWait % 10 === 0) {
                        const bgMatch = await findOrLoadSession(targetSessionParam, caller).catch(() => null);
                        if (bgMatch?.session?.status === 'connected' && isSocketOpen(bgMatch.session?.socket)) {
                            bgSocket = bgMatch.session.socket;
                            bgFromNumber = bgMatch.session.connectedNumber || bgMatch.userId;
                            break;
                        }
                    }
                    await new Promise(r => setTimeout(r, 500));
                }

                if (!bgSocket || typeof bgSocket.sendMessage !== 'function') break;

                try {
                    console.log(`[API /send-text Queued] Delivering queued message to ${normalizedTo} (Attempt ${attempt + 1}, ID: ${deterministicMsgId})`);
                    const bgSendRes = await sendWithTimeout(bgSocket, jid, messagePayload, { messageId: deterministicMsgId }, 20000);
                    const finalMsgId = bgSendRes?.key?.id || deterministicMsgId;
                    messageDeduplicator.setCompleted(dedupKey, bgSendRes, deterministicMsgId);

                    appendMessageReport({
                        id: finalMsgId,
                        date: new Date().toISOString(),
                        from: bgFromNumber,
                        to: normalizedTo,
                        message: messageText,
                        status: 'sent',
                        session: resolvedSession,
                        ownerUserId,
                        type: messageType,
                        source: isGroup ? 'group' : 'api'
                    });

                    const incomingRecord = {
                        id: finalMsgId,
                        chatJid: jid,
                        from: bgFromNumber,
                        fromMe: true,
                        message: messageText,
                        date: new Date().toISOString(),
                        timestamp: Date.now(),
                        isRead: true,
                        isGroup,
                        type: messageType,
                        ownerUserId,
                        sessionPhone: resolvedSession ? String(resolvedSession).replace(/\D/g, '') : null
                    };
                    appendIncomingMessage(incomingRecord);
                    broadcastIncomingEvent('new_message', incomingRecord, ownerUserId, resolvedSession);
                    if (isGlobalAdmin) {
                        const currentSettings = getApiSettings();
                        currentSettings.totalSent = (currentSettings.totalSent || 0) + 1;
                        currentSettings.lastUsed = new Date().toISOString();
                        saveApiSettings(currentSettings);
                    }
                    console.log(`✅ [API /send-text Queued] Successfully delivered queued message to ${normalizedTo}`);
                    return;
                } catch (sendBgErr) {
                    console.warn(`[API /send-text Queued] Attempt ${attempt + 1} error: ${sendBgErr.message}`);
                    if (isTransientWhatsAppError(sendBgErr)) {
                        markSocketDeadAndReconnect(bgSocket, isAdminAuthorized);
                    }
                    bgSocket = null;
                    await new Promise(r => setTimeout(r, 2000));
                }
            }

            console.error(`❌ [API /send-text Queued] Failed to deliver queued message to ${normalizedTo} within timeout window`);
            appendMessageReport({
                id: deterministicMsgId,
                date: new Date().toISOString(),
                from: fallbackPhone,
                to: normalizedTo,
                message: messageText,
                status: 'failed',
                session: resolvedSession,
                ownerUserId,
                type: messageType,
                source: isGroup ? 'group' : 'api'
            });
        } catch (bgErr) {
            console.error('[API /send-text Queued Error]:', bgErr.message);
        }
    });
}

async function handleSendText(req, res) {
    res.setHeader('Connection', 'keep-alive');
    const reqCtx = {};
    try {
        const token = String(req.query.token || req.body?.token || req.headers['x-api-token'] || (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : '') || '').trim();
        const to = String(req.query.to || req.body?.to || req.body?.number || req.body?.groupId || '').trim();
        const rawMessage = req.query.message !== undefined ? req.query.message : (req.body?.message !== undefined ? req.body?.message : (req.query.text !== undefined ? req.query.text : req.body?.text));
        const providedSession = String(req.query.session || req.body?.session || '').trim();
        const isAsync = (
            req.query.async === '1' ||
            req.query.async === 'true' ||
            req.query.fast === '1' ||
            req.query.fast === 'true' ||
            req.body?.async === 1 ||
            req.body?.async === '1' ||
            req.body?.async === true ||
            req.body?.fast === 1 ||
            req.body?.fast === '1' ||
            req.body?.fast === true
        );
        const isVoice = req.query.voice === '1' || req.query.audio === '1' || req.query.tts === '1' || req.body?.voice === 1 || req.body?.sendAsVoice === true;
        const voiceLang = String(req.query.lang || req.body?.lang || 'hi').trim().toLowerCase();

        if (!token) {
            return res.status(401).json({ status: false, message: "Authentication failed: 'token' parameter is required." });
        }

        if (!to) {
            return res.status(400).json({ status: false, message: "Bad Request: Recipient phone number 'to' is required." });
        }

        const messageText = String(rawMessage || '').trim();
        if (!messageText) {
            return res.status(400).json({ status: false, message: "Bad Request: 'message' parameter cannot be empty." });
        }

        // Determine recipient type: WhatsApp Group (@g.us) vs User Mobile Number (@s.whatsapp.net)
        const toClean = String(to).trim();
        const isGroup = toClean.endsWith('@g.us') || toClean.includes('@g.us') || (toClean.startsWith('120363') && toClean.replace(/\D/g, '').length >= 15);
        let jid = '';
        let normalizedTo = '';

        if (isGroup) {
            jid = toClean.includes('@g.us') ? toClean : `${toClean.replace(/\D/g, '')}@g.us`;
            normalizedTo = jid;
        } else {
            let norm = normalizeIndianNumber(toClean);
            if (!norm) {
                const clean = toClean.replace(/\D/g, '');
                if (clean.length === 10) norm = '91' + clean;
                else if (clean.length === 12 && clean.startsWith('91')) norm = clean;
                else if (clean.length === 11 && clean.startsWith('0')) norm = '91' + clean.slice(1);
                else if (clean.length >= 11) norm = clean;
                else return res.status(400).json({ status: false, message: "Invalid recipient. Provide a valid 10-digit mobile number or WhatsApp group ID (e.g. 120363049565083040@g.us)." });
            }
            normalizedTo = norm;
            jid = `${normalizedTo}@s.whatsapp.net`;
        }

        // 0. Enforce Global IP Whitelist from API Setting (if configured)
        const { getApiIpSetting, getClientIp, isClientIpAllowed, getCandidateTokens } = require('./auth');
        const apiIpSetting = await getApiIpSetting().catch(() => ({}));
        const clientIp = getClientIp(req);
        if (apiIpSetting?.allowedIp && !isClientIpAllowed(clientIp, apiIpSetting.allowedIp)) {
            console.warn(`[API /send-text] Forbidden: Client IP '${clientIp}' is not whitelisted in API settings (Allowed: ${apiIpSetting.allowedIp})`);
            return res.status(403).json({
                status: false,
                message: `Forbidden: Client IP address (${clientIp}) is not whitelisted in API settings.`
            });
        }

        // 1. Authenticate token (Short 30-second TTL cache with instant revocation support)
        let user = null;
        let isGlobalAdmin = false;
        const now = Date.now();
        const candidateTokens = getCandidateTokens(token);

        for (const cand of candidateTokens) {
            const cached = apiTokenCache.get(cand);
            if (cached && cached.expiresAt > now) {
                user = cached.user;
                isGlobalAdmin = cached.isGlobalAdmin;
                break;
            }
        }

        if (!user && !isGlobalAdmin) {
            try {
                const { User } = require('./auth');
                const crypto = require('crypto');
                for (const cand of candidateTokens) {
                    const tHash = crypto.createHash('sha256').update(String(cand)).digest('hex');
                    user = await User.findOne({ apiTokenHash: tHash, status: 'active' }).lean();
                    if (!user) {
                        const legacyUser = await User.findOne({ apiToken: cand, status: 'active' });
                        if (legacyUser) {
                            legacyUser.apiTokenHash = tHash;
                            legacyUser.apiTokenPrefix = String(cand).slice(0, 7);
                            legacyUser.apiTokenLast4 = String(cand).slice(-4);
                            legacyUser.apiToken = null;
                            await legacyUser.save().catch(() => {});
                            user = legacyUser;
                        }
                    }
                    if (user) break;
                }
            } catch (dbErr) {
                console.warn('[API /send-text] DB user token lookup warn:', dbErr.message);
            }

            const settings = getApiSettings();
            if (!user) {
                for (const cand of candidateTokens) {
                    if (settings.token && cand === settings.token) {
                        isGlobalAdmin = true;
                        try {
                            const { User } = require('./auth');
                            user = await User.findOne({ role: 'admin', status: 'active' }).lean();
                        } catch {}
                        break;
                    }
                }
            }

            if (!user && !isGlobalAdmin) {
                try {
                    const { authenticateToken } = require('./auth');
                    for (const cand of candidateTokens) {
                        user = await authenticateToken(cand);
                        if (user) break;
                    }
                } catch {}
            }

            if (user || isGlobalAdmin) {
                // Short 30-second TTL to avoid stale authorization
                for (const cand of candidateTokens) {
                    apiTokenCache.set(cand, { user, isGlobalAdmin, expiresAt: now + 30 * 1000 });
                }
                if (user?.userId) {
                    if (!userTokenIndex.has(user.userId)) userTokenIndex.set(user.userId, new Set());
                    for (const cand of candidateTokens) {
                        userTokenIndex.get(user.userId).add(cand);
                    }
                }
            }
        }

        if (!user && !isGlobalAdmin) {
            return res.status(401).json({ status: false, message: "Unauthorized: Invalid API token." });
        }

        const settings = getApiSettings();
        if (isGlobalAdmin && settings.isEnabled === false) {
            return res.status(403).json({ status: false, message: "Forbidden: API access is currently paused or disabled in settings." });
        }

        // Plan Feature Gating and Daily Limits for regular user API tokens (403 Forbidden)
        if (user && !isGlobalAdmin && user.role !== 'admin') {
            const features = await getUserPlanFeatures(user);
            if (features.isExpired) {
                return res.status(403).json({ status: false, message: "Forbidden: Your subscription plan has expired. Please renew your plan." });
            }
            if (!features.apiAccess) {
                return res.status(403).json({ status: false, message: "Forbidden: API access is not included in your current plan. Please upgrade your plan." });
            }
            if (isGroup && !features.groupOption) {
                return res.status(403).json({ status: false, message: "Forbidden: Group messaging is not enabled in your current plan." });
            }

            const dailyUsageCheck = await checkAndIncrementDailyUsage(user, 1);
            if (!dailyUsageCheck.allowed) {
                return res.status(403).json({ 
                    status: false, 
                    message: dailyUsageCheck.message || "Forbidden: Daily message limit exceeded for your plan today." 
                });
            }
        }

        // 2. Resolve WhatsApp Session and Socket
        let activeSocket = null;
        let fromNumber = null;
        let activeSession10 = '';

        const { findOrLoadSession, getSessionByPhoneOrUserId, sessions } = require('./userSessions');
        const caller = isGlobalAdmin ? { role: 'admin', userId: 'admin' } : user;

        // Session target resolution:
        // Prefer explicitly provided session. If empty and admin has a phone number, use caller.mobile, else 'admin'
        const targetSessionParam = providedSession || (caller.role === 'admin' ? (caller.mobile || 'admin') : caller.userId);
        const isAdminAuthorized = isGlobalAdmin || String(user?.role || '').toLowerCase() === 'admin' || String(user?.userId || '').toUpperCase() === 'ADMIN';

        // Fast-path check BEFORE findOrLoadSession so another connecting slot (e.g. Slot 2 QR wait) never delays ready sockets
        if (providedSession && targetSessionParam) {
            const directByTarget = getSessionByPhoneOrUserId(targetSessionParam);
            if (directByTarget?.session?.status === 'connected' && isSocketOpen(directByTarget.session?.socket)) {
                const isOwn = isAdminAuthorized || String(directByTarget.userId) === String(caller?.userId);
                if (isOwn) {
                    activeSocket = directByTarget.session.socket;
                    fromNumber = directByTarget.session.connectedNumber || directByTarget.userId;
                    activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                }
            }
        }
        if (!activeSocket && isAdminAuthorized) {
            const adminFast = getActiveAdminSocket();
            if (adminFast && isSocketOpen(adminFast)) {
                activeSocket = adminFast;
                const adminPhone = activeSocket?.user?.id
                    ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '')
                    : (connectedNumber || global.__waAdminPhone || CONFIG_ADMIN_PHONE);
                fromNumber = adminPhone;
                activeSession10 = String(adminPhone).replace(/\D/g, '').slice(-10);
            }
        } else if (!activeSocket && caller?.userId) {
            const userDirect = sessions?.get(caller.userId);
            if (userDirect?.status === 'connected' && isSocketOpen(userDirect?.socket)) {
                activeSocket = userDirect.socket;
                fromNumber = userDirect.connectedNumber || caller.userId;
                activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
            }
        }

        if (!activeSocket) {
            try {
                const sessionMatch = await findOrLoadSession(targetSessionParam, caller);
                if (sessionMatch && sessionMatch.session?.status === 'connected' && isSocketOpen(sessionMatch.session?.socket)) {
                    activeSocket = sessionMatch.session.socket;
                    fromNumber = sessionMatch.session.connectedNumber || sessionMatch.userId;
                    activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                }
            } catch (authErr) {
                return res.status(403).json({ status: false, message: authErr.message });
            }
        }

        // Admin WhatsApp fallback: ONLY if caller is verified admin!
        if (!activeSocket && isAdminAuthorized) {
            activeSocket = getActiveAdminSocket();
            if (activeSocket) {
                const adminPhone = activeSocket?.user?.id 
                    ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '') 
                    : (connectedNumber || global.__waAdminPhone || CONFIG_ADMIN_PHONE);
                const adminPhone10 = String(adminPhone).replace(/\D/g, '').slice(-10);
                fromNumber = adminPhone;
                activeSession10 = adminPhone10;
            }
        }

        // Additional resilient fallbacks if activeSocket not yet found:
        if (!activeSocket) {
            if (caller?.mobile) {
                const matchMob = getSessionByPhoneOrUserId(caller.mobile);
                if (matchMob?.session?.status === 'connected' && isSocketOpen(matchMob.session?.socket)) {
                    activeSocket = matchMob.session.socket;
                    fromNumber = matchMob.session.connectedNumber || caller.mobile;
                    activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                }
            }
            if (!activeSocket && isAdminAuthorized && sessions && sessions.size > 0) {
                for (const [k, sess] of sessions.entries()) {
                    if (sess?.status === 'connected' && isSocketOpen(sess?.socket)) {
                        activeSocket = sess.socket;
                        fromNumber = sess.connectedNumber || k;
                        activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                        break;
                    }
                }
            }
        }

        let hasValidCredentialsInDb = Boolean(activeSocket);
        let slotsToWake = [];

        if (!activeSocket) {
            const credResolution = await resolvePairedSlotsAndCredentials({
                isAdminAuthorized,
                callerUserId: caller?.userId,
                targetSessionParam
            });
            hasValidCredentialsInDb = credResolution.hasValidCredentialsInDb;
            slotsToWake = credResolution.slotsToWake;

            if (hasValidCredentialsInDb) {
                wakeRequiredSessions({ isAdminAuthorized, slotsToWake, callerUserId: caller?.userId, sessions });

                // Reconnection wait loop bounded by wall-clock deadline (never call blocking findOrLoadSession per tick)
                const waitDeadline = Date.now() + 8000;
                while (!activeSocket && Date.now() < waitDeadline) {
                    await new Promise(r => setTimeout(r, 300));
                    if (isAdminAuthorized) {
                        const adminCand = getActiveAdminSocket();
                        if (adminCand && isSocketOpen(adminCand)) {
                            activeSocket = adminCand;
                            const adminPhone = activeSocket?.user?.id
                                ? String(activeSocket.user.id).split(':')[0].replace(/\D/g, '')
                                : (connectedNumber || global.__waAdminPhone || CONFIG_ADMIN_PHONE);
                            fromNumber = adminPhone;
                            activeSession10 = String(adminPhone).replace(/\D/g, '').slice(-10);
                            break;
                        }
                        if (sessions && sessions.size > 0) {
                            for (const [k, sess] of sessions.entries()) {
                                if (sess?.status === 'connected' && isSocketOpen(sess?.socket)) {
                                    activeSocket = sess.socket;
                                    fromNumber = sess.connectedNumber || k;
                                    activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                                    break;
                                }
                            }
                            if (activeSocket) break;
                        }
                    } else if (caller?.userId) {
                        const directUserSess = sessions?.get(caller.userId);
                        if (directUserSess?.status === 'connected' && isSocketOpen(directUserSess?.socket)) {
                            activeSocket = directUserSess.socket;
                            fromNumber = directUserSess.connectedNumber || caller.userId;
                            activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                            break;
                        }
                    }
                    if (targetSessionParam) {
                        const byTarget = getSessionByPhoneOrUserId(targetSessionParam);
                        if (byTarget?.session?.status === 'connected' && isSocketOpen(byTarget.session?.socket)) {
                            const isOwn = isAdminAuthorized || String(byTarget.userId) === String(caller?.userId);
                            if (isOwn) {
                                activeSocket = byTarget.session.socket;
                                fromNumber = byTarget.session.connectedNumber || byTarget.userId;
                                activeSession10 = String(fromNumber).replace(/\D/g, '').slice(-10);
                                break;
                            }
                        }
                    }
                }
            }
        }

        if (!activeSocket && !hasValidCredentialsInDb) {
            return res.status(503).json({
                status: false,
                message: `WhatsApp is not connected for this user session (${providedSession || user?.mobile || user?.userId || 'default'}). कृपया डैशबोर्ड से पहले WhatsApp स्कैन करें।`
            });
        }

        const ownerUserId = isGlobalAdmin ? 'admin' : (user?.userId || null);

        // Resolve Voice Note (gTTS) or Auto Send Image if enabled
        let messagePayload = { text: messageText };
        let messageType = 'text';
        let autoImageAttached = false;

        if (isVoice && messageText) {
            try {
                const savedName = `tts_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.ogg`;
                const filePath = path.join(MEDIA_DIR, savedName);
                const numberMode = String(req.query.numberMode || req.body?.numberMode || 'full').trim().toLowerCase();
                const { buffer, mimetype } = await generateWhatsAppVoiceNote(messageText, voiceLang || 'hi', filePath, numberMode);
                await mediaStorage.saveMedia(savedName, buffer, { 
                    mimetype: mimetype || 'audio/ogg; codecs=opus', 
                    ownerUserId: user?.userId 
                });
                messagePayload = { audio: buffer, mimetype: mimetype || 'audio/ogg; codecs=opus', ptt: true };
                messageType = 'audio';
            } catch (ttsErr) {
                console.warn('[API /send-text] TTS conversion warning:', ttsErr.message);
            }
        } else {
            const autoSendConfig = user?.autoSendImage;
            if (autoSendConfig && autoSendConfig.enabled && autoSendConfig.imageUrl) {
                const rawImg = String(autoSendConfig.imageUrl).trim();
                if (rawImg.startsWith('/media/')) {
                    const safeName = path.basename(rawImg.split('?')[0]);
                    const media = await mediaStorage.getMedia(safeName);
                    if (media.found) {
                        try {
                            const imgBuffer = media.buffer || (media.filePath ? fs.readFileSync(media.filePath) : null);
                            if (imgBuffer) {
                                messagePayload = {
                                    image: imgBuffer,
                                    caption: messageText || undefined
                                };
                                messageType = 'image';
                                autoImageAttached = true;
                            }
                        } catch (readErr) {
                            console.warn('[API /send-text] Error reading autoSendImage buffer:', readErr.message);
                        }
                    }
                } else if (rawImg.startsWith('data:image/')) {
                    try {
                        const base64Clean = rawImg.replace(/^data:.*?;base64,/, '');
                        const imgBuffer = Buffer.from(base64Clean, 'base64');
                        messagePayload = {
                            image: imgBuffer,
                            caption: messageText || undefined
                        };
                        messageType = 'image';
                        autoImageAttached = true;
                    } catch (b64Err) {
                        console.warn('[API /send-text] Error parsing base64 autoSendImage:', b64Err.message);
                    }
                } else if (rawImg.startsWith('http://') || rawImg.startsWith('https://')) {
                    messagePayload = {
                        image: { url: rawImg },
                        caption: messageText || undefined
                    };
                    messageType = 'image';
                    autoImageAttached = true;
                }
            }
        }

        // Deduplication & Idempotency Protection
        const clientKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.query.idempotencyKey || req.body?.idempotencyKey || null;
        const dedupKey = messageDeduplicator.generateKey(ownerUserId || 'admin', jid, messageText, clientKey);
        const deterministicMsgId = messageDeduplicator.generateBaileysMessageId(dedupKey);

        const existing = messageDeduplicator.check(dedupKey);
        if (existing) {
            if (existing.status === 'completed' && existing.result) {
                console.log(`[API /send-text] Returning deduplicated response for key: ${dedupKey}`);
                const deduplicatedMsgId = existing.result?.key?.id || existing.baileysMessageId || deterministicMsgId;
                return res.status(200).json({
                    status: true,
                    deduplicated: true,
                    message: isGroup ? "Group message sent successfully" : "Message sent successfully",
                    data: {
                        to: normalizedTo,
                        recipientType: isGroup ? 'group' : 'user',
                        message: messageText,
                        session: activeSession10 || providedSession || null,
                        autoImageAttached: autoImageAttached,
                        messageId: deduplicatedMsgId
                    }
                });
            }
        }

        // Snapshot request delivery context so outer catch & background retries can always queue on Connection Closed
        Object.assign(reqCtx, {
            isGroup, normalizedTo, messageText, jid, messagePayload, dedupKey, deterministicMsgId,
            isAdminAuthorized, caller, targetSessionParam, providedSession, fromNumber, activeSession10,
            ownerUserId, messageType, isGlobalAdmin, activeSocket, findOrLoadSession, sessions
        });

        // Zero-Loss Fallback: If credentials exist in DB but socket is still completing handshake after wait loop
        if (!activeSocket && hasValidCredentialsInDb) {
            const fallbackPhone = fromNumber || activeSession10 || connectedNumber || global.__waAdminPhone || '8840457632';
            const resolvedSession = activeSession10 || providedSession || fallbackPhone;
            console.log(`[API /send-text] WhatsApp socket reconnecting. Queuing message to ${normalizedTo} for immediate background delivery.`);
            return dispatchQueuedApiMessage({
                res, isGroup, normalizedTo, messageText, resolvedSession, deterministicMsgId,
                fallbackPhone, isAdminAuthorized, slotsToWake, callerUserId: caller?.userId, targetSessionParam, caller,
                jid, messagePayload, dedupKey, ownerUserId, messageType, isGlobalAdmin, findOrLoadSession, sessions
            });
        }

        // Fast / Async Mode: Instant HTTP response under 15ms
        if (isAsync) {
            const tempMessageId = deterministicMsgId;
            res.status(200).json({
                status: true,
                message: isGroup ? "Group message queued for immediate delivery" : "Message queued for immediate delivery",
                data: {
                    to: normalizedTo,
                    recipientType: isGroup ? 'group' : 'user',
                    message: messageText,
                    session: activeSession10 || providedSession || null,
                    autoImageAttached: autoImageAttached,
                    messageId: tempMessageId
                }
            });

            setImmediate(async () => {
                try {
                    const sendResult = await sendWithTimeout(activeSocket, jid, messagePayload, { messageId: deterministicMsgId }, 25000);
                    const messageId = sendResult?.key?.id || deterministicMsgId;
                    messageDeduplicator.setCompleted(dedupKey, sendResult, deterministicMsgId);
                    appendMessageReport({
                        id: messageId,
                        date: new Date().toISOString(),
                        from: fromNumber || activeSession10,
                        to: normalizedTo,
                        message: messageText,
                        status: 'sent',
                        session: activeSession10 || providedSession || 'default',
                        ownerUserId: ownerUserId,
                        type: messageType,
                        source: isGroup ? 'group' : 'api'
                    });
                    const incomingRecord = {
                        id: messageId,
                        chatJid: jid,
                        from: fromNumber || activeSession10,
                        fromMe: true,
                        message: messageText,
                        date: new Date().toISOString(),
                        timestamp: Date.now(),
                        isRead: true,
                        isGroup: isGroup,
                        type: messageType,
                        ownerUserId: ownerUserId,
                        sessionPhone: activeSession10 ? String(activeSession10).replace(/\D/g, '') : null
                    };
                    appendIncomingMessage(incomingRecord);
                    broadcastIncomingEvent('new_message', incomingRecord, ownerUserId, activeSession10);
                    if (isGlobalAdmin) {
                        settings.totalSent = (settings.totalSent || 0) + 1;
                        settings.lastUsed = new Date().toISOString();
                        saveApiSettings(settings);
                    }
                } catch (sendErr) {
                    console.error('[API /send-text Async] Send failed:', sendErr.message);
                    if (isTransientWhatsAppError(sendErr)) {
                        markSocketDeadAndReconnect(activeSocket, isAdminAuthorized);
                        const { hasValidCredentialsInDb: credOk, slotsToWake: wakeList } = await resolvePairedSlotsAndCredentials({
                            isAdminAuthorized,
                            callerUserId: caller?.userId,
                            targetSessionParam
                        }).catch(() => ({ hasValidCredentialsInDb: Boolean(isAdminAuthorized && !adminManuallyDisconnected), slotsToWake: ['admin'] }));
                        if (credOk) {
                            const fallbackPhone = fromNumber || activeSession10 || connectedNumber || global.__waAdminPhone || '8840457632';
                            const resolvedSession = activeSession10 || providedSession || fallbackPhone;
                            wakeRequiredSessions({ isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, sessions });
                            dispatchQueuedApiMessage({
                                res, isGroup, normalizedTo, messageText, resolvedSession, deterministicMsgId,
                                fallbackPhone, isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, targetSessionParam, caller,
                                jid, messagePayload, dedupKey, ownerUserId, messageType, isGlobalAdmin, findOrLoadSession, sessions
                            });
                            return;
                        }
                    }
                    appendMessageReport({
                        id: deterministicMsgId,
                        date: new Date().toISOString(),
                        from: fromNumber || activeSession10,
                        to: normalizedTo,
                        message: messageText,
                        status: 'failed',
                        session: activeSession10 || providedSession || 'default',
                        ownerUserId: ownerUserId,
                        type: messageType,
                        source: isGroup ? 'group' : 'api'
                    });
                }
            });
            return;
        }

        // 3. Send message via WhatsApp socket with Fast-Dispatch Protection
        // External softwares / CRMs often enforce strict 5-second cURL timeouts (cURL error 28).
        // Sending to WhatsApp groups can take 3.5 - 6s due to multi-recipient key exchange.
        // We race Baileys socket against a 2200ms timeout.
        // If Baileys finishes in <= 2200ms: return actual messageId.
        // If Baileys takes > 2200ms: return immediate HTTP 200 to satisfy client software, while sending finishes in background!
        const fallbackMsgId = deterministicMsgId;

        function handleBackgroundLogging(finalMsgId) {
            setImmediate(() => {
                try {
                    appendMessageReport({
                        id: finalMsgId,
                        date: new Date().toISOString(),
                        from: fromNumber || activeSession10,
                        to: normalizedTo,
                        message: messageText,
                        status: 'sent',
                        session: activeSession10 || providedSession || 'default',
                        ownerUserId: ownerUserId,
                        type: messageType,
                        source: isGroup ? 'group' : 'api'
                    });

                    const incomingRecord = {
                        id: finalMsgId,
                        chatJid: jid,
                        from: fromNumber || activeSession10,
                        fromMe: true,
                        message: messageText,
                        date: new Date().toISOString(),
                        timestamp: Date.now(),
                        isRead: true,
                        isGroup: isGroup,
                        type: messageType,
                        ownerUserId: ownerUserId,
                        sessionPhone: activeSession10 ? String(activeSession10).replace(/\D/g, '') : null
                    };
                    appendIncomingMessage(incomingRecord);
                    broadcastIncomingEvent('new_message', incomingRecord, ownerUserId, activeSession10);

                    if (isGlobalAdmin) {
                        settings.totalSent = (settings.totalSent || 0) + 1;
                        settings.lastUsed = new Date().toISOString();
                        saveApiSettings(settings);
                    }
                } catch (postErr) {
                    console.warn('[API /send-text] Background report logging warning:', postErr.message);
                }
            });
        }

        // Fast-Dispatch Protection:
        // External softwares / CRMs often enforce strict 5-second cURL timeouts (cURL error 28).
        // Sending to WhatsApp groups can take 3.5 - 6s due to multi-recipient key exchange.
        // We race Baileys socket against a 2500ms timeout for groups (or 7000ms for direct).
        // If Baileys finishes in time: return actual messageId.
        // If Baileys takes longer: return immediate HTTP 200 (queued: true) to client so cURL succeeds,
        // while delivery finishes seamlessly in the background!
        let sendResult = null;
        const FAST_DISPATCH_TIMEOUT_MS = isGroup ? 2500 : 7000;

        const executeSend = async () => {
            return await sendWithTimeout(activeSocket, jid, messagePayload, { messageId: deterministicMsgId }, 25000);
        };
        const sendPromise = (existing && existing.status === 'in_flight' && existing.promise)
            ? existing.promise
            : executeSend();

        if (!existing || existing.status !== 'in_flight') {
            messageDeduplicator.setInFlight(dedupKey, sendPromise, deterministicMsgId);
        }

        let fastTimer = null;
        const fastTimeoutPromise = new Promise(resolve => {
            fastTimer = setTimeout(() => resolve('__FAST_DISPATCH_TRIGGERED__'), FAST_DISPATCH_TIMEOUT_MS);
        });

        const raceWinner = await Promise.race([
            sendPromise.then(res => ({ type: 'sent', result: res })).catch(err => ({ type: 'error', error: err })),
            fastTimeoutPromise.then(val => ({ type: 'timeout', value: val }))
        ]);

        if (fastTimer) clearTimeout(fastTimer);

        if (raceWinner.type === 'timeout') {
            if (!res.headersSent) {
                res.status(200).json({
                    status: true,
                    queued: true,
                    message: isGroup ? "Group message accepted and queued for immediate delivery" : "Message accepted and queued for immediate delivery",
                    data: {
                        to: normalizedTo,
                        recipientType: isGroup ? 'group' : 'user',
                        message: messageText,
                        session: activeSession10 || providedSession || null,
                        autoImageAttached: autoImageAttached,
                        messageId: fallbackMsgId
                    }
                });
            }

            // Await completion in background
            sendPromise.then(bgRes => {
                messageDeduplicator.setCompleted(dedupKey, bgRes, deterministicMsgId);
                const finalMsgId = bgRes?.key?.id || fallbackMsgId;
                handleBackgroundLogging(finalMsgId);
                console.log(`[API /send-text Fast-Dispatch Background] Message delivered to ${normalizedTo} (ID: ${finalMsgId})`);
            }).catch(async bgErr => {
                console.warn(`[API /send-text Fast-Dispatch Background] Initial send warn: ${bgErr.message}. Handing off to resilient background queue...`);
                if (isTransientWhatsAppError(bgErr)) {
                    markSocketDeadAndReconnect(activeSocket, isAdminAuthorized);
                    const { hasValidCredentialsInDb: credOk, slotsToWake: wakeList } = await resolvePairedSlotsAndCredentials({
                        isAdminAuthorized,
                        callerUserId: caller?.userId,
                        targetSessionParam
                    }).catch(() => ({ hasValidCredentialsInDb: Boolean(isAdminAuthorized && !adminManuallyDisconnected), slotsToWake: ['admin'] }));
                    if (credOk) {
                        const fallbackPhone = fromNumber || activeSession10 || connectedNumber || global.__waAdminPhone || '8840457632';
                        const resolvedSession = activeSession10 || providedSession || fallbackPhone;
                        wakeRequiredSessions({ isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, sessions });
                        dispatchQueuedApiMessage({
                            res, isGroup, normalizedTo, messageText, resolvedSession, deterministicMsgId,
                            fallbackPhone, isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, targetSessionParam, caller,
                            jid, messagePayload, dedupKey, ownerUserId, messageType, isGlobalAdmin, findOrLoadSession, sessions
                        });
                        return;
                    }
                }
                appendMessageReport({
                    id: fallbackMsgId,
                    date: new Date().toISOString(),
                    from: fromNumber || activeSession10,
                    to: normalizedTo,
                    message: messageText,
                    status: 'failed',
                    session: activeSession10 || providedSession || 'default',
                    ownerUserId: ownerUserId,
                    type: messageType,
                    source: isGroup ? 'group' : 'api'
                });
            });
            return;
        }

        if (raceWinner.type === 'sent') {
            sendResult = raceWinner.result;
            messageDeduplicator.setCompleted(dedupKey, sendResult, deterministicMsgId);
        } else if (raceWinner.type === 'error') {
            const sendErr = raceWinner.error;
            console.warn('[API /send-text] First send attempt encountered error:', sendErr?.message || sendErr);
            const isTransientSendErr = isTransientWhatsAppError(sendErr);
            let retriedResult = null;
            if (isTransientSendErr) {
                // Immediately retire the dead/closed socket and start reconnecting before retrying
                markSocketDeadAndReconnect(activeSocket, isAdminAuthorized);
                try {
                    await new Promise(r => setTimeout(r, 1000));
                    let retrySocket = isAdminAuthorized ? getActiveAdminSocket() : null;
                    if (!retrySocket || retrySocket === activeSocket) {
                        const retryMatch = await findOrLoadSession(targetSessionParam, caller).catch(() => null);
                        retrySocket = retryMatch?.session?.socket;
                    }
                    if (retrySocket && retrySocket !== activeSocket && isSocketOpen(retrySocket)) {
                        console.log('[API /send-text] Retrying send with refreshed active socket...');
                        retriedResult = await sendWithTimeout(retrySocket, jid, messagePayload, { messageId: deterministicMsgId }, 15000);
                        messageDeduplicator.setCompleted(dedupKey, retriedResult, deterministicMsgId);
                        sendResult = retriedResult;
                    }
                } catch (retryErr) {
                    console.error('[API /send-text Retry Error]:', retryErr.message);
                }
            }

            if (!sendResult && isTransientSendErr) {
                const { hasValidCredentialsInDb: credOk, slotsToWake: wakeList } = await resolvePairedSlotsAndCredentials({
                    isAdminAuthorized,
                    callerUserId: caller?.userId,
                    targetSessionParam
                }).catch(() => ({ hasValidCredentialsInDb: Boolean(isAdminAuthorized && !adminManuallyDisconnected), slotsToWake: ['admin'] }));
                if (credOk) {
                    const fallbackPhone = fromNumber || activeSession10 || connectedNumber || global.__waAdminPhone || '8840457632';
                    const resolvedSession = activeSession10 || providedSession || fallbackPhone;
                    console.warn(`[API /send-text] Transient send failure (${sendErr?.message}). Auto-waking and queuing message to ${normalizedTo}.`);
                    wakeRequiredSessions({ isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, sessions });
                    return dispatchQueuedApiMessage({
                        res, isGroup, normalizedTo, messageText, resolvedSession, deterministicMsgId,
                        fallbackPhone, isAdminAuthorized, slotsToWake: wakeList, callerUserId: caller?.userId, targetSessionParam, caller,
                        jid, messagePayload, dedupKey, ownerUserId, messageType, isGlobalAdmin, findOrLoadSession, sessions
                    });
                }
            }

            if (!sendResult) {
                // Log failed message in report
                appendMessageReport({
                    id: fallbackMsgId,
                    date: new Date().toISOString(),
                    from: fromNumber || activeSession10,
                    to: normalizedTo,
                    message: messageText,
                    status: 'failed',
                    session: activeSession10 || providedSession || 'default',
                    ownerUserId: ownerUserId,
                    type: messageType,
                    source: isGroup ? 'group' : 'api'
                });

                return res.status(502).json({
                    status: false,
                    message: `WhatsApp message failed to deliver: ${sendErr?.message || 'Unknown error'}`,
                    data: {
                        to: normalizedTo,
                        recipientType: isGroup ? 'group' : 'user',
                        session: activeSession10 || providedSession || null
                    }
                });
            }
        }

        const actualMessageId = sendResult?.key?.id || fallbackMsgId;
        res.status(200).json({
            status: true,
            message: isGroup ? "Group message sent successfully" : "Message sent successfully",
            data: {
                to: normalizedTo,
                recipientType: isGroup ? 'group' : 'user',
                message: messageText,
                session: activeSession10 || providedSession || null,
                autoImageAttached: autoImageAttached,
                messageId: actualMessageId
            }
        });

        handleBackgroundLogging(actualMessageId);
        console.log(`[API /send-text] ${autoImageAttached ? 'Image+' : ''}Message sent successfully to ${normalizedTo} (${isGroup ? 'group' : 'user'}) via session ${activeSession10 || 'default'} (ID: ${actualMessageId})`);
        return;
    } catch (error) {
        console.error('Error in /send-text API:', error);
        if (res.headersSent) return;
        if (isTransientWhatsAppError(error) && reqCtx.jid && reqCtx.messagePayload && (reqCtx.isAdminAuthorized || reqCtx.caller?.userId)) {
            try {
                if (reqCtx.activeSocket) {
                    markSocketDeadAndReconnect(reqCtx.activeSocket, reqCtx.isAdminAuthorized);
                }
                const { hasValidCredentialsInDb: credOk, slotsToWake: wakeList } = await resolvePairedSlotsAndCredentials({
                    isAdminAuthorized: reqCtx.isAdminAuthorized,
                    callerUserId: reqCtx.caller?.userId,
                    targetSessionParam: reqCtx.targetSessionParam
                }).catch(() => ({ hasValidCredentialsInDb: Boolean(reqCtx.isAdminAuthorized && !adminManuallyDisconnected), slotsToWake: ['admin'] }));
                if (credOk) {
                    const fallbackPhone = reqCtx.fromNumber || reqCtx.activeSession10 || connectedNumber || global.__waAdminPhone || '8840457632';
                    const resolvedSession = reqCtx.activeSession10 || reqCtx.providedSession || fallbackPhone;
                    console.warn(`[API /send-text Outer Recovery] Caught transient error (${error.message}). Auto-waking and queuing message to ${reqCtx.normalizedTo}.`);
                    wakeRequiredSessions({
                        isAdminAuthorized: reqCtx.isAdminAuthorized,
                        slotsToWake: wakeList,
                        callerUserId: reqCtx.caller?.userId,
                        sessions: reqCtx.sessions
                    });
                    return dispatchQueuedApiMessage({
                        res,
                        isGroup: reqCtx.isGroup,
                        normalizedTo: reqCtx.normalizedTo,
                        messageText: reqCtx.messageText,
                        resolvedSession,
                        deterministicMsgId: reqCtx.deterministicMsgId,
                        fallbackPhone,
                        isAdminAuthorized: reqCtx.isAdminAuthorized,
                        slotsToWake: wakeList,
                        callerUserId: reqCtx.caller?.userId,
                        targetSessionParam: reqCtx.targetSessionParam,
                        caller: reqCtx.caller,
                        jid: reqCtx.jid,
                        messagePayload: reqCtx.messagePayload,
                        dedupKey: reqCtx.dedupKey,
                        ownerUserId: reqCtx.ownerUserId,
                        messageType: reqCtx.messageType,
                        isGlobalAdmin: reqCtx.isGlobalAdmin,
                        findOrLoadSession: reqCtx.findOrLoadSession,
                        sessions: reqCtx.sessions
                    });
                }
            } catch (recErr) {
                console.error('[API /send-text Outer Recovery] Fallback warning:', recErr.message);
            }
        }
        return res.status(500).json({ status: false, message: `Internal Server Error: ${error.message}` });
    }
}

app.get('/send-text', handleSendText);
app.post('/send-text', handleSendText);
app.get('/api/send-text', handleSendText);
app.post('/api/send-text', handleSendText);
app.post('/api/message/send', handleSendText);
app.post('/api/group/message/send', handleSendText);

/* =========================================================
   WHATSAPP CONNECTION
========================================================= */

let isStartingBot = false;
let adminReconnectTimer = null;
// True after a deliberate manual disconnect/logout — suppresses automatic reconnect until next intentional connect
let adminManuallyDisconnected = false;

async function startBot(forceNew = false) {
    if (isStartingBot) {
        if (forceNew) {
            let waitMs = 0;
            while (isStartingBot && waitMs < 4000) {
                await new Promise(r => setTimeout(r, 150));
                waitMs += 150;
            }
        }
        if (isStartingBot) {
            if (!forceNew) {
                console.log('[AdminSocket] Startup already in progress, skipping concurrent call.');
                return;
            }
            console.warn('[AdminSocket] Previous startup lock timed out on forceNew, resetting isStartingBot.');
            isStartingBot = false;
        }
    }
    isStartingBot = true;
    // Any intentional start clears the manual-disconnect guard
    adminManuallyDisconnected = false;

    if (adminReconnectTimer) {
        clearTimeout(adminReconnectTimer);
        adminReconnectTimer = null;
    }

    try {
        // Safely tear down and unbind existing Admin socket before creating a new one
        if (sock) {
            try {
                console.log('[AdminSocket] Safely tearing down previous Admin socket...');
                sock.ev?.removeAllListeners?.();
                sock.end?.();
            } catch (cleanupErr) {
                console.warn('[AdminSocket] Warning during previous socket teardown:', cleanupErr.message);
            } finally {
                sock = null;
            }
        }

        if (forceNew) {
            try {
                await clearAdminWhatsAppCredentials();
                console.log('[Admin WhatsApp] Fresh pairing requested: Previous canonical admin credentials wiped.');
            } catch (wipeErr) {
                console.warn('[Admin WhatsApp] Wipe error:', wipeErr.message);
            }
            latestQR = null;
            connectedNumber = null;
            connectionStatus = 'connecting';
        }

        const { state, saveCreds } = await usePgAuthState('admin');

        // Pre-populate connectedNumber immediately from stored credentials if available
        if (state.creds?.me?.id) {
            const parsedPhone = String(state.creds.me.id).split(':')[0].split('@')[0].replace(/\D/g, '');
            if (parsedPhone) {
                connectedNumber = parsedPhone;
                global.__waAdminPhone = parsedPhone;
            }
        }

        const { version } = await getFastBaileysVersion(fetchLatestBaileysVersion, fetchLatestWaWebVersion);
        console.log(`[Admin WhatsApp] Connecting with Baileys v${version.join('.')} (Ubuntu Chrome fingerprint)`);

        const newSock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            browser: Browsers.macOS('Chrome'),
            syncFullHistory: false,
            keepAliveIntervalMs: 15000,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 25000,
            getMessage: async (key) => {
                const all = getIncomingMessages();
                const found = all.find(m => m.id === key?.id);
                if (found) {
                    return { conversation: found.message };
                }
                return undefined;
            }
        });

        newSock.__waConnecting = true;
        newSock.__waClosed = false;
        sock = newSock;
        // Expose socket globally so auth.js can use it for OTP/signup messages
        global.__waAdminSocket = newSock;

        newSock.ev.on('connection.update', async (update) => {
            // Guard against stale events from an older or replaced socket
            if (newSock !== sock) return;

            const { connection, lastDisconnect, qr } = update;
            console.log('[Admin WhatsApp] connection.update:', {
                connection: connection || 'qr-or-intermediate',
                hasQR: Boolean(qr),
                statusCode: lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : null,
                error: lastDisconnect?.error?.message
            });

            if (qr) {
                // Only suppress QR if this exact Slot 1 socket is already connected
                if (sock === newSock && connectionStatus === 'connected' && isSocketOpen(newSock)) {
                    latestQR = null;
                    return;
                }

                latestQR = qr;
                connectionStatus = 'qr';
                console.log('\n[Admin WhatsApp] Scan this QR code with WhatsApp:\n');
                try {
                    qrcodeTerminal.generate(qr, { small: true });
                } catch (e) {}

                try {
                    const qrDataUrl = await QRCode.toDataURL(qr);
                    broadcastIncomingEvent('connection_status', { 
                        status: 'qr', 
                        qr: qrDataUrl,
                        role: 'admin'
                    });
                } catch (e) {}

                const { recordAdminWhatsAppSession } = require('./auth');
                recordAdminWhatsAppSession({ status: 'waiting' }).catch(() => {});
            }

            if (connection === 'open') {
                newSock.__waConnecting = false;
                newSock.__waClosed = false;
                connectionStatus = 'connected';
                latestQR = null;
                connectedNumber = newSock.user?.id?.split(':')[0]?.split('@')[0] || connectedNumber || CONFIG_ADMIN_PHONE;
                if (connectedNumber) global.__waAdminPhone = connectedNumber;

                // Refresh global socket reference for auth.js OTP sending
                global.__waAdminSocket = newSock;

                // Fetch real WhatsApp Profile Picture (DP)
                let adminProfilePicUrl = null;
                try {
                    const adminJid = connectedNumber ? `${connectedNumber}@s.whatsapp.net` : (newSock.user?.id || null);
                    if (adminJid && typeof newSock.profilePictureUrl === 'function') {
                        adminProfilePicUrl = await newSock.profilePictureUrl(adminJid, 'image').catch(() => null);
                    }
                } catch (e) {}
                newSock.profilePicUrl = adminProfilePicUrl;

                console.log('=================================');
                console.log('✅ WhatsApp connected successfully!');
                console.log('WhatsApp:', connectedNumber);
                if (adminProfilePicUrl) console.log('WhatsApp DP:', adminProfilePicUrl);
                console.log('=================================');

                const { recordAdminWhatsAppSession } = require('./auth');
                recordAdminWhatsAppSession({ status: 'connected', phone: connectedNumber, profilePicUrl: adminProfilePicUrl }).catch(() => {});

                lastConnectedTime = new Date().toISOString();
                broadcastIncomingEvent('connection_status', { 
                    status: 'connected', 
                    number: connectedNumber, 
                    profilePicUrl: adminProfilePicUrl,
                    role: 'admin' 
                });
                processQueue();
            }

            if (connection === 'close') {
                newSock.__waConnecting = false;
                newSock.__waClosed = true;
                if (sock === newSock) {
                    sock = null;
                }
                const statusCode = lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : null;
                if (statusCode === 405) {
                    invalidateBaileysVersionCache();
                    console.warn('[Admin WhatsApp] Received 405 Connection Failure — invalidated WA Web version cache.');
                }
                const isLoggedOut = statusCode === DisconnectReason.loggedOut;
                const isQRExpired = Boolean(lastDisconnect?.error?.message?.includes('QR refs attempts ended') || String(lastDisconnect?.error).includes('QR refs attempts ended'));
                // Never auto-reconnect after: explicit logout from WhatsApp app, QR expired, or a manual disconnect from our dashboard
                const shouldReconnect = !isLoggedOut && !isQRExpired && !adminManuallyDisconnected;

                console.log(`[Admin WhatsApp] Connection closed. StatusCode: ${statusCode}, isLoggedOut: ${isLoggedOut}, isQRExpired: ${isQRExpired}, manualDisconnect: ${adminManuallyDisconnected}, willReconnect: ${shouldReconnect}`);

                connectionStatus = shouldReconnect ? 'connecting' : 'disconnected';
                if (!shouldReconnect) {
                    connectedNumber = null;
                    latestQR = null;
                    if (isLoggedOut) {
                        // Mark as manual so catch-block and watchdog both skip reconnect
                        adminManuallyDisconnected = true;
                        try {
                            await clearAdminWhatsAppCredentials();
                            console.log('[Admin WhatsApp] Cleared canonical admin credentials after logout.');
                        } catch (e) {}
                    }
                }
                if (global.__waAdminSocket === newSock) {
                    global.__waAdminSocket = null; // Clear so auth.js knows WhatsApp is disconnected
                }
                broadcastIncomingEvent('connection_status', { 
                    status: connectionStatus, 
                    number: connectedNumber, 
                    role: 'admin',
                    isQRExpired 
                });

                const { recordAdminWhatsAppSession } = require('./auth');
                recordAdminWhatsAppSession({ status: shouldReconnect ? 'connecting' : 'disconnected', phone: connectedNumber }).catch(() => {});

                if (shouldReconnect) {
                    if (adminReconnectTimer) clearTimeout(adminReconnectTimer);
                    const isRestart = statusCode === DisconnectReason.restartRequired || statusCode === 515;
                    adminReconnectTimer = setTimeout(() => {
                        adminReconnectTimer = null;
                        startBot();
                    }, isRestart ? 500 : 3000);
                }
            }
        });

        sock.ev.on('creds.update', async () => {
            console.log('[Admin WhatsApp] creds.update received! Saving credentials to PostgreSQL...');
            try {
                await saveCreds();
                console.log('[Admin WhatsApp] Credentials committed successfully.');
            } catch (err) {
                console.error('[Admin WhatsApp] Error during creds.update commit:', err.message);
            }
        });

        sock.ev.on('messaging-history.set', async ({ chats, contacts, messages }) => {
            try {
                if (Array.isArray(contacts) && contacts.length > 0) {
                    for (const c of contacts) {
                        saveContact(c);
                    }
                }
                if (Array.isArray(messages) && messages.length > 0) {
                    console.log(`Syncing WhatsApp history: ${messages.length} messages found`);
                    const batch = [];
                    for (const rawMsg of messages) {
                        if (!rawMsg || !rawMsg.message) continue;

                        const rawRemoteJid = rawMsg.key?.remoteJid || '';
                        if (!rawRemoteJid || rawRemoteJid === 'status@broadcast') continue;

                        const unwrapped = unwrapMessage(rawMsg.message);
                        if (!unwrapped) continue;

                        const isFromMe = Boolean(rawMsg.key?.fromMe);
                        const isGroup = rawRemoteJid.endsWith('@g.us');

                        const resolvedRemote = resolveJidAndNumber(rawRemoteJid, rawMsg.key?.remoteJidAlt);
                        const chatJid = resolvedRemote.jid;

                        let senderJid = rawRemoteJid;
                        if (isGroup) {
                            senderJid = rawMsg.key?.participant || rawRemoteJid;
                        }
                        const resolvedSender = resolveJidAndNumber(senderJid, rawMsg.key?.participantAlt);
                        // Fixed: use resolvedSender.number instead of resolvedSender.phoneNumber
                        const fromNumber = isFromMe ? (connectedNumber || 'me') : (resolvedSender.number || resolvedRemote.number || senderJid.split('@')[0]);

                        const text = extractMessageText(unwrapped);
                        const hasMedia = Boolean(unwrapped.imageMessage || unwrapped.videoMessage || unwrapped.audioMessage || unwrapped.documentMessage || unwrapped.stickerMessage);
                        if (!text && !hasMedia) continue;

                        let pushName = null;
                        if (!isFromMe) {
                            pushName = rawMsg.pushName || null;
                            if (pushName && resolvedSender.number) {
                                saveContact({ id: resolvedSender.jid, notify: pushName });
                            }
                        }

                        batch.push({
                            id: rawMsg.key?.id || ('msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)),
                            date: new Date(rawMsg.messageTimestamp ? (rawMsg.messageTimestamp * 1000) : Date.now()).toISOString(),
                            from: fromNumber,
                            fromMe: isFromMe,
                            pushName: pushName,
                            chatJid: chatJid,
                            isGroup: isGroup,
                            groupName: isGroup ? 'WhatsApp Group' : null,
                            message: text || (hasMedia ? 'Media' : ''),
                            isRead: isFromMe ? true : false,
                            ownerUserId: 'admin',
                            sessionPhone: connectedNumber ? String(connectedNumber).replace(/\D/g, '') : null
                        });
                    }
                    if (batch.length > 0) {
                        const addedCount = appendIncomingMessagesBatch(batch);
                        console.log(`History sync: appended ${addedCount} new messages from history set`);
                        broadcastIncomingEvent('refresh', { count: addedCount }, 'admin', connectedNumber);
                    }
                }
            } catch (err) {
                console.error('Error in messaging-history.set:', err.message);
            }
        });

        sock.ev.on('contacts.upsert', (contacts) => {
            if (Array.isArray(contacts)) {
                for (const c of contacts) saveContact(c);
            }
        });

        sock.ev.on('contacts.update', (updates) => {
            if (Array.isArray(updates)) {
                for (const u of updates) saveContact(u);
            }
        });

        sock.ev.on('messages.upsert', async (m) => {
            await handleIncomingMessageFromSocket(m, {
                ownerUserId: 'admin',
                socket: sock,
                sessionPhone: connectedNumber
            });
        });

        sock.ev.on('messages.update', async (updates) => {
            await handleMessageStatusUpdates(updates, 'admin');
        });
    } catch (error) {
        console.error('WhatsApp startup error:', error);
        connectionStatus = 'disconnected';
        if (adminReconnectTimer) clearTimeout(adminReconnectTimer);
        adminReconnectTimer = setTimeout(() => {
            adminReconnectTimer = null;
            startBot();
        }, 5000);
    } finally {
        isStartingBot = false;
    }
}

async function handleIncomingMessageFromSocket(m, context = {}) {
    try {
        const targetSocket = context.socket || sock;
        const ownerUserId = context.ownerUserId || 'admin';
        const sessionConnectedNumber = context.sessionPhone || (ownerUserId === 'admin' ? connectedNumber : null);

        const msgs = m.messages || [];
        for (const rawMsg of msgs) {
            if (!rawMsg || !rawMsg.message) continue;

            const rawRemoteJid = rawMsg.key?.remoteJid || '';
            if (!rawRemoteJid || rawRemoteJid === 'status@broadcast') continue;

            const unwrapped = unwrapMessage(rawMsg.message);
            if (!unwrapped) continue;

            const isFromMe = Boolean(rawMsg.key && rawMsg.key.fromMe);
            const isGroup = rawRemoteJid.endsWith('@g.us');

            const resolvedRemote = resolveJidAndNumber(rawRemoteJid, rawMsg.key?.remoteJidAlt);
            const chatJid = resolvedRemote.jid;

            let senderJid = rawRemoteJid;
            if (isGroup) {
                senderJid = rawMsg.key?.participant || rawRemoteJid;
            }
            const resolvedSender = resolveJidAndNumber(senderJid, rawMsg.key?.participantAlt);
            const fromNumber = isFromMe ? (sessionConnectedNumber || 'me') : (resolvedSender.number || resolvedRemote.number || senderJid.split('@')[0]);

            let pushName = null;
            if (!isFromMe) {
                pushName = rawMsg.pushName || null;
                if (pushName && resolvedSender.number) {
                    saveContact({ id: resolvedSender.jid, notify: pushName });
                }
            }

            let mediaType = null;
            let mediaUrl = null;
            let fileName = null;
            let fileSize = 0;
            let mimetype = null;

            const imgMsg = unwrapped.imageMessage;
            const vidMsg = unwrapped.videoMessage;
            const audMsg = unwrapped.audioMessage;
            const docMsg = unwrapped.documentMessage;
            const stkMsg = unwrapped.stickerMessage;

            if (imgMsg) {
                mediaType = 'image';
                mimetype = imgMsg.mimetype || 'image/jpeg';
                fileName = `image_${Date.now()}.jpg`;
            } else if (vidMsg) {
                mediaType = 'video';
                mimetype = vidMsg.mimetype || 'video/mp4';
                fileName = `video_${Date.now()}.mp4`;
            } else if (audMsg) {
                mediaType = 'audio';
                mimetype = audMsg.mimetype || 'audio/ogg';
                fileName = `audio_${Date.now()}.ogg`;
            } else if (docMsg) {
                mediaType = 'document';
                mimetype = docMsg.mimetype || 'application/pdf';
                fileName = docMsg.fileName || `document_${Date.now()}.pdf`;
            } else if (stkMsg) {
                mediaType = 'sticker';
                mimetype = stkMsg.mimetype || 'image/webp';
                fileName = `sticker_${Date.now()}.webp`;
            }

            if (mediaType) {
                try {
                    const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
                    if (buffer && buffer.length) {
                        fileSize = buffer.length;
                        const ext = path.extname(fileName) || (mediaType === 'image' ? '.jpg' : mediaType === 'video' ? '.mp4' : mediaType === 'audio' ? '.ogg' : '.bin');
                        const savedFileName = `${rawMsg.key?.id || Date.now()}${ext}`;
                        await mediaStorage.saveMedia(savedFileName, buffer, { 
                            mimetype, 
                            ownerUserId: ownerUserId || null, 
                            metadata: { jid: rawRemoteJid, from: fromNumber } 
                        });
                        mediaUrl = `/media/${savedFileName}`;
                    }
                } catch (mErr) {
                    console.error('[Media Download Error]:', mErr.message);
                }
            }

            let groupName = null;
            if (isGroup) {
                if (groupMetaCache.has(rawRemoteJid)) {
                    groupName = groupMetaCache.get(rawRemoteJid);
                } else if (targetSocket?.groupMetadata) {
                    try {
                        const groupMeta = await targetSocket.groupMetadata(rawRemoteJid);
                        groupName = groupMeta.subject || 'WhatsApp Group';
                        groupMetaCache.set(rawRemoteJid, groupName);
                    } catch {
                        groupName = 'WhatsApp Group';
                    }
                }
            }

            let quotedText = null;
            let quotedParticipant = null;
            const contextInfo = unwrapped.extendedTextMessage?.contextInfo ||
                unwrapped.imageMessage?.contextInfo ||
                unwrapped.videoMessage?.contextInfo ||
                unwrapped.documentMessage?.contextInfo;

            if (contextInfo?.quotedMessage) {
                const unwrappedQuoted = unwrapMessage(contextInfo.quotedMessage);
                quotedText = extractMessageText(unwrappedQuoted) || 'Message';
                const resolvedQuotedPart = resolveJidAndNumber(contextInfo.participant || '');
                quotedParticipant = resolvedQuotedPart.number || contextInfo.participant?.split('@')[0] || null;
            }

            const text = extractMessageText(unwrapped);
            if (!text && !mediaType) {
                continue;
            }

            const record = {
                id: rawMsg.key?.id || ('inc_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)),
                date: new Date(rawMsg.messageTimestamp ? (rawMsg.messageTimestamp * 1000) : Date.now()).toISOString(),
                timestamp: rawMsg.messageTimestamp ? (rawMsg.messageTimestamp * 1000) : Date.now(),
                from: fromNumber,
                fromMe: isFromMe,
                pushName: pushName,
                chatJid: chatJid,
                isGroup: isGroup,
                groupName: groupName,
                message: text || (mediaType ? `[${mediaType}]` : 'Media'),
                mediaType: mediaType,
                mediaUrl: mediaUrl,
                fileName: fileName,
                fileSize: fileSize,
                mimetype: mimetype,
                quotedText: quotedText,
                quotedParticipant: quotedParticipant,
                isRead: isFromMe ? true : false,
                ownerUserId: ownerUserId,
                sessionPhone: sessionConnectedNumber ? String(sessionConnectedNumber).replace(/\D/g, '') : null
            };

            const appended = appendIncomingMessage(record);
            if (appended) {
                broadcastIncomingEvent('new_message', record, ownerUserId, sessionConnectedNumber);
            }

            if (!isFromMe) {
                dispatchWebhookWithRetry(record);
            }
        }
    } catch (err) {
        console.error('Error handling incoming message from socket:', err.message);
    }
}
/* =========================================================
   RESILIENT WEBHOOK DISPATCH (TIMEOUT, RETRY & CIRCUIT BREAKER)
========================================================= */

const webhookCircuitBreaker = {
    failures: 0,
    lastFailureTime: 0,
    isOpen: false,
    FAILURE_THRESHOLD: 5,
    COOLDOWN_MS: 60 * 1000 // 60s cooldown
};

async function dispatchWebhookWithRetry(record) {
    const apiSet = getApiSettings();
    if (!apiSet.webhookEnabled || !apiSet.webhookUrl) return;

    // Check circuit breaker status
    const now = Date.now();
    if (webhookCircuitBreaker.isOpen) {
        if (now - webhookCircuitBreaker.lastFailureTime > webhookCircuitBreaker.COOLDOWN_MS) {
            // Half-open: attempt recovery
            webhookCircuitBreaker.isOpen = false;
            webhookCircuitBreaker.failures = 0;
            console.log('[Webhook CircuitBreaker] Resetting to half-open state for retry.');
        } else {
            console.warn('[Webhook CircuitBreaker] Webhook endpoint is failing, skipping dispatch to protect event loop.');
            return;
        }
    }

    const payload = JSON.stringify({
        event: 'incoming_message',
        data: record,
        timestamp: new Date().toISOString()
    });

    const maxRetries = 3;
    let attempt = 0;
    let success = false;

    while (attempt < maxRetries && !success) {
        attempt++;
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000); // 5s timeout

            const res = await fetch(apiSet.webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (res.ok) {
                success = true;
                webhookCircuitBreaker.failures = 0;
                webhookCircuitBreaker.isOpen = false;
                break;
            } else {
                throw new Error(`HTTP status ${res.status}`);
            }
        } catch (err) {
            console.warn(`[Webhook Dispatch] Attempt ${attempt}/${maxRetries} failed: ${err.message}`);
            if (attempt < maxRetries) {
                // Exponential backoff: 500ms, 1500ms, ...
                await new Promise(r => setTimeout(r, attempt * 500));
            } else {
                webhookCircuitBreaker.failures++;
                webhookCircuitBreaker.lastFailureTime = Date.now();
                if (webhookCircuitBreaker.failures >= webhookCircuitBreaker.FAILURE_THRESHOLD) {
                    webhookCircuitBreaker.isOpen = true;
                    console.error('[Webhook CircuitBreaker] Consecutive failure threshold reached. Webhook circuit breaker OPEN.');
                }
            }
        }
    }
}

/* =========================================================
   REAL-TIME MESSAGE STATUS UPDATES (DELIVERED / READ / FAILED)
========================================================= */

async function handleMessageStatusUpdates(updates, ownerUserId) {
    if (!Array.isArray(updates) || updates.length === 0) return;

    for (const update of updates) {
        if (!update || !update.key || !update.key.id) continue;
        const msgId = update.key.id;
        const rawStatus = update.update?.status;

        // Baileys status mapping:
        // 0: ERROR / FAILED
        // 1: PENDING
        // 2: SERVER_ACK (sent)
        // 3: DELIVERY_ACK (delivered)
        // 4: READ
        // 5: PLAYED (read for audio)
        let newStatus = null;
        if (rawStatus === 4 || rawStatus === 5 || rawStatus === 'read') {
            newStatus = 'read';
        } else if (rawStatus === 3 || rawStatus === 'delivery_ack' || rawStatus === 'delivered') {
            newStatus = 'delivered';
        } else if (rawStatus === 2 || rawStatus === 'server_ack' || rawStatus === 'sent') {
            newStatus = 'sent';
        } else if (rawStatus === 0 || rawStatus === 'error' || rawStatus === 'failed') {
            newStatus = 'failed';
        }

        if (!newStatus) continue;

        // 1. Update in-memory messageReportsCache
        if (messageReportsCache && messageReportsCache.length > 0) {
            const rIdx = messageReportsCache.findIndex(r => r.id === msgId);
            if (rIdx >= 0) {
                messageReportsCache[rIdx].status = newStatus;
                messageReportsCache[rIdx].statusUpdatedAt = new Date().toISOString();
            }
        }

        // 2. Update persistent MessageReport in PostgreSQL
        if (dbConnection.readyState === 1) {
            try {
                await MessageReportModel.updateOne(
                    { id: msgId },
                    { 
                        $set: { 
                            status: newStatus,
                            statusUpdatedAt: new Date()
                        } 
                    }
                ).catch(() => {});
            } catch (dbErr) {
                console.warn('[handleMessageStatusUpdates] DB update warn:', dbErr.message);
            }
        }

        // 3. Broadcast real-time SSE event to frontend
        broadcastIncomingEvent('message_status_update', {
            id: msgId,
            status: newStatus,
            updatedAt: new Date().toISOString(),
            ownerUserId: ownerUserId || null
        }, ownerUserId);
    }
}

/* =========================================================
   START SERVER
========================================================= */

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`API server running on http://localhost:${PORT}`);
        startBot();
    });
}

// Admin Watchdog: Ensure Admin WhatsApp socket remains 24/7 active
const adminWatchdog = setInterval(async () => {
    const isLive = isSocketOpen(sock) || isSocketOpen(global.__waAdminSocket) || isSocketOpen(getActiveAdminSocket());
    if (!isLive && !isStartingBot && !adminManuallyDisconnected) {
        try {
            const linked = (await isSessionLinked('admin')) || Boolean(global.__waAdminPhone);
            if (linked) {
                console.log('[AdminWatchdog] Admin WhatsApp offline, auto-reconnecting from PostgreSQL...');
                startBot().catch(e => console.error('[AdminWatchdog] Reconnect err:', e.message));
            }
        } catch (e) {
            // DB not connected or lookup error
        }
    }
}, 30000);
if (typeof adminWatchdog?.unref === 'function') adminWatchdog.unref();

module.exports = {
    app,
    startBot,
    appendMessageReport,
    appendIncomingMessage,
    appendIncomingMessagesBatch,
    broadcastIncomingEvent,
    getMessageReports,
    normalizeIndianNumber,
    handleIncomingMessageFromSocket,
    handleMessageStatusUpdates,
    dispatchWebhookWithRetry,
    userQueues,
    processUserQueue,
    resumeUserQueue,
    unwrapMessage,
    extractMessageText,
    saveContact,
    initPostgresDataSync,
    initMongoDataSync,
    invalidateApiTokenCache,
    clearUserIncomingMessages,
    clearAdminWhatsAppCredentials,
    getLatestQR: () => latestQR,
    getConnectionStatus: () => connectionStatus,
    getActiveAdminSocket,
    getPairingAdminSocket: () => (sock && !sock.__waClosed ? sock : (global.__waAdminSocket && !global.__waAdminSocket.__waClosed ? global.__waAdminSocket : null)),
    processScheduledMessages
};