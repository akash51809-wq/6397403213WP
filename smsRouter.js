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

// In-Memory store for active connected Android sockets & sent outbox
const phoneSockets = new Map(); // deviceId -> ws
const outboxMessages = [];
let roundRobinSimIndex = 0; // Alternates between 0 (SIM 1) and 1 (SIM 2) when simSlot=0 (1 by 1 from both SIM)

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

      let authenticatedOwnerUserId = null;
      let isAuthenticated = false;

      // Fail-closed validation: both expectedKey and client apiKey must be non-empty and match for master key
      if (expectedKey && apiKey && apiKey === expectedKey) {
        isAuthenticated = true;
        authenticatedOwnerUserId = 'ADMIN';
      } else if (apiKey) {
        // Alternatively, check if apiKey matches a registered device token
        const dev = db.getDeviceByToken(apiKey);
        if (dev) {
          isAuthenticated = true;
          authenticatedOwnerUserId = dev.owner_user_id || 'ADMIN';
        }
      }

      if (!isAuthenticated) {
        console.warn(`[SMS Gateway] Unauthorized WebSocket connection attempt rejected: device=${deviceId}, keyProvided=${apiKey ? '[REDACTED]' : 'NONE'}`);
        try {
          ws.send(JSON.stringify({ event: 'error', message: 'Unauthorized: Invalid or missing API key' }));
        } catch (e) {}
        ws.close(4401, 'Unauthorized: Invalid or missing API key');
        ws.terminate();
        return;
      }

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

          // 1. Device Registration & SIM info from phone
          if (event === 'device_register') {
            db.upsertDevice({
              deviceId: data.deviceId || deviceId,
              deviceName: data.deviceName || 'Android Device',
              batteryLevel: data.batteryLevel !== undefined ? data.batteryLevel : 100,
              isCharging: !!data.isCharging,
              simCards: data.simCards || [],
              ownerUserId: authenticatedOwnerUserId || 'ADMIN',
              deviceToken: (apiKey !== expectedKey) ? apiKey : ''
            });
            console.log(`[SMS Gateway] Device registered: ${data.deviceName || deviceId} | SIMs: ${(data.simCards || []).length} | Battery: ${data.batteryLevel}% | Owner: ${authenticatedOwnerUserId}`);
          }

          // 2. Incoming SMS received by phone
          else if (event === 'incoming_sms') {
            const sender = data.sender || data.from || data.address || data.phoneNumber || data.mobile || 'Unknown';
            const message = data.message || data.body || data.text || data.msg || '';
            const simSlot = data.simSlot !== undefined ? data.simSlot : (data.slot !== undefined ? data.slot : 0);
            const timestamp = data.timestamp || Date.now();

            if (db.isDuplicateSms(sender, message, 60000)) {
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
            const item = outboxMessages.find(m => String(m.id) === String(data.messageId));
            if (item) {
              item.status = data.status;
              item.error = data.error || null;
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

      // Send initial ping to check socket
      try {
        ws.send(JSON.stringify({ event: 'ping', data: { timestamp: Date.now() } }));
      } catch (e) {}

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
router.get('/api/sms/status', authRequired, (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
    const ownerUserId = isAdmin ? null : req.user.userId;

    const devices = db.getAllDevices(ownerUserId);
    const totalSms = db.getTotalSmsCount ? db.getTotalSmsCount(ownerUserId) : 0;
    const delivered = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('DELIVERED', ownerUserId) : 0;
    const retrying = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('RETRY_SCHEDULED', ownerUserId) : 0;
    const failed = db.getTotalDeliveriesCount ? db.getTotalDeliveriesCount('FAILED', ownerUserId) : 0;
    const activeDevicesCount = Array.from(phoneSockets.values()).filter(ws => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      return isAdmin || ws.ownerUserId === req.user.userId;
    }).length || devices.filter(d => d.is_online).length;

    res.json({
      success: true,
      data: {
        totalSms,
        delivered,
        retrying,
        failed,
        activeDevicesCount,
        devicesCount: devices.length,
        serverUrl: process.env.APP_URL || `http://${localIp}:${process.env.PORT || 10000}`
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. GET PAIRING QR CODE
router.get('/api/sms/qr', authRequired, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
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
      const existingWithToken = userDevices.find(d => d.device_token && d.device_token.length > 0);
      if (existingWithToken) {
        apiKey = existingWithToken.device_token;
      } else {
        const crypto = require('crypto');
        apiKey = 'dt_' + crypto.randomBytes(16).toString('hex');
        const pairingDeviceId = `dev_${req.user.userId.toLowerCase().replace(/[^a-z0-9]/g, '')}_${Date.now().toString(36)}`;
        db.upsertDevice({
          deviceId: pairingDeviceId,
          deviceName: `${req.user.name || req.user.userId}'s Phone`,
          batteryLevel: 100,
          isCharging: false,
          simCards: [],
          ownerUserId: req.user.userId,
          deviceToken: apiKey
        });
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
      deviceName: `${req.user.name || req.user.userId} SMS Gateway`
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
    const ownerUserId = isAdmin ? null : req.user.userId;
    const devices = db.getAllDevices(ownerUserId);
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
      const dev = db.getDeviceByToken(apiKey);
      if (dev) {
        authorized = true;
        ownerUserId = dev.owner_user_id || 'ADMIN';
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
    db.upsertDevice({
      deviceId: devId,
      deviceName: data.deviceName || 'Android Device',
      batteryLevel: data.batteryLevel !== undefined ? Number(data.batteryLevel) : 100,
      isCharging: !!data.isCharging,
      simCards: data.simCards || [],
      ownerUserId: ownerUserId,
      deviceToken: (apiKey && apiKey !== expectedKey) ? apiKey : ''
    });
    db.setDeviceOnlineStatus(devId, true);
    res.json({ success: true, message: 'Device registered successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 4. UPDATE DEVICE CONFIG
router.post('/api/sms/devices/:deviceId/config', authRequired, adminRequired, (req, res) => {
  try {
    const { deviceId } = req.params;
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
    const ownerUserId = isAdmin ? (req.query.ownerUserId || null) : req.user.userId;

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
    const ownerUserId = isAdmin ? (req.query.ownerUserId || null) : req.user.userId;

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

      // Duplicate check within 60s
      if (db.isDuplicateSms(senderStr, messageStr, 60000)) {
        continue;
      }

      const ownerUserId = (authenticatedUser && authenticatedUser.userId) ? authenticatedUser.userId : 'ADMIN';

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

  const token = String(
    req.query.token || 
    req.body?.token || 
    req.headers['x-api-token'] || 
    (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : '') ||
    ''
  ).trim();

  const apiKey = String(
    req.query.apiKey || 
    req.query.api_key || 
    req.body?.apiKey || 
    req.body?.api_key || 
    req.headers['x-api-key'] || 
    ''
  ).trim();

  if (token) {
    const { getCandidateTokens } = require('./auth');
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

    if (user.role !== 'admin' && String(user.userId).toUpperCase() !== 'ADMIN') {
      const { consumeServiceDemoHit, isUserServiceOnDemo } = require('./auth');
      const isSmsDemo = isUserServiceOnDemo(user, 'sms');
      const smsOv = user.demoOverrides?.sms;
      const isTillHits = isSmsDemo && smsOv?.validityMode === 'till_hits';
      const expTime = user.smsPlanExpiresAt ? new Date(user.smsPlanExpiresAt).getTime() : 0;
      const isSmsPlanActive = Boolean(
        user.smsPlan &&
        (isTillHits ? (!expTime || expTime > Date.now()) : (expTime && expTime > Date.now()))
      );
      if (!isSmsPlanActive) {
        return res.status(403).json({
          success: false,
          status: false,
          code: 'SMS_PLAN_REQUIRED',
          message: 'आपका SMS प्लान सक्रिय नहीं है या समाप्त हो चुका है। कृपया SMS प्लान सब्सक्राइब करें या 1-Time फ्री डेमो एक्टिवेट करें।'
        });
      }
      const planDoc = await Plan.findOne({
        service: 'sms',
        $or: [{ name: new RegExp(`^${user.smsPlan}$`, 'i') }, { planId: String(user.smsPlan).toLowerCase() }]
      });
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
    const ownerUserId = user.userId || 'ADMIN';

    const outboxItem = {
      id: messageId,
      ownerUserId: ownerUserId,
      recipient: recipient,
      message: message,
      simSlot: requestedSimSlot, // 0 = 1 by 1 from both SIM, 1 = SIM 1, 2 = SIM 2
      dispatchSim: targetHardwareSimSlot + 1, // 1 or 2
      simSelection: simSelectionDesc,
      deviceId: deviceId || 'default',
      status: 'QUEUED',
      createdAt: formatISTDate(Date.now())
    };

    // If active phone WebSocket is connected, dispatch SMS directly to target or first available Android phone
    // Tenant isolation: Standard users can only send SMS through their own registered devices
    const eligibleSockets = Array.from(phoneSockets.values()).filter(ws => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      return isAdminUser || ws.ownerUserId === ownerUserId;
    });

    let targetSocket = null;
    if (deviceId && phoneSockets.has(deviceId)) {
      const specificWs = phoneSockets.get(deviceId);
      if (specificWs && specificWs.readyState === WebSocket.OPEN && (isAdminUser || specificWs.ownerUserId === ownerUserId)) {
        targetSocket = specificWs;
      }
    }
    if (!targetSocket && eligibleSockets.length > 0) {
      targetSocket = eligibleSockets[0];
    }

    if (targetSocket) {
      try {
        targetSocket.send(JSON.stringify({
          event: 'send_sms',
          data: {
            messageId: messageId,
            phoneNumber: outboxItem.recipient,
            message: outboxItem.message,
            simSlot: targetHardwareSimSlot // Hardware slot: 0 for SIM 1, 1 for SIM 2
          }
        }));
        outboxItem.status = 'DISPATCHED_TO_PHONE';
        console.log(`[SMS Gateway] Dispatched SMS ${messageId} to connected Android phone (${outboxItem.deviceId}) via hardware slot ${targetHardwareSimSlot} (${simSelectionDesc}) [Owner: ${ownerUserId}]`);
      } catch (sendErr) {
        console.warn('[SMS Gateway] Failed sending to phone socket:', sendErr.message);
      }
    } else {
      outboxItem.status = 'QUEUED_OFFLINE';
    }

    outboxMessages.unshift(outboxItem);
    if (outboxMessages.length > 200) outboxMessages.pop();

    res.json({
      success: true,
      status: true,
      message: outboxItem.status === 'DISPATCHED_TO_PHONE' 
        ? `SMS to ${recipient} dispatched via SIM ${targetHardwareSimSlot + 1} (${simSelectionDesc}).`
        : `SMS to ${recipient} queued (Gateway currently offline. Will dispatch when phone connects).`,
      messageId: messageId,
      recipient: recipient,
      simSlot: requestedSimSlot,
      dispatchSim: targetHardwareSimSlot + 1,
      simSelection: simSelectionDesc,
      sms: outboxItem
    });
  } catch (err) {
    res.status(500).json({ success: false, status: false, message: err.message });
  }
}

router.get(['/api/sms/send', '/send-sms', '/api/send-sms'], handleSendSms);
router.post(['/api/sms/send', '/send-sms', '/api/send-sms'], handleSendSms);

router.get('/api/sms/outbox', authRequired, (req, res) => {
  const isAdmin = req.user.role === 'admin' || String(req.user.userId || '').toUpperCase() === 'ADMIN';
  const filtered = isAdmin
    ? outboxMessages
    : outboxMessages.filter(m => m.ownerUserId === req.user.userId);
  res.json({ success: true, outbox: filtered });
});

// Download ERS SMS Gateway Android APK
const path = require('path');
const fs = require('fs');

// App Version & In-App Auto-Update Check Endpoint
router.get(['/api/sms/version', '/api/sms/app-version'], (req, res) => {
  res.json({
    success: true,
    versionCode: 3,
    versionName: '2.0.1',
    appName: 'ERS mobile SMS',
    apkUrl: '/download/ERS-SMS-Gateway.apk',
    downloadUrl: `${req.protocol}://${req.get('host')}/download/ERS-SMS-Gateway.apk`,
    minVersionCode: 1,
    mandatory: false,
    releaseDate: '2026-10-23',
    releaseNotes: '• New 3D Futuristic Glassmorphism UI\n• Dedicated Outgoing SIM Selection (SIM1/SIM2/Both)\n• Dedicated Incoming Forwarding SIM Selection (SIM1/SIM2/Both)\n• SMS Sender ID Filter (All vs Custom)\n• Instant QR Pairing & 24x7 Lock-Screen Auto-Connect\n• Automatic In-App Updates'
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

router.initSmsWebSocket = initSmsWebSocket;
router.phoneSockets = phoneSockets;

module.exports = router;

