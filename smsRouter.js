const express = require('express');
const QRCode = require('qrcode');
const os = require('os');
const WebSocket = require('ws');
const router = express.Router();
const { authRequired, adminRequired, User, Plan } = require('./auth');

const db = require('./utils/smsDb');
const { encryptPayload, decryptPayload, formatISTDate } = require('./utils/smsCrypto');
const { processIncomingSmsWebhook, sendTestWebhook } = require('./utils/smsWebhook');

// Helper to determine local IP address
function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

const localIp = getLocalIp();

// In-Memory store for active connected Android sockets, pairing tokens, & sent outbox
const phoneSockets = new Map(); // deviceId -> ws
const pendingPairingTokens = new Map(); // token -> { ownerUserId, deviceLabel, createdAt }
const outboxMessages = [];
let roundRobinSimIndex = 0; // Legacy fallback toggle
let roundRobinRouteIndex = 0; // Round-robin across eligible (device, SIM) routes

function getPairingSecret() {
  const rawKey = db.getSetting('api_key', '');
  return String(process.env.JWT_SECRET || rawKey || 'ers_sms_pairing_fallback_secret').trim();
}

function createPairingToken(ownerUserId) {
  const crypto = require('crypto');
  const payload = Buffer.from(JSON.stringify({ u: String(ownerUserId), t: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', getPairingSecret()).update(payload).digest('base64url').slice(0, 24);
  return `dtp_${payload}.${sig}`;
}

function verifyPairingToken(token) {
  try {
    if (!token || typeof token !== 'string' || !token.startsWith('dtp_')) return null;
    const body = token.slice(4);
    const dotIdx = body.lastIndexOf('.');
    if (dotIdx <= 0) return null;
    const payload = body.slice(0, dotIdx);
    const sig = body.slice(dotIdx + 1);
    const crypto = require('crypto');
    const expectedSig = crypto.createHmac('sha256', getPairingSecret()).update(payload).digest('base64url').slice(0, 24);
    if (sig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || !parsed.u) return null;
    // Valid for 24 hours
    if (parsed.t && (Date.now() - Number(parsed.t) > 24 * 60 * 60 * 1000)) return null;
    return String(parsed.u);
  } catch (e) {
    return null;
  }
}

/**
 * Initialize WebSocket server for ERS SMS Gateway Android App
 */
function initSmsWebSocket(server) {
  const wss = new WebSocket.Server({ server });

  wss.on('connection', (ws, req) => {
    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const apiKey = (parsedUrl.searchParams.get('apiKey') || req.headers['x-api-key'] || '').trim();
      const deviceId = (parsedUrl.searchParams.get('deviceId') || req.headers['x-device-id'] || 'android_phone').trim();

      console.log(`[SMS Gateway] Incoming WebSocket connection attempt from device: ${deviceId}`);

      const rawExpectedKey = db.getSetting('api_key');
      const expectedKey = typeof rawExpectedKey === 'string' ? rawExpectedKey.trim() : '';

      const rejectUnauthorized = () => {
        console.warn(`[SMS Gateway] Unauthorized WebSocket connection attempt rejected: device=${deviceId}, keyProvided=${apiKey ? '[REDACTED]' : 'NONE'}`);
        try {
          ws.send(JSON.stringify({ event: 'error', message: 'Unauthorized: Invalid or missing API key' }));
        } catch (e) {}
        ws.close(4401, 'Unauthorized: Invalid or missing API key');
        ws.terminate();
      };

      const finishAuthorizedConnection = (authenticatedOwnerUserId) => {
        ws.ownerUserId = authenticatedOwnerUserId || 'ADMIN';
        ws.deviceId = deviceId;
        phoneSockets.set(deviceId, ws);
        db.setDeviceOnlineStatus(deviceId, true);
        console.log(`[SMS Gateway] Mobile app connected and authenticated successfully! DeviceId: ${deviceId}, Owner: ${ws.ownerUserId}`);

        ws.on('message', async (messageText) => {
          try {
            const msg = JSON.parse(messageText.toString());
            const event = msg.event;
            const data = msg.data || {};

            // 1. Device Registration & SIM info + SIM routing settings from phone
            if (event === 'device_register') {
              const incomingSimSettings = data.simSettings || (
                (data.incomingSim1 !== undefined || data.outgoingSim1 !== undefined || data.incomingSimPreference !== undefined || data.outgoingSimPreference !== undefined)
                  ? data
                  : undefined
              );
              db.upsertDevice({
                deviceId: data.deviceId || deviceId,
                deviceName: data.deviceName || 'Android Device',
                batteryLevel: data.batteryLevel !== undefined ? data.batteryLevel : 100,
                isCharging: !!data.isCharging,
                simCards: data.simCards || [],
                simSettings: incomingSimSettings,
                ownerUserId: authenticatedOwnerUserId || 'ADMIN',
                deviceToken: (apiKey !== expectedKey) ? apiKey : ''
              });
              console.log(`[SMS Gateway] Device registered: ${data.deviceName || deviceId} | SIMs: ${(data.simCards || []).length} | Battery: ${data.batteryLevel}% | Owner: ${authenticatedOwnerUserId}`);

              // Auto-flush any offline queued SMS & Voice Calls strictly for this owner & device
              try {
                for (const item of outboxMessages) {
                  if (item.status === 'QUEUED_OFFLINE' && item.ownerUserId === ws.ownerUserId && (item.deviceId === 'default' || item.deviceId === deviceId)) {
                    const hwSlot = item.dispatchSim ? (item.dispatchSim - 1) : 0;
                    ws.send(JSON.stringify({
                      event: 'send_sms',
                      data: { messageId: item.id, phoneNumber: item.recipient, message: item.message, simSlot: hwSlot }
                    }));
                    item.status = 'DISPATCHED_TO_PHONE';
                    item.deviceId = deviceId;
                  }
                }
              } catch (flushErr) {}
              try {
                const voiceRouter = require('./voiceRouter');
                if (typeof voiceRouter.flushPendingCallsForDevice === 'function') {
                  voiceRouter.flushPendingCallsForDevice(deviceId, ws);
                }
              } catch (vFlushErr) {}
            }

            // 1b. Live SIM routing settings update from mobile app
            else if (event === 'device_settings_update') {
              const updated = db.updateDeviceSimSettings(data.deviceId || deviceId, data.simSettings || data);
              console.log(`[SMS Gateway] SIM settings synced from ${deviceId}: In(S1=${updated.incomingSim1},S2=${updated.incomingSim2}) Out(S1=${updated.outgoingSim1},S2=${updated.outgoingSim2})`);
            }

            // 2. Incoming SMS received by phone
            else if (event === 'incoming_sms') {
              const sender = data.sender || data.from || data.address || data.phoneNumber || data.mobile || 'Unknown';
              const message = data.message || data.body || data.text || data.msg || '';
              const simSlot = data.simSlot !== undefined ? data.simSlot : (data.slot !== undefined ? data.slot : 0);
              const timestamp = data.timestamp || Date.now();

              const regDev = db.getDevice(deviceId);
              if (regDev && regDev.simSettings) {
                const s = regDev.simSettings;
                if (s.autoForwardEnabled === false) return;
                if (Number(simSlot) === 0 && s.incomingSim1 === false) return;
                if (Number(simSlot) === 1 && s.incomingSim2 === false) return;
              }

              if (db.isDuplicateSms(sender, message, 60000, authenticatedOwnerUserId || 'ADMIN')) {
                console.log(`[SMS Gateway] Duplicate SMS skipped from ${sender}`);
                return;
              }

              const smsRecord = db.saveIncomingSms({
                deviceId: deviceId,
                sender,
                message,
                simSlot,
                timestamp,
                ownerUserId: authenticatedOwnerUserId || 'ADMIN'
              });
              console.log(`[SMS Gateway] Received incoming SMS #${smsRecord.id} from ${sender}: "${message.slice(0, 40)}"`);

              processIncomingSmsWebhook(smsRecord).catch(err => {
                console.warn('[SMS Gateway Webhook] Delivery error:', err.message);
              });
            }

            // 3. Outgoing SMS delivery status callback from phone
            else if (event === 'sms_status') {
              console.log(`[SMS Gateway] SMS status update: messageId=${data.messageId}, status=${data.status}`);
              const item = outboxMessages.find(m => String(m.id) === String(data.messageId) && m.ownerUserId === ws.ownerUserId);
              if (item) {
                if (item.status !== 'DELIVERED' || String(data.status).toUpperCase() === 'DELIVERED') {
                  item.status = String(data.status || 'SENT').toUpperCase();
                  item.error = data.error || null;
                }
              }
              try {
                db.updateOutgoingSmsStatus(data.messageId, data.status, data.error || '', ws.ownerUserId);
              } catch (stErr) {}
            }

            // 3b. Calling Gateway live status callback from phone
            else if (event === 'call_status') {
              try {
                const voiceDb = require('./utils/voiceDb');
                voiceDb.upsertCallStatus({ ...data, ownerUserId: authenticatedOwnerUserId || 'ADMIN' });
                console.log(`[Voice Gateway] Call status update: callId=${data.callId}, status=${data.status}, duration=${data.durationSec || 0}s`);
              } catch (vcErr) {
                console.warn('[Voice Gateway] call_status save notice:', vcErr.message);
              }
            }

            // 4. Ping / Pong heartbeat
            else if (event === 'pong') {
              // Heartbeat ack
            }
          } catch (err) {
            console.error('[SMS Gateway] Error parsing socket message:', err.message);
          }
        });

        ws.on('close', () => {
          console.log(`[SMS Gateway] Mobile app disconnected: ${deviceId}`);
          phoneSockets.delete(deviceId);
          db.setDeviceOnlineStatus(deviceId, false);
        });

        ws.on('error', (err) => {
          console.warn(`[SMS Gateway] WebSocket error for ${deviceId}:`, err.message);
        });

        try {
          ws.send(JSON.stringify({ event: 'ping', data: { timestamp: Date.now() } }));
        } catch (e) {}
      };

      // Fail-closed validation: fast synchronous check first
      if (expectedKey && apiKey && apiKey === expectedKey) {
        return finishAuthorizedConnection('ADMIN');
      }
      if (apiKey) {
        const localDev = db.getDeviceByToken(apiKey);
        if (localDev) {
          return finishAuthorizedConnection(localDev.owner_user_id || 'ADMIN');
        }
        if (pendingPairingTokens.has(apiKey)) {
          return finishAuthorizedConnection(pendingPairingTokens.get(apiKey).ownerUserId || 'ADMIN');
        }
        const signedOwner = verifyPairingToken(apiKey);
        if (signedOwner) {
          return finishAuthorizedConnection(signedOwner);
        }
        // Only check PostgreSQL async if a PG pool is actually connected
        try {
          const pgMod = require('./db');
          if (pgMod?.connection?.pool && typeof db.getDeviceByTokenAsync === 'function') {
            return db.getDeviceByTokenAsync(apiKey).then((pgDev) => {
              if (pgDev) {
                finishAuthorizedConnection(pgDev.owner_user_id || 'ADMIN');
              } else {
                rejectUnauthorized();
              }
            }).catch(() => rejectUnauthorized());
          }
        } catch (e) {}
      }

      return rejectUnauthorized();

    } catch (connErr) {
      console.error('[SMS Gateway] Connection error:', connErr.message);
    }
  });

  // Keep-alive ping interval every 25 seconds
  const pingTimer = setInterval(() => {
    for (const [id, ws] of phoneSockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ event: 'ping', data: { timestamp: Date.now() } }));
        } catch (e) {
          phoneSockets.delete(id);
        }
      } else {
        phoneSockets.delete(id);
      }
    }
  }, 25000);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();

  return wss;
}

// 1. GET SMS STATUS METRICS
router.get('/api/sms/status', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;

    const devices = db.getAllDevices(ownerUserId);
    const totalSms = db.getTotalSmsCount ? db.getTotalSmsCount(ownerUserId) : 0;
    const delivered = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('DELIVERED', ownerUserId) : 0;
    const retrying = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('RETRY_SCHEDULED', ownerUserId) : 0;
    const failed = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('FAILED', ownerUserId) : 0;
    const activeDevicesCount = Array.from(phoneSockets.values()).filter(ws => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      return ws.ownerUserId === ownerUserId;
    }).length || devices.filter(d => d.is_online).length;

    let smsPlanInfo = {
      name: isAdmin ? 'Super Admin (Unlimited)' : (req.user.smsPlan || ''),
      expiresAt: req.user.smsPlanExpiresAt || null,
      isLifetime: isAdmin,
      isActive: isAdmin
    };

    if (!isAdmin && req.user.smsPlan) {
      const planDoc = await Plan.findOne({
        service: 'sms',
        $or: [{ name: new RegExp(`^${req.user.smsPlan}$`, 'i') }, { planId: String(req.user.smsPlan).toLowerCase() }]
      }).lean().catch(() => null);
      const expTime = req.user.smsPlanExpiresAt ? new Date(req.user.smsPlanExpiresAt).getTime() : 0;
      const isLifetime = Boolean(
        planDoc?.isUnlimitedValidity ||
        String(planDoc?.dailyLimit || '').trim().toLowerCase() === 'unlimited' ||
        (req.user.smsPlanExpiresAt && new Date(req.user.smsPlanExpiresAt).getFullYear() >= 2090)
      );
      smsPlanInfo = {
        name: req.user.smsPlan,
        expiresAt: req.user.smsPlanExpiresAt || null,
        isLifetime,
        isActive: isLifetime || Boolean(expTime && expTime > Date.now())
      };
    }

    res.json({
      success: true,
      data: {
        totalSms,
        delivered,
        retrying,
        failed,
        activeDevicesCount,
        devicesCount: devices.length,
        smsPlan: smsPlanInfo,
        serverUrl: process.env.APP_URL || `http://${localIp}:${process.env.PORT || 10000}`
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. GET PAIRING QR CODE (Supports ?newDevice=1 for multi-device pairing)
router.get('/api/sms/qr', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const isNewDevice = req.query.newDevice === '1' || req.query.newDevice === 'true';
    const deviceLabel = String(req.query.deviceLabel || '').trim();
    let apiKey = '';

    if (isAdmin) {
      try {
        apiKey = (db.getSetting('api_key') || '').trim();
      } catch (dbErr) {
        console.warn('[SMS Gateway] getSetting notice for QR:', dbErr.message);
      }
    } else {
      // Non-admin: NEVER expose master API key! Provide or create tenant deviceToken
      const userDevices = db.getAllDevices(req.user.userId);
      const existingWithToken = !isNewDevice ? userDevices.find(d => d.device_token && d.device_token.length > 0) : null;
      if (existingWithToken) {
        apiKey = existingWithToken.device_token;
      } else {
        apiKey = createPairingToken(req.user.userId);
        pendingPairingTokens.set(apiKey, {
          ownerUserId: req.user.userId,
          deviceLabel,
          createdAt: Date.now()
        });
        // Prune stale pairing tokens older than 24h
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const [k, v] of pendingPairingTokens.entries()) {
          if (v.createdAt < cutoff) pendingPairingTokens.delete(k);
        }
      }
    }

    const port = process.env.PORT || 10000;
    const resolvedLocalIp = getLocalIp();

    // Mobile phones cannot connect to 'localhost' or '127.0.0.1' (localhost on phone refers to phone itself).
    // Prefer external APP_URL if not localhost; else request host if not localhost; otherwise local LAN IP.
    const reqHost = req.get('host') || '';
    const isLocal = reqHost.includes('localhost') || reqHost.includes('127.0.0.1') || reqHost.startsWith('192.168.') || reqHost.startsWith('10.');
    const reqProtocol = (!isLocal) ? 'https' : (req.headers['x-forwarded-proto'] || req.protocol || 'http');
    let serverUrl = '';

    if (process.env.APP_URL && !process.env.APP_URL.includes('localhost') && !process.env.APP_URL.includes('127.0.0.1')) {
      serverUrl = process.env.APP_URL.trim().replace(/\/$/, '');
    } else if (reqHost && !isLocal) {
      serverUrl = `https://${reqHost}`;
    } else if (reqHost && !reqHost.includes('localhost') && !reqHost.includes('127.0.0.1')) {
      serverUrl = `${reqProtocol}://${reqHost}`;
    } else {
      serverUrl = `http://${resolvedLocalIp}:${port}`;
    }

    // Auto-normalize Render subdomain if broken multi-dot host was provided or scanned
    if (serverUrl.includes('services.ers-new.onrender.com') || serverUrl.includes('services-ers-new.onrender.com')) {
      serverUrl = 'https://services-ers.onrender.com';
    }

    const qrData = JSON.stringify({
      serverUrl,
      apiKey,
      ...(deviceLabel ? { deviceLabel } : {})
    });

    const qrCodeDataUrl = await QRCode.toDataURL(qrData, {
      width: 280,
      margin: 2,
      color: { dark: '#0284C7', light: '#FFFFFF' }
    });

    res.json({
      success: true,
      qrCode: qrCodeDataUrl,
      serverUrl,
      localIp: resolvedLocalIp,
      apiKey: apiKey
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3. GET CONNECTED DEVICES
router.get('/api/sms/devices', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;
    const devices = db.getAllDevices(ownerUserId).map(d => {
      const ws = phoneSockets.get(d.device_id);
      const liveOnline = Boolean(ws && ws.readyState === WebSocket.OPEN && ws.ownerUserId === ownerUserId);
      return { ...d, is_online: liveOnline ? 1 : 0 };
    });
    res.json({ success: true, devices });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3b. REGISTER DEVICE VIA HTTP POST (Requires Valid apiKey or User Token)
router.post('/api/sms/devices/register', async (req, res) => {
  try {
    const rawApiKey = req.headers['x-api-key'] || req.query.apiKey || req.body?.apiKey;
    const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
    const rawExpectedKey = db.getSetting('api_key');
    const expectedKey = typeof rawExpectedKey === 'string' ? rawExpectedKey.trim() : '';

    let authorized = false;
    let ownerUserId = 'ADMIN';

    if (expectedKey && apiKey && apiKey === expectedKey) {
      authorized = true;
      ownerUserId = 'ADMIN';
    } else if (apiKey) {
      const dev = await db.getDeviceByTokenAsync(apiKey);
      if (dev) {
        authorized = true;
        ownerUserId = dev.owner_user_id || 'ADMIN';
      } else if (pendingPairingTokens.has(apiKey)) {
        authorized = true;
        ownerUserId = pendingPairingTokens.get(apiKey).ownerUserId || 'ADMIN';
      } else {
        const signedOwner = verifyPairingToken(apiKey);
        if (signedOwner) {
          authorized = true;
          ownerUserId = signedOwner;
        }
      }
    }

    if (!authorized) {
      const user = await resolveSmsUser(req);
      if (user) {
        authorized = true;
        ownerUserId = user.userId || 'ADMIN';
      }
    }

    if (!authorized) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Valid apiKey or authentication token required.' });
    }

    const data = req.body || {};
    const devId = data.deviceId || req.headers['x-device-id'] || 'android_phone';
    const incomingSimSettings = data.simSettings || (
      (data.incomingSim1 !== undefined || data.outgoingSim1 !== undefined || data.incomingSimPreference !== undefined || data.outgoingSimPreference !== undefined)
        ? data
        : undefined
    );
    db.upsertDevice({
      deviceId: devId,
      deviceName: data.deviceName || 'Android Device',
      batteryLevel: data.batteryLevel !== undefined ? Number(data.batteryLevel) : 100,
      isCharging: !!data.isCharging,
      simCards: data.simCards || [],
      simSettings: incomingSimSettings,
      ownerUserId: ownerUserId,
      deviceToken: (apiKey && apiKey !== expectedKey) ? apiKey : ''
    });
    db.setDeviceOnlineStatus(devId, true);
    res.json({ success: true, message: 'Device registered successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 3c. DELETE CONNECTED DEVICE (Owner-scoped)
router.delete('/api/sms/devices/:deviceId', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;
    const { deviceId } = req.params;

    const liveWs = phoneSockets.get(deviceId);
    if (liveWs && liveWs.ownerUserId === ownerUserId) {
      try { liveWs.close(1000, 'Device removed from dashboard'); } catch (e) {}
      phoneSockets.delete(deviceId);
    }

    const removed = db.deleteDevice(deviceId, ownerUserId);
    if (!removed) {
      return res.status(404).json({ success: false, message: 'Device not found or unauthorized.' });
    }
    res.json({ success: true, message: 'Device removed successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. UPDATE DEVICE CONFIG (Strictly Owner-Scoped)
router.post('/api/sms/devices/:deviceId/config', authRequired, (req, res) => {
  try {
    const { deviceId } = req.params;
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;
    const existing = db.getDevice(deviceId);
    if (!existing || existing.owner_user_id !== ownerUserId) {
      return res.status(403).json({ success: false, message: 'Unauthorized: You can only configure your own device.' });
    }
    const { webhookUrl, senderWhitelist } = req.body;
    db.updateDeviceConfig(deviceId, webhookUrl, senderWhitelist);
    res.json({ success: true, message: 'Device configuration updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 5. GET / POST SETTINGS
router.get('/api/sms/settings', authRequired, adminRequired, (req, res) => {
  try {
    const settings = db.getAllSettings();
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/sms/settings', authRequired, adminRequired, (req, res) => {
  try {
    const { apiKey, defaultWebhookUrl, defaultSenderWhitelist, retentionHours } = req.body;
    if (apiKey) db.setSetting('api_key', apiKey.trim());
    if (defaultWebhookUrl !== undefined) db.setSetting('default_webhook_url', defaultWebhookUrl.trim());
    if (defaultSenderWhitelist !== undefined) db.setSetting('default_sender_whitelist', defaultSenderWhitelist.trim());
    if (retentionHours) db.setSetting('retention_hours', String(retentionHours));

    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 5b. PER-USER SMS DATA RETENTION SETTINGS (0 = Unlimited / Never Auto-Delete)
router.get('/api/sms/user-settings', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;
    const settings = await db.getUserSmsSettingsAsync(ownerUserId);
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/api/sms/user-settings', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;
    const rawDays = req.body?.retentionDays;
    const days = (rawDays === '' || rawDays === null || rawDays === undefined) ? 0 : Math.max(0, Math.min(3650, parseInt(rawDays, 10) || 0));

    const settings = db.setUserSmsSettings(ownerUserId, days);
    let deletedCount = 0;
    if (days > 0) {
      deletedCount = await db.cleanupPerUserData(ownerUserId).catch(() => 0);
    }

    res.json({
      success: true,
      settings,
      deletedCount,
      message: days > 0
        ? `Settings saved! अब केवल आपके अकाउंट का ${days} दिन से पुराना SMS डेटा ऑटो-डिलीट होगा।`
        : 'Settings saved! अब आपका SMS डेटा Unlimited (कभी डिलीट नहीं) रहेगा।'
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Run per-user auto-deletion every 1 hour (only affects users who saved retentionDays > 0)
const smsRetentionTimer = setInterval(() => {
  db.cleanupPerUserData().catch(() => {});
}, 60 * 60 * 1000);
if (typeof smsRetentionTimer.unref === 'function') smsRetentionTimer.unref();

// 6. TEST WEBHOOK
router.post('/api/sms/webhook/test', authRequired, async (req, res) => {
  try {
    const { targetUrl, apiKey } = req.body;
    const url = targetUrl || db.getSetting('default_webhook_url');
    if (!url) {
      return res.status(400).json({ success: false, message: 'Webhook URL provide karein.' });
    }

    const result = await sendTestWebhook(url, apiKey);
    res.json({ success: result.success, result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 7. GET INCOMING SMS MESSAGES
router.get('/api/sms/messages', authRequired, (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const sender = req.query.sender || '';
    const deviceId = req.query.deviceId || '';

    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;

    const messages = db.getSmsList({ limit, offset, sender, deviceId, ownerUserId });
    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 8. GET WEBHOOK DELIVERIES
router.get('/api/sms/webhook-deliveries', authRequired, (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const status = req.query.status || '';

    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? 'ADMIN' : req.user.userId;

    const deliveries = db.getRecentDeliveries({ limit, offset, status, ownerUserId });
    res.json({ success: true, deliveries });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 9. INCOMING SMS ENDPOINTS (SUPPORTS /inbox, /api/inbox, /api/sms/inbox, /api/sms/incoming)
router.post(['/inbox', '/api/inbox', '/api/sms/inbox', '/api/sms/incoming'], async (req, res) => {
  try {
    const rawExpectedApiKey = db.getSetting('api_key');
    const expectedApiKey = typeof rawExpectedApiKey === 'string' ? rawExpectedApiKey.trim() : '';

    const rawItems = Array.isArray(req.body) 
      ? req.body 
      : (Array.isArray(req.body?.messages) ? req.body.messages : [req.body]);

    const hasEncryptedPayload = rawItems.some(i => i && i.payload);
    let authenticatedUser = null;

    if (hasEncryptedPayload) {
      if (!expectedApiKey) {
        return res.status(401).json({ success: false, message: 'Unauthorized: Gateway encryption key is not configured.' });
      }
    } else {
      authenticatedUser = await resolveSmsUser(req);
      if (!authenticatedUser) {
        return res.status(401).json({ success: false, message: 'Unauthorized: Valid apiKey or authentication token required.' });
      }
    }

    const savedRecords = [];

    for (const item of rawItems) {
      if (!item) continue;
      let rawSender = null;
      let rawMessage = null;

      if (item.payload) {
        let dec = null;
        try {
          dec = decryptPayload(item.payload, expectedApiKey);
        } catch (e) {
          dec = null;
        }
        if (!dec || (!dec.sender && !dec.from && !dec.phoneNumber && !dec.address) || (!dec.message && !dec.content && !dec.body && !dec.text && !dec.msg)) {
          return res.status(401).json({ success: false, message: 'Unauthorized: Payload decryption failed or payload is tampered/invalid.' });
        }
        rawSender = dec.sender || dec.from || dec.phoneNumber || dec.address;
        rawMessage = dec.message || dec.content || dec.body || dec.text || dec.msg;
      } else {
        rawSender = item.sender || item.from || item.address || item.phoneNumber || item.mobile;
        rawMessage = item.content || item.message || item.body || item.text || item.msg;
      }

      const rawSlot = item.simSlot !== undefined 
        ? item.simSlot 
        : (item.simNumber !== undefined ? Math.max(0, parseInt(item.simNumber) - 1) : (item.slot !== undefined ? item.slot : 0));
      const rawTs = item.createdAt ? new Date(item.createdAt).getTime() : (item.timestamp || Date.now());
      const devId = item.deviceId || req.body.deviceId || 'android_device';

      if (!rawSender || !rawMessage) continue;

      const senderStr = String(rawSender).trim();
      const messageStr = String(rawMessage).trim();

      const ownerUserId = (authenticatedUser && authenticatedUser.userId) ? authenticatedUser.userId : 'ADMIN';

      // Duplicate check within 60s (scoped strictly to ownerUserId)
      if (db.isDuplicateSms(senderStr, messageStr, 60000, ownerUserId)) {
        continue;
      }

      const saved = db.saveIncomingSms({
        deviceId: devId,
        sender: senderStr,
        message: messageStr,
        simSlot: parseInt(rawSlot) || 0,
        timestamp: Number(rawTs) || Date.now(),
        ownerUserId
      });

      savedRecords.push(saved);

      // Auto-dispatch webhook in background
      processIncomingSmsWebhook(saved).catch(err => {
        console.warn('[SMS Webhook] Background error:', err.message);
      });
    }

    res.json({ 
      success: true, 
      processedCount: savedRecords.length, 
      messages: savedRecords 
    });
  } catch (err) {
    console.error('[SMS Incoming Error]:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Helper to authenticate SMS API requests via Bearer token, ?token=, x-api-token, or gateway apiKey
async function resolveSmsUser(req) {
  if (req.user) return req.user;

  let token = String(
    req.query.token || 
    req.body?.token || 
    req.headers['x-api-token'] || 
    (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : '') ||
    (req.cookies && req.cookies.wa_login ? req.cookies.wa_login : '') ||
    ''
  ).trim();

  if (!token && req.headers.cookie) {
    const match = req.headers.cookie.match(/(?:^|;\s*)wa_login=([^;]+)/);
    if (match) token = decodeURIComponent(match[1]).trim();
  }

  const apiKey = String(
    req.query.apiKey || 
    req.query.api_key || 
    req.body?.apiKey || 
    req.body?.api_key || 
    req.headers['x-api-key'] || 
    ''
  ).trim();

  if (token) {
    const { getCandidateTokens, authenticateToken } = require('./auth');
    if (typeof authenticateToken === 'function') {
      const jwtUser = await authenticateToken(token).catch(() => null);
      if (jwtUser) return jwtUser;
    }
    const candidateTokens = getCandidateTokens(token);
    const crypto = require('crypto');
    for (const cand of candidateTokens) {
      let u = await User.findOne({ apiToken: cand });
      if (!u) {
        try {
          const tokenHash = crypto.createHash('sha256').update(cand).digest('hex');
          u = await User.findOne({ $or: [{ apiTokenHash: tokenHash }, { apiToken: cand }] });
        } catch (hashErr) {}
      }
      if (u) return u;
    }
  }

  // Support Master / Gateway API Key
  const rawExpectedApiKey = db.getSetting('api_key');
  const expectedApiKey = typeof rawExpectedApiKey === 'string' ? rawExpectedApiKey.trim() : '';
  if (apiKey && expectedApiKey && apiKey === expectedApiKey) {
    return { userId: 'ADMIN', role: 'admin', username: 'gateway_admin', smsPlan: 'SMS Business Pro' };
  }

  // Support Device Token
  if (apiKey) {
    const dev = db.getDeviceByToken(apiKey);
    if (dev) {
      return {
        userId: dev.owner_user_id || 'ADMIN',
        role: (dev.owner_user_id && dev.owner_user_id !== 'ADMIN') ? 'user' : 'admin',
        username: `device_${dev.device_id}`,
        deviceId: dev.device_id
      };
    }
  }

  return null;
}

// 10. SEND SMS OUTBOX (SUPPORTS BOTH GET & POST ON /api/sms/send, /send-sms, /api/send-sms)
async function handleSendSms(req, res) {
  try {
    // 0. Enforce Global IP Whitelist from API Setting (if configured)
    const { getApiIpSetting, getClientIp, isClientIpAllowed } = require('./auth');
    const apiIpSetting = await getApiIpSetting().catch(() => ({}));
    const clientIp = getClientIp(req);
    if (apiIpSetting?.allowedIp && !isClientIpAllowed(clientIp, apiIpSetting.allowedIp)) {
      console.warn(`[SMS Gateway /send] Forbidden: Client IP '${clientIp}' is not whitelisted in API settings (Allowed: ${apiIpSetting.allowedIp})`);
      return res.status(403).json({
        success: false,
        status: false,
        message: `Forbidden: Client IP address (${clientIp}) is not whitelisted in API settings.`
      });
    }

    const recipient = String(
      req.query.recipient || req.query.to || req.query.mobile || req.query.number || req.query.phone ||
      req.body?.recipient || req.body?.to || req.body?.mobile || req.body?.number || req.body?.phone || ''
    ).trim();

    const rawMessage = req.query.message !== undefined ? req.query.message :
      (req.query.text !== undefined ? req.query.text :
      (req.query.msg !== undefined ? req.query.msg :
      (req.body?.message !== undefined ? req.body?.message :
      (req.body?.text !== undefined ? req.body?.text : req.body?.msg))));
    const message = (rawMessage !== undefined && rawMessage !== null) ? String(rawMessage).trim() : '';

    // simSlot: 0 = 1 by 1 from both SIM (Round Robin), 1 = SIM 1, 2 = SIM 2 (default: 0)
    const rawSim = req.query.simSlot !== undefined ? req.query.simSlot :
      (req.query.sim !== undefined ? req.query.sim :
      (req.query.slot !== undefined ? req.query.slot :
      (req.body?.simSlot !== undefined ? req.body?.simSlot :
      (req.body?.sim !== undefined ? req.body?.sim :
      (req.body?.slot !== undefined ? req.body?.slot : 0)))));

    const parsedSim = parseInt(rawSim, 10);
    const requestedSimSlot = isNaN(parsedSim) ? 0 : parsedSim;

    let targetHardwareSimSlot = 0; // 0 for SIM 1, 1 for SIM 2
    let simSelectionDesc = '';

    if (requestedSimSlot === 1) {
      targetHardwareSimSlot = 0; // Force SIM 1
      simSelectionDesc = 'SIM 1';
    } else if (requestedSimSlot === 2) {
      targetHardwareSimSlot = 1; // Force SIM 2
      simSelectionDesc = 'SIM 2';
    } else {
      // 0 = 1 by 1 from both SIM (Round Robin alternate)
      targetHardwareSimSlot = roundRobinSimIndex;
      simSelectionDesc = `1 by 1 Alternate (${roundRobinSimIndex === 0 ? 'SIM 1' : 'SIM 2'})`;
      roundRobinSimIndex = roundRobinSimIndex === 0 ? 1 : 0; // Toggle for next message
    }

    const deviceId = req.query.deviceId || req.body?.deviceId;

    const user = await resolveSmsUser(req);
    if (!user) {
      return res.status(401).json({
        success: false,
        status: false,
        message: "प्रमाणीकरण विफल: मान्य 'token' या 'apiKey' आवश्यक है (Authentication failed: valid 'token' or 'apiKey' required)."
      });
    }

    if (!recipient || !message) {
      return res.status(400).json({
        success: false,
        status: false,
        message: "Mobile number ('recipient') और message body ('message') आवश्यक है।"
      });
    }

    let isUnlimitedSmsPlan = false;
    if (user.role !== 'admin' && String(user.userId).toUpperCase() !== 'ADMIN') {
      const { consumeServiceDemoHit, isUserServiceOnDemo } = require('./auth');
      const isSmsDemo = isUserServiceOnDemo(user, 'sms');
      const smsOv = user.demoOverrides?.sms;
      const isTillHits = isSmsDemo && smsOv?.validityMode === 'till_hits';
      const planDoc = user.smsPlan
        ? await Plan.findOne({
            service: 'sms',
            $or: [{ name: new RegExp(`^${user.smsPlan}$`, 'i') }, { planId: String(user.smsPlan).toLowerCase() }]
          })
        : null;
      isUnlimitedSmsPlan = Boolean(
        !isSmsDemo && planDoc && (
          planDoc.isUnlimitedValidity === true ||
          String(planDoc.dailyLimit || '').trim().toLowerCase() === 'unlimited'
        )
      );
      const expTime = user.smsPlanExpiresAt ? new Date(user.smsPlanExpiresAt).getTime() : 0;
      const isSmsPlanActive = Boolean(
        user.smsPlan &&
        (isUnlimitedSmsPlan || (isTillHits ? (!expTime || expTime > Date.now()) : (expTime && expTime > Date.now())))
      );
      if (!isSmsPlanActive) {
        return res.status(403).json({
          success: false,
          status: false,
          code: 'SMS_PLAN_REQUIRED',
          message: 'आपका SMS प्लान सक्रिय नहीं है या समाप्त हो चुका है। कृपया SMS प्लान सब्सक्राइब करें या 1-Time फ्री डेमो एक्टिवेट करें।'
        });
      }
      if (planDoc && planDoc.outgoingAllowed === false) {
        return res.status(403).json({
          success: false,
          status: false,
          message: 'Outgoing SMS आपके वर्तमान प्लान में अनुमत नहीं है (Invalid Plan: Outgoing SMS not allowed)। कृपया प्लान अपग्रेड करें।'
        });
      }
      if (isSmsDemo) {
        const demoHit = await consumeServiceDemoHit(user, 'sms', 1);
        if (!demoHit.allowed) {
          return res.status(403).json({
            success: false,
            status: false,
            code: demoHit.code || 'DEMO_HITS_EXHAUSTED',
            message: demoHit.message || 'आपके SMS डेमो हिट्स समाप्त हो चुके हैं। कृपया प्लान अपग्रेड करें।'
          });
        }
      }
    }

    const messageId = 'msg_' + Date.now();
    const isAdminUser = user.role === 'admin' || String(user.userId).toUpperCase() === 'ADMIN';
    const ownerUserId = isAdminUser ? 'ADMIN' : (user.userId || '');

    // Tenant isolation + Per-device Outgoing SIM Routing
    const eligibleSockets = Array.from(phoneSockets.values()).filter(ws => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      return ws.ownerUserId === ownerUserId;
    });

    const getDeviceOutCaps = (devId) => {
      const dev = db.getDevice(devId);
      const s = dev?.simSettings || {};
      return {
        allowSim1: s.outgoingSim1 !== false,
        allowSim2: s.outgoingSim2 !== false,
        deviceName: dev?.device_name || devId
      };
    };

    let targetSocket = null;
    let routedHardwareSlot = targetHardwareSimSlot;
    let routedSimDesc = simSelectionDesc;
    let routedDeviceId = deviceId || 'default';

    const DAILY_LIMIT = isUnlimitedSmsPlan ? Number.MAX_SAFE_INTEGER : (db.DAILY_SIM_SMS_LIMIT || 100);

    if (deviceId) {
      const specificWs = phoneSockets.get(deviceId);
      if (specificWs && specificWs.readyState === WebSocket.OPEN && specificWs.ownerUserId === ownerUserId) {
        const caps = getDeviceOutCaps(deviceId);
        if (requestedSimSlot === 1 && !caps.allowSim1) {
          return res.status(400).json({
            success: false,
            status: false,
            code: 'OUTGOING_SIM_DISABLED',
            message: `Device "${caps.deviceName}" ke Mobile App me SIM 1 Outgoing SMS band (OFF) hai.`
          });
        }
        if (requestedSimSlot === 2 && !caps.allowSim2) {
          return res.status(400).json({
            success: false,
            status: false,
            code: 'OUTGOING_SIM_DISABLED',
            message: `Device "${caps.deviceName}" ke Mobile App me SIM 2 Outgoing SMS band (OFF) hai.`
          });
        }
        const sim1Used = db.getDailySimSentCount(deviceId, 1);
        const sim2Used = db.getDailySimSentCount(deviceId, 2);
        if (requestedSimSlot === 1 && sim1Used >= DAILY_LIMIT) {
          return res.status(429).json({
            success: false,
            status: false,
            code: 'DAILY_SMS_LIMIT_EXCEEDED',
            message: `daily SMS limit exceeded (Device "${caps.deviceName}" SIM 1: ${sim1Used}/${DAILY_LIMIT} today).`
          });
        }
        if (requestedSimSlot === 2 && sim2Used >= DAILY_LIMIT) {
          return res.status(429).json({
            success: false,
            status: false,
            code: 'DAILY_SMS_LIMIT_EXCEEDED',
            message: `daily SMS limit exceeded (Device "${caps.deviceName}" SIM 2: ${sim2Used}/${DAILY_LIMIT} today).`
          });
        }
        if (requestedSimSlot === 0) {
          if (!caps.allowSim1 && !caps.allowSim2) {
            return res.status(400).json({
              success: false,
              status: false,
              code: 'OUTGOING_SIM_DISABLED',
              message: `Device "${caps.deviceName}" ke Mobile App me Outgoing SMS band (OFF) hai.`
            });
          }
          const sim1Avail = caps.allowSim1 && sim1Used < DAILY_LIMIT;
          const sim2Avail = caps.allowSim2 && sim2Used < DAILY_LIMIT;
          if (!sim1Avail && !sim2Avail) {
            return res.status(429).json({
              success: false,
              status: false,
              code: 'DAILY_SMS_LIMIT_EXCEEDED',
              message: `daily SMS limit exceeded (Device "${caps.deviceName}": ${DAILY_LIMIT} SMS/day per SIM limit reached).`
            });
          }
          if (sim1Avail && !sim2Avail) {
            routedHardwareSlot = 0;
            routedSimDesc = 'SIM 1 (Device Allowed)';
          } else if (!sim1Avail && sim2Avail) {
            routedHardwareSlot = 1;
            routedSimDesc = 'SIM 2 (Device Allowed)';
          } else {
            // Both available: respect round-robin
            if (routedHardwareSlot === 0 && !sim1Avail) routedHardwareSlot = 1;
            if (routedHardwareSlot === 1 && !sim2Avail) routedHardwareSlot = 0;
          }
        }
        targetSocket = specificWs;
        routedDeviceId = specificWs.deviceId;
      }
    } else if (eligibleSockets.length > 0) {
      // Build list of all enabled (socket, hardwareSlot) routes across connected devices
      const routes = [];
      for (const ws of eligibleSockets) {
        const caps = getDeviceOutCaps(ws.deviceId);
        if (requestedSimSlot === 1) {
          if (caps.allowSim1) routes.push({ ws, slot: 0, desc: `SIM 1 (${caps.deviceName})` });
        } else if (requestedSimSlot === 2) {
          if (caps.allowSim2) routes.push({ ws, slot: 1, desc: `SIM 2 (${caps.deviceName})` });
        } else {
          if (caps.allowSim1) routes.push({ ws, slot: 0, desc: `Auto SIM 1 (${caps.deviceName})` });
          if (caps.allowSim2) routes.push({ ws, slot: 1, desc: `Auto SIM 2 (${caps.deviceName})` });
        }
      }

      if (routes.length === 0) {
        return res.status(400).json({
          success: false,
          status: false,
          code: 'NO_OUTGOING_SIM_ENABLED',
          message: requestedSimSlot === 0
            ? 'Kisi bhi connected mobile device me Outgoing SMS enable nahi hai (App Settings me SIM 1 ya SIM 2 Outgoing ON karein).'
            : `Kisi bhi connected mobile device me SIM ${requestedSimSlot} Outgoing SMS enable nahi hai.`
        });
      }

      // Filter out SIMs that have already reached today's 100 SMS daily limit
      const availableRoutes = routes.filter(r => db.getDailySimSentCount(r.ws.deviceId, r.slot + 1) < DAILY_LIMIT);
      if (availableRoutes.length === 0) {
        return res.status(429).json({
          success: false,
          status: false,
          code: 'DAILY_SMS_LIMIT_EXCEEDED',
          message: `daily SMS limit exceeded (Every connected SIM has reached the ${DAILY_LIMIT} SMS/day limit. Counter resets at 12:00 AM).`
        });
      }

      const chosen = availableRoutes[roundRobinRouteIndex % availableRoutes.length];
      roundRobinRouteIndex = (roundRobinRouteIndex + 1) % availableRoutes.length;
      targetSocket = chosen.ws;
      routedHardwareSlot = chosen.slot;
      routedSimDesc = chosen.desc;
      routedDeviceId = chosen.ws.deviceId;
    }

    if (!targetSocket) {
      return res.status(400).json({
        success: false,
        status: false,
        code: 'NO_DEVICE_CONNECTED',
        message: 'No connected mobile SMS device found for your account. कृपया पहले Mobile App से QR कोड स्कैन करके अपना डिवाइस कनेक्ट करें।'
      });
    }

    const outboxItem = {
      id: messageId,
      ownerUserId: ownerUserId,
      recipient: recipient,
      message: message,
      simSlot: requestedSimSlot,
      dispatchSim: routedHardwareSlot + 1,
      simSelection: routedSimDesc,
      deviceId: routedDeviceId,
      status: 'QUEUED',
      createdAt: formatISTDate(Date.now())
    };

    try {
      targetSocket.send(JSON.stringify({
        event: 'send_sms',
        data: {
          messageId: messageId,
          phoneNumber: outboxItem.recipient,
          message: outboxItem.message,
          simSlot: routedHardwareSlot // Hardware slot: 0 for SIM 1, 1 for SIM 2
        }
      }));
      outboxItem.status = 'DISPATCHED_TO_PHONE';
      console.log(`[SMS Gateway] Dispatched SMS ${messageId} to connected Android phone (${outboxItem.deviceId}) via hardware slot ${routedHardwareSlot} (${routedSimDesc}) [Owner: ${ownerUserId}]`);
    } catch (sendErr) {
      console.warn('[SMS Gateway] Failed sending to phone socket:', sendErr.message);
      return res.status(500).json({
        success: false,
        status: false,
        code: 'DEVICE_SEND_FAILED',
        message: 'Failed to send SMS command to connected device: ' + sendErr.message
      });
    }

    outboxMessages.unshift(outboxItem);
    if (outboxMessages.length > 200) outboxMessages.pop();

    try {
      const devInfo = db.getDevice(routedDeviceId);
      db.saveOutgoingSms({
        id: messageId,
        ownerUserId,
        deviceId: routedDeviceId,
        deviceName: devInfo?.device_name || routedDeviceId,
        recipient,
        message,
        simSlot: routedHardwareSlot + 1,
        status: outboxItem.status
      });
    } catch (dbOutErr) {
      console.warn('[SMS Gateway] saveOutgoingSms notice:', dbOutErr.message);
    }

    res.json({
      success: true,
      status: true,
      message: `SMS sent to ${recipient} (SIM ${routedHardwareSlot + 1})`,
      messageId,
      recipient,
      dispatchSim: routedHardwareSlot + 1,
      deviceId: outboxItem.deviceId
    });
  } catch (err) {
    res.status(500).json({ success: false, status: false, message: err.message });
  }
}

router.get(['/api/sms/send', '/send-sms', '/api/send-sms'], handleSendSms);
router.post(['/api/sms/send', '/send-sms', '/api/send-sms'], handleSendSms);

router.get('/api/sms/outbox', authRequired, (req, res) => {
  const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
  const targetOwner = isAdmin ? 'ADMIN' : req.user.userId;
  const persisted = db.getOutgoingSmsList({ ownerUserId: targetOwner, limit: 200 });
  const mapped = persisted.map(r => ({
    id: r.id,
    ownerUserId: r.owner_user_id,
    recipient: r.recipient,
    message: r.message,
    simSlot: r.sim_slot,
    dispatchSim: r.sim_slot,
    deviceId: r.device_id,
    deviceName: r.device_name,
    status: r.status,
    error: r.error_message || null,
    createdAt: r.created_at_ist
  }));
  res.json({ success: true, outbox: mapped });
});

router.get('/api/sms/reports', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const targetOwner = isAdmin ? 'ADMIN' : req.user.userId;
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 200)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const recipient = String(req.query.recipient || '').trim();
    const simSlot = req.query.simSlot !== undefined ? String(req.query.simSlot) : '';
    const status = String(req.query.status || '').trim();
    const fromDate = String(req.query.fromDate || '').trim();
    const toDate = String(req.query.toDate || '').trim();

    const dateIst = db.getTodayDateIST();
    // Backfill any in-memory outbox items for this owner into persistent storage if not yet saved
    for (const m of outboxMessages) {
      if (m.ownerUserId === targetOwner) {
        try {
          const existingRow = db.db.prepare('SELECT id FROM sms_outbox WHERE id = ?').get(String(m.id));
          if (!existingRow) {
            db.saveOutgoingSms({
              id: m.id,
              ownerUserId: targetOwner,
              deviceId: m.deviceId || '',
              deviceName: m.deviceName || m.deviceId || '',
              recipient: m.recipient || '',
              message: m.message || '',
              simSlot: m.dispatchSim || m.simSlot || 1,
              status: m.status || 'DISPATCHED_TO_PHONE',
              error: m.error || ''
            });
          }
        } catch (e) {}
      }
    }

    const reports = await db.getOutgoingSmsListAsync({ ownerUserId: targetOwner, limit, offset, recipient, simSlot, status, fromDate, toDate });
    const simCounters = db.getDailySimCounters(targetOwner, dateIst);

    res.json({
      success: true,
      dateIst,
      dailyLimitPerSim: db.DAILY_SIM_SMS_LIMIT || 100,
      simCounters,
      reports
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Download ERS SMS Gateway Android APK
const path = require('path');
const fs = require('fs');

// App Version & In-App Auto-Update Check Endpoint
router.get(['/api/sms/version', '/api/sms/app-version'], (req, res) => {
  res.json({
    success: true,
    versionCode: 7,
    versionName: '2.4.0',
    appName: 'ERS mobile SMS',
    apkUrl: '/download/ERS-SMS-Gateway.apk',
    downloadUrl: `${req.protocol}://${req.get('host')}/download/ERS-SMS-Gateway.apk`,
    minVersionCode: 1,
    mandatory: false,
    releaseDate: '2026-12-29',
    releaseNotes: '• New ERS MSG ZONE 3D Logo & Light Web-Panel Theme\n• Instant Connected Status (No repeated Connecting flash)\n• 1-Click SMS Permission Assistant & Auto-Update'
  });
});

router.get(['/api/sms/download-apk', '/download/ERS-SMS-Gateway.apk'], (req, res) => {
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

  res.status(404).json({ success: false, message: 'ERS-SMS-Gateway.apk file not found on server.' });
});

// Send ERS SMS Gateway APK directly to user's WhatsApp via Admin WhatsApp session
router.post('/api/sms/send-apk-whatsapp', authRequired, async (req, res) => {
  try {
    const rawMobile = String(req.body?.mobile || req.body?.number || req.body?.phone || '').replace(/\D/g, '');
    const digits10 = rawMobile.slice(-10);
    if (digits10.length !== 10 || !/^[6-9]\d{9}$/.test(digits10)) {
      return res.status(400).json({
        success: false,
        message: 'कृपया सही 10 अंकों का WhatsApp मोबाइल नंबर दर्ज करें।'
      });
    }

    const possiblePaths = [
      path.join(__dirname, 'whatsapp-dashboard', 'public', 'downloads', 'ERS-SMS-Gateway.apk'),
      path.join(__dirname, 'whatsapp-dashboard', 'dist', 'downloads', 'ERS-SMS-Gateway.apk'),
      path.join(__dirname, 'mobile SMS app', 'ERS-SMS-Gateway.apk')
    ];
    let apkPathFound = null;
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        apkPathFound = p;
        break;
      }
    }
    if (!apkPathFound) {
      return res.status(404).json({ success: false, message: 'ERS-SMS-Gateway.apk file not found on server.' });
    }

    const indexMod = require('./index');
    const adminSock = typeof indexMod.getActiveAdminSocket === 'function' ? indexMod.getActiveAdminSocket() : null;
    if (!adminSock || !adminSock.user?.id) {
      return res.status(503).json({
        success: false,
        message: 'Admin WhatsApp अभी कनेक्टेड नहीं है। कृपया Download APK बटन से सीधे डाउनलोड करें।'
      });
    }

    const jid = `91${digits10}@s.whatsapp.net`;
    const apkBuffer = fs.readFileSync(apkPathFound);
    await adminSock.sendMessage(jid, {
      document: apkBuffer,
      mimetype: 'application/vnd.android.package-archive',
      fileName: 'ERS-SMS-Gateway.apk',
      caption: '📲 ERS mobile SMS Gateway APK (v2.2.0)\nइसे इंस्टॉल करके अपने डैशबोर्ड से QR कोड स्कैन करें।'
    });

    return res.json({
      success: true,
      message: `APK फ़ाइल WhatsApp नंबर ${digits10} पर सफलतापूर्वक भेज दी गई है!`
    });
  } catch (err) {
    console.error('[SMS Send APK WhatsApp Error]:', err.message);
    return res.status(500).json({
      success: false,
      message: 'WhatsApp पर APK भेजने में त्रुटि: ' + err.message
    });
  }
});

router.initSmsWebSocket = initSmsWebSocket;
router.phoneSockets = phoneSockets;
router.createPairingToken = createPairingToken;
router.verifyPairingToken = verifyPairingToken;

module.exports = router;

