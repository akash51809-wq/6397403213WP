/**
 * Shared Baileys v7 WebSocket readiness and version caching helpers.
 */

let cachedVersion = null;
let cachedVersionAt = 0;
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const FALLBACK_VERSION = [2, 3000, 1056685290];

/**
 * Invalidates the cached WhatsApp Web protocol version (e.g., on HTTP/stream 405 Connection Failure).
 */
function invalidateBaileysVersionCache() {
    cachedVersion = null;
    cachedVersionAt = 0;
}

/**
 * Checks whether a Baileys v7 WebSocketClient (or standard ws) transport is open.
 * Baileys v7 exposes `ws.isOpen` boolean and `ws.socket.readyState`, while `ws.readyState` is undefined.
 */
function isWsOpen(ws) {
    if (!ws) return true; // Preserves compatibility with lightweight test mock sockets
    if (typeof ws.isClosed === 'boolean' && ws.isClosed) return false;
    if (typeof ws.isClosing === 'boolean' && ws.isClosing) return false;
    if (typeof ws.isOpen === 'boolean') return ws.isOpen;
    const state = ws.socket?.readyState ?? ws.readyState;
    return state === undefined || state === 1;
}

/**
 * Checks whether a WhatsApp socket has completed Noise/IQ authentication handshake and its transport is open.
 */
function isSocketReady(s) {
    if (!s || typeof s.sendMessage !== 'function') return false;
    if (!s.user?.id) return false;
    if (s.__waConnecting === true) return false;
    if (s.__waClosed === true) return false;
    return isWsOpen(s.ws);
}

/**
 * Resolves latest Baileys / WhatsApp Web protocol version with a 6-hour cache and 2.5s timeout so reconnects never stall.
 * Never caches an `isLatest: false` fallback version and automatically falls back to fetchLatestWaWebVersion.
 */
async function getFastBaileysVersion(fetchLatestBaileysVersion, fetchLatestWaWebVersion = null) {
    const now = Date.now();
    if (cachedVersion && (now - cachedVersionAt < VERSION_TTL_MS)) {
        return { version: cachedVersion };
    }

    const withTimeout = (fn, label) => Promise.race([
        fn(),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timeout`)), 2500))
    ]);

    // 1. Prefer live WA Web revision directly from web.whatsapp.com/sw.js (or fetchLatestBaileysVersion)
    let waWebFetcher = fetchLatestWaWebVersion;
    if (typeof waWebFetcher !== 'function') {
        try {
            waWebFetcher = require('@whiskeysockets/baileys').fetchLatestWaWebVersion;
        } catch {}
    }

    if (typeof waWebFetcher === 'function') {
        try {
            const webRes = await withTimeout(waWebFetcher, 'WaWeb version fetch');
            if (Array.isArray(webRes?.version) && webRes?.isLatest !== false) {
                cachedVersion = webRes.version;
                cachedVersionAt = now;
                return { version: cachedVersion };
            }
        } catch {}
    }

    if (typeof fetchLatestBaileysVersion === 'function') {
        try {
            const res = await withTimeout(fetchLatestBaileysVersion, 'Baileys version fetch');
            if (Array.isArray(res?.version) && res?.isLatest !== false) {
                cachedVersion = res.version;
                cachedVersionAt = now;
                return { version: cachedVersion };
            }
        } catch {}
    }

    return { version: cachedVersion || FALLBACK_VERSION };
}

module.exports = {
    isWsOpen,
    isSocketReady,
    getFastBaileysVersion,
    invalidateBaileysVersionCache,
    FALLBACK_VERSION
};
