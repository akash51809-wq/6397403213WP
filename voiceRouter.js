const express = require('express');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const router = express.Router();

const { authRequired, User } = require('./auth');
const voiceDb = require('./utils/voiceDb');
const smsDb = require('./utils/smsDb');
const smsRouter = require('./smsRouter');
const { generateTTS } = require('./ttsHelper');
const { mediaStorage, MEDIA_DIR } = require('./mediaStorage');

const activeCampaignTimers = new Map(); // campaignId -> timeoutId

async function resolveVoiceUser(req) {
  if (req.user) return req.user;
  const authHeader = req.headers['authorization'];
  let token = (authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '') ||
    req.query.token || req.query.apiKey || req.body?.token || req.body?.apiKey;
  if (!token && req.cookies?.wa_login) token = req.cookies.wa_login;
  if (!token) return null;

  const { authenticateToken } = require('./auth');
  const authUser = await authenticateToken(token).catch(() => null);
  if (authUser) return authUser;

  // Fallback: match apiToken / apiTokenHash
  const crypto = require('crypto');
  const tokenHash = crypto.createHash('sha256').update(String(token).trim()).digest('hex');
  const user = await User.findOne({ $or: [{ apiTokenHash: tokenHash }, { apiToken: String(token).trim() }] }).catch(() => null);
  return user || null;
}

function getEligibleCallSocket(ownerUserId, isAdmin, preferredDeviceId = '', requestedSimSlot = 0) {
  const sockets = Array.from(smsRouter.phoneSockets.values()).filter(ws => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    return isAdmin || ws.ownerUserId === ownerUserId;
  });

  if (preferredDeviceId) {
    const specific = sockets.find(ws => ws.deviceId === preferredDeviceId);
    if (!specific) return { ws: null, reason: 'Selected Android device is currently offline.' };
    const dev = smsDb.getDevice(specific.deviceId);
    const s = dev?.simSettings || {};
    if (s.callingEnabled === false || Number(s.callSimPreference) === -2) {
      return { ws: null, reason: `Calling Gateway is disabled in Mobile App settings on "${dev?.device_name || specific.deviceId}".` };
    }
    return { ws: specific, simSlot: requestedSimSlot };
  }

  for (const ws of sockets) {
    const dev = smsDb.getDevice(ws.deviceId);
    const s = dev?.simSettings || {};
    if (s.callingEnabled !== false && Number(s.callSimPreference) !== -2) {
      return { ws: ws, simSlot: requestedSimSlot };
    }
  }

  return { ws: null, reason: sockets.length === 0 ? 'No Android device is connected online.' : 'Calling Gateway is turned OFF on all connected devices.' };
}

async function dispatchSingleCall({ ownerUserId, isAdmin, phoneNumber, deviceId = '', simSlot = 0, campaignId = '', voiceSource = 'tts', voiceText = '', voiceLang = 'hi', numberMode = 'digits', audioUrl = '' }) {
  const cleanPhone = String(phoneNumber || '').replace(/\D/g, '').slice(-10);
  if (cleanPhone.length < 10) {
    return { ok: false, status: 400, message: 'Valid 10-digit mobile number is required.' };
  }

  if (voiceDb.isOptedOut(ownerUserId, cleanPhone)) {
    return { ok: false, status: 403, message: `Number ${cleanPhone} is in Consent / Opt-Out list.` };
  }

  const settings = voiceDb.getVoiceSettings(ownerUserId);
  const todayOwnerCount = voiceDb.getTodayCountForOwner(ownerUserId);
  if (todayOwnerCount >= settings.daily_usage_limit) {
    return { ok: false, status: 429, message: `Daily usage limit (${settings.daily_usage_limit} calls) reached.` };
  }

  const target = getEligibleCallSocket(ownerUserId, isAdmin, deviceId, simSlot);
  if (!target.ws) {
    // Check if user has a permanently registered device in DB (just temporarily reconnecting)
    const registeredDevices = smsDb.getAllDevices(isAdmin ? null : ownerUserId);
    const eligibleStored = registeredDevices.find(d => {
      if (deviceId && d.device_id !== deviceId) return false;
      const s = d.simSettings || {};
      return s.callingEnabled !== false && Number(s.callSimPreference) !== -2;
    });

    const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (eligibleStored) {
      let finalAudioUrl = audioUrl || '';
      if (voiceSource === 'tts' && voiceText && !finalAudioUrl) {
        try {
          const fileName = `vcall_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
          const filePath = path.join(MEDIA_DIR, fileName);
          const { buffer } = await generateTTS(voiceText, voiceLang || 'hi', filePath, numberMode || 'digits');
          await mediaStorage.saveMedia(fileName, buffer, {
            mimetype: 'audio/mpeg',
            ownerUserId,
            metadata: { type: 'voice_call_tts' }
          });
          finalAudioUrl = `/media/${fileName}`;
        } catch (e) {}
      }

      voiceDb.createCallRecord({
        callId,
        ownerUserId,
        deviceId: eligibleStored.device_id,
        campaignId,
        phoneNumber: cleanPhone,
        simSlot: Number(simSlot || 0),
        status: 'QUEUED',
        maxRetries: settings.retry_limit,
        voiceSource,
        voiceText,
        voiceLang,
        numberMode,
        audioUrl: finalAudioUrl,
        errorMessage: 'Waiting for device reconnect...'
      });
      return {
        ok: true,
        callId,
        deviceId: eligibleStored.device_id,
        simSlot: Number(simSlot || 0),
        audioUrl: finalAudioUrl,
        status: 'QUEUED',
        queuedForReconnect: true
      };
    }

    voiceDb.createCallRecord({
      callId,
      ownerUserId,
      deviceId: deviceId || '',
      campaignId,
      phoneNumber: cleanPhone,
      simSlot,
      status: 'FAILED',
      voiceSource,
      voiceText,
      voiceLang,
      numberMode,
      audioUrl,
      errorMessage: target.reason
    });
    return { ok: false, status: 400, callId, message: target.reason };
  }

  const devCallsToday = voiceDb.getTodayCountForDevice(target.ws.deviceId);
  if (devCallsToday >= settings.max_calls_per_device) {
    return { ok: false, status: 429, message: `Max calls per device (${settings.max_calls_per_device}) reached for ${target.ws.deviceId}.` };
  }

  // If voiceSource is TTS and text is provided without audioUrl, generate TTS MP3 for announcement/audit
  let finalAudioUrl = audioUrl || '';
  if (voiceSource === 'tts' && voiceText && !finalAudioUrl) {
    try {
      const fileName = `vcall_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
      const filePath = path.join(MEDIA_DIR, fileName);
      const { buffer } = await generateTTS(voiceText, voiceLang || 'hi', filePath, numberMode || 'digits');
      await mediaStorage.saveMedia(fileName, buffer, {
        mimetype: 'audio/mpeg',
        ownerUserId,
        metadata: { type: 'voice_call_tts' }
      });
      finalAudioUrl = `/media/${fileName}`;
    } catch (e) {
      // Non-fatal if TTS file generation fails; still place call
    }
  }

  const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const hwSimSlot = Number(simSlot) === 1 ? 0 : (Number(simSlot) === 2 ? 1 : -1);

  voiceDb.createCallRecord({
    callId,
    ownerUserId,
    deviceId: target.ws.deviceId,
    campaignId,
    phoneNumber: cleanPhone,
    simSlot: Number(simSlot || 0),
    status: 'QUEUED',
    maxRetries: settings.retry_limit,
    voiceSource,
    voiceText,
    voiceLang,
    numberMode,
    audioUrl: finalAudioUrl
  });

  try {
    target.ws.send(JSON.stringify({
      event: 'make_call',
      data: {
        callId,
        phoneNumber: cleanPhone,
        simSlot: hwSimSlot,
        maxRetries: settings.retry_limit,
        timeoutSec: settings.call_timeout_sec,
        audioUrl: finalAudioUrl,
        voiceText
      }
    }));
  } catch (err) {
    voiceDb.upsertCallStatus({ callId, status: 'FAILED', error: err.message });
    return { ok: false, status: 500, callId, message: 'Failed dispatching call command to device: ' + err.message };
  }

  return {
    ok: true,
    callId,
    deviceId: target.ws.deviceId,
    simSlot: Number(simSlot || 0),
    audioUrl: finalAudioUrl,
    status: 'QUEUED'
  };
}

// 1. Dashboard Stats (Real DB + User Plan)
router.get('/api/voice/dashboard', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? null : req.user.userId;
    const stats = voiceDb.getTodayDashboardStats(ownerUserId);
    const devices = smsDb.getAllDevices(ownerUserId);
    const onlineCount = devices.filter(d => {
      const ws = smsRouter.phoneSockets.get(d.device_id);
      return (ws && ws.readyState === WebSocket.OPEN) || Boolean(d.is_online);
    }).length;

    const u = req.user || {};
    res.json({
      success: true,
      data: {
        ...stats,
        onlineDevices: onlineCount,
        totalDevices: devices.length,
        plan: {
          name: u.voicePlan || u.smsPlan || u.plan || 'Active Voice Gateway',
          expiresAt: u.voicePlanExpiresAt || u.smsPlanExpiresAt || u.planExpiresAt || null,
          status: 'Active'
        }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. My Devices (Connected Android Phones + SIM + Calling Availability)
router.get('/api/voice/devices', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? null : req.user.userId;
    const devices = smsDb.getAllDevices(ownerUserId).map(dev => {
      const ws = smsRouter.phoneSockets.get(dev.device_id);
      const isOnline = Boolean((ws && ws.readyState === WebSocket.OPEN) || dev.is_online);
      const s = dev.simSettings || {};
      const callingEnabled = s.callingEnabled !== false && Number(s.callSimPreference) !== -2;
      return {
        ...dev,
        is_online: isOnline ? 1 : 0,
        callingCapable: s.callingCapable !== false,
        callingEnabled,
        callSimPreference: s.callSimPreference !== undefined ? Number(s.callSimPreference) : -1,
        todayCalls: voiceDb.getTodayCountForDevice(dev.device_id)
      };
    });
    res.json({ success: true, devices });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3. Voice Recordings (Upload & List)
router.get('/api/voice/recordings', authRequired, (req, res) => {
  try {
    const recordings = voiceDb.getRecordings(req.user.userId);
    res.json({ success: true, recordings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/voice/recordings/upload', express.json({ limit: '15mb' }), authRequired, async (req, res) => {
  try {
    const { name, fileName, data, mimetype } = req.body || {};
    if (!data || !String(data).includes('base64,')) {
      return res.status(400).json({ success: false, message: 'Valid base64 audio file is required.' });
    }
    const base64Part = String(data).split('base64,')[1];
    const buffer = Buffer.from(base64Part, 'base64');
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: 'Audio file size must be under 10MB.' });
    }

    const ext = (String(fileName || '').match(/\.(mp3|wav|ogg|m4a)$/i)?.[0] || '.mp3').toLowerCase();
    const safeName = `voice_rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
    const filePath = path.join(MEDIA_DIR, safeName);
    if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.writeFileSync(filePath, buffer);

    await mediaStorage.saveMedia(safeName, buffer, {
      mimetype: mimetype || 'audio/mpeg',
      ownerUserId: req.user.userId,
      metadata: { type: 'voice_recording' }
    });

    const record = voiceDb.saveRecording({
      ownerUserId: req.user.userId,
      name: String(name || fileName || safeName).trim(),
      fileName: safeName,
      audioUrl: `/media/${safeName}`,
      mimetype: mimetype || 'audio/mpeg',
      sizeBytes: buffer.length
    });

    res.json({ success: true, recording: record });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/api/voice/recordings/:id', authRequired, (req, res) => {
  try {
    voiceDb.deleteRecording(req.params.id, req.user.userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. Voice Campaigns (Create, List, Start/Pause/Stop)
router.get('/api/voice/campaigns', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const campaigns = voiceDb.getCampaigns(isAdmin ? null : req.user.userId);
    res.json({ success: true, campaigns });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/voice/campaigns', authRequired, (req, res) => {
  try {
    const {
      name, deviceId, simSlot, voiceType, voiceText, voiceLang,
      numberMode, audioUrl, audioName, callIntervalSec, numbers
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Campaign Name is required.' });
    }
    const cleanNums = (Array.isArray(numbers) ? numbers : String(numbers || '').split(/[\r\n,;\s]+/))
      .map(n => String(n).replace(/\D/g, '').slice(-10))
      .filter(n => n.length === 10);

    if (cleanNums.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one valid 10-digit mobile number is required.' });
    }

    const campaign = voiceDb.createCampaign({
      ownerUserId: req.user.userId,
      name: String(name).trim(),
      deviceId: deviceId || '',
      simSlot: Number(simSlot || 0),
      voiceType: voiceType === 'upload' ? 'upload' : 'tts',
      voiceText: String(voiceText || '').trim(),
      voiceLang: voiceLang || 'hi',
      numberMode: numberMode || 'digits',
      audioUrl: audioUrl || '',
      audioName: audioName || '',
      callIntervalSec: Math.max(3, Number(callIntervalSec || 10)),
      numbers: Array.from(new Set(cleanNums))
    });

    res.json({ success: true, campaign });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

async function waitForCallCompletion(callId, maxWaitMs = 95000) {
  const deadline = Date.now() + maxWaitMs;
  const terminal = new Set(['ANSWERED', 'ENDED', 'BUSY', 'REJECTED', 'NO_ANSWER', 'FAILED', 'CANCELLED']);
  while (Date.now() < deadline) {
    try {
      const row = voiceDb.db.prepare('SELECT status, ended_at FROM voice_calls WHERE call_id = ?').get(callId);
      if (!row || row.ended_at > 0 || terminal.has(String(row.status || '').toUpperCase())) {
        return;
      }
    } catch (e) {
      return;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
}

function scheduleCampaignStep(campaignId, isAdmin) {
  if (activeCampaignTimers.has(campaignId)) {
    clearTimeout(activeCampaignTimers.get(campaignId));
    activeCampaignTimers.delete(campaignId);
  }

  const runNext = async () => {
    const camp = voiceDb.getCampaign(campaignId);
    if (!camp || camp.status !== 'RUNNING') {
      activeCampaignTimers.delete(campaignId);
      return;
    }

    if (camp.current_index >= camp.numbers.length) {
      voiceDb.updateCampaignState(campaignId, { status: 'COMPLETED' });
      activeCampaignTimers.delete(campaignId);
      return;
    }

    const nextNumber = camp.numbers[camp.current_index];
    const dispatchRes = await dispatchSingleCall({
      ownerUserId: camp.owner_user_id,
      isAdmin,
      phoneNumber: nextNumber,
      deviceId: camp.device_id,
      simSlot: camp.sim_slot,
      campaignId: camp.id,
      voiceSource: camp.voice_type,
      voiceText: camp.voice_text,
      voiceLang: camp.voice_lang,
      numberMode: camp.number_mode,
      audioUrl: camp.audio_url
    });

    // Wait for the call to finish (ring -> receive -> voice complete -> disconnect) before starting Call Interval
    if (dispatchRes && dispatchRes.ok && dispatchRes.callId) {
      voiceDb.updateCampaignState(campaignId, { lastError: '' });
      const settings = voiceDb.getVoiceSettings(camp.owner_user_id);
      const maxWaitMs = ((Number(settings.call_timeout_sec || 35) + 65) * (Number(settings.retry_limit || 0) + 1)) * 1000;
      await waitForCallCompletion(dispatchRes.callId, maxWaitMs);
    } else if (dispatchRes && !dispatchRes.ok) {
      voiceDb.updateCampaignState(campaignId, { lastError: dispatchRes.message || 'Call dispatch failed' });
    }

    const latestCamp = voiceDb.getCampaign(campaignId);
    if (!latestCamp || latestCamp.status !== 'RUNNING') {
      activeCampaignTimers.delete(campaignId);
      return;
    }

    const nextIndex = latestCamp.current_index + 1;
    if (nextIndex >= latestCamp.numbers.length) {
      voiceDb.updateCampaignState(campaignId, { currentIndex: nextIndex, status: 'COMPLETED' });
      activeCampaignTimers.delete(campaignId);
      return;
    }

    voiceDb.updateCampaignState(campaignId, { currentIndex: nextIndex });
    const timer = setTimeout(runNext, Math.max(3, Number(latestCamp.call_interval_sec || 10)) * 1000);
    if (timer.unref) timer.unref();
    activeCampaignTimers.set(campaignId, timer);
  };

  const timer = setTimeout(runNext, 100);
  if (timer.unref) timer.unref();
  activeCampaignTimers.set(campaignId, timer);
}

router.post('/api/voice/campaigns/:id/action', authRequired, (req, res) => {
  try {
    const { action } = req.body || {};
    const camp = voiceDb.getCampaign(req.params.id);
    if (!camp) return res.status(404).json({ success: false, message: 'Campaign not found.' });

    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    if (!isAdmin && camp.owner_user_id !== req.user.userId) {
      return res.status(403).json({ success: false, message: 'Unauthorized.' });
    }

    if (action === 'start') {
      const check = getEligibleCallSocket(camp.owner_user_id, isAdmin, camp.device_id, camp.sim_slot);
      if (!check.ws) {
        const stored = smsDb.getAllDevices(isAdmin ? null : camp.owner_user_id);
        const hasRegistered = stored.some(d => (!camp.device_id || d.device_id === camp.device_id) && d.simSettings?.callingEnabled !== false);
        if (!hasRegistered) {
          voiceDb.updateCampaignState(camp.id, { status: 'PAUSED', lastError: check.reason });
          return res.status(400).json({ success: false, message: check.reason });
        }
        const updated = voiceDb.updateCampaignState(camp.id, {
          status: 'RUNNING',
          lastError: 'Device reconnecting — calls queued & will auto-dial as soon as phone connects.'
        });
        scheduleCampaignStep(camp.id, isAdmin);
        return res.json({ success: true, campaign: updated });
      }
      const updated = voiceDb.updateCampaignState(camp.id, { status: 'RUNNING', lastError: '' });
      scheduleCampaignStep(camp.id, isAdmin);
      return res.json({ success: true, campaign: updated });
    }
    if (action === 'pause') {
      if (activeCampaignTimers.has(camp.id)) {
        clearTimeout(activeCampaignTimers.get(camp.id));
        activeCampaignTimers.delete(camp.id);
      }
      const updated = voiceDb.updateCampaignState(camp.id, { status: 'PAUSED' });
      return res.json({ success: true, campaign: updated });
    }
    if (action === 'stop') {
      if (activeCampaignTimers.has(camp.id)) {
        clearTimeout(activeCampaignTimers.get(camp.id));
        activeCampaignTimers.delete(camp.id);
      }
      const updated = voiceDb.updateCampaignState(camp.id, { status: 'STOPPED' });
      return res.json({ success: true, campaign: updated });
    }

    return res.status(400).json({ success: false, message: 'Invalid action (use start, pause, or stop).' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 5. Call Reports + Excel CSV Export
router.get('/api/voice/reports', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? null : req.user.userId;
    const { status = '', deviceId = '', campaignId = '', limit = 200 } = req.query;

    const calls = voiceDb.getCallReports(ownerUserId, { status, deviceId, campaignId, limit });
    const deviceSummary = voiceDb.getDeviceWiseSummary(ownerUserId);
    const campaignSummary = voiceDb.getCampaignWiseSummary(ownerUserId);

    res.json({ success: true, calls, deviceSummary, campaignSummary });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/voice/reports/export', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? null : req.user.userId;
    const { status = '', deviceId = '', campaignId = '' } = req.query;
    const calls = voiceDb.getCallReports(ownerUserId, { status, deviceId, campaignId, limit: 1000 });

    const headers = ['Call ID', 'Phone Number', 'Device ID', 'SIM Slot', 'Status', 'Duration (sec)', 'Attempt', 'Campaign ID', 'Voice Source', 'Text', 'Time (IST)'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [headers.map(esc).join(',')];
    for (const c of calls) {
      lines.push([
        c.call_id,
        c.phone_number,
        c.device_id,
        c.sim_slot === 0 ? 'Auto' : `SIM ${c.sim_slot}`,
        c.status,
        c.duration_sec,
        c.attempt,
        c.campaign_id || 'Direct/API',
        c.voice_source,
        c.voice_text,
        c.createdAtFormatted
      ].map(esc).join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="voice-call-reports-${Date.now()}.csv"`);
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 6. Settings & Consent / Opt-Out
router.get('/api/voice/settings', authRequired, (req, res) => {
  try {
    const settings = voiceDb.getVoiceSettings(req.user.userId);
    const optouts = voiceDb.getOptOuts(req.user.userId);
    res.json({ success: true, settings, optouts });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/voice/settings', authRequired, (req, res) => {
  try {
    const settings = voiceDb.saveVoiceSettings(req.user.userId, req.body || {});
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/voice/optouts', authRequired, (req, res) => {
  try {
    const { phoneNumber, reason } = req.body || {};
    const optouts = voiceDb.addOptOut(req.user.userId, phoneNumber, reason);
    res.json({ success: true, optouts });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.delete('/api/voice/optouts/:phone', authRequired, (req, res) => {
  try {
    const optouts = voiceDb.removeOptOut(req.user.userId, req.params.phone);
    res.json({ success: true, optouts });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 7. Developer Voice Call API (Text -> Auto Voice Note -> Dial Call)
async function handleVoiceApiSend(req, res) {
  try {
    const user = await resolveVoiceUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication failed: valid token or apiKey required.' });
    }

    const params = { ...req.query, ...(req.body || {}) };
    const to = params.to || params.mobile || params.number || params.phone || params.recipient;
    const text = params.text || params.message || params.msg || '';
    const audioUrl = params.audioUrl || params.audio_url || '';
    const simSlot = Number(params.simSlot || params.sim || 0);
    const deviceId = params.deviceId || '';
    const voiceLang = params.lang || params.voiceLang || 'hi';
    const numberMode = params.numberMode || 'digits';

    if (!to || (!text && !audioUrl)) {
      return res.status(400).json({ success: false, message: 'Parameters "to" and "text" (or "audioUrl") are required.' });
    }

    const isAdmin = user.role === 'admin' || String(user.userId || '').toUpperCase() === 'ADMIN';
    const result = await dispatchSingleCall({
      ownerUserId: user.userId || 'ADMIN',
      isAdmin,
      phoneNumber: to,
      deviceId,
      simSlot,
      voiceSource: audioUrl ? 'upload' : 'tts',
      voiceText: String(text || ''),
      voiceLang,
      numberMode,
      audioUrl
    });

    return res.status(result.ok ? 200 : (result.status || 400)).json({
      success: result.ok,
      callId: result.callId,
      deviceId: result.deviceId,
      simSlot: result.simSlot,
      audioUrl: result.audioUrl,
      status: result.status,
      message: result.ok ? 'Voice call dispatched to Android device.' : result.message
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

router.get(['/api/voice/send', '/api/voice/call'], handleVoiceApiSend);
router.post(['/api/voice/send', '/api/voice/call'], handleVoiceApiSend);

// 8. Android Device Audio Fetch (authenticated via device apiKey / x-api-key)
router.get('/api/voice/audio/:fileName', async (req, res) => {
  try {
    const rawApiKey = req.headers['x-api-key'] || req.query.apiKey || '';
    const apiKey = String(rawApiKey).trim();
    const expectedKey = String(smsDb.getSetting('api_key') || '').trim();
    const dev = apiKey ? smsDb.getDeviceByToken(apiKey) : null;
    if (!apiKey || (apiKey !== expectedKey && !dev)) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const safeName = path.basename(String(req.params.fileName || '').trim());
    if (!safeName || safeName.includes('..')) {
      return res.status(400).json({ success: false, message: 'Invalid audio file name.' });
    }

    const media = await mediaStorage.getMedia(safeName);
    if (!media.found || !media.filePath) {
      return res.status(404).json({ success: false, message: 'Audio file not found.' });
    }
    res.setHeader('Content-Type', media.mimetype || 'audio/mpeg');
    return res.sendFile(media.filePath);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 9. Android Call Status Webhook (HTTP fallback)
router.post('/api/calls/status', (req, res) => {
  try {
    const rawApiKey = req.headers['x-api-key'] || req.body?.apiKey || '';
    const apiKey = String(rawApiKey).trim();
    const expectedKey = String(smsDb.getSetting('api_key') || '').trim();
    const dev = apiKey ? smsDb.getDeviceByToken(apiKey) : null;
    if (!apiKey || (apiKey !== expectedKey && !dev)) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    voiceDb.upsertCallStatus(req.body || {});
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

function flushPendingCallsForDevice(deviceId, ws) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return 0;
  try {
    const dev = smsDb.getDevice(deviceId);
    const s = dev?.simSettings || {};
    if (s.callingEnabled === false || Number(s.callSimPreference) === -2) return 0;

    const ownerFilter = ws.ownerUserId === 'ADMIN' ? '' : 'AND owner_user_id = ?';
    const params = ws.ownerUserId === 'ADMIN' ? [] : [ws.ownerUserId];
    const pending = voiceDb.db.prepare(`
      SELECT * FROM voice_calls
      WHERE status = 'QUEUED' ${ownerFilter}
      ORDER BY created_at ASC LIMIT 20
    `).all(...params);

    let flushed = 0;
    for (const c of pending) {
      if (c.device_id && c.device_id !== deviceId) continue;
      const settings = voiceDb.getVoiceSettings(c.owner_user_id);
      const hwSlot = Number(c.sim_slot) === 1 ? 0 : (Number(c.sim_slot) === 2 ? 1 : -1);
      ws.send(JSON.stringify({
        event: 'make_call',
        data: {
          callId: c.call_id,
          phoneNumber: c.phone_number,
          simSlot: hwSlot,
          maxRetries: settings.retry_limit,
          timeoutSec: settings.call_timeout_sec,
          audioUrl: c.audio_url || '',
          voiceText: c.voice_text || ''
        }
      }));
      voiceDb.upsertCallStatus({ callId: c.call_id, deviceId, status: 'QUEUED', error: '' });
      flushed++;
    }
    if (flushed > 0) {
      console.log(`[Voice Gateway] Flushed ${flushed} queued call(s) to reconnected device ${deviceId}`);
    }
    return flushed;
  } catch (e) {
    return 0;
  }
}

router.flushPendingCallsForDevice = flushPendingCallsForDevice;

module.exports = router;
