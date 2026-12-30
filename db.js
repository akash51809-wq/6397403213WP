const { Pool } = require('pg');
const EventEmitter = require('events');

class DatabaseConnection extends EventEmitter {
  constructor() {
    super();
    this.pool = null;
    this.readyState = 0; // 0: disconnected, 1: connected, 2: connecting
  }
}

const connection = new DatabaseConnection();

function getConnectionString() {
  const envUrl = process.env.DATABASE_URL || 
                 process.env.POSTGRES_URL || 
                 process.env.PGURI || 
                 process.env.PG_URI;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim();
  }

  // Fallback to individual connection variables if set
  if (process.env.PGHOST && process.env.PGDATABASE) {
    const user = process.env.PGUSER || 'postgres';
    const password = process.env.PGPASSWORD ? `:${encodeURIComponent(process.env.PGPASSWORD)}` : '';
    const host = process.env.PGHOST;
    const port = process.env.PGPORT || 5432;
    const db = process.env.PGDATABASE;
    return `postgresql://${user}${password}@${host}:${port}/${db}`;
  }

  return '';
}

function shouldEnableSSL(connectionString) {
  if (process.env.PGSSLMODE === 'disable') return false;
  if (process.env.PGSSL === 'true') return true;
  
  // Render PostgreSQL requires SSL (usually rejectUnauthorized: false)
  const isRender = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);
  const isProduction = process.env.NODE_ENV === 'production';
  
  if (connectionString) {
    const lower = connectionString.toLowerCase();
    if (lower.includes('localhost') || lower.includes('127.0.0.1')) {
      return false;
    }
    if (lower.includes('sslmode=disable')) {
      return false;
    }
    if (lower.includes('sslmode=require') || lower.includes('render.com')) {
      return true;
    }
  }

  return isRender || isProduction;
}

async function connectPostgres(customUri = null) {
  const connStr = (customUri || getConnectionString()).trim();
  if (!connStr) {
    throw new Error('DATABASE_URL is not set. Please provide a valid PostgreSQL connection string.');
  }

  connection.readyState = 2; // connecting
  const useSSL = shouldEnableSSL(connStr);

  const config = {
    connectionString: connStr,
    max: Number(process.env.PG_MAX_POOL || 25),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 30000,
  };

  if (useSSL) {
    config.ssl = { rejectUnauthorized: false };
  }

  const pool = new Pool(config);

  pool.on('error', (err) => {
    console.error('[PostgreSQL] Unexpected pool error:', err.message);
    connection.emit('error', err);
  });

  // Verify connection by running SELECT 1
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
  } finally {
    client.release();
  }

  connection.pool = pool;
  connection.readyState = 1; // connected
  console.log('[PostgreSQL] Connected successfully to database');
  
  // Initialize all tables automatically
  await initTables(pool);

  connection.emit('connected');
  connection.emit('open');

  return pool;
}

const TRANSIENT_PG_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08006', '08003', '08001']);

async function query(text, params) {
  if (!connection.pool) {
    throw new Error('[PostgreSQL] Database not connected. Call connectPostgres() first.');
  }
  try {
    return await connection.pool.query(text, params);
  } catch (err) {
    const msg = String(err?.message || '');
    const isTransient = TRANSIENT_PG_CODES.has(err?.code) ||
      msg.includes('Connection terminated') ||
      msg.includes('ECONNRESET') ||
      msg.includes('Client has encountered a connection error');
    if (isTransient) {
      console.warn(`[PostgreSQL] Transient query error (${err.message}), retrying once...`);
      try {
        return await connection.pool.query(text, params);
      } catch (retryErr) {
        console.error(`[PostgreSQL Query Error]: ${retryErr.message}`);
        throw retryErr;
      }
    }
    console.error(`[PostgreSQL Query Error]: ${err.message}`);
    throw err;
  }
}

// Automatically create tables and indexes if they do not exist
async function initTables(pool) {
  console.log('[PostgreSQL] Initializing tables if not existing...');
  const statements = [
    // 1. users
    `CREATE TABLE IF NOT EXISTS users (
      "userId" VARCHAR(100) PRIMARY KEY,
      "username" VARCHAR(100) UNIQUE NOT NULL,
      "name" TEXT DEFAULT '',
      "mobile" VARCHAR(30) UNIQUE,
      "passwordHash" TEXT NOT NULL,
      "apiToken" VARCHAR(100) UNIQUE,
      "apiTokenHash" VARCHAR(128) UNIQUE,
      "apiTokenPrefix" VARCHAR(20),
      "apiTokenLast4" VARCHAR(10),
      "role" VARCHAR(20) DEFAULT 'user',
      "plan" VARCHAR(50) DEFAULT 'Standard',
      "planExpiresAt" TIMESTAMPTZ,
      "status" VARCHAR(20) DEFAULT 'active',
      "sessions" JSONB DEFAULT '[]'::jsonb,
      "autoSendImage" JSONB DEFAULT '{"enabled":false,"imageUrl":"","fileName":""}'::jsonb,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "apiTokenHash" VARCHAR(128) UNIQUE;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "apiTokenPrefix" VARCHAR(20);`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "apiTokenLast4" VARCHAR(10);`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "email" TEXT DEFAULT '';`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "dailyMessageCount" INTEGER DEFAULT 0;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "dailyCountDate" VARCHAR(10) DEFAULT '';`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "walletBalance" NUMERIC DEFAULT 0;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "smsPlan" VARCHAR(100) DEFAULT '';`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "smsPlanExpiresAt" TIMESTAMPTZ;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "planApiPlan" VARCHAR(100) DEFAULT '';`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "planApiExpiresAt" TIMESTAMPTZ;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "gstPlan" VARCHAR(100) DEFAULT '';`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "gstPlanExpiresAt" TIMESTAMPTZ;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "usedDemos" JSONB DEFAULT '[]'::jsonb;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS "demoOverrides" JSONB DEFAULT '{}'::jsonb;`,
    `CREATE INDEX IF NOT EXISTS idx_users_username ON users("username");`,
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users("email");`,
    `CREATE INDEX IF NOT EXISTS idx_users_mobile ON users("mobile");`,
    `CREATE INDEX IF NOT EXISTS idx_users_apiToken ON users("apiToken");`,
    `CREATE INDEX IF NOT EXISTS idx_users_apiTokenHash ON users("apiTokenHash");`,
    `CREATE INDEX IF NOT EXISTS idx_users_role ON users("role");`,

    // 2. otps
    `CREATE TABLE IF NOT EXISTS otps (
      "id" SERIAL PRIMARY KEY,
      "mobile" VARCHAR(30) NOT NULL,
      "otpHash" TEXT NOT NULL,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      "lastSentAt" TIMESTAMPTZ DEFAULT NOW(),
      "attempts" INT DEFAULT 0,
      "verified" BOOLEAN DEFAULT FALSE,
      "createdAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_otps_mobile ON otps("mobile");`,
    `CREATE INDEX IF NOT EXISTS idx_otps_expiresAt ON otps("expiresAt");`,

    // 3. whatsapp_sessions
    `CREATE TABLE IF NOT EXISTS whatsapp_sessions (
      "sessionId" VARCHAR(100) PRIMARY KEY,
      "ownerUserId" VARCHAR(100),
      "phone" VARCHAR(50),
      "role" VARCHAR(20) DEFAULT 'admin',
      "authPath" TEXT,
      "status" VARCHAR(50) DEFAULT 'waiting',
      "lastConnectedAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_wa_sessions_ownerUserId ON whatsapp_sessions("ownerUserId");`,
    `ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS "profilePicUrl" TEXT;`,
    `ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS "profileName" TEXT;`,

    // 4. plans
    `CREATE TABLE IF NOT EXISTS plans (
      "planId" VARCHAR(100) PRIMARY KEY,
      "name" VARCHAR(100) NOT NULL,
      "price" NUMERIC NOT NULL,
      "currency" VARCHAR(10) DEFAULT 'INR',
      "description" TEXT DEFAULT '',
      "dailyLimit" VARCHAR(50) DEFAULT '500/Day',
      "validity" VARCHAR(50) DEFAULT '30 Days',
      "validityDays" INT DEFAULT 30,
      "deviceLimit" VARCHAR(50) DEFAULT '1 Free + 1 Add-on',
      "apiAccess" BOOLEAN DEFAULT TRUE,
      "webAccess" BOOLEAN DEFAULT TRUE,
      "bulkMsg" BOOLEAN DEFAULT FALSE,
      "groupOption" BOOLEAN DEFAULT FALSE,
      "scheduleMsg" BOOLEAN DEFAULT FALSE,
      "ipSecurity" BOOLEAN DEFAULT FALSE,
      "headerColor" VARCHAR(30) DEFAULT '#705ec8',
      "badgeText" VARCHAR(50) DEFAULT '',
      "active" BOOLEAN DEFAULT TRUE,
      "sortOrder" INT DEFAULT 0,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "service" VARCHAR(30) DEFAULT 'whatsapp';`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "incomingAllowed" BOOLEAN DEFAULT TRUE;`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "outgoingAllowed" BOOLEAN DEFAULT TRUE;`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "hits" BIGINT DEFAULT 10000;`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "isUnlimitedValidity" BOOLEAN DEFAULT FALSE;`,
    `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "pricePerHit" NUMERIC DEFAULT 1.0;`,

    // 5. plan_purchase_requests
    `CREATE TABLE IF NOT EXISTS plan_purchase_requests (
      "requestId" VARCHAR(100) PRIMARY KEY,
      "userId" VARCHAR(100) NOT NULL,
      "userName" TEXT DEFAULT '',
      "userMobile" VARCHAR(50) DEFAULT '',
      "planId" VARCHAR(100) NOT NULL,
      "planName" VARCHAR(100) NOT NULL,
      "amount" NUMERIC NOT NULL,
      "paymentDate" VARCHAR(50),
      "bankDetails" TEXT NOT NULL,
      "screenshot" TEXT DEFAULT '',
      "status" VARCHAR(30) DEFAULT 'pending',
      "adminNotes" TEXT DEFAULT '',
      "approvedAt" TIMESTAMPTZ,
      "rejectedAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `ALTER TABLE plan_purchase_requests ADD COLUMN IF NOT EXISTS "service" VARCHAR(30) DEFAULT 'whatsapp';`,
    `ALTER TABLE plan_purchase_requests ADD COLUMN IF NOT EXISTS "requestType" VARCHAR(30) DEFAULT 'plan';`,
    `CREATE INDEX IF NOT EXISTS idx_ppr_userId ON plan_purchase_requests("userId");`,
    `CREATE INDEX IF NOT EXISTS idx_ppr_status ON plan_purchase_requests("status");`,

    // 6. company_settings
    `CREATE TABLE IF NOT EXISTS company_settings (
      "key" VARCHAR(50) PRIMARY KEY DEFAULT 'company',
      "companyName" TEXT DEFAULT '',
      "faviconUrl" TEXT DEFAULT '',
      "logoUrl" TEXT DEFAULT '',
      "bannerUrl" TEXT DEFAULT '',
      "websiteTitle" TEXT DEFAULT '',
      "websiteTagline" TEXT DEFAULT '',
      "heroBadge" TEXT DEFAULT '',
      "heroTitle" TEXT DEFAULT '',
      "heroSubtitle" TEXT DEFAULT '',
      "heroDescription" TEXT DEFAULT '',
      "ctaText" TEXT DEFAULT '',
      "ctaLink" TEXT DEFAULT '',
      "contactEmail" TEXT DEFAULT '',
      "contactPhone" TEXT DEFAULT '',
      "contactWhatsApp" TEXT DEFAULT '',
      "contactAddress" TEXT DEFAULT '',
      "contactBusinessEnquiry" TEXT DEFAULT '',
      "workingHours" TEXT DEFAULT '',
      "footerAbout" TEXT DEFAULT '',
      "footerCopyright" TEXT DEFAULT '',
      "developerCredit" TEXT DEFAULT '',
      "socialFacebook" TEXT DEFAULT '',
      "socialTwitter" TEXT DEFAULT '',
      "socialInstagram" TEXT DEFAULT '',
      "socialLinkedin" TEXT DEFAULT '',
      "socialYoutube" TEXT DEFAULT '',
      "customCss" TEXT DEFAULT '',
      "customJs" TEXT DEFAULT '',
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "bannerUrl" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "roboticsBannerUrl" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "websiteTitle" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "websiteTagline" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "heroBadge" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "heroTitle" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "heroSubtitle" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "heroDescription" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "ctaText" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "ctaLink" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "contactEmail" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "contactPhone" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "contactWhatsApp" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "contactAddress" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "contactBusinessEnquiry" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "workingHours" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "footerAbout" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "footerCopyright" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "developerCredit" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "socialFacebook" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "socialTwitter" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "socialInstagram" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "socialLinkedin" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "socialYoutube" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "customCss" TEXT DEFAULT '';`,
    `ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS "customJs" TEXT DEFAULT '';`,


    // 7. session_auth (Baileys WhatsApp multi-session auth creds & keys)
    `CREATE TABLE IF NOT EXISTS session_auth (
      "id" VARCHAR(255) PRIMARY KEY,
      "data" JSONB NOT NULL
    );`,

    // 8. api_settings
    `CREATE TABLE IF NOT EXISTS api_settings (
      "key" VARCHAR(50) PRIMARY KEY DEFAULT 'default',
      "token" VARCHAR(100) DEFAULT '',
      "isEnabled" BOOLEAN DEFAULT TRUE,
      "webhookUrl" TEXT DEFAULT '',
      "webhookEnabled" BOOLEAN DEFAULT FALSE,
      "totalSent" INT DEFAULT 0,
      "lastUsed" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,

    // 9. contacts
    `CREATE TABLE IF NOT EXISTS contacts (
      "id" VARCHAR(255) PRIMARY KEY,
      "name" TEXT,
      "notify" TEXT,
      "verifiedName" TEXT,
      "phone" VARCHAR(50),
      "lid" VARCHAR(100),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS "ownerUserId" VARCHAR(100);`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS "group" VARCHAR(100) DEFAULT 'General';`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS "email" TEXT DEFAULT '';`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS "type" VARCHAR(50) DEFAULT 'Customer';`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS "status" VARCHAR(50) DEFAULT 'Active';`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts("phone");`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts("lid");`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_ownerUserId ON contacts("ownerUserId");`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_group ON contacts("group");`,

    // 9b. contact_groups
    `CREATE TABLE IF NOT EXISTS contact_groups (
      "id" VARCHAR(100) PRIMARY KEY,
      "ownerUserId" VARCHAR(100) NOT NULL,
      "name" VARCHAR(100) NOT NULL,
      "createdAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_contact_groups_owner ON contact_groups("ownerUserId");`,

    // 10. incoming_messages
    `CREATE TABLE IF NOT EXISTS incoming_messages (
      "id" VARCHAR(255) PRIMARY KEY,
      "chatJid" VARCHAR(100) NOT NULL,
      "ownerUserId" VARCHAR(100),
      "from" VARCHAR(100) DEFAULT '',
      "fromMe" BOOLEAN DEFAULT FALSE,
      "message" TEXT DEFAULT '',
      "mediaType" VARCHAR(50),
      "mediaUrl" TEXT,
      "fileName" TEXT,
      "date" TEXT,
      "timestamp" BIGINT,
      "isRead" BOOLEAN DEFAULT FALSE,
      "sessionPhone" VARCHAR(50),
      "isGroup" BOOLEAN DEFAULT FALSE,
      "createdAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_incoming_chatJid ON incoming_messages("chatJid");`,
    `CREATE INDEX IF NOT EXISTS idx_incoming_timestamp ON incoming_messages("timestamp");`,
    `CREATE INDEX IF NOT EXISTS idx_incoming_ownerUserId ON incoming_messages("ownerUserId");`,

    // 11. message_reports
    `CREATE TABLE IF NOT EXISTS message_reports (
      "id" VARCHAR(255) PRIMARY KEY,
      "date" TEXT NOT NULL,
      "ownerUserId" VARCHAR(100),
      "from" VARCHAR(100) DEFAULT '',
      "to" VARCHAR(100) DEFAULT '',
      "message" TEXT DEFAULT '',
      "status" VARCHAR(50) DEFAULT 'sent',
      "session" VARCHAR(100) DEFAULT '',
      "type" VARCHAR(50) DEFAULT 'text',
      "source" VARCHAR(50) DEFAULT 'web',
      "recipient" VARCHAR(100) DEFAULT '',
      "createdAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_reports_date ON message_reports("date");`,
    `CREATE INDEX IF NOT EXISTS idx_reports_ownerUserId ON message_reports("ownerUserId");`,
    `CREATE INDEX IF NOT EXISTS idx_reports_status ON message_reports("status");`,
    `CREATE INDEX IF NOT EXISTS idx_reports_createdAt ON message_reports("createdAt");`,
    `ALTER TABLE message_reports ADD COLUMN IF NOT EXISTS "statusUpdatedAt" TIMESTAMPTZ;`,

    // 12. app_settings (general persistent configuration for GDrive, Gmail, Gemini, EmailTemplate, WaQueue, etc.)
    `CREATE TABLE IF NOT EXISTS app_settings (
      "key" VARCHAR(100) PRIMARY KEY,
      "data" JSONB NOT NULL DEFAULT '{}'::jsonb,
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,

    // 13. media_files (persistent binary storage for all WhatsApp media, voice notes, screenshots, assets)
    `CREATE TABLE IF NOT EXISTS media_files (
      "filename" VARCHAR(255) PRIMARY KEY,
      "mimetype" VARCHAR(100),
      "size" INT,
      "data" BYTEA,
      "ownerUserId" VARCHAR(100),
      "metadata" JSONB DEFAULT '{}'::jsonb,
      "createdAt" TIMESTAMPTZ DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_media_files_ownerUserId ON media_files("ownerUserId");`,
    `CREATE INDEX IF NOT EXISTS idx_media_files_createdAt ON media_files("createdAt");`,

    // 14. rate_limits (distributed multi-instance sliding window rate limiting)
    `CREATE TABLE IF NOT EXISTS rate_limits (
      "key" VARCHAR(255) PRIMARY KEY,
      "count" INT NOT NULL DEFAULT 1,
      "windowStart" BIGINT NOT NULL,
      "updatedAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_rate_limits_windowStart ON rate_limits("windowStart");`,

    // 15. scheduled_messages (WhatsApp message scheduler)
    `CREATE TABLE IF NOT EXISTS scheduled_messages (
      "id" VARCHAR(100) PRIMARY KEY,
      "ownerUserId" VARCHAR(100) NOT NULL,
      "recipients" TEXT NOT NULL,
      "message" TEXT DEFAULT '',
      "scheduledAt" TIMESTAMPTZ NOT NULL,
      "status" VARCHAR(30) DEFAULT 'pending',
      "session" VARCHAR(100) DEFAULT '',
      "attachment" JSONB,
      "sentAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS idx_sched_owner ON scheduled_messages("ownerUserId");`,
    `CREATE INDEX IF NOT EXISTS idx_sched_time ON scheduled_messages("scheduledAt", "status");`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "processingStartedAt" TIMESTAMPTZ;`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "retryCount" INT DEFAULT 0;`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "deliveredCount" INT DEFAULT 0;`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "failedCount" INT DEFAULT 0;`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "error" TEXT;`,
    `ALTER TABLE scheduled_messages ADD COLUMN IF NOT EXISTS "recipientResults" JSONB;`,

    // 16. sms_messages (Persistent incoming SMS gateway messages)
    `CREATE TABLE IF NOT EXISTS sms_messages (
      "id" SERIAL PRIMARY KEY,
      "device_id" VARCHAR(100),
      "sender" VARCHAR(100),
      "message" TEXT,
      "sim_slot" INT DEFAULT 0,
      "received_at" VARCHAR(100),
      "received_timestamp" BIGINT,
      "webhook_status" VARCHAR(50) DEFAULT 'DELIVERED',
      "created_at" BIGINT
    );`,
    `ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS "owner_user_id" VARCHAR(100) DEFAULT 'ADMIN';`,
    `CREATE INDEX IF NOT EXISTS idx_sms_received_ts ON sms_messages("received_timestamp");`,
    `CREATE INDEX IF NOT EXISTS idx_sms_sender ON sms_messages("sender");`,
    `CREATE INDEX IF NOT EXISTS idx_sms_messages_owner ON sms_messages("owner_user_id");`,

    // 17. sms_devices (Android gateway devices)
    `CREATE TABLE IF NOT EXISTS sms_devices (
      "device_id" VARCHAR(100) PRIMARY KEY,
      "device_name" TEXT,
      "battery_level" INT DEFAULT 100,
      "is_charging" INT DEFAULT 0,
      "sim_cards_json" TEXT DEFAULT '[]',
      "webhook_url" TEXT DEFAULT '',
      "sender_whitelist" TEXT DEFAULT '',
      "is_online" INT DEFAULT 0,
      "last_seen_at" BIGINT,
      "created_at" BIGINT
    );`,
    `ALTER TABLE sms_devices ADD COLUMN IF NOT EXISTS "owner_user_id" VARCHAR(100) DEFAULT 'ADMIN';`,
    `ALTER TABLE sms_devices ADD COLUMN IF NOT EXISTS "device_token" VARCHAR(255);`,
    `ALTER TABLE sms_devices ADD COLUMN IF NOT EXISTS "sim_settings_json" TEXT DEFAULT '{}';`,
    `CREATE INDEX IF NOT EXISTS idx_sms_devices_owner ON sms_devices("owner_user_id");`,
    `CREATE INDEX IF NOT EXISTS idx_sms_devices_token ON sms_devices("device_token");`,

    // 17b. sms_outbox (Persistent outgoing SMS reports & daily 100/SIM counters)
    `CREATE TABLE IF NOT EXISTS sms_outbox (
      id VARCHAR(120) PRIMARY KEY,
      "owner_user_id" VARCHAR(100) DEFAULT 'ADMIN',
      "device_id" VARCHAR(120) DEFAULT '',
      "device_name" VARCHAR(255) DEFAULT '',
      "recipient" VARCHAR(64) DEFAULT '',
      "message" TEXT DEFAULT '',
      "sim_slot" INT DEFAULT 1,
      "status" VARCHAR(64) DEFAULT 'DISPATCHED_TO_PHONE',
      "error_message" TEXT DEFAULT '',
      "sent_date_ist" VARCHAR(32) DEFAULT '',
      "created_at_ist" VARCHAR(64) DEFAULT '',
      "created_at" BIGINT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_sms_outbox_owner ON sms_outbox("owner_user_id");`,
    `CREATE INDEX IF NOT EXISTS idx_sms_outbox_sim_date ON sms_outbox("device_id", "sim_slot", "sent_date_ist");`,

    // 17c. sms_user_settings (Per-user SMS data retention settings; 0 = unlimited)
    `CREATE TABLE IF NOT EXISTS sms_user_settings (
      owner_user_id VARCHAR(100) PRIMARY KEY,
      retention_days INT DEFAULT 0,
      updated_at BIGINT
    );`,

    // Legacy contacts safe assignment to ADMIN to prevent cross-tenant hijacking
    `UPDATE contacts SET "ownerUserId" = 'ADMIN' WHERE "ownerUserId" IS NULL;`,

    // 18. ezytm_accounts (Plan API / EzyTM credentials rotation pool)
    `CREATE TABLE IF NOT EXISTS ezytm_accounts (
      id VARCHAR(100) PRIMARY KEY,
      username VARCHAR(100) NOT NULL UNIQUE,
      password VARCHAR(100) NOT NULL,
      label VARCHAR(255) DEFAULT 'EzyTM Account',
      status VARCHAR(20) DEFAULT 'Active',
      total_requests INTEGER DEFAULT 0,
      success_requests INTEGER DEFAULT 0,
      failed_requests INTEGER DEFAULT 0,
      last_used_at TIMESTAMP WITH TIME ZONE,
      last_error TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );`,
    `CREATE INDEX IF NOT EXISTS idx_ezytm_accounts_status ON ezytm_accounts(status);`
  ];

  for (const stmt of statements) {
    await pool.query(stmt);
  }
  console.log('[PostgreSQL] All tables and indexes are verified/created successfully.');

  // Migrate existing plain text API tokens to secure SHA-256 hashes
  try {
    const crypto = require('crypto');
    const existingTokens = await pool.query(
      `SELECT "userId", "apiToken" FROM users WHERE "apiToken" IS NOT NULL AND "apiToken" != '' AND ("apiTokenHash" IS NULL OR "apiTokenHash" = '')`
    );
    if (existingTokens.rows && existingTokens.rows.length > 0) {
      console.log(`[Security Migration] Migrating ${existingTokens.rows.length} plaintext API tokens to secure SHA-256 hashes...`);
      for (const row of existingTokens.rows) {
        const token = row.apiToken;
        const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
        const prefix = String(token).slice(0, 7);
        const last4 = String(token).slice(-4);
        await pool.query(
          `UPDATE users SET "apiTokenHash" = $1, "apiTokenPrefix" = $2, "apiTokenLast4" = $3 WHERE "userId" = $4`,
          [hash, prefix, last4, row.userId]
        );
      }
      console.log(`[Security Migration] API tokens successfully migrated to hash format.`);
    }
  } catch (migErr) {
    console.warn('[Security Migration] API token migration notice:', migErr.message);
  }
}

/* ==========================================================================
   MODEL HELPER: Translates MongoDB / Mongoose semantics to PostgreSQL
   Provides find, findOne, create, updateOne, findOneAndUpdate,
   findOneAndDelete, deleteOne, deleteMany, countDocuments, exists, bulkWrite
   ========================================================================== */

function parseFilter(filter, paramOffset = 1, jsonCols = [], defaultPk = null) {
  if (!filter || Object.keys(filter).length === 0) {
    return { clause: '1=1', params: [] };
  }

  const conditions = [];
  const params = [];
  let pIdx = paramOffset;

  for (let [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;

    if (key === '_id' && defaultPk) {
      key = defaultPk;
    }

    if (key === '$or' && Array.isArray(value)) {
      const orClauses = [];
      for (const subFilter of value) {
        const sub = parseFilter(subFilter, pIdx, jsonCols, defaultPk);
        orClauses.push(`(${sub.clause})`);
        params.push(...sub.params);
        pIdx += sub.params.length;
      }
      if (orClauses.length > 0) {
        conditions.push(`(${orClauses.join(' OR ')})`);
      }
      continue;
    }

    if (key === '$and' && Array.isArray(value)) {
      const andClauses = [];
      for (const subFilter of value) {
        const sub = parseFilter(subFilter, pIdx, jsonCols, defaultPk);
        andClauses.push(`(${sub.clause})`);
        params.push(...sub.params);
        pIdx += sub.params.length;
      }
      if (andClauses.length > 0) {
        conditions.push(`(${andClauses.join(' AND ')})`);
      }
      continue;
    }

    // Handle nested json condition like 'sessions.tokenHash' or 'data.encrypted'
    let colName = `"${key}"`;
    if (key.includes('.')) {
      const [col, subProp] = key.split('.');
      if (col === 'sessions') {
        conditions.push(`("sessions" IS NOT NULL AND jsonb_typeof("sessions") = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements("sessions") elem WHERE elem->>'${subProp}' = $${pIdx}))`);
        params.push(String(value));
        pIdx++;
        continue;
      } else {
        colName = `"${col}"->>'${subProp}'`;
      }
    }

    if (value instanceof RegExp) {
      const isCaseInsensitive = value.flags.includes('i');
      conditions.push(`${colName} ${isCaseInsensitive ? '~*' : '~'} $${pIdx}`);
      params.push(value.source);
      pIdx++;
    } else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      const keys = Object.keys(value);
      const hasOperators = keys.some(k => k.startsWith('$'));

      if (hasOperators) {
        for (const [op, opVal] of Object.entries(value)) {
          if (opVal === undefined) continue;
          if (op === '$options') {
            // Handled alongside $regex
            continue;
          } else if (op === '$ne') {
            if (opVal === null) {
              conditions.push(`${colName} IS NOT NULL`);
            } else {
              conditions.push(`(${colName} IS NULL OR ${colName} != $${pIdx})`);
              params.push(opVal);
              pIdx++;
            }
          } else if (op === '$eq') {
            if (opVal === null) {
              conditions.push(`${colName} IS NULL`);
            } else {
              conditions.push(`${colName} = $${pIdx}`);
              params.push(opVal);
              pIdx++;
            }
          } else if (op === '$gt') {
            conditions.push(`${colName} > $${pIdx}`);
            params.push(opVal);
            pIdx++;
          } else if (op === '$gte') {
            conditions.push(`${colName} >= $${pIdx}`);
            params.push(opVal);
            pIdx++;
          } else if (op === '$lt') {
            conditions.push(`${colName} < $${pIdx}`);
            params.push(opVal);
            pIdx++;
          } else if (op === '$lte') {
            conditions.push(`${colName} <= $${pIdx}`);
            params.push(opVal);
            pIdx++;
          } else if (op === '$in') {
            const arrVal = Array.isArray(opVal) ? opVal : [opVal];
            if (arrVal.length === 0) {
              conditions.push('1=0');
            } else {
              conditions.push(`${colName} = ANY($${pIdx})`);
              params.push(arrVal);
              pIdx++;
            }
          } else if (op === '$nin') {
            const arrVal = Array.isArray(opVal) ? opVal : [opVal];
            if (arrVal.length === 0) {
              conditions.push('1=1');
            } else {
              conditions.push(`${colName} != ALL($${pIdx})`);
              params.push(arrVal);
              pIdx++;
            }
          } else if (op === '$regex') {
            const regSource = opVal instanceof RegExp ? opVal.source : String(opVal);
            const flags = value.$options || (opVal instanceof RegExp ? opVal.flags : '');
            const isCaseInsensitive = flags.includes('i');
            conditions.push(`${colName} ${isCaseInsensitive ? '~*' : '~'} $${pIdx}`);
            params.push(regSource);
            pIdx++;
          } else if (op === '$exists') {
            if (opVal) {
              conditions.push(`${colName} IS NOT NULL`);
            } else {
              conditions.push(`${colName} IS NULL`);
            }
          } else {
            // Strictly reject unsupported MongoDB operator to prevent silent fallback to 1=1
            throw new Error(`[PostgreSQL Compatibility Layer] Unsupported MongoDB operator '${op}' on field '${key}'. Query rejected to prevent unsafe fallback or data corruption.`);
          }
        }
      } else {
        // Plain JSON object comparison
        conditions.push(`${colName} = $${pIdx}::jsonb`);
        params.push(JSON.stringify(value));
        pIdx++;
      }
    } else if (value === null) {
      conditions.push(`${colName} IS NULL`);
    } else {
      conditions.push(`${colName} = $${pIdx}`);
      params.push(value);
      pIdx++;
    }
  }

  return {
    clause: conditions.length > 0 ? conditions.join(' AND ') : '1=1',
    params
  };
}

function extractUpdateFields(update) {
  let setFields = {};
  let setOnInsertFields = {};
  let incFields = {};

  if (!update || typeof update !== 'object') {
    return { setFields, setOnInsertFields, incFields };
  }

  // Strictly check for unsupported update operators
  for (const k of Object.keys(update)) {
    if (k.startsWith('$') && !['$set', '$setOnInsert', '$unset', '$inc'].includes(k)) {
      throw new Error(`[PostgreSQL Compatibility Layer] Unsupported MongoDB update operator '${k}'. Please use direct document manipulation or supported operators ($set, $setOnInsert, $unset, $inc).`);
    }
  }

  if (update.$set || update.$setOnInsert || update.$unset || update.$inc) {
    if (update.$set && typeof update.$set === 'object') {
      Object.assign(setFields, update.$set);
    }
    if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
      Object.assign(setOnInsertFields, update.$setOnInsert);
    }
    if (update.$inc && typeof update.$inc === 'object') {
      Object.assign(incFields, update.$inc);
    }
    if (update.$unset && typeof update.$unset === 'object') {
      for (const field of Object.keys(update.$unset)) {
        setFields[field] = null;
      }
    }
    for (const [k, v] of Object.entries(update)) {
      if (!k.startsWith('$')) {
        setFields[k] = v;
      }
    }
  } else {
    Object.assign(setFields, update);
  }

  // Remove any remaining operator keys
  for (const k of Object.keys(setFields)) {
    if (k.startsWith('$')) delete setFields[k];
  }
  for (const k of Object.keys(setOnInsertFields)) {
    if (k.startsWith('$')) delete setOnInsertFields[k];
  }
  for (const k of Object.keys(incFields)) {
    if (k.startsWith('$')) delete incFields[k];
  }

  return { setFields, setOnInsertFields, incFields };
}

function createModel(tableName, primaryKey, defaultFields = {}, jsonColumns = [], allowedColumns = []) {
  function wrapRow(row) {
    if (!row) return null;

    // Convert jsonb columns if they were strings, or ensure defaults
    for (const jc of jsonColumns) {
      if (typeof row[jc] === 'string') {
        try { row[jc] = JSON.parse(row[jc]); } catch (e) {}
      }
    }

    const doc = { ...row };

    // Provide save() method
    Object.defineProperty(doc, 'save', {
      enumerable: false,
      value: async function () {
        this.updatedAt = new Date();
        const pkVal = this[primaryKey];
        if (pkVal === undefined || pkVal === null) {
          const created = await Model.create(this);
          Object.assign(this, created);
          return this;
        }

        const cols = [];
        const vals = [];
        let idx = 1;

        for (const [k, v] of Object.entries(this)) {
          if (k === primaryKey || k.startsWith('$')) continue;
          if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

          cols.push(`"${k}" = $${idx}`);
          let val = v;
          if (jsonColumns.includes(k) && typeof val === 'object' && val !== null) {
            val = JSON.stringify(val);
          }
          vals.push(val);
          idx++;
        }

        if (cols.length === 0) return this;

        vals.push(pkVal);
        const sql = `UPDATE "${tableName}" SET ${cols.join(', ')} WHERE "${primaryKey}" = $${idx} RETURNING *`;
        const res = await query(sql, vals);
        if (res.rows && res.rows[0]) {
          Object.assign(this, wrapRow(res.rows[0]));
        }
        return this;
      }
    });

    return doc;
  }

  function toLean(row) {
    if (!row) return null;
    const obj = { ...row };
    for (const jc of jsonColumns) {
      if (typeof obj[jc] === 'string') {
        try { obj[jc] = JSON.parse(obj[jc]); } catch (e) {}
      }
    }
    return obj;
  }

  class QueryBuilder {
    constructor(filter, selectFields, single = false) {
      this._filter = filter || {};
      this._selectFields = selectFields;
      this._sort = null;
      this._limit = single ? 1 : null;
      this._offset = null;
      this._isLean = false;
      this._single = single;
    }

    select(fields) {
      this._selectFields = fields;
      return this;
    }

    sort(sortSpec) {
      this._sort = sortSpec;
      return this;
    }

    limit(limitNum) {
      this._limit = Number(limitNum);
      return this;
    }

    skip(offsetNum) {
      this._offset = Number(offsetNum);
      return this;
    }

    lean() {
      this._isLean = true;
      return this;
    }

    async exec() {
      const { clause, params } = parseFilter(this._filter, 1, jsonColumns, primaryKey);
      let selectClause = '*';
      if (this._selectFields) {
        if (typeof this._selectFields === 'string') {
          const parts = this._selectFields.split(' ').map(s => s.trim()).filter(Boolean);
          const colsToSelect = [];
          for (let p of parts) {
            if (p === '_id' && primaryKey) p = primaryKey;
            if (!p.startsWith('-')) colsToSelect.push(`"${p}"`);
          }
          if (colsToSelect.length > 0) selectClause = colsToSelect.join(', ');
        } else if (typeof this._selectFields === 'object' && !Array.isArray(this._selectFields)) {
          const colsToSelect = [];
          for (let [k, inc] of Object.entries(this._selectFields)) {
            if (inc && inc !== 0) {
              const col = (k === '_id' && primaryKey) ? primaryKey : k;
              colsToSelect.push(`"${col}"`);
            }
          }
          if (colsToSelect.length > 0) selectClause = colsToSelect.join(', ');
        }
      }
      let sql = `SELECT ${selectClause} FROM "${tableName}" WHERE ${clause}`;

      if (this._sort) {
        const orderParts = [];
        if (typeof this._sort === 'string') {
          const parts = this._sort.split(' ').filter(Boolean);
          for (const p of parts) {
            if (p.startsWith('-')) orderParts.push(`"${p.slice(1)}" DESC`);
            else orderParts.push(`"${p}" ASC`);
          }
        } else if (typeof this._sort === 'object') {
          for (const [k, dir] of Object.entries(this._sort)) {
            orderParts.push(`"${k}" ${dir === -1 || dir === 'desc' ? 'DESC' : 'ASC'}`);
          }
        }
        if (orderParts.length > 0) {
          sql += ` ORDER BY ${orderParts.join(', ')}`;
        }
      }

      if (this._limit !== null && this._limit !== undefined) {
        sql += ` LIMIT ${this._limit}`;
      }
      if (this._offset !== null && this._offset !== undefined) {
        sql += ` OFFSET ${this._offset}`;
      }

      const res = await query(sql, params);
      const rows = res.rows || [];

      if (this._single) {
        if (rows.length === 0) return null;
        return this._isLean ? toLean(rows[0]) : wrapRow(rows[0]);
      }

      if (this._isLean) {
        return rows.map(r => toLean(r));
      }
      return rows.map(r => wrapRow(r));
    }

    then(resolve, reject) {
      return this.exec().then(resolve, reject);
    }

    catch(reject) {
      return this.exec().catch(reject);
    }
  }

  function Model(data = {}) {
    if (!(this instanceof Model)) {
      return new Model(data);
    }
    const raw = { ...defaultFields, ...data };
    Object.assign(this, raw);

    this.save = async function() {
      const pkVal = this[primaryKey];
      if (pkVal) {
        const existing = await Model.findOne({ [primaryKey]: pkVal });
        if (existing) {
          await Model.updateOne({ [primaryKey]: pkVal }, { $set: this });
          return this;
        }
      }
      const created = await Model.create(this);
      if (created) {
        Object.assign(this, created);
      }
      return this;
    };

    this.toJSON = function() {
      return toLean(this);
    };

    this.toObject = function() {
      return toLean(this);
    };
  }

  Model.tableName = tableName;
  Model.primaryKey = primaryKey;

  Model.find = function(filter = {}, projection = null) {
    return new QueryBuilder(filter, projection, false);
  };

  Model.findOne = function(filter = {}, projection = null) {
    return new QueryBuilder(filter, projection, true);
  };

  Model.create = async function(data) {
    if (Array.isArray(data)) {
      const results = [];
      for (const item of data) {
        results.push(await Model.create(item));
      }
      return results;
    }

    const raw = { ...defaultFields, ...data };
    if (!raw.createdAt) raw.createdAt = new Date();
    if (!raw.updatedAt) raw.updatedAt = new Date();

    const cols = [];
    const placeholders = [];
    const values = [];
    let idx = 1;

    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}"`);
      placeholders.push(`$${idx}`);
      let val = v;
      if (jsonColumns.includes(k) && typeof val === 'object' && val !== null) {
        val = JSON.stringify(val);
      }
      values.push(val);
      idx++;
    }

    if (cols.length === 0) return null;

    const sql = `INSERT INTO "${tableName}" (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
    const res = await query(sql, values);
    return wrapRow(res.rows[0]);
  };

  Model.updateOne = async function(filter, update, options = {}) {
    const { setFields, setOnInsertFields, incFields } = extractUpdateFields(update);

    const existing = await Model.findOne(filter);
    if (!existing) {
      if (options.upsert) {
        const cleanFilter = {};
        for (const [k, v] of Object.entries(filter)) {
          if (!k.startsWith('$') && (typeof v !== 'object' || v === null || v instanceof Date)) {
            cleanFilter[k] = v;
          }
        }
        if (filter.$or && Array.isArray(filter.$or) && filter.$or.length > 0) {
          for (const sub of filter.$or) {
            for (const [sk, sv] of Object.entries(sub)) {
              if (!sk.startsWith('$') && (typeof sv !== 'object' || sv === null || sv instanceof Date)) {
                if (cleanFilter[sk] === undefined) cleanFilter[sk] = sv;
              }
            }
          }
        }
        const insertData = { ...cleanFilter, ...setOnInsertFields, ...setFields };
        if (incFields && Object.keys(incFields).length > 0) {
          for (const [ik, iv] of Object.entries(incFields)) {
            insertData[ik] = (Number(insertData[ik]) || 0) + (Number(iv) || 0);
          }
        }
        try {
          await Model.create(insertData);
          return { modifiedCount: 1, upserted: true };
        } catch (createErr) {
          if (createErr && createErr.code === '23505') {
            return Model.updateOne(filter, update, { ...options, upsert: false });
          }
          throw createErr;
        }
      }
      return { modifiedCount: 0 };
    }

    const pkVal = existing[primaryKey];
    setFields.updatedAt = new Date();

    const cols = [];
    const vals = [];
    let idx = 1;

    for (const [k, v] of Object.entries(setFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = $${idx}`);
      let val = v;
      if (jsonColumns.includes(k) && typeof val === 'object' && val !== null) {
        val = JSON.stringify(val);
      }
      vals.push(val);
      idx++;
    }

    for (const [k, v] of Object.entries(incFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = COALESCE("${k}", 0) + $${idx}`);
      vals.push(Number(v) || 0);
      idx++;
    }

    if (cols.length === 0) {
      return { modifiedCount: 0 };
    }

    vals.push(pkVal);
    const sql = `UPDATE "${tableName}" SET ${cols.join(', ')} WHERE "${primaryKey}" = $${idx}`;
    await query(sql, vals);
    return { modifiedCount: 1 };
  };

  Model.updateMany = async function(filter, update, options = {}) {
    const { setFields, incFields } = extractUpdateFields(update);
    const { clause, params } = parseFilter(filter, 1, jsonColumns, primaryKey);

    const cols = [];
    const vals = [...params];
    let idx = params.length + 1;

    for (const [k, v] of Object.entries(setFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = $${idx}`);
      let val = v;
      if (jsonColumns.includes(k) && typeof val === 'object' && val !== null) {
        val = JSON.stringify(val);
      }
      vals.push(val);
      idx++;
    }

    for (const [k, v] of Object.entries(incFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = COALESCE("${k}", 0) + $${idx}`);
      vals.push(Number(v) || 0);
      idx++;
    }

    if (cols.length === 0) {
      return { modifiedCount: 0 };
    }

    if (allowedColumns.length === 0 || allowedColumns.includes('updatedAt')) {
      cols.push(`"updatedAt" = NOW()`);
    }

    const sql = `UPDATE "${tableName}" SET ${cols.join(', ')} WHERE ${clause}`;
    const res = await query(sql, vals);
    return { modifiedCount: res.rowCount, matchedCount: res.rowCount };
  };

  Model.findOneAndUpdate = async function(filter, update, options = {}) {
    const { setFields, setOnInsertFields, incFields } = extractUpdateFields(update);

    const existing = await Model.findOne(filter);
    if (!existing) {
      if (options.upsert) {
        const cleanFilter = {};
        for (const [k, v] of Object.entries(filter)) {
          if (!k.startsWith('$') && (typeof v !== 'object' || v === null || v instanceof Date)) {
            cleanFilter[k] = v;
          }
        }
        if (filter.$or && Array.isArray(filter.$or) && filter.$or.length > 0) {
          for (const sub of filter.$or) {
            for (const [sk, sv] of Object.entries(sub)) {
              if (!sk.startsWith('$') && (typeof sv !== 'object' || sv === null || sv instanceof Date)) {
                if (cleanFilter[sk] === undefined) cleanFilter[sk] = sv;
              }
            }
          }
        }
        const insertData = { ...cleanFilter, ...setOnInsertFields, ...setFields };
        if (incFields && Object.keys(incFields).length > 0) {
          for (const [ik, iv] of Object.entries(incFields)) {
            insertData[ik] = (Number(insertData[ik]) || 0) + (Number(iv) || 0);
          }
        }
        try {
          return await Model.create(insertData);
        } catch (createErr) {
          if (createErr && createErr.code === '23505') {
            return Model.findOneAndUpdate(filter, update, { ...options, upsert: false });
          }
          throw createErr;
        }
      }
      return null;
    }

    const pkVal = existing[primaryKey];
    setFields.updatedAt = new Date();

    const cols = [];
    const vals = [];
    let idx = 1;

    for (const [k, v] of Object.entries(setFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = $${idx}`);
      let val = v;
      if (jsonColumns.includes(k) && typeof val === 'object' && val !== null) {
        val = JSON.stringify(val);
      }
      vals.push(val);
      idx++;
    }

    for (const [k, v] of Object.entries(incFields)) {
      if (k === primaryKey || k.startsWith('$')) continue;
      if (allowedColumns.length > 0 && !allowedColumns.includes(k)) continue;

      cols.push(`"${k}" = COALESCE("${k}", 0) + $${idx}`);
      vals.push(Number(v) || 0);
      idx++;
    }

    if (cols.length === 0) {
      return existing;
    }

    vals.push(pkVal);
    const sql = `UPDATE "${tableName}" SET ${cols.join(', ')} WHERE "${primaryKey}" = $${idx} RETURNING *`;
    const res = await query(sql, vals);
    return wrapRow(res.rows[0]);
  };

  Model.findOneAndDelete = async function(filter) {
    const doc = await Model.findOne(filter);
    if (!doc) return null;
    await Model.deleteOne(filter);
    return doc;
  };

  Model.deleteOne = async function(filter) {
    const { clause, params } = parseFilter(filter, 1, jsonColumns);
    const sql = `DELETE FROM "${tableName}" WHERE "${primaryKey}" IN (SELECT "${primaryKey}" FROM "${tableName}" WHERE ${clause} LIMIT 1)`;
    const res = await query(sql, params);
    return { deletedCount: res.rowCount };
  };

  Model.deleteMany = async function(filter = {}) {
    const { clause, params } = parseFilter(filter, 1, jsonColumns);
    const sql = `DELETE FROM "${tableName}" WHERE ${clause}`;
    const res = await query(sql, params);
    return { deletedCount: res.rowCount };
  };

  Model.countDocuments = async function(filter = {}) {
    const { clause, params } = parseFilter(filter, 1, jsonColumns);
    const sql = `SELECT COUNT(*)::int AS count FROM "${tableName}" WHERE ${clause}`;
    const res = await query(sql, params);
    return (res.rows && res.rows[0] && res.rows[0].count) || 0;
  };

  Model.exists = async function(filter = {}) {
    const { clause, params } = parseFilter(filter, 1, jsonColumns);
    const sql = `SELECT 1 FROM "${tableName}" WHERE ${clause} LIMIT 1`;
    const res = await query(sql, params);
    return Boolean(res.rows && res.rows.length > 0);
  };

  Model.bulkWrite = async function(ops, options = {}) {
    let upsertedCount = 0;
    let modifiedCount = 0;

    for (const op of ops) {
      if (op.updateOne) {
        const { filter, update, upsert } = op.updateOne;
        const result = await Model.updateOne(filter, update, { upsert });
        if (result && result[primaryKey]) upsertedCount++;
        else modifiedCount++;
      } else if (op.insertOne) {
        await Model.create(op.insertOne.document);
        upsertedCount++;
      }
    }

    return { upsertedCount, modifiedCount };
  };

  return Model;
}

// Pre-define all application models with exact column constraints
const User = createModel('users', 'userId', {
  name: '',
  email: '',
  role: 'user',
  plan: 'Standard',
  dailyMessageCount: 0,
  dailyCountDate: '',
  walletBalance: 0,
  smsPlan: '',
  planApiPlan: '',
  gstPlan: '',
  usedDemos: [],
  demoOverrides: {},
  status: 'active',
  apiTokenHash: null,
  apiTokenPrefix: null,
  apiTokenLast4: null,
  sessions: [],
  autoSendImage: { enabled: false, imageUrl: '', fileName: '' }
}, ['sessions', 'autoSendImage', 'usedDemos', 'demoOverrides'], [
  'userId', 'username', 'name', 'email', 'mobile', 'passwordHash', 'apiToken', 'apiTokenHash', 'apiTokenPrefix', 'apiTokenLast4', 'role',
  'plan', 'planExpiresAt', 'dailyMessageCount', 'dailyCountDate', 'walletBalance', 'smsPlan', 'smsPlanExpiresAt', 'planApiPlan', 'planApiExpiresAt', 'gstPlan', 'gstPlanExpiresAt',
  'usedDemos', 'demoOverrides', 'status', 'sessions', 'autoSendImage', 'createdAt', 'updatedAt'
]);

const Otp = createModel('otps', 'id', {
  attempts: 0,
  verified: false
}, [], [
  'id', 'mobile', 'otpHash', 'expiresAt', 'lastSentAt', 'attempts', 'verified', 'createdAt'
]);

const WhatsAppSession = createModel('whatsapp_sessions', 'sessionId', {
  role: 'admin',
  status: 'waiting',
  profilePicUrl: null,
  profileName: null
}, [], [
  'sessionId', 'ownerUserId', 'phone', 'role', 'authPath', 'status', 'lastConnectedAt', 'profilePicUrl', 'profileName', 'createdAt', 'updatedAt'
]);

const Plan = createModel('plans', 'planId', {
  service: 'whatsapp',
  currency: 'INR',
  description: '',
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
  incomingAllowed: true,
  outgoingAllowed: true,
  hits: 10000,
  isUnlimitedValidity: false,
  pricePerHit: 1.0,
  headerColor: '#705ec8',
  badgeText: '',
  active: true,
  sortOrder: 0
}, [], [
  'planId', 'service', 'name', 'price', 'currency', 'description', 'dailyLimit', 'validity',
  'validityDays', 'deviceLimit', 'apiAccess', 'webAccess', 'bulkMsg', 'groupOption',
  'scheduleMsg', 'ipSecurity', 'incomingAllowed', 'outgoingAllowed', 'hits', 'isUnlimitedValidity',
  'pricePerHit', 'headerColor', 'badgeText', 'active', 'sortOrder', 'createdAt', 'updatedAt'
]);

const PlanPurchaseRequest = createModel('plan_purchase_requests', 'requestId', {
  service: 'whatsapp',
  requestType: 'plan',
  status: 'pending',
  adminNotes: '',
  screenshot: ''
}, [], [
  'requestId', 'userId', 'userName', 'userMobile', 'service', 'requestType', 'planId', 'planName', 'amount',
  'paymentDate', 'bankDetails', 'screenshot', 'status', 'adminNotes', 'approvedAt',
  'rejectedAt', 'createdAt', 'updatedAt'
]);

const CompanySettings = createModel('company_settings', 'key', {
  key: 'company',
  companyName: '',
  faviconUrl: '',
  logoUrl: '',
  bannerUrl: '',
  roboticsBannerUrl: '',
  websiteTitle: '',
  websiteTagline: '',
  heroBadge: '',
  heroTitle: '',
  heroSubtitle: '',
  heroDescription: '',
  ctaText: '',
  ctaLink: '',
  contactEmail: '',
  contactPhone: '',
  contactWhatsApp: '',
  contactAddress: '',
  contactBusinessEnquiry: '',
  workingHours: '',
  footerAbout: '',
  footerCopyright: '',
  developerCredit: '',
  socialFacebook: '',
  socialTwitter: '',
  socialInstagram: '',
  socialLinkedin: '',
  socialYoutube: '',
  customCss: '',
  customJs: ''
}, [], [
  'key', 'companyName', 'faviconUrl', 'logoUrl', 'bannerUrl', 'roboticsBannerUrl', 'websiteTitle', 'websiteTagline',
  'heroBadge', 'heroTitle', 'heroSubtitle', 'heroDescription', 'ctaText', 'ctaLink',
  'contactEmail', 'contactPhone', 'contactWhatsApp', 'contactAddress', 'contactBusinessEnquiry',
  'workingHours', 'footerAbout', 'footerCopyright', 'developerCredit',
  'socialFacebook', 'socialTwitter', 'socialInstagram', 'socialLinkedin', 'socialYoutube',
  'customCss', 'customJs', 'updatedAt'
]);

const SessionAuth = createModel('session_auth', 'id', {}, ['data'], [
  'id', 'data'
]);

const ApiSettings = createModel('api_settings', 'key', {
  key: 'default',
  token: '',
  isEnabled: true,
  webhookUrl: '',
  webhookEnabled: false,
  totalSent: 0,
  lastUsed: null
}, [], [
  'key', 'token', 'isEnabled', 'webhookUrl', 'webhookEnabled', 'totalSent', 'lastUsed', 'createdAt', 'updatedAt'
]);

const Contact = createModel('contacts', 'id', {
  name: null,
  notify: null,
  verifiedName: null,
  phone: null,
  lid: null,
  group: 'General',
  ownerUserId: null,
  email: '',
  type: 'Customer',
  status: 'Active'
}, [], [
  'id', 'name', 'notify', 'verifiedName', 'phone', 'lid', 'group', 'ownerUserId', 'email', 'type', 'status', 'updatedAt'
]);

const ContactGroup = createModel('contact_groups', 'id', {
  name: 'General',
  ownerUserId: ''
}, [], [
  'id', 'ownerUserId', 'name', 'createdAt'
]);

const IncomingMessage = createModel('incoming_messages', 'id', {
  from: '',
  fromMe: false,
  message: '',
  mediaType: null,
  mediaUrl: null,
  fileName: null,
  isRead: false,
  sessionPhone: null,
  isGroup: false
}, [], [
  'id', 'chatJid', 'ownerUserId', 'from', 'fromMe', 'message', 'mediaType', 'mediaUrl',
  'fileName', 'date', 'timestamp', 'isRead', 'sessionPhone', 'isGroup', 'createdAt'
]);

const MessageReport = createModel('message_reports', 'id', {
  from: '',
  to: '',
  message: '',
  status: 'sent',
  session: '',
  type: 'text',
  source: 'web',
  recipient: ''
}, [], [
  'id', 'date', 'ownerUserId', 'from', 'to', 'message', 'status', 'session',
  'type', 'source', 'recipient', 'createdAt', 'statusUpdatedAt'
]);

const AppSettings = createModel('app_settings', 'key', {
  data: {}
}, ['data'], [
  'key', 'data', 'updatedAt'
]);

const MediaFile = createModel('media_files', 'filename', {
  mimetype: '',
  size: 0,
  data: null,
  ownerUserId: null,
  metadata: {}
}, ['metadata'], [
  'filename', 'mimetype', 'size', 'data', 'ownerUserId', 'metadata', 'createdAt', 'updatedAt'
]);

/**
 * Executes operations inside a database transaction with automatic COMMIT and ROLLBACK
 */
async function withTransaction(callback) {
  if (!connection.pool) {
    throw new Error('[PostgreSQL] Database not connected. Call connectPostgres() first.');
  }
  const client = await connection.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  connection,
  connectPostgres,
  query,
  withTransaction,
  createModel,
  User,
  Otp,
  WhatsAppSession,
  Plan,
  PlanPurchaseRequest,
  CompanySettings,
  SessionAuth,
  ApiSettings,
  Contact,
  ContactGroup,
  IncomingMessage,
  MessageReport,
  AppSettings,
  MediaFile
};

