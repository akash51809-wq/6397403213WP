const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const { formatISTDate } = require('./smsCrypto');

const dbDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbPath = path.join(dbDir, 'voice_gateway.db');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      call_id TEXT PRIMARY KEY,
      owner_user_id TEXT DEFAULT 'ADMIN',
      device_id TEXT DEFAULT '',
      campaign_id TEXT DEFAULT '',
      phone_number TEXT NOT NULL,
      sim_slot INTEGER DEFAULT 0,
      status TEXT DEFAULT 'QUEUED',
      duration_sec INTEGER DEFAULT 0,
      attempt INTEGER DEFAULT 1,
      max_retries INTEGER DEFAULT 1,
      voice_source TEXT DEFAULT 'tts',
      voice_text TEXT DEFAULT '',
      voice_lang TEXT DEFAULT 'hi',
      number_mode TEXT DEFAULT 'digits',
      audio_url TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      started_at INTEGER DEFAULT 0,
      ended_at INTEGER DEFAULT 0,
      created_at INTEGER,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS voice_campaigns (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT DEFAULT 'ADMIN',
      name TEXT NOT NULL,
      device_id TEXT DEFAULT '',
      sim_slot INTEGER DEFAULT 0,
      voice_type TEXT DEFAULT 'tts',
      voice_text TEXT DEFAULT '',
      voice_lang TEXT DEFAULT 'hi',
      number_mode TEXT DEFAULT 'digits',
      audio_url TEXT DEFAULT '',
      audio_name TEXT DEFAULT '',
      call_interval_sec INTEGER DEFAULT 10,
      numbers_json TEXT DEFAULT '[]',
      current_index INTEGER DEFAULT 0,
      status TEXT DEFAULT 'DRAFT',
      created_at INTEGER,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS voice_settings (
      owner_user_id TEXT PRIMARY KEY,
      max_calls_per_device INTEGER DEFAULT 100,
      retry_limit INTEGER DEFAULT 1,
      call_timeout_sec INTEGER DEFAULT 35,
      daily_usage_limit INTEGER DEFAULT 500,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS voice_optouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_user_id TEXT DEFAULT 'ADMIN',
      phone_number TEXT NOT NULL,
      reason TEXT DEFAULT 'User Opt-Out',
      created_at INTEGER,
      UNIQUE(owner_user_id, phone_number)
    );

    CREATE TABLE IF NOT EXISTS voice_recordings (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT DEFAULT 'ADMIN',
      name TEXT NOT NULL,
      file_name TEXT NOT NULL,
      audio_url TEXT NOT NULL,
      mimetype TEXT DEFAULT 'audio/mpeg',
      size_bytes INTEGER DEFAULT 0,
      created_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_vc_owner_created ON voice_calls(owner_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_vc_status ON voice_calls(status);
    CREATE INDEX IF NOT EXISTS idx_vc_campaign ON voice_calls(campaign_id);
    CREATE INDEX IF NOT EXISTS idx_vc_device ON voice_calls(device_id);
    CREATE INDEX IF NOT EXISTS idx_vcamp_owner ON voice_campaigns(owner_user_id, created_at DESC);
  `);
  try { db.exec(`ALTER TABLE voice_campaigns ADD COLUMN last_error TEXT DEFAULT '';`); } catch (e) {}
}

try {
  initSchema();
  console.log('[Voice Gateway SQLite] Schema initialized successfully');
} catch (err) {
  console.error('[Voice Gateway SQLite] Schema init warning:', err.message);
}

function getTodayStartMsIST() {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + istOffsetMs);
  nowIst.setUTCHours(0, 0, 0, 0);
  return nowIst.getTime() - istOffsetMs;
}

function createCallRecord(data) {
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO voice_calls (
      call_id, owner_user_id, device_id, campaign_id, phone_number, sim_slot,
      status, duration_sec, attempt, max_retries, voice_source, voice_text,
      voice_lang, number_mode, audio_url, error_message, started_at, ended_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.callId,
    data.ownerUserId || 'ADMIN',
    data.deviceId || '',
    data.campaignId || '',
    data.phoneNumber,
    Number(data.simSlot ?? 0),
    data.status || 'QUEUED',
    Number(data.durationSec || 0),
    Number(data.attempt || 1),
    Number(data.maxRetries ?? 1),
    data.voiceSource || 'tts',
    data.voiceText || '',
    data.voiceLang || 'hi',
    data.numberMode || 'digits',
    data.audioUrl || '',
    data.errorMessage || '',
    Number(data.startedAt || now),
    Number(data.endedAt || 0),
    now,
    now
  );
}

function upsertCallStatus(payload) {
  if (!payload || !payload.callId) return;
  const now = Date.now();
  const existing = db.prepare('SELECT call_id FROM voice_calls WHERE call_id = ?').get(payload.callId);
  const status = String(payload.status || 'QUEUED').toUpperCase();
  const isTerminal = ['ANSWERED', 'BUSY', 'REJECTED', 'NO_ANSWER', 'ENDED', 'FAILED', 'CANCELLED'].includes(status);

  if (existing) {
    db.prepare(`
      UPDATE voice_calls
      SET status = ?,
          duration_sec = CASE WHEN ? > 0 THEN ? ELSE duration_sec END,
          attempt = COALESCE(?, attempt),
          sim_slot = COALESCE(?, sim_slot),
          device_id = CASE WHEN ? != '' THEN ? ELSE device_id END,
          error_message = COALESCE(?, error_message),
          ended_at = CASE WHEN ? = 1 THEN ? ELSE ended_at END,
          updated_at = ?
      WHERE call_id = ?
    `).run(
      status,
      Number(payload.durationSec || 0),
      Number(payload.durationSec || 0),
      payload.attempt || null,
      payload.simSlot !== undefined ? Number(payload.simSlot) : null,
      payload.deviceId || '',
      payload.deviceId || '',
      payload.error !== undefined ? String(payload.error || '') : null,
      isTerminal ? 1 : 0,
      now,
      now,
      payload.callId
    );
  } else {
    createCallRecord({
      callId: payload.callId,
      ownerUserId: payload.ownerUserId || 'ADMIN',
      deviceId: payload.deviceId || '',
      phoneNumber: payload.phoneNumber || '',
      simSlot: payload.simSlot ?? 0,
      status,
      durationSec: payload.durationSec || 0,
      attempt: payload.attempt || 1,
      maxRetries: payload.maxRetries ?? 1,
      errorMessage: payload.error || '',
      startedAt: now,
      endedAt: isTerminal ? now : 0
    });
  }
}

function getTodayDashboardStats(ownerUserId = null) {
  const startMs = getTodayStartMsIST();
  const whereOwner = ownerUserId ? 'AND owner_user_id = ?' : '';
  const params = ownerUserId ? [startMs, ownerUserId] : [startMs];

  const row = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status IN ('ANSWERED', 'ENDED') THEN 1 ELSE 0 END) AS answered,
      SUM(CASE WHEN status IN ('FAILED', 'BUSY', 'REJECTED', 'NO_ANSWER', 'CANCELLED') THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status IN ('QUEUED', 'DIALING', 'RINGING', 'RETRY_SCHEDULED') THEN 1 ELSE 0 END) AS pending
    FROM voice_calls
    WHERE created_at >= ? ${whereOwner}
  `).get(...params);

  return {
    todayTotal: Number(row?.total || 0),
    answered: Number(row?.answered || 0),
    failed: Number(row?.failed || 0),
    pending: Number(row?.pending || 0)
  };
}

function getTodayCountForDevice(deviceId) {
  const startMs = getTodayStartMsIST();
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM voice_calls WHERE device_id = ? AND created_at >= ?').get(deviceId, startMs);
  return Number(row?.cnt || 0);
}

function getTodayCountForOwner(ownerUserId) {
  const startMs = getTodayStartMsIST();
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM voice_calls WHERE owner_user_id = ? AND created_at >= ?').get(ownerUserId, startMs);
  return Number(row?.cnt || 0);
}

function getCallReports(ownerUserId = null, { status = '', deviceId = '', campaignId = '', limit = 200 } = {}) {
  let sql = 'SELECT * FROM voice_calls WHERE 1=1';
  const params = [];
  if (ownerUserId) { sql += ' AND owner_user_id = ?'; params.push(ownerUserId); }
  if (status) { sql += ' AND UPPER(status) = ?'; params.push(status.toUpperCase()); }
  if (deviceId) { sql += ' AND device_id = ?'; params.push(deviceId); }
  if (campaignId) { sql += ' AND campaign_id = ?'; params.push(campaignId); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(1000, Math.max(1, Number(limit) || 200)));

  const rows = db.prepare(sql).all(...params);
  return rows.map(r => ({
    ...r,
    createdAtFormatted: r.created_at ? formatISTDate(r.created_at) : ''
  }));
}

function getDeviceWiseSummary(ownerUserId = null) {
  const where = ownerUserId ? 'WHERE owner_user_id = ?' : '';
  const params = ownerUserId ? [ownerUserId] : [];
  return db.prepare(`
    SELECT
      device_id AS deviceId,
      COUNT(*) AS total,
      SUM(CASE WHEN status IN ('ANSWERED', 'ENDED') THEN 1 ELSE 0 END) AS answered,
      SUM(CASE WHEN status IN ('FAILED', 'BUSY', 'REJECTED', 'NO_ANSWER') THEN 1 ELSE 0 END) AS failed,
      SUM(duration_sec) AS totalDurationSec
    FROM voice_calls
    ${where}
    GROUP BY device_id
    ORDER BY total DESC
  `).all(...params);
}

function getCampaignWiseSummary(ownerUserId = null) {
  const where = ownerUserId ? 'WHERE c.owner_user_id = ?' : '';
  const params = ownerUserId ? [ownerUserId] : [];
  return db.prepare(`
    SELECT
      c.campaign_id AS campaignId,
      COALESCE(vc.name, c.campaign_id, 'Direct / API Call') AS campaignName,
      COUNT(*) AS total,
      SUM(CASE WHEN c.status IN ('ANSWERED', 'ENDED') THEN 1 ELSE 0 END) AS answered,
      SUM(CASE WHEN c.status IN ('FAILED', 'BUSY', 'REJECTED', 'NO_ANSWER') THEN 1 ELSE 0 END) AS failed,
      SUM(c.duration_sec) AS totalDurationSec
    FROM voice_calls c
    LEFT JOIN voice_campaigns vc ON vc.id = c.campaign_id
    ${where}
    GROUP BY c.campaign_id
    ORDER BY total DESC
  `).all(...params);
}

// Campaigns
function createCampaign(data) {
  const now = Date.now();
  const id = data.id || `vcamp_${now}_${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`
    INSERT INTO voice_campaigns (
      id, owner_user_id, name, device_id, sim_slot, voice_type, voice_text,
      voice_lang, number_mode, audio_url, audio_name, call_interval_sec,
      numbers_json, current_index, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    data.ownerUserId || 'ADMIN',
    data.name,
    data.deviceId || '',
    Number(data.simSlot ?? 0),
    data.voiceType || 'tts',
    data.voiceText || '',
    data.voiceLang || 'hi',
    data.numberMode || 'digits',
    data.audioUrl || '',
    data.audioName || '',
    Math.max(3, Number(data.callIntervalSec || 10)),
    JSON.stringify(data.numbers || []),
    data.status || 'DRAFT',
    now,
    now
  );
  return getCampaign(id);
}

function getCampaign(id) {
  const row = db.prepare('SELECT * FROM voice_campaigns WHERE id = ?').get(id);
  if (!row) return null;
  let numbers = [];
  try { numbers = JSON.parse(row.numbers_json || '[]'); } catch (e) {}
  return { ...row, numbers };
}

function getCampaigns(ownerUserId = null) {
  const rows = ownerUserId
    ? db.prepare('SELECT * FROM voice_campaigns WHERE owner_user_id = ? ORDER BY created_at DESC').all(ownerUserId)
    : db.prepare('SELECT * FROM voice_campaigns ORDER BY created_at DESC').all();
  return rows.map(row => {
    let numbers = [];
    try { numbers = JSON.parse(row.numbers_json || '[]'); } catch (e) {}
    return { ...row, numbers };
  });
}

function updateCampaignState(id, { status, currentIndex, lastError }) {
  const now = Date.now();
  const cur = getCampaign(id);
  if (!cur) return null;
  const nextStatus = status !== undefined ? status : cur.status;
  const nextIdx = currentIndex !== undefined ? currentIndex : cur.current_index;
  const nextErr = lastError !== undefined ? String(lastError || '') : (cur.last_error || '');
  db.prepare('UPDATE voice_campaigns SET status = ?, current_index = ?, last_error = ?, updated_at = ? WHERE id = ?')
    .run(nextStatus, nextIdx, nextErr, now, id);
  return getCampaign(id);
}

// Settings
function getVoiceSettings(ownerUserId) {
  const row = db.prepare('SELECT * FROM voice_settings WHERE owner_user_id = ?').get(ownerUserId);
  return row || {
    owner_user_id: ownerUserId,
    max_calls_per_device: 100,
    retry_limit: 0,
    call_timeout_sec: 35,
    daily_usage_limit: 500,
    updated_at: 0
  };
}

function saveVoiceSettings(ownerUserId, { maxCallsPerDevice, retryLimit, callTimeoutSec, dailyUsageLimit }) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO voice_settings (owner_user_id, max_calls_per_device, retry_limit, call_timeout_sec, daily_usage_limit, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_user_id) DO UPDATE SET
      max_calls_per_device = excluded.max_calls_per_device,
      retry_limit = excluded.retry_limit,
      call_timeout_sec = excluded.call_timeout_sec,
      daily_usage_limit = excluded.daily_usage_limit,
      updated_at = excluded.updated_at
  `).run(
    ownerUserId,
    Math.max(1, Number(maxCallsPerDevice || 100)),
    Math.min(5, Math.max(0, Number(retryLimit ?? 0))),
    Math.min(90, Math.max(10, Number(callTimeoutSec || 35))),
    Math.max(1, Number(dailyUsageLimit || 500)),
    now
  );
  return getVoiceSettings(ownerUserId);
}

// Opt-out
function getOptOuts(ownerUserId) {
  return db.prepare('SELECT * FROM voice_optouts WHERE owner_user_id = ? ORDER BY created_at DESC').all(ownerUserId);
}

function isOptedOut(ownerUserId, phoneNumber) {
  const clean = String(phoneNumber || '').replace(/\D/g, '').slice(-10);
  if (!clean) return false;
  const row = db.prepare('SELECT id FROM voice_optouts WHERE owner_user_id = ? AND phone_number = ?').get(ownerUserId, clean);
  return Boolean(row);
}

function addOptOut(ownerUserId, phoneNumber, reason = 'User Opt-Out') {
  const clean = String(phoneNumber || '').replace(/\D/g, '').slice(-10);
  if (clean.length < 10) throw new Error('Valid 10-digit mobile number required.');
  db.prepare(`
    INSERT OR IGNORE INTO voice_optouts (owner_user_id, phone_number, reason, created_at)
    VALUES (?, ?, ?, ?)
  `).run(ownerUserId, clean, reason || 'User Opt-Out', Date.now());
  return getOptOuts(ownerUserId);
}

function removeOptOut(ownerUserId, phoneNumber) {
  const clean = String(phoneNumber || '').replace(/\D/g, '').slice(-10);
  db.prepare('DELETE FROM voice_optouts WHERE owner_user_id = ? AND phone_number = ?').run(ownerUserId, clean);
  return getOptOuts(ownerUserId);
}

// Recordings
function saveRecording({ id, ownerUserId, name, fileName, audioUrl, mimetype, sizeBytes }) {
  const recId = id || `vrec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`
    INSERT INTO voice_recordings (id, owner_user_id, name, file_name, audio_url, mimetype, size_bytes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(recId, ownerUserId, name, fileName, audioUrl, mimetype || 'audio/mpeg', Number(sizeBytes || 0), Date.now());
  return db.prepare('SELECT * FROM voice_recordings WHERE id = ?').get(recId);
}

function getRecordings(ownerUserId) {
  return db.prepare('SELECT * FROM voice_recordings WHERE owner_user_id = ? ORDER BY created_at DESC').all(ownerUserId);
}

function deleteRecording(id, ownerUserId) {
  db.prepare('DELETE FROM voice_recordings WHERE id = ? AND owner_user_id = ?').run(id, ownerUserId);
}

module.exports = {
  db,
  initSchema,
  createCallRecord,
  upsertCallStatus,
  getTodayDashboardStats,
  getTodayCountForDevice,
  getTodayCountForOwner,
  getCallReports,
  getDeviceWiseSummary,
  getCampaignWiseSummary,
  createCampaign,
  getCampaign,
  getCampaigns,
  updateCampaignState,
  getVoiceSettings,
  saveVoiceSettings,
  getOptOuts,
  isOptedOut,
  addOptOut,
  removeOptOut,
  saveRecording,
  getRecordings,
  deleteRecording
};
