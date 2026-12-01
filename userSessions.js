const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');
const { usePgAuthState, clearSessionCache } = require('./pgAuthState');
const { WhatsAppSession } = require('./auth');
const { isWsOpen, isSocketReady, getFastBaileysVersion, invalidateBaileysVersionCache } = require('./utils/waSocketHelper');

const QRCode = require('qrcode');
const { Boom } = require('@hapi/boom');

const CONFIG_ADMIN_PHONE = (process.env.ADMIN_PHONE || '').trim();
const CONFIG_ADMIN_DEFAULT_USER_ID = (process.env.ADMIN_DEFAULT_USER_ID || '').trim();

const sessions = new Map();
// Per-userId lock: prevents concurrent startUserSession() calls from creating duplicate sockets
const startingSessionIds = new Set();

async function clearUserCredentials(userId) {
    const isAdminSlot = String(userId || '').startsWith('admin_');
    const sessionId = isAdminSlot ? userId : `user-${userId}`;
    clearSessionCache(sessionId);
    try {
        const { query } = require('./db');
        if (typeof query === 'function') {
            await query(
                `DELETE FROM session_auth WHERE id = $1 OR id = $2 OR id LIKE $3`,
                [sessionId, `${sessionId}_creds.json`, `${sessionId}_%`]
            ).catch(() => {});
        }
        const SessionAuth = require('./models/SessionAuth');
        const prefix = isAdminSlot ? `^${userId}_` : `^user-${userId}_`;
        await SessionAuth.deleteMany({ id: { $regex: prefix } }).catch(() => {});
        console.log(`[UserSession] Cleared credentials for ${sessionId}`);
    } catch (e) {
        console.warn(`[UserSession ${userId}] Clear credentials notice:`, e.message);
    }
}

async function startUserSession(userId, forceNew = false) {
    const normalizedUserId = String(userId || '').trim();
    const isAdminSlot = normalizedUserId.startsWith('admin_');
    if (!normalizedUserId || normalizedUserId.toUpperCase() === 'ADMIN') {
        console.warn(`[UserSession] BLOCKED admin userId=${userId} from user session`);
        return {
            status: 'blocked',
            error: 'Admin user must use the dedicated Admin WhatsApp session (sessionId=admin)',
            qr: null,
            connectedNumber: null
        };
    }

    // ── Check User Account Status: Blocked/Inactive accounts cannot start session ──
    if (!isAdminSlot) {
        try {
            const { User } = require('./auth');
            const userDoc = await User.findOne({ userId: normalizedUserId }).lean();
            if (userDoc && (userDoc.status === 'blocked' || userDoc.status === 'inactive')) {
                console.warn(`[UserSession] BLOCKED socket startup for blocked/inactive user ${normalizedUserId}`);
                return {
                    status: 'blocked',
                    error: 'Account is blocked or inactive. WhatsApp session cannot be started.',
                    qr: null,
                    connectedNumber: null
                };
            }
        } catch (uErr) {
            console.warn(`[UserSession] User status check warning:`, uErr.message);
        }
    }

    // ── Concurrency guard: prevent duplicate socket creation ──────────────────
    if (startingSessionIds.has(normalizedUserId)) {
        if (forceNew) {
            let waitMs = 0;
            while (startingSessionIds.has(normalizedUserId) && waitMs < 3500) {
                await new Promise(r => setTimeout(r, 150));
                waitMs += 150;
            }
        }
        if (startingSessionIds.has(normalizedUserId)) {
            // Another call is already initialising this session right now — return current state
            const existing = sessions.get(normalizedUserId);
            return {
                status: existing?.status || 'connecting',
                connectedNumber: existing?.connectedNumber || null,
                qr: existing?.qr || null
            };
        }
    }

    if (sessions.has(userId)) {
        const currentSession = sessions.get(userId);
        if (!forceNew && currentSession.status === 'connected' && currentSession.socket) {
            // Verify the underlying WebSocket is actually open (Baileys v7 ws.isOpen or ws.readyState)
            const wsState = currentSession.socket?.ws?.readyState;
            const wsLive = !currentSession.socket.__waClosed && isWsOpen(currentSession.socket?.ws) && (wsState === undefined || wsState === 1);
            if (wsLive) {
                // Socket looks alive — don't recreate
                return {
                    status: currentSession.status,
                    connectedNumber: currentSession.connectedNumber,
                    qr: null
                };
            }
            // WebSocket is dead despite status=connected — fall through to recreate
            console.warn(`[UserSession] Dead socket detected for ${userId} (wsState=${wsState}, isOpen=${currentSession.socket?.ws?.isOpen}), recreating...`);
        }
        // If already connecting within the last 15 seconds AND socket actually exists & appears alive, avoid resetting
        if (!forceNew && currentSession.status === 'connecting' && currentSession.connectingSince && (Date.now() - currentSession.connectingSince < 15000)) {
            const sockObj = currentSession.socket;
            const wsObj = sockObj?.ws;
            const wsState = wsObj?.readyState;
            if (sockObj && !sockObj.__waClosed && wsObj && (isWsOpen(wsObj) || wsObj.isConnecting || wsState === 0 || wsState === 1)) {
                return {
                    status: 'connecting',
                    connectedNumber: currentSession.connectedNumber,
                    qr: currentSession.qr
                };
            }
        }
        // Clean up previous socket before starting a new one
        if (currentSession.socket) {
            try {
                currentSession.socket.ev?.removeAllListeners?.();
                currentSession.socket.end?.();
            } catch (e) {}
        }
        // Reset status so 15s guard does not block fresh reconnect
        currentSession.status = 'reconnecting';
        currentSession.connectingSince = null;
    }

    // ── Acquire lock ──────────────────────────────────────────────────────────
    startingSessionIds.add(normalizedUserId);

    try {

    const sessionId = isAdminSlot ? normalizedUserId : `user-${userId}`;
    if (forceNew) {
        await clearUserCredentials(userId);
    }
    const { state, saveCreds } = await usePgAuthState(sessionId);

    console.log(`[UserSession] Starting session for ${isAdminSlot ? 'Admin slot' : 'user'} ${userId}`);

    const { version } = await getFastBaileysVersion(fetchLatestBaileysVersion, fetchLatestWaWebVersion);
    const socket = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.macOS('Chrome'),
        keepAliveIntervalMs: 15000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 25000,
        markOnlineOnConnect: true,
        syncFullHistory: false,
        qrTimeout: 60000,
        getMessage: async (key) => {
            try {
                const indexModule = require('./index');
                if (indexModule && typeof indexModule.getIncomingMessages === 'function') {
                    const all = indexModule.getIncomingMessages(userId);
                    const found = Array.isArray(all) ? all.find(m => m.id === key?.id) : null;
                    if (found) {
                        return { conversation: found.message };
                    }
                }
            } catch (e) {}
            return undefined;
        }
    });
    socket.__waConnecting = true;

    const sessionData = {
        socket,
        status: 'connecting',
        connectingSince: Date.now(),
        connectedNumber: null,
        profileName: null,
        profilePicUrl: null,
        qr: null,
        saveCreds
    };

    sessions.set(userId, sessionData);

    // Attach event listeners synchronously right after makeWASocket so no early QR or close event is missed
    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        const currentSession = sessions.get(userId);
        
        if (!currentSession) return;
        if (currentSession.socket && currentSession.socket !== socket) return;

        if (qr) {
            if (String(userId || '').trim().toUpperCase() === 'ADMIN' && !String(userId || '').trim().startsWith('admin_')) {
                console.warn(`[UserSession] BLOCKED QR for canonical admin user ${userId}`);
                return;
            }
            console.log(`[UserSession] Received QR for ${userId}`);
            currentSession.qr = qr;
            currentSession.status = 'waiting';
            
            await WhatsAppSession.updateOne(
                { $or: [{ ownerUserId: userId }, { sessionId: sessionId }] },
                { status: 'waiting', updatedAt: new Date() }
            );

            try {
                const qrDataUrl = await QRCode.toDataURL(qr);
                const { broadcastIncomingEvent } = require('./index');
                if (typeof broadcastIncomingEvent === 'function') {
                    broadcastIncomingEvent('connection_status', { 
                        status: 'waiting', 
                        qr: qrDataUrl, 
                        userId 
                    }, userId);
                }
            } catch (e) {}
        }

        if (connection === 'close') {
            socket.__waClosed = true;
            socket.__waConnecting = false;
            if (currentSession.socket === socket) {
                currentSession.socket = null;
            }
            const statusCode = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output?.statusCode : null;
            if (statusCode === 405) {
                invalidateBaileysVersionCache();
                console.warn(`[UserSession] Received 405 Connection Failure for ${userId} — invalidated WA Web version cache.`);
            }
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;
            const isQRExpired = Boolean(lastDisconnect?.error?.message?.includes('QR refs attempts ended') || String(lastDisconnect?.error).includes('QR refs attempts ended'));
            const shouldReconnect = !isLoggedOut && !isQRExpired;
            
            console.log(`[UserSession] Connection closed for ${userId}, statusCode: ${statusCode}, reconnecting: ${shouldReconnect}, isLoggedOut: ${isLoggedOut}, isQRExpired: ${isQRExpired}`);
            
            currentSession.status = isLoggedOut ? 'logged_out' : (isQRExpired ? 'disconnected' : 'connecting');
            currentSession.connectingSince = shouldReconnect ? Date.now() : null;
            if (isQRExpired || isLoggedOut) {
                currentSession.qr = null;
            }
            
            await WhatsAppSession.updateOne(
                { $or: [{ ownerUserId: userId }, { sessionId: sessionId }] },
                { 
                    status: isLoggedOut ? 'logged_out' : (isQRExpired ? 'disconnected' : 'connecting'), 
                    updatedAt: new Date() 
                }
            );

            try {
                const { broadcastIncomingEvent } = require('./index');
                if (typeof broadcastIncomingEvent === 'function') {
                    broadcastIncomingEvent('connection_status', { 
                        status: isLoggedOut ? 'logged_out' : (isQRExpired ? 'disconnected' : 'connecting'), 
                        number: null,
                        userId,
                        isQRExpired
                    }, userId);
                }
            } catch (e) {}

            if (shouldReconnect) {
                const isRestart = statusCode === DisconnectReason.restartRequired || statusCode === 515;
                if (isRestart) {
                    setTimeout(() => startUserSession(userId), 500);
                } else {
                    setTimeout(() => startUserSession(userId), 3000);
                }
            } else {
                if (isLoggedOut) {
                    try {
                        clearSessionCache(sessionId);
                        const SessionAuth = require('./models/SessionAuth');
                        const prefix = String(userId).startsWith('admin_') ? `^${userId}_` : `^user-${userId}_`;
                        SessionAuth.deleteMany({ id: { $regex: prefix } }).catch(() => {});
                    } catch (e) {}
                }
                if (isQRExpired) {
                    sessions.delete(userId);
                }
            }
        } else if (connection === 'open') {
            console.log(`[UserSession] ${userId} connected`);
            socket.__waConnecting = false;
            socket.__waClosed = false;
            currentSession.status = 'connected';
            currentSession.qr = null;
            const rawId = socket.user?.id || '';
            const phoneNum = rawId ? rawId.split(':')[0].split('@')[0].replace(/\D/g, '') : null;
            currentSession.connectedNumber = phoneNum;
            currentSession.profileName = socket.user?.name || socket.user?.notify || (phoneNum ? `+${phoneNum}` : null);
            
            currentSession.profilePicUrl = null;

            // Immediately mark as connected in DB (non-blocking, fast)
            await WhatsAppSession.updateOne(
                { $or: [{ ownerUserId: userId }, { sessionId: sessionId }] },
                { 
                    status: 'connected', 
                    phone: phoneNum,
                    lastConnectedAt: new Date(),
                    updatedAt: new Date() 
                }
            ).catch(() => {});

            // Instantly notify frontend via SSE that device is connected (0ms delay)
            try {
                const { broadcastIncomingEvent } = require('./index');
                if (typeof broadcastIncomingEvent === 'function') {
                    broadcastIncomingEvent('connection_status', { 
                        status: 'connected', 
                        number: phoneNum,
                        profileName: currentSession.profileName,
                        profilePicUrl: null,
                        userId 
                    }, userId, phoneNum);
                }
            } catch (e) {}

            // Resume pending message queue for this user if any
            try {
                const indexModule = require('./index');
                if (indexModule && typeof indexModule.resumeUserQueue === 'function') {
                    indexModule.resumeUserQueue(userId);
                }
            } catch (qErr) {
                console.warn(`[UserSession ${userId}] Queue resume notice:`, qErr.message);
            }

            // Asynchronously fetch Profile Picture (DP) in background without blocking pairing or UI
            (async () => {
                try {
                    const jid = phoneNum ? `${phoneNum}@s.whatsapp.net` : rawId;
                    if (jid && typeof socket.profilePictureUrl === 'function') {
                        const dp = await socket.profilePictureUrl(jid, 'image').catch(() => null);
                        if (dp) {
                            currentSession.profilePicUrl = dp;
                            await WhatsAppSession.updateOne(
                                { $or: [{ ownerUserId: userId }, { sessionId: sessionId }] },
                                { profilePicUrl: dp, updatedAt: new Date() }
                            ).catch(() => {});
                            const { broadcastIncomingEvent } = require('./index');
                            if (typeof broadcastIncomingEvent === 'function') {
                                broadcastIncomingEvent('connection_status', { 
                                    status: 'connected', 
                                    number: phoneNum,
                                    profileName: currentSession.profileName,
                                    profilePicUrl: dp,
                                    userId 
                                }, userId, phoneNum);
                            }
                        }
                    }
                } catch (e) {}
            })();
        }
    });

    socket.ev.on('creds.update', async () => {
        console.log(`[UserSession ${userId}] creds.update received, committing to database...`);
        try {
            await saveCreds();
            console.log(`[UserSession ${userId}] Credentials saved successfully.`);
        } catch (err) {
            console.error(`[UserSession ${userId}] saveCreds error:`, err.message);
            setTimeout(() => {
                saveCreds().catch(retryErr => console.error(`[UserSession ${userId}] saveCreds retry failed:`, retryErr.message));
            }, 2000);
        }
    });

    // ── History sync (fires on first connect when syncFullHistory:true) ──
    socket.ev.on('messaging-history.set', async ({ messages: histMsgs, contacts }) => {
        try {
            const indexModule = require('./index');
            if (!indexModule) return;

            // Save contacts
            if (Array.isArray(contacts) && contacts.length > 0 && typeof indexModule.saveContact === 'function') {
                for (const c of contacts) indexModule.saveContact(c);
            }

            if (!Array.isArray(histMsgs) || histMsgs.length === 0) return;
            console.log(`[UserSession ${userId}] History sync: ${histMsgs.length} messages received`);

            if (typeof indexModule.appendIncomingMessagesBatch !== 'function') return;

            const batch = [];
            for (const rawMsg of histMsgs) {
                if (!rawMsg || !rawMsg.message) continue;
                const rawRemoteJid = rawMsg.key?.remoteJid || '';
                if (!rawRemoteJid || rawRemoteJid === 'status@broadcast') continue;

                // Use unwrapMessage / extractMessageText if available
                let text = '';
                let hasMedia = false;
                if (typeof indexModule.unwrapMessage === 'function') {
                    const unwrapped = indexModule.unwrapMessage(rawMsg.message);
                    if (!unwrapped) continue;
                    text = typeof indexModule.extractMessageText === 'function'
                        ? indexModule.extractMessageText(unwrapped)
                        : '';
                    hasMedia = Boolean(
                        unwrapped.imageMessage || unwrapped.videoMessage ||
                        unwrapped.audioMessage || unwrapped.documentMessage ||
                        unwrapped.stickerMessage
                    );
                } else {
                    // Fallback: extract text directly
                    const msg = rawMsg.message;
                    text = msg.conversation || msg.extendedTextMessage?.text || '';
                    hasMedia = Boolean(msg.imageMessage || msg.videoMessage || msg.audioMessage || msg.documentMessage);
                }
                if (!text && !hasMedia) continue;

                const isFromMe = Boolean(rawMsg.key?.fromMe);
                const isGroup = rawRemoteJid.endsWith('@g.us');
                const phoneNum = sessionData.connectedNumber || '';

                let fromNumber = isFromMe
                    ? (phoneNum || 'me')
                    : (rawMsg.key?.participant || rawRemoteJid).split('@')[0].replace(/\D/g, '');

                const sPhone = phoneNum ? String(phoneNum).replace(/\D/g, '') : null;
                batch.push({
                    id: rawMsg.key?.id || ('hist_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
                    date: new Date(rawMsg.messageTimestamp ? (rawMsg.messageTimestamp * 1000) : Date.now()).toISOString(),
                    from: fromNumber,
                    fromMe: isFromMe,
                    pushName: rawMsg.pushName || null,
                    chatJid: rawRemoteJid,
                    isGroup,
                    groupName: isGroup ? 'WhatsApp Group' : null,
                    message: text || (hasMedia ? 'Media' : ''),
                    mediaType: null,
                    mediaUrl: null,
                    isRead: isFromMe ? true : false,
                    ownerUserId: userId,
                    sessionPhone: sPhone
                });
            }

            if (batch.length > 0) {
                const added = indexModule.appendIncomingMessagesBatch(batch);
                console.log(`[UserSession ${userId}] History sync: saved ${added} new messages`);
                if (typeof indexModule.broadcastIncomingEvent === 'function') {
                    // Use sessionData.connectedNumber — phoneNum is scoped to connection.update handler
                    const sPhone = sessionData.connectedNumber ? String(sessionData.connectedNumber).replace(/\D/g, '') : null;
                    indexModule.broadcastIncomingEvent('refresh', { count: added }, userId, sPhone);
                }
            }
        } catch (err) {
            console.warn(`[UserSession ${userId}] messaging-history.set error:`, err.message);
        }
    });

    socket.ev.on('messages.upsert', async (m) => {
        try {
            const indexModule = require('./index');
            if (indexModule && typeof indexModule.handleIncomingMessageFromSocket === 'function') {
                indexModule.handleIncomingMessageFromSocket(m, {
                    ownerUserId: userId,
                    socket,
                    sessionPhone: sessionData.connectedNumber
                });
            }
        } catch (err) {
            console.warn(`[UserSession ${userId}] messages.upsert warn:`, err.message);
        }
    });

    socket.ev.on('messages.update', async (updates) => {
        try {
            const indexModule = require('./index');
            if (indexModule && typeof indexModule.handleMessageStatusUpdates === 'function') {
                indexModule.handleMessageStatusUpdates(updates, userId);
            }
        } catch (err) {
            console.warn(`[UserSession ${userId}] messages.update warn:`, err.message);
        }
    });

    try {
        await WhatsAppSession.updateOne(
            { $or: [{ ownerUserId: userId }, { sessionId: sessionId }] },
            {
                sessionId: sessionId,
                ownerUserId: userId,
                role: isAdminSlot ? 'admin' : 'user',
                status: 'connecting',
                updatedAt: new Date()
            },
            { upsert: true }
        );
    } catch (sRecErr) {
        console.warn(`[UserSession ${userId}] Session record init notice:`, sRecErr.message);
    }

    return {
        status: sessionData.status,
        qr: sessionData.qr,
        connectedNumber: sessionData.connectedNumber
    };

    } catch (err) {
        console.error(`[UserSession] Failed to start session for user ${userId}:`, err.message);
        // Remove broken entry from sessions map so next call can retry cleanly
        const broken = sessions.get(userId);
        if (broken && broken.status === 'connecting') sessions.delete(userId);
        throw err;
    } finally {
        // Always release the per-userId lock so future calls can proceed
        startingSessionIds.delete(normalizedUserId);
    }
}

async function stopUserSession(userId) {
    if (!userId) return;

    const session = sessions.get(userId);
    if (session) {
        if (session.socket) {
            try {
                session.socket.ev?.removeAllListeners?.();
                if (typeof session.socket.logout === 'function') {
                    await session.socket.logout().catch(() => {});
                }
                session.socket.end?.(new Error('Session stopped by user'));
            } catch (e) {}
        }
        sessions.delete(userId);
    }

    try {
        const sId = String(userId).startsWith('admin_') ? userId : `user-${userId}`;
        clearSessionCache(sId);
        const SessionAuth = require('./models/SessionAuth');
        const prefix = String(userId).startsWith('admin_') ? `^${userId}_` : `^user-${userId}_`;
        await SessionAuth.deleteMany({ id: { $regex: prefix } });
    } catch (e) {}
    
    try {
        const sId = String(userId).startsWith('admin_') ? userId : `user-${userId}`;
        await WhatsAppSession.updateOne(
            { $or: [{ ownerUserId: userId }, { sessionId: sId }] },
            { status: 'logged_out', updatedAt: new Date() }
        );
    } catch (e) {}

    try {
        const indexModule = require('./index');
        if (indexModule && typeof indexModule.clearUserIncomingMessages === 'function') {
            indexModule.clearUserIncomingMessages(userId);
        }
    } catch (e) {}

    console.log(`[UserSession] Session stopped and credentials cleared for ${userId}`);
}

function getUserSession(userId) {
    if (String(userId || '').trim().toUpperCase() === 'ADMIN') return null;
    return sessions.get(userId) || null;
}

async function getUserQR(userId) {
    if (String(userId || '').trim().toUpperCase() === 'ADMIN') {
        console.warn(`[UserSession] BLOCKED QR request for admin user ${userId}`);
        return { status: 'blocked', qr: null, connectedNumber: null };
    }

    const session = sessions.get(userId);
    if (!session) {
        return { status: 'disconnected', qr: null, connectedNumber: null };
    }
    
    if (session.status === 'connected') {
        return { status: 'connected', qr: null, connectedNumber: session.connectedNumber };
    }

    if (session.qr) {
        try {
            const qrDataUrl = await QRCode.toDataURL(session.qr);
            return { status: session.status, qr: qrDataUrl, connectedNumber: null };
        } catch (error) {
            console.error(`[UserSession] Error generating QR for user ${userId}:`, error);
            return { status: session.status, qr: null, connectedNumber: null };
        }
    }

    return { status: session.status, qr: null, connectedNumber: null };
}

async function sendUserMessage(userId, jid, content) {
    if (String(userId || '').trim().toUpperCase() === 'ADMIN') {
        throw new Error('Admin messages must use dedicated Admin WhatsApp socket');
    }
    const session = sessions.get(userId);
    if (!session || session.status !== 'connected' || !session.socket) {
        throw new Error('User session is not connected');
    }
    
    return await session.socket.sendMessage(jid, content);
}

function getSessionByPhoneOrUserId(param) {
    if (!param) return null;
    const strParam = String(param).trim();
    const strippedUser = strParam.replace(/^user-/i, '');
    const clean = strParam.replace(/\D/g, '');
    const clean10 = clean.slice(-10);

    // 1. Direct match by userId in sessions map (with or without user- prefix)
    if (sessions.has(strParam)) {
        return { userId: strParam, session: sessions.get(strParam) };
    }
    if (sessions.has(strippedUser)) {
        return { userId: strippedUser, session: sessions.get(strippedUser) };
    }

    // 2. Match by connectedNumber in active sessions
    for (const [userId, session] of sessions.entries()) {
        if (String(userId).trim().toUpperCase() === 'ADMIN') continue;
        if (session.connectedNumber) {
            const sClean = String(session.connectedNumber).replace(/\D/g, '');
            if (sClean === clean || (clean10.length === 10 && sClean.slice(-10) === clean10)) {
                return { userId, session };
            }
        }
    }

    return null;
}

/**
 * findOrLoadSession with strict security & multi-tenant isolation
 * @param {string} sessionParam - Requested session identifier or phone
 * @param {object|string} caller - Authenticated caller user object ({ userId, role, mobile }) or userId string
 */
async function findOrLoadSession(sessionParam, caller = null) {
    const callerUser = (caller && typeof caller === 'object') ? caller : (caller ? { userId: caller, role: 'user' } : null);
    const isAdmin = callerUser?.role === 'admin';
    const callerUserId = callerUser?.userId || null;
    const callerMobile10 = callerUser?.mobile ? String(callerUser.mobile).replace(/\D/g, '').slice(-10) : '';

    const clean = sessionParam ? String(sessionParam).replace(/\D/g, '') : '';
    const clean10 = clean.slice(-10);
    const cleanParam = String(sessionParam || '').trim().toLowerCase();

    let adminPhone = '';
    if (global.__waAdminSocket?.user?.id) {
        adminPhone = String(global.__waAdminSocket.user.id).split(':')[0].replace(/\D/g, '');
    }
    if (!adminPhone) {
        try {
            const indexMod = require('./index');
            const s = indexMod.getActiveAdminSocket?.();
            if (s?.user?.id) {
                adminPhone = String(s.user.id).split(':')[0].replace(/\D/g, '');
            } else if (indexMod.connectedNumber) {
                adminPhone = String(indexMod.connectedNumber).replace(/\D/g, '');
            }
        } catch {}
    }
    if (!adminPhone && global.__waAdminPhone) {
        adminPhone = String(global.__waAdminPhone).replace(/\D/g, '');
    }
    if (!adminPhone) {
        try {
            const adminDoc = await WhatsAppSession.findOne({ sessionId: 'admin' }).lean();
            if (adminDoc?.phone) {
                adminPhone = String(adminDoc.phone).replace(/\D/g, '');
                global.__waAdminPhone = adminPhone;
            }
        } catch {}
    }
    if (!adminPhone) {
        adminPhone = CONFIG_ADMIN_PHONE;
    }
    const adminPhone10 = String(adminPhone || '').replace(/\D/g, '').slice(-10);

    // 1. SECURITY CHECK: Non-admin users cannot access the Admin session
    let isTargetingAdmin = cleanParam === 'admin' || cleanParam === 'admin_1' || cleanParam === 'slot_1' || cleanParam === 'slot1' || cleanParam === 'default' || cleanParam === '0' || cleanParam === '1' || (clean10 && clean10 === adminPhone10);
    if (!isTargetingAdmin && isAdmin && clean10) {
        // If clean10 does not match any other regular user in database, admin is targeting their own phone!
        const otherUserDoc = await WhatsAppSession.findOne({ phone: { $regex: clean10 + '$' }, ownerUserId: { $ne: 'ADMIN' }, status: { $ne: 'logged_out' } }).catch(() => null);
        if (!otherUserDoc) {
            isTargetingAdmin = true;
        }
    }
    if (isTargetingAdmin && !isAdmin) {
        const err = new Error('केवल एडमिन को एडमिन व्हाट्सऐप सेशन का उपयोग करने की अनुमति है।');
        err.statusCode = 403;
        throw err;
    }

    // 2. If Admin explicitly requests or defaults to Admin session
    if (isAdmin && (isTargetingAdmin || !sessionParam || cleanParam.startsWith('admin') || cleanParam.startsWith('slot'))) {
        const slotKey = String(sessionParam || '').replace('-', '_');
        if (slotKey.startsWith('admin_') && sessions.has(slotKey)) {
            const s = sessions.get(slotKey);
            if (s?.socket && s?.status === 'connected') {
                return { userId: slotKey, isAdmin: true, session: s };
            }
        }

        let directAdminSocket = isSocketReady(global.__waAdminSocket) ? global.__waAdminSocket : null;
        if (!directAdminSocket) {
            try {
                const indexMod = require('./index');
                const s = indexMod.getActiveAdminSocket?.();
                if (isSocketReady(s)) {
                    directAdminSocket = s;
                } else if (isSocketReady(indexMod.sock)) {
                    directAdminSocket = indexMod.sock;
                }
            } catch {}
        }
        if (directAdminSocket) {
            const detectedPhone = directAdminSocket.user?.id ? String(directAdminSocket.user.id).split(':')[0].replace(/\D/g, '') : adminPhone;
            if (detectedPhone) global.__waAdminPhone = detectedPhone;
            return {
                userId: 'ADMIN',
                isAdmin: true,
                session: {
                    socket: directAdminSocket,
                    status: 'connected',
                    connectedNumber: detectedPhone || adminPhone
                }
            };
        }
        // Fallback: check if adminPhone is connected in user sessions
        const match = adminPhone ? getSessionByPhoneOrUserId(adminPhone) : null;
        if (match?.session?.status === 'connected' && isSocketReady(match?.session?.socket)) {
            global.__waAdminSocket = match.session.socket;
            return {
                userId: 'ADMIN',
                isAdmin: true,
                session: {
                    socket: match.session.socket,
                    status: 'connected',
                    connectedNumber: match.session.connectedNumber || adminPhone
                }
            };
        }
        // Check any connected admin slot (admin_2, admin_3, admin_4)
        for (const aSlot of ['admin_2', 'admin_3', 'admin_4']) {
            const aS = sessions.get(aSlot);
            if (aS?.status === 'connected' && isSocketReady(aS?.socket)) {
                return {
                    userId: aSlot,
                    isAdmin: true,
                    session: aS
                };
            }
        }
        if (CONFIG_ADMIN_DEFAULT_USER_ID) {
            const userS = sessions.get(CONFIG_ADMIN_DEFAULT_USER_ID);
            if (userS?.status === 'connected' && isSocketReady(userS?.socket)) {
                global.__waAdminSocket = userS.socket;
                return {
                    userId: 'ADMIN',
                    isAdmin: true,
                    session: {
                        socket: userS.socket,
                        status: 'connected',
                        connectedNumber: userS.connectedNumber || adminPhone
                    }
                };
            }
        }

        // Fallback: check if ANY active connected session exists in sessions map
        for (const [uId, uSess] of sessions.entries()) {
            if (uSess?.status === 'connected' && isSocketReady(uSess?.socket)) {
                return {
                    userId: uId,
                    isAdmin: true,
                    session: uSess
                };
            }
        }

        // If an admin or any session is currently connecting or reconnecting, wait up to 3500ms
        let hasConnecting = false;
        if (global.__waAdminSocket && (global.__waAdminSocket.status === 'connecting' || global.__waAdminSocket.__waConnecting || global.__waAdminSocket.ws?.isConnecting || global.__waAdminSocket.ws?.readyState === 0)) hasConnecting = true;
        for (const s of sessions.values()) {
            if (s?.status === 'connecting' || s?.status === 'reconnecting' || s?.socket?.__waConnecting || s?.socket?.ws?.isConnecting || s?.socket?.ws?.readyState === 0) {
                hasConnecting = true;
                break;
            }
        }
        if (hasConnecting) {
            for (let wait = 0; wait < 7; wait++) {
                await new Promise(r => setTimeout(r, 500));
                if (isSocketReady(global.__waAdminSocket)) {
                    const wsState = global.__waAdminSocket.ws?.readyState;
                    if (isWsOpen(global.__waAdminSocket.ws) && (wsState === undefined || wsState === 1)) {
                        return {
                            userId: 'ADMIN',
                            isAdmin: true,
                            session: {
                                socket: global.__waAdminSocket,
                                status: 'connected',
                                connectedNumber: adminPhone
                            }
                        };
                    }
                }
                for (const [uId, uSess] of sessions.entries()) {
                    if (uSess?.status === 'connected' && isSocketReady(uSess?.socket)) {
                        const wsState = uSess.socket.ws?.readyState;
                        if (isWsOpen(uSess.socket.ws) && (wsState === undefined || wsState === 1)) {
                            return { userId: uId, isAdmin: true, session: uSess };
                        }
                    }
                }
            }
        }

        return {
            userId: 'ADMIN',
            isAdmin: true,
            session: {
                socket: global.__waAdminSocket || null,
                status: 'connecting',
                connectedNumber: adminPhone
            }
        };
    }

    // 3. For NON-ADMIN: Strict user session isolation
    if (!isAdmin && callerUserId) {
        // If sessionParam was provided, ensure it belongs to this caller
        if (sessionParam && sessionParam !== `user-${callerUserId}` && sessionParam !== callerUserId) {
            const activeS = sessions.get(callerUserId);
            const active10 = activeS?.connectedNumber ? String(activeS.connectedNumber).replace(/\D/g, '').slice(-10) : '';
            const isMatch = (clean10 && ((callerMobile10 && clean10 === callerMobile10) || (active10 && clean10 === active10)));
            if (!isMatch) {
                const err = new Error('सुरक्षा उल्लंघन: आप केवल अपने स्वयं के व्हाट्सऐप सेशन का उपयोग कर सकते हैं।');
                err.statusCode = 403;
                throw err;
            }
        }

        // Return user's session
        let s = sessions.get(callerUserId);
        if (s && s.status === 'connected' && isSocketReady(s.socket)) return { userId: callerUserId, session: s };

        // If currently connecting, wait up to 3 seconds for it to finish connecting
        if (s && (s.status === 'connecting' || s.status === 'reconnecting')) {
            for (let wait = 0; wait < 6; wait++) {
                s = sessions.get(callerUserId);
                if (s && s.status === 'connected' && isSocketReady(s.socket)) {
                    return { userId: callerUserId, session: s };
                }
                await new Promise(r => setTimeout(r, 500));
            }
        }

        const dbS = await WhatsAppSession.findOne({ 
            $or: [{ ownerUserId: callerUserId }, { sessionId: `user-${callerUserId}` }],
            status: { $ne: 'logged_out' } 
        });
        if (dbS) {
            await startUserSession(callerUserId);
            for (let wait = 0; wait < 6; wait++) {
                s = sessions.get(callerUserId);
                if (s && s.status === 'connected' && isSocketReady(s.socket)) {
                    return { userId: callerUserId, session: s, dbSession: dbS };
                }
                await new Promise(r => setTimeout(r, 500));
            }
            if (s) return { userId: callerUserId, session: s, dbSession: dbS };
        }
        return null;
    }

    // 4. For ADMIN managing other user sessions:
    let match = getSessionByPhoneOrUserId(sessionParam);
    if (match && match.session?.status === 'connected' && isSocketReady(match.session?.socket)) {
        return match;
    }
    // If targeted session is connecting / reconnecting, wait up to 3500ms
    if (match && (match.session?.status === 'connecting' || match.session?.status === 'reconnecting' || match.session?.socket?.__waConnecting || match.session?.socket?.ws?.isConnecting || match.session?.socket?.ws?.readyState === 0)) {
        for (let wait = 0; wait < 7; wait++) {
            await new Promise(r => setTimeout(r, 500));
            match = getSessionByPhoneOrUserId(sessionParam);
            if (match && match.session?.status === 'connected' && isSocketReady(match.session?.socket)) {
                const wsState = match.session.socket.ws?.readyState;
                if (isWsOpen(match.session.socket.ws) && (wsState === undefined || wsState === 1)) {
                    return match;
                }
            }
        }
    }

    const targetUserId = match?.userId || (callerUserId && isAdmin ? null : callerUserId);
    if (targetUserId && String(targetUserId).trim().toUpperCase() !== 'ADMIN') {
        let s = sessions.get(targetUserId);
        if (s && s.status === 'connected' && s.socket) return { userId: targetUserId, session: s };
        
        if (s && s.status === 'connecting') {
            for (let wait = 0; wait < 6; wait++) {
                s = sessions.get(targetUserId);
                if (s && s.status === 'connected' && s.socket) {
                    return { userId: targetUserId, session: s };
                }
                await new Promise(r => setTimeout(r, 500));
            }
        }

        const dbS = await WhatsAppSession.findOne({ 
            $or: [{ ownerUserId: targetUserId }, { sessionId: `user-${targetUserId}` }],
            status: { $ne: 'logged_out' } 
        });
        if (dbS) {
            await startUserSession(targetUserId);
            for (let wait = 0; wait < 6; wait++) {
                s = sessions.get(targetUserId);
                if (s && s.status === 'connected' && s.socket) {
                    return { userId: targetUserId, session: s, dbSession: dbS };
                }
                await new Promise(r => setTimeout(r, 500));
            }
            if (s) return { userId: targetUserId, session: s, dbSession: dbS };
        }
    }

    if (sessionParam && clean10.length === 10 && isAdmin) {
        const dbS = await WhatsAppSession.findOne({
            phone: { $regex: clean10 + '$' },
            status: { $ne: 'logged_out' }
        });
        if (dbS && dbS.ownerUserId && String(dbS.ownerUserId).trim().toUpperCase() !== 'ADMIN') {
            let s = sessions.get(dbS.ownerUserId);
            if (!s || s.status !== 'connected') {
                await startUserSession(dbS.ownerUserId);
                for (let wait = 0; wait < 6; wait++) {
                    s = sessions.get(dbS.ownerUserId);
                    if (s && s.status === 'connected' && s.socket) {
                        return { userId: dbS.ownerUserId, session: s, dbSession: dbS };
                    }
                    await new Promise(r => setTimeout(r, 500));
                }
            }
            s = sessions.get(dbS.ownerUserId);
            return { userId: dbS.ownerUserId, session: s, dbSession: dbS };
        }
    }

    return null;
}

async function restoreAllSessions() {
    try {
        const SessionAuth = require('./models/SessionAuth');
        const userIdsToRestore = new Set();

        // 1. Find all users / admin slots who have saved credentials in SessionAuth
        try {
            const credDocs = await SessionAuth.find({ id: { $regex: /_creds\.json$/ } }, { id: 1 }).lean();
            for (const doc of credDocs) {
                const match = doc.id.match(/^user-(.+?)_creds\.json$/);
                if (match && match[1]) {
                    const uId = match[1];
                    if (String(uId).trim().toUpperCase() !== 'ADMIN') {
                        userIdsToRestore.add(uId);
                    }
                }
                const adminMatch = doc.id.match(/^(admin_\d+)_creds\.json$/);
                if (adminMatch && adminMatch[1]) {
                    userIdsToRestore.add(adminMatch[1]);
                }
            }
        } catch (e) {
            console.warn('[UserSession] SessionAuth cred lookup warning:', e.message);
        }

        // 2. Find all non-logged-out users / admin slots in WhatsAppSession
        try {
            const sessionsToRestore = await WhatsAppSession.find({ 
                $or: [
                    { role: 'user', status: { $ne: 'logged_out' } },
                    { sessionId: { $regex: /^admin_\d+$/ }, status: { $ne: 'logged_out' } }
                ]
            }).lean();

            for (const sessionRecord of sessionsToRestore) {
                if (sessionRecord.sessionId && sessionRecord.sessionId.startsWith('admin_')) {
                    userIdsToRestore.add(sessionRecord.sessionId);
                } else if (sessionRecord.ownerUserId && String(sessionRecord.ownerUserId).trim().toUpperCase() !== 'ADMIN') {
                    userIdsToRestore.add(sessionRecord.ownerUserId);
                }
            }
        } catch (e) {
            console.warn('[UserSession] WhatsAppSession query warning:', e.message);
        }

        // 3. Filter by User table: Blocked / inactive users must NEVER be restored!
        // Expired plan policy: If plan expired > 7 days ago (grace period ended), pause session to save memory!
        const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        const eligibleUserIds = [];

        try {
            const { User } = require('./auth');
            const allUsers = await User.find({}).lean();
            const userStatusMap = new Map();
            for (const u of allUsers) {
                userStatusMap.set(u.userId, u);
            }

            for (const uId of userIdsToRestore) {
                if (String(uId).startsWith('admin_')) {
                    eligibleUserIds.push(uId);
                    continue;
                }
                const uDoc = userStatusMap.get(uId);
                if (!uDoc) continue;
                if (uDoc.status === 'blocked' || uDoc.status === 'inactive') {
                    console.log(`[UserSession] Skipping restore for blocked/inactive user ${uId}`);
                    continue;
                }
                // Check plan expiration grace period (7 days)
                if (uDoc.role !== 'admin' && uDoc.planExpiresAt) {
                    const expTime = new Date(uDoc.planExpiresAt).getTime();
                    if (!isNaN(expTime) && (now - expTime > GRACE_PERIOD_MS)) {
                        console.log(`[UserSession] Skipping restore for user ${uId} (Plan expired > 7 days ago, auto-paused)`);
                        continue;
                    }
                }
                eligibleUserIds.push(uId);
            }
        } catch (filterErr) {
            console.warn('[UserSession] Filter active users warning:', filterErr.message);
            // Fallback: keep non-admin user IDs if DB check fails
            for (const uId of userIdsToRestore) eligibleUserIds.push(uId);
        }

        console.log(`[UserSession] Found ${eligibleUserIds.length} eligible active sessions to restore & keep active`);
        
        // Stagger startups by 1500ms to avoid memory and CPU spike
        for (const userId of eligibleUserIds) {
            console.log(`[UserSession] Auto-restoring session for ${userId}`);
            await startUserSession(userId).catch(err => 
                console.error(`[UserSession] Restore failed for ${userId}:`, err.message)
            );
            await new Promise(r => setTimeout(r, 1500));
        }
    } catch (error) {
        console.error('[UserSession] Error restoring sessions:', error);
    }
}

let userWatchdogInterval = null;

function startUserSessionWatchdog() {
    if (userWatchdogInterval) return;
    console.log('[UserSession] Starting 24/7 Always-Active Watchdog (every 45s)');
    userWatchdogInterval = setInterval(async () => {
        try {
            const SessionAuth = require('./models/SessionAuth');
            
            // 1. Check all in-memory sessions
            for (const [userId, session] of sessions.entries()) {
                if (String(userId).trim().toUpperCase() === 'ADMIN') {
                    sessions.delete(userId);
                    continue;
                }
                if (session.status === 'connected') {
                    // Check if underlying websocket is alive (Baileys v7 ws.isOpen or ws.readyState)
                    const wsState = session.socket?.ws?.readyState;
                    const wsClosed = !isWsOpen(session.socket?.ws) || (wsState !== undefined && wsState !== 1);
                    if (wsClosed) {
                        console.warn(`[Watchdog] Session ${userId} websocket closed (isOpen=${session.socket?.ws?.isOpen}, state=${wsState}), auto-reconnecting...`);
                        // Mark as reconnecting so startUserSession's connected-guard doesn't short-circuit
                        session.status = 'reconnecting';
                        session.connectingSince = null;
                        startUserSession(userId).catch(e => console.error(`[Watchdog] Session ${userId} reconnect err:`, e.message));
                    }
                } else if (session.status === 'connecting' && session.connectingSince && (Date.now() - session.connectingSince > 45000)) {
                    console.warn(`[Watchdog] Session ${userId} stuck connecting >45s, restarting...`);
                    // Clear connectingSince so startUserSession's 15s guard doesn't block the retry
                    session.connectingSince = null;
                    startUserSession(userId).catch(e => console.error(`[Watchdog] Session ${userId} restart err:`, e.message));
                }
            }

            // 2. Revive any saved user credentials that dropped from memory
            try {
                const credDocs = await SessionAuth.find({ id: { $regex: /_creds\.json$/ } }, { id: 1 }).lean();
                for (const doc of credDocs) {
                    let uId = null;
                    const match = doc.id.match(/^user-(.+?)_creds\.json$/);
                    if (match && match[1]) uId = match[1];
                    const adminMatch = doc.id.match(/^(admin_\d+)_creds\.json$/);
                    if (adminMatch && adminMatch[1]) uId = adminMatch[1];
                    if (uId) {
                        if (String(uId).trim().toUpperCase() === 'ADMIN') continue;
                        const active = sessions.get(uId);
                        // Skip if session is active/connecting, or explicitly logged out — only revive disconnected/dropped sessions
                        if (!active) {
                            // Not in memory at all — check DB before reviving
                        } else if (active.status === 'disconnected' || active.status === 'reconnecting') {
                            // Fall through to revive
                        } else {
                            continue; // connected, connecting, waiting, or logged_out — skip
                        }
                        const dbRec = await WhatsAppSession.findOne({ 
                            $or: [{ ownerUserId: uId }, { sessionId: uId.startsWith('admin_') ? uId : `user-${uId}` }] 
                        }).lean();
                        if (!dbRec || dbRec.status !== 'logged_out') {
                            if (!uId.startsWith('admin_')) {
                                try {
                                    const { User } = require('./auth');
                                    const uDoc = await User.findOne({ userId: uId }).lean();
                                    if (uDoc && (uDoc.status === 'blocked' || uDoc.status === 'inactive')) {
                                        continue;
                                    }
                                    if (uDoc && uDoc.role !== 'admin' && uDoc.planExpiresAt) {
                                        const expTime = new Date(uDoc.planExpiresAt).getTime();
                                        const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
                                        if (!isNaN(expTime) && (Date.now() - expTime > GRACE_PERIOD_MS)) {
                                            continue;
                                        }
                                    }
                                } catch (checkErr) {}
                            }
                            console.log(`[Watchdog] Reviving offline session ${uId} to maintain 24/7 active status`);
                            startUserSession(uId).catch(e => console.error(`[Watchdog] Revive err for ${uId}:`, e.message));
                        }
                    }
                }
            } catch (e) {}
        } catch (err) {
            console.error('[Watchdog] Error in session watchdog loop:', err.message);
        }
    }, 45000);
}

module.exports = {
    sessions,
    startUserSession,
    stopUserSession,
    clearUserCredentials,
    getUserSession,
    getUserQR,
    sendUserMessage,
    getSessionByPhoneOrUserId,
    findOrLoadSession,
    restoreAllSessions,
    startUserSessionWatchdog
};
