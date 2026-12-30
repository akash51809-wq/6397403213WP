const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const { formatISTDate } = require('./smsCrypto');

const dbDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbPath = path.join(dbDir, 'sms_gateway.db');
const db = new DatabaseSync(dbPath);

// Enable WAL mode and busy_timeout for better concurrency
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

// Initialize Tables
function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      device_name TEXT,
      battery_level INTEGER DEFAULT 100,
      is_charging INTEGER DEFAULT 0,
      sim_cards_json TEXT DEFAULT '[]',
      webhook_url TEXT DEFAULT '',
      sender_whitelist TEXT DEFAULT '',
      is_online INTEGER DEFAULT 0,
      last_seen_at INTEGER,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sms_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT,
      sender TEXT,
      message TEXT,
      sim_slot INTEGER DEFAULT 0,
      received_at TEXT,
      received_timestamp INTEGER,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sms_id INTEGER,
      device_id TEXT,
      target_url TEXT,
      status TEXT,
      http_status INTEGER DEFAULT 0,
      response_time_ms INTEGER DEFAULT 0,
      response_body TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      attempts INTEGER DEFAULT 1,
      next_retry_at INTEGER DEFAULT 0,
      last_attempt_at INTEGER,
      created_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sms_received_ts ON sms_messages(received_timestamp);
    CREATE INDEX IF NOT EXISTS idx_sms_sender ON sms_messages(sender);
    CREATE INDEX IF NOT EXISTS idx_delivery_status ON webhook_deliveries(status);
    CREATE INDEX IF NOT EXISTS idx_delivery_sms_id ON webhook_deliveries(sms_id);

    CREATE TABLE IF NOT EXISTS sms_outbox (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT DEFAULT 'ADMIN',
      device_id TEXT,
      device_name TEXT DEFAULT '',
      recipient TEXT,
      message TEXT,
      sim_slot INTEGER DEFAULT 1,
      status TEXT DEFAULT 'DISPATCHED_TO_PHONE',
      error_message TEXT DEFAULT '',
      sent_date_ist TEXT,
      created_at_ist TEXT,
      created_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_owner ON sms_outbox(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_outbox_sim_date ON sms_outbox(device_id, sim_slot, sent_date_ist);

    CREATE TABLE IF NOT EXISTS sms_user_settings (
      owner_user_id TEXT PRIMARY KEY,
      retention_days INTEGER DEFAULT 0,
      updated_at INTEGER
    );
  `);

  // Migration for tenant isolation, revocable device credentials, and per-device SIM settings
  try { db.exec(`ALTER TABLE devices ADD COLUMN owner_user_id TEXT DEFAULT 'ADMIN';`); } catch (e) {}
  try { db.exec(`ALTER TABLE devices ADD COLUMN device_token TEXT DEFAULT '';`); } catch (e) {}
  try { db.exec(`ALTER TABLE devices ADD COLUMN sim_settings_json TEXT DEFAULT '{}';`); } catch (e) {}
  try { db.exec(`ALTER TABLE sms_messages ADD COLUMN owner_user_id TEXT DEFAULT 'ADMIN';`); } catch (e) {}
  try { db.exec(`ALTER TABLE webhook_deliveries ADD COLUMN owner_user_id TEXT DEFAULT 'ADMIN';`); } catch (e) {}
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_devices_token ON devices(device_token);
      CREATE INDEX IF NOT EXISTS idx_sms_owner ON sms_messages(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_owner ON webhook_deliveries(owner_user_id);
    `);
  } catch (e) {}

  // Default Settings Seed
  const defaultSettings = [
    { key: 'default_webhook_url', value: '' },
    { key: 'default_sender_whitelist', value: '' },
    { key: 'plan_status', value: 'ACTIVE' },
    { key: 'retention_hours', value: '48' }
  ];

  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const s of defaultSettings) {
    stmt.run(s.key, s.value);
  }

  // Ensure cryptographically secure random API key if not configured or using default
  try {
    const crypto = require('crypto');
    const existingKey = db.prepare('SELECT value FROM settings WHERE key = ?').get('api_key');
    if (!existingKey || !existingKey.value || existingKey.value === 'ers_key_8899') {
      const generatedKey = 'ers_' + crypto.randomBytes(16).toString('hex');
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('api_key', generatedKey);
      console.log('[SMS Gateway] Secure random API key initialized in settings.');
    }
  } catch (keyErr) {
    console.warn('[SMS Gateway] Notice on secure key init:', keyErr.message);
  }
}

// Auto-initialize schema immediately on module load
try {
  initSchema();
  console.log('[SMS Gateway SQLite] Schema initialized successfully');
} catch (schemaErr) {
  console.error('[SMS Gateway SQLite] Schema initialization notice:', schemaErr.message);
}

let pg = null;
function getPg() {
  if (!pg) {
    try {
      pg = require('../db');
      if (pg?.connection) {
        pg.connection.on('connected', () => {
          setTimeout(() => syncFromPostgres().catch(() => {}), 1500);
        });
      }
    } catch (e) {}
  }
  return pg;
}

// Sync existing SMS and devices from PostgreSQL into local SQLite on startup
async function syncFromPostgres() {
  try {
    const pgMod = getPg();
    if (!pgMod?.connection?.pool) return;

    // Sync devices (permanently restore owner, token, SIM cards & SIM routing settings)
    const devRes = await pgMod.query('SELECT * FROM sms_devices ORDER BY last_seen_at DESC LIMIT 100');
    if (devRes?.rows?.length > 0) {
      const stmt = db.prepare(`
        INSERT INTO devices (
          device_id, device_name, battery_level, is_charging, sim_cards_json, sim_settings_json,
          is_online, last_seen_at, created_at, owner_user_id, device_token
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          device_name = excluded.device_name,
          battery_level = excluded.battery_level,
          is_charging = excluded.is_charging,
          sim_cards_json = excluded.sim_cards_json,
          sim_settings_json = CASE WHEN excluded.sim_settings_json != '{}' THEN excluded.sim_settings_json ELSE devices.sim_settings_json END,
          last_seen_at = excluded.last_seen_at,
          owner_user_id = CASE WHEN excluded.owner_user_id IS NOT NULL AND excluded.owner_user_id != '' THEN excluded.owner_user_id ELSE devices.owner_user_id END,
          device_token = CASE WHEN excluded.device_token IS NOT NULL AND excluded.device_token != '' THEN excluded.device_token ELSE devices.device_token END
      `);
      for (const d of devRes.rows) {
        stmt.run(
          d.device_id,
          d.device_name || 'Android Device',
          d.battery_level ?? 100,
          d.is_charging ?? 0,
          d.sim_cards_json || '[]',
          d.sim_settings_json || '{}',
          d.last_seen_at || Date.now(),
          d.created_at || Date.now(),
          d.owner_user_id || 'ADMIN',
          d.device_token || ''
        );
      }
      console.log(`[SMS Gateway] Restored ${devRes.rows.length} permanent devices from PostgreSQL`);
    }

    // Sync messages
    const msgRes = await pgMod.query('SELECT * FROM sms_messages ORDER BY id DESC LIMIT 500');
    if (msgRes?.rows?.length > 0) {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO sms_messages (
          id, device_id, sender, message, sim_slot, received_at, received_timestamp, created_at, owner_user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const m of msgRes.rows) {
        stmt.run(m.id, m.device_id, m.sender, m.message, m.sim_slot, m.received_at, m.received_timestamp, m.created_at, m.owner_user_id || 'ADMIN');
      }
      console.log(`[SMS Gateway] Restored ${msgRes.rows.length} messages from PostgreSQL`);
    }

    // Sync outgoing SMS outbox (permanent reports & daily SIM counters across Render restarts)
    try {
      const outRes = await pgMod.query('SELECT * FROM sms_outbox ORDER BY created_at DESC LIMIT 1000');
      if (outRes?.rows?.length > 0) {
        const outStmt = db.prepare(`
          INSERT OR IGNORE INTO sms_outbox (
            id, owner_user_id, device_id, device_name, recipient, message, sim_slot, status, error_message, sent_date_ist, created_at_ist, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const o of outRes.rows) {
          outStmt.run(
            o.id,
            o.owner_user_id || 'ADMIN',
            o.device_id || '',
            o.device_name || '',
            o.recipient || '',
            o.message || '',
            Number(o.sim_slot) || 1,
            o.status || 'DISPATCHED_TO_PHONE',
            o.error_message || '',
            o.sent_date_ist || '',
            o.created_at_ist || '',
            Number(o.created_at) || Date.now()
          );
        }
        console.log(`[SMS Gateway] Restored ${outRes.rows.length} outgoing SMS reports from PostgreSQL`);
      }
    } catch (outSyncErr) {}

    // Sync per-user SMS retention settings
    try {
      const setRes = await pgMod.query('SELECT * FROM sms_user_settings');
      if (setRes?.rows?.length > 0) {
        const setStmt = db.prepare(`
          INSERT OR REPLACE INTO sms_user_settings (owner_user_id, retention_days, updated_at)
          VALUES (?, ?, ?)
        `);
        for (const s of setRes.rows) {
          setStmt.run(s.owner_user_id, Number(s.retention_days) || 0, Number(s.updated_at) || Date.now());
        }
      }
    } catch (setSyncErr) {}
  } catch (err) {
    console.warn('[SMS Gateway] PostgreSQL sync notice:', err.message);
  }
}

// Settings Helpers
function getSetting(key, defaultValue = '') {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : defaultValue;
  } catch (err) {
    try { initSchema(); } catch (e) {}
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? row.value : defaultValue;
    } catch (e) {
      return defaultValue;
    }
  }
}

function setSetting(key, value) {
  try {
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  } catch (err) {
    try { initSchema(); } catch (e) {}
    try {
      db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(key, String(value));
    } catch (e) {
      console.warn(`[SMS DB] setSetting error for "${key}":`, e.message);
    }
  }
}

function getAllSettings() {
  try {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const obj = {};
    for (const r of rows) {
      obj[r.key] = r.value;
    }
    return obj;
  } catch (err) {
    try { initSchema(); } catch (e) {}
    return { api_key: getSetting('api_key', '') };
  }
}

function normalizeSimSettings(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { obj = {}; }
  }
  if (!obj || typeof obj !== 'object') obj = {};

  const outPref = obj.outgoingSimPreference !== undefined ? Number(obj.outgoingSimPreference) : null;
  const inPref = obj.incomingSimPreference !== undefined ? Number(obj.incomingSimPreference) : null;

  const outgoingSim1 = obj.outgoingSim1 !== undefined
    ? Boolean(obj.outgoingSim1)
    : (outPref === null ? true : (outPref === -1 || outPref === 0));
  const outgoingSim2 = obj.outgoingSim2 !== undefined
    ? Boolean(obj.outgoingSim2)
    : (outPref === null ? true : (outPref === -1 || outPref === 1));

  const incomingSim1 = obj.incomingSim1 !== undefined
    ? Boolean(obj.incomingSim1)
    : (inPref === null ? true : (inPref === -1 || inPref === 0));
  const incomingSim2 = obj.incomingSim2 !== undefined
    ? Boolean(obj.incomingSim2)
    : (inPref === null ? true : (inPref === -1 || inPref === 1));

  return {
    incomingSim1,
    incomingSim2,
    outgoingSim1,
    outgoingSim2,
    autoForwardEnabled: obj.autoForwardEnabled !== undefined ? Boolean(obj.autoForwardEnabled) : true,
    senderFilterMode: obj.senderFilterMode || 'all',
    senderWhitelist: obj.senderWhitelist || '',
    callingCapable: obj.callingCapable !== undefined ? Boolean(obj.callingCapable) : true,
    callingEnabled: obj.callingEnabled !== undefined ? Boolean(obj.callingEnabled) : true,
    callSimPreference: obj.callSimPreference !== undefined ? Number(obj.callSimPreference) : -1
  };
}

function hydrateDeviceRow(row) {
  if (!row) return null;
  let simCards = [];
  try { simCards = JSON.parse(row.sim_cards_json || '[]'); } catch (e) {}
  const simSettings = normalizeSimSettings(row.sim_settings_json || '{}');
  return {
    ...row,
    simCards,
    sim_count: simCards.length || 2,
    simSettings
  };
}

// Devices Helpers
function upsertDevice(dev) {
  const now = Date.now();
  const ownerUserId = dev.ownerUserId || 'ADMIN';
  const deviceToken = dev.deviceToken || '';
  const hasIncomingSimSettings = dev.simSettings && typeof dev.simSettings === 'object';
  const existing = getDevice(dev.deviceId);
  const mergedSimSettings = hasIncomingSimSettings
    ? normalizeSimSettings(dev.simSettings)
    : (existing ? existing.simSettings : normalizeSimSettings({}));
  const simSettingsJson = JSON.stringify(mergedSimSettings);

  const stmt = db.prepare(`
    INSERT INTO devices (
      device_id, device_name, battery_level, is_charging, sim_cards_json, sim_settings_json, is_online, last_seen_at, created_at, owner_user_id, device_token
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      device_name = excluded.device_name,
      battery_level = excluded.battery_level,
      is_charging = excluded.is_charging,
      sim_cards_json = excluded.sim_cards_json,
      sim_settings_json = CASE WHEN ? = 1 THEN excluded.sim_settings_json ELSE devices.sim_settings_json END,
      is_online = 1,
      last_seen_at = excluded.last_seen_at,
      owner_user_id = excluded.owner_user_id,
      device_token = CASE WHEN excluded.device_token != '' THEN excluded.device_token ELSE devices.device_token END
  `);

  stmt.run(
    dev.deviceId,
    dev.deviceName || 'Android Device',
    dev.batteryLevel !== undefined ? dev.batteryLevel : 100,
    dev.isCharging ? 1 : 0,
    JSON.stringify(dev.simCards || []),
    simSettingsJson,
    now,
    now,
    ownerUserId,
    deviceToken,
    hasIncomingSimSettings ? 1 : 0
  );

  // Async Dual-Write to PostgreSQL (permanent storage across Render restarts)
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`
        INSERT INTO sms_devices (
          device_id, device_name, battery_level, is_charging, sim_cards_json, sim_settings_json, is_online, last_seen_at, created_at, owner_user_id, device_token
        ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $7, $8, $9)
        ON CONFLICT(device_id) DO UPDATE SET
          device_name = EXCLUDED.device_name,
          battery_level = EXCLUDED.battery_level,
          is_charging = EXCLUDED.is_charging,
          sim_cards_json = EXCLUDED.sim_cards_json,
          sim_settings_json = CASE WHEN $10 = 1 THEN EXCLUDED.sim_settings_json ELSE sms_devices.sim_settings_json END,
          is_online = 1,
          last_seen_at = EXCLUDED.last_seen_at,
          owner_user_id = EXCLUDED.owner_user_id,
          device_token = CASE WHEN EXCLUDED.device_token IS NOT NULL AND EXCLUDED.device_token != '' THEN EXCLUDED.device_token ELSE sms_devices.device_token END
      `, [
        dev.deviceId,
        dev.deviceName || 'Android Device',
        dev.batteryLevel !== undefined ? dev.batteryLevel : 100,
        dev.isCharging ? 1 : 0,
        JSON.stringify(dev.simCards || []),
        simSettingsJson,
        now,
        ownerUserId,
        deviceToken,
        hasIncomingSimSettings ? 1 : 0
      ]).catch(e => console.warn('[SMS DB PG Device write warning]:', e.message));
    }
  } catch (e) {}
}

function updateDeviceSimSettings(deviceId, rawSimSettings) {
  const normalized = normalizeSimSettings(rawSimSettings);
  const jsonStr = JSON.stringify(normalized);
  const now = Date.now();
  db.prepare(`UPDATE devices SET sim_settings_json = ?, last_seen_at = ? WHERE device_id = ?`)
    .run(jsonStr, now, deviceId);
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`UPDATE sms_devices SET sim_settings_json = $1, last_seen_at = $2 WHERE device_id = $3`, [jsonStr, now, deviceId]).catch(() => {});
    }
  } catch (e) {}
  return normalized;
}

function deleteDevice(deviceId, ownerUserId = null) {
  if (!deviceId) return false;
  let info;
  if (ownerUserId) {
    info = db.prepare('DELETE FROM devices WHERE device_id = ? AND owner_user_id = ?').run(deviceId, ownerUserId);
  } else {
    info = db.prepare('DELETE FROM devices WHERE device_id = ?').run(deviceId);
  }
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      if (ownerUserId) {
        pgMod.query('DELETE FROM sms_devices WHERE device_id = $1 AND owner_user_id = $2', [deviceId, ownerUserId]).catch(() => {});
      } else {
        pgMod.query('DELETE FROM sms_devices WHERE device_id = $1', [deviceId]).catch(() => {});
      }
    }
  } catch (e) {}
  return info && info.changes > 0;
}

function getDeviceByToken(token) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM devices WHERE device_token = ?').get(token);
  return hydrateDeviceRow(row);
}

async function getDeviceByTokenAsync(token) {
  const local = getDeviceByToken(token);
  if (local) return local;
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      const res = await pgMod.query('SELECT * FROM sms_devices WHERE device_token = $1 LIMIT 1', [token]);
      if (res?.rows?.length > 0) {
        const d = res.rows[0];
        db.prepare(`
          INSERT OR REPLACE INTO devices (
            device_id, device_name, battery_level, is_charging, sim_cards_json, sim_settings_json,
            is_online, last_seen_at, created_at, owner_user_id, device_token
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
        `).run(
          d.device_id,
          d.device_name || 'Android Device',
          d.battery_level ?? 100,
          d.is_charging ?? 0,
          d.sim_cards_json || '[]',
          d.sim_settings_json || '{}',
          d.last_seen_at || Date.now(),
          d.created_at || Date.now(),
          d.owner_user_id || 'ADMIN',
          d.device_token || token
        );
        return getDeviceByToken(token);
      }
    }
  } catch (e) {}
  return null;
}

function updateDeviceConfig(deviceId, webhookUrl, senderWhitelist) {
  db.prepare(`
    UPDATE devices 
    SET webhook_url = ?, sender_whitelist = ?
    WHERE device_id = ?
  `).run(webhookUrl !== undefined ? webhookUrl.trim() : '', senderWhitelist !== undefined ? senderWhitelist.trim() : '', deviceId);
}

function setDeviceOnlineStatus(deviceId, isOnline) {
  const now = Date.now();
  db.prepare('UPDATE devices SET is_online = ?, last_seen_at = ? WHERE device_id = ?')
    .run(isOnline ? 1 : 0, now, deviceId);

  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`UPDATE sms_devices SET is_online = $1, last_seen_at = $2 WHERE device_id = $3`, [isOnline ? 1 : 0, now, deviceId])
        .catch(() => {});
    }
  } catch (e) {}
}

function getDevice(deviceId) {
  const row = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  return hydrateDeviceRow(row);
}

function getAllDevices(ownerUserId = null) {
  let rows;
  if (ownerUserId) {
    rows = db.prepare('SELECT * FROM devices WHERE owner_user_id = ? ORDER BY last_seen_at DESC').all(ownerUserId);
  } else {
    rows = db.prepare('SELECT * FROM devices ORDER BY last_seen_at DESC').all();
  }
  return rows.map(hydrateDeviceRow);
}

// SMS Messages Helpers
function isDuplicateSms(sender, message, timestampWindow = 60000, ownerUserId = null) {
  const threshold = Date.now() - timestampWindow;
  if (ownerUserId) {
    const row = db.prepare(`
      SELECT id FROM sms_messages 
      WHERE sender = ? AND message = ? AND owner_user_id = ? AND created_at >= ?
      LIMIT 1
    `).get(sender, message, ownerUserId, threshold);
    return !!row;
  }
  const row = db.prepare(`
    SELECT id FROM sms_messages 
    WHERE sender = ? AND message = ? AND created_at >= ?
    LIMIT 1
  `).get(sender, message, threshold);
  return !!row;
}

function saveIncomingSms({ deviceId, sender, message, simSlot, timestamp, ownerUserId }) {
  const now = Date.now();
  const ts = timestamp || now;
  const istString = formatISTDate(ts);
  const owner = ownerUserId || 'ADMIN';

  const res = db.prepare(`
    INSERT INTO sms_messages (
      device_id, sender, message, sim_slot, received_at, received_timestamp, created_at, owner_user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    deviceId || 'unknown',
    String(sender).trim(),
    String(message).trim(),
    simSlot !== undefined ? parseInt(simSlot) : 0,
    istString,
    ts,
    now,
    owner
  );

  const record = {
    id: Number(res.lastInsertRowid),
    deviceId: deviceId || 'unknown',
    sender: String(sender).trim(),
    message: String(message).trim(),
    simSlot: simSlot !== undefined ? parseInt(simSlot) : 0,
    receivedAt: istString,
    receivedTimestamp: ts,
    ownerUserId: owner
  };

  // Async Dual-Write to PostgreSQL
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`
        INSERT INTO sms_messages (
          device_id, sender, message, sim_slot, received_at, received_timestamp, webhook_status, created_at, owner_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [
        record.deviceId,
        record.sender,
        record.message,
        record.simSlot,
        record.receivedAt,
        record.receivedTimestamp,
        'DELIVERED',
        now,
        owner
      ]).catch(e => console.warn('[SMS DB PG Write warning]:', e.message));
    }
  } catch (e) {}

  return record;
}

function getSmsById(id) {
  return db.prepare('SELECT * FROM sms_messages WHERE id = ?').get(id);
}

function getSmsList({ limit = 50, offset = 0, sender, deviceId, ownerUserId } = {}) {
  let query = `
    SELECT m.*, 
      COALESCE((SELECT status FROM webhook_deliveries WHERE sms_id = m.id ORDER BY id DESC LIMIT 1), 'PENDING') as webhook_status,
      COALESCE((SELECT http_status FROM webhook_deliveries WHERE sms_id = m.id ORDER BY id DESC LIMIT 1), 0) as webhook_http_status
    FROM sms_messages m
    WHERE 1=1
  `;
  const params = [];

  if (ownerUserId) {
    query += ' AND m.owner_user_id = ?';
    params.push(ownerUserId);
  }
  if (sender) {
    query += ' AND m.sender LIKE ?';
    params.push(`%${sender}%`);
  }
  if (deviceId) {
    query += ' AND m.device_id = ?';
    params.push(deviceId);
  }

  query += ' ORDER BY m.id DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  return db.prepare(query).all(...params);
}

// Webhook Delivery Logs Helpers
function createWebhookDelivery({
  smsId, deviceId, targetUrl, status, httpStatus = 0,
  responseTimeMs = 0, responseBody = '', errorMessage = '',
  attempts = 1, nextRetryAt = 0, ownerUserId = 'ADMIN'
}) {
  const now = Date.now();
  const res = db.prepare(`
    INSERT INTO webhook_deliveries (
      sms_id, device_id, target_url, status, http_status,
      response_time_ms, response_body, error_message, attempts,
      next_retry_at, last_attempt_at, created_at, owner_user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    smsId, deviceId, targetUrl, status, httpStatus,
    responseTimeMs, responseBody.slice(0, 2000), errorMessage.slice(0, 1000),
    attempts, nextRetryAt, now, now, ownerUserId || 'ADMIN'
  );

  return Number(res.lastInsertRowid);
}

function updateWebhookDelivery(id, fields) {
  const updates = [];
  const params = [];

  for (const [key, val] of Object.entries(fields)) {
    updates.push(`${key} = ?`);
    params.push(val);
  }

  params.push(id);
  db.prepare(`UPDATE webhook_deliveries SET ${updates.join(', ')} WHERE id = ?`).run(...params);
}

function getDeliveryBySmsId(smsId) {
  return db.prepare('SELECT * FROM webhook_deliveries WHERE sms_id = ? ORDER BY id DESC LIMIT 1').get(smsId);
}

function getDeliveryById(id) {
  return db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id);
}

function getPendingRetries() {
  const now = Date.now();
  return db.prepare(`
    SELECT d.*, m.sender, m.message, m.received_at
    FROM webhook_deliveries d
    JOIN sms_messages m ON m.id = d.sms_id
    WHERE d.status = 'RETRY_SCHEDULED' AND d.next_retry_at <= ? AND d.next_retry_at > 0
    LIMIT 20
  `).all(now);
}

function getRecentDeliveries({ limit = 50, offset = 0, status, ownerUserId } = {}) {
  let query = `
    SELECT d.*, m.sender, m.message, m.received_at
    FROM webhook_deliveries d
    LEFT JOIN sms_messages m ON m.id = d.sms_id
    WHERE 1=1
  `;
  const params = [];

  if (ownerUserId) {
    query += ' AND d.owner_user_id = ?';
    params.push(ownerUserId);
  }
  if (status) {
    query += ' AND d.status = ?';
    params.push(status);
  }

  query += ' ORDER BY d.id DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  return db.prepare(query).all(...params);
}

// Retention: Automatically delete messages older than 48 hours
function cleanupOldData(retentionHours = 48) {
  const cutoff = Date.now() - (retentionHours * 60 * 60 * 1000);
  
  const oldMessages = db.prepare('SELECT id FROM sms_messages WHERE received_timestamp < ?').all(cutoff);
  if (oldMessages.length > 0) {
    const ids = oldMessages.map(m => m.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM webhook_deliveries WHERE sms_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM sms_messages WHERE id IN (${placeholders})`).run(...ids);
    console.log(`[RETENTION] Cleaned up ${oldMessages.length} SMS older than ${retentionHours} hours.`);
  }
}

function getTotalSmsCount(ownerUserId = null) {
  if (ownerUserId) {
    const row = db.prepare('SELECT COUNT(*) as count FROM sms_messages WHERE owner_user_id = ?').get(ownerUserId);
    return row ? Number(row.count) : 0;
  }
  const row = db.prepare('SELECT COUNT(*) as count FROM sms_messages').get();
  return row ? Number(row.count) : 0;
}

function getTotalDeliveriesCount(status = null, ownerUserId = null) {
  if (status && ownerUserId) {
    const row = db.prepare('SELECT COUNT(*) as count FROM webhook_deliveries WHERE status = ? AND owner_user_id = ?').get(status, ownerUserId);
    return row ? Number(row.count) : 0;
  }
  if (status) {
    const row = db.prepare('SELECT COUNT(*) as count FROM webhook_deliveries WHERE status = ?').get(status);
    return row ? Number(row.count) : 0;
  }
  if (ownerUserId) {
    const row = db.prepare('SELECT COUNT(*) as count FROM webhook_deliveries WHERE owner_user_id = ?').get(ownerUserId);
    return row ? Number(row.count) : 0;
  }
  const row = db.prepare('SELECT COUNT(*) as count FROM webhook_deliveries').get();
  return row ? Number(row.count) : 0;
}

const DAILY_SIM_SMS_LIMIT = 100;

function getTodayDateIST() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (e) {
    return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

function saveOutgoingSms({ id, ownerUserId = 'ADMIN', deviceId = '', deviceName = '', recipient = '', message = '', simSlot = 1, status = 'DISPATCHED_TO_PHONE', error = '' }) {
  const now = Date.now();
  const sentDateIst = getTodayDateIST();
  const createdAtIst = formatISTDate(now);
  db.prepare(`
    INSERT OR REPLACE INTO sms_outbox (
      id, owner_user_id, device_id, device_name, recipient, message, sim_slot, status, error_message, sent_date_ist, created_at_ist, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(id),
    String(ownerUserId || 'ADMIN'),
    String(deviceId || ''),
    String(deviceName || ''),
    String(recipient || ''),
    String(message || ''),
    Number(simSlot) || 1,
    String(status || 'DISPATCHED_TO_PHONE'),
    String(error || ''),
    sentDateIst,
    createdAtIst,
    now
  );

  // Dual-Write to PostgreSQL so sent reports & daily 100/SIM counters survive Render restarts
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`
        INSERT INTO sms_outbox (
          id, owner_user_id, device_id, device_name, recipient, message, sim_slot, status, error_message, sent_date_ist, created_at_ist, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT(id) DO UPDATE SET
          status = EXCLUDED.status,
          error_message = EXCLUDED.error_message
      `, [
        String(id),
        String(ownerUserId || 'ADMIN'),
        String(deviceId || ''),
        String(deviceName || ''),
        String(recipient || ''),
        String(message || ''),
        Number(simSlot) || 1,
        String(status || 'DISPATCHED_TO_PHONE'),
        String(error || ''),
        sentDateIst,
        createdAtIst,
        now
      ]).catch(() => {});
    }
  } catch (e) {}

  return {
    id: String(id),
    ownerUserId: String(ownerUserId || 'ADMIN'),
    deviceId: String(deviceId || ''),
    deviceName: String(deviceName || ''),
    recipient: String(recipient || ''),
    message: String(message || ''),
    simSlot: Number(simSlot) || 1,
    status: String(status || 'DISPATCHED_TO_PHONE'),
    error: String(error || ''),
    sentDateIst,
    createdAt: createdAtIst
  };
}

function updateOutgoingSmsStatus(id, status, error = '', ownerUserId = null) {
  if (!id) return;
  const nextStatus = String(status || 'SENT').toUpperCase();
  const errStr = String(error || '');
  if (ownerUserId) {
    db.prepare(`
      UPDATE sms_outbox SET status = ?, error_message = ?
      WHERE id = ? AND owner_user_id = ? AND (status != 'DELIVERED' OR ? = 'DELIVERED')
    `).run(nextStatus, errStr, String(id), String(ownerUserId), nextStatus);
  } else {
    db.prepare(`
      UPDATE sms_outbox SET status = ?, error_message = ?
      WHERE id = ? AND (status != 'DELIVERED' OR ? = 'DELIVERED')
    `).run(nextStatus, errStr, String(id), nextStatus);
  }
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      if (ownerUserId) {
        pgMod.query(
          `UPDATE sms_outbox SET status = $1, error_message = $2 WHERE id = $3 AND owner_user_id = $4 AND (status != 'DELIVERED' OR $1 = 'DELIVERED')`,
          [nextStatus, errStr, String(id), String(ownerUserId)]
        ).catch(() => {});
      } else {
        pgMod.query(
          `UPDATE sms_outbox SET status = $1, error_message = $2 WHERE id = $3 AND (status != 'DELIVERED' OR $1 = 'DELIVERED')`,
          [nextStatus, errStr, String(id)]
        ).catch(() => {});
      }
    }
  } catch (e) {}
}

function getDailySimSentCount(deviceId, simSlot, dateIst = getTodayDateIST()) {
  if (!deviceId) return 0;
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM sms_outbox
    WHERE device_id = ? AND sim_slot = ? AND sent_date_ist = ? AND status != 'FAILED'
  `).get(String(deviceId), Number(simSlot) || 1, String(dateIst));
  return row ? Number(row.count) : 0;
}

function getDailySimCounters(ownerUserId = 'ADMIN', dateIst = getTodayDateIST()) {
  const devices = getAllDevices(ownerUserId);
  const mapped = devices.map(dev => {
    const sim1Count = getDailySimSentCount(dev.device_id, 1, dateIst);
    const sim2Count = getDailySimSentCount(dev.device_id, 2, dateIst);
    const sim1Carrier = dev.simCards?.[0]?.carrierName || dev.simCards?.[0]?.displayName || 'SIM 1';
    const sim2Carrier = dev.simCards?.[1]?.carrierName || dev.simCards?.[1]?.displayName || 'SIM 2';
    return {
      deviceId: dev.device_id,
      deviceName: dev.device_name || dev.device_id,
      isOnline: Boolean(dev.is_online),
      sim1Carrier,
      sim1Count,
      sim1Limit: DAILY_SIM_SMS_LIMIT,
      sim1Remaining: Math.max(0, DAILY_SIM_SMS_LIMIT - sim1Count),
      sim2Carrier,
      sim2Count,
      sim2Limit: DAILY_SIM_SMS_LIMIT,
      sim2Remaining: Math.max(0, DAILY_SIM_SMS_LIMIT - sim2Count),
      totalToday: sim1Count + sim2Count
    };
  });

  // Deduplicate stale offline ghost devices (from earlier reinstalls/re-scans) that sent 0 SMS today
  const seenNames = new Set();
  const sorted = [...mapped].sort((a, b) => Number(b.isOnline) - Number(a.isOnline) || b.totalToday - a.totalToday);
  return sorted.filter(d => {
    const nameKey = String(d.deviceName || d.deviceId).trim().toLowerCase();
    if (d.isOnline || d.totalToday > 0) {
      seenNames.add(nameKey);
      return true;
    }
    if (seenNames.has(nameKey)) return false;
    seenNames.add(nameKey);
    return true;
  });
}

function getOutgoingSmsList({ ownerUserId = 'ADMIN', limit = 200, offset = 0, recipient = '', simSlot = '', status = '', fromDate = '', toDate = '' } = {}) {
  let query = `SELECT * FROM sms_outbox WHERE 1=1`;
  const params = [];
  if (ownerUserId) {
    query += ` AND owner_user_id = ?`;
    params.push(ownerUserId);
  }
  if (recipient) {
    query += ` AND recipient LIKE ?`;
    params.push(`%${recipient}%`);
  }
  if (simSlot !== '' && simSlot !== 'all') {
    query += ` AND sim_slot = ?`;
    params.push(Number(simSlot));
  }
  if (status && status !== 'all') {
    query += ` AND status = ?`;
    params.push(status);
  }
  if (fromDate) {
    query += ` AND sent_date_ist >= ?`;
    params.push(fromDate);
  }
  if (toDate) {
    query += ` AND sent_date_ist <= ?`;
    params.push(toDate);
  }
  query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(query).all(...params);
}

async function getOutgoingSmsListAsync({ ownerUserId = 'ADMIN', limit = 200, offset = 0, recipient = '', simSlot = '', status = '', fromDate = '', toDate = '' } = {}) {
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      let q = `SELECT * FROM sms_outbox WHERE 1=1`;
      const params = [];
      let idx = 1;
      if (ownerUserId) {
        q += ` AND owner_user_id = $${idx++}`;
        params.push(ownerUserId);
      }
      if (recipient) {
        q += ` AND recipient ILIKE $${idx++}`;
        params.push(`%${recipient}%`);
      }
      if (simSlot !== '' && simSlot !== 'all') {
        q += ` AND sim_slot = $${idx++}`;
        params.push(Number(simSlot));
      }
      if (status && status !== 'all') {
        q += ` AND status = $${idx++}`;
        params.push(status);
      }
      if (fromDate) {
        q += ` AND sent_date_ist >= $${idx++}`;
        params.push(fromDate);
      }
      if (toDate) {
        q += ` AND sent_date_ist <= $${idx++}`;
        params.push(toDate);
      }
      q += ` ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx++}`;
      params.push(limit, offset);
      const res = await pgMod.query(q, params);
      if (res?.rows) {
        // Also ensure local SQLite cache stays fresh
        try {
          const outStmt = db.prepare(`
            INSERT OR IGNORE INTO sms_outbox (
              id, owner_user_id, device_id, device_name, recipient, message, sim_slot, status, error_message, sent_date_ist, created_at_ist, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const o of res.rows) {
            outStmt.run(
              o.id,
              o.owner_user_id || 'ADMIN',
              o.device_id || '',
              o.device_name || '',
              o.recipient || '',
              o.message || '',
              Number(o.sim_slot) || 1,
              o.status || 'DISPATCHED_TO_PHONE',
              o.error_message || '',
              o.sent_date_ist || '',
              o.created_at_ist || '',
              Number(o.created_at) || Date.now()
            );
          }
        } catch (syncErr) {}
        return res.rows;
      }
    }
  } catch (e) {}
  return getOutgoingSmsList({ ownerUserId, limit, offset, recipient, simSlot, status, fromDate, toDate });
}

function getUserSmsSettings(ownerUserId = 'ADMIN') {
  const owner = String(ownerUserId || 'ADMIN');
  const row = db.prepare('SELECT owner_user_id, retention_days, updated_at FROM sms_user_settings WHERE owner_user_id = ?').get(owner);
  return {
    ownerUserId: owner,
    retentionDays: row ? Math.max(0, Number(row.retention_days) || 0) : 0,
    updatedAt: row ? Number(row.updated_at) || null : null
  };
}

async function getUserSmsSettingsAsync(ownerUserId = 'ADMIN') {
  const owner = String(ownerUserId || 'ADMIN');
  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      const res = await pgMod.query('SELECT owner_user_id, retention_days, updated_at FROM sms_user_settings WHERE owner_user_id = $1 LIMIT 1', [owner]);
      if (res?.rows?.length > 0) {
        const r = res.rows[0];
        const days = Math.max(0, Number(r.retention_days) || 0);
        const upd = Number(r.updated_at) || Date.now();
        db.prepare('INSERT OR REPLACE INTO sms_user_settings (owner_user_id, retention_days, updated_at) VALUES (?, ?, ?)').run(owner, days, upd);
        return { ownerUserId: owner, retentionDays: days, updatedAt: upd };
      }
    }
  } catch (e) {}
  return getUserSmsSettings(owner);
}

function setUserSmsSettings(ownerUserId = 'ADMIN', retentionDays = 0) {
  const owner = String(ownerUserId || 'ADMIN');
  const days = Math.max(0, parseInt(retentionDays, 10) || 0);
  const now = Date.now();
  db.prepare(`
    INSERT INTO sms_user_settings (owner_user_id, retention_days, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(owner_user_id) DO UPDATE SET
      retention_days = excluded.retention_days,
      updated_at = excluded.updated_at
  `).run(owner, days, now);

  try {
    const pgMod = getPg();
    if (pgMod?.connection?.pool) {
      pgMod.query(`
        INSERT INTO sms_user_settings (owner_user_id, retention_days, updated_at)
        VALUES ($1, $2, $3)
        ON CONFLICT(owner_user_id) DO UPDATE SET
          retention_days = EXCLUDED.retention_days,
          updated_at = EXCLUDED.updated_at
      `, [owner, days, now]).catch(() => {});
    }
  } catch (e) {}

  return { ownerUserId: owner, retentionDays: days, updatedAt: now };
}

async function cleanupPerUserData(targetOwnerOnly = null) {
  const rows = targetOwnerOnly
    ? db.prepare('SELECT owner_user_id, retention_days FROM sms_user_settings WHERE owner_user_id = ? AND retention_days > 0').all(String(targetOwnerOnly))
    : db.prepare('SELECT owner_user_id, retention_days FROM sms_user_settings WHERE retention_days > 0').all();

  let totalDeleted = 0;
  for (const r of rows) {
    const days = Math.max(0, Number(r.retention_days) || 0);
    if (days <= 0) continue;
    const owner = String(r.owner_user_id);
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);

    const dDel = db.prepare('DELETE FROM webhook_deliveries WHERE owner_user_id = ? AND created_at < ?').run(owner, cutoff);
    const mDel = db.prepare('DELETE FROM sms_messages WHERE owner_user_id = ? AND created_at < ?').run(owner, cutoff);
    const oDel = db.prepare('DELETE FROM sms_outbox WHERE owner_user_id = ? AND created_at < ?').run(owner, cutoff);
    totalDeleted += (dDel?.changes || 0) + (mDel?.changes || 0) + (oDel?.changes || 0);

    try {
      const pgMod = getPg();
      if (pgMod?.connection?.pool) {
        await pgMod.query('DELETE FROM sms_messages WHERE owner_user_id = $1 AND created_at < $2', [owner, cutoff]).catch(() => {});
        await pgMod.query('DELETE FROM sms_outbox WHERE owner_user_id = $1 AND created_at < $2', [owner, cutoff]).catch(() => {});
      }
    } catch (e) {}
  }
  return totalDeleted;
}

module.exports = {
  db,
  initSchema,
  getSetting,
  setSetting,
  getAllSettings,
  upsertDevice,
  normalizeSimSettings,
  updateDeviceSimSettings,
  deleteDevice,
  getDeviceByToken,
  getDeviceByTokenAsync,
  updateDeviceConfig,
  setDeviceOnlineStatus,
  getDevice,
  getAllDevices,
  isDuplicateSms,
  saveIncomingSms,
  getSmsById,
  getSmsList,
  getTotalSmsCount,
  createWebhookDelivery,
  updateWebhookDelivery,
  getDeliveryBySmsId,
  getDeliveryById,
  getPendingRetries,
  getRecentDeliveries,
  getTotalDeliveriesCount,
  cleanupOldData,
  syncFromPostgres,
  DAILY_SIM_SMS_LIMIT,
  getTodayDateIST,
  saveOutgoingSms,
  updateOutgoingSmsStatus,
  getDailySimSentCount,
  getDailySimCounters,
  getOutgoingSmsList,
  getOutgoingSmsListAsync,
  getUserSmsSettings,
  getUserSmsSettingsAsync,
  setUserSmsSettings,
  cleanupPerUserData
};
