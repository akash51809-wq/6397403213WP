/**
 * iHacker Auto-Sync Helper - Background Service Worker
 * Listens for cookie updates on ihacker.in and pushes them to WhatsApp Automation Server
 */

const DEFAULT_SERVER_URL = 'https://services.easyrechargesolution.com';
const DEFAULT_SYNC_KEY = 'ers_sync_secret_8899';

async function getConfig() {
  const data = await chrome.storage.local.get(['serverUrl', 'syncKey', 'lastSync', 'lastCookie']);
  return {
    serverUrl: (data.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, ''),
    syncKey: data.syncKey || DEFAULT_SYNC_KEY,
    lastSync: data.lastSync || null,
    lastCookie: data.lastCookie || null
  };
}

async function syncCookieToServer(cookieValue) {
  if (!cookieValue) return;

  const config = await getConfig();
  const endpoint = `${config.serverUrl}/api/sync/ihacker-cookie`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sync-key': config.syncKey
      },
      body: JSON.stringify({
        cookie: cookieValue.startsWith('IHKPHONE=') ? cookieValue : `IHKPHONE=${cookieValue}`
      })
    });

    const json = await res.json().catch(() => ({}));
    if (res.ok && json.success) {
      await chrome.storage.local.set({
        lastSync: new Date().toISOString(),
        lastCookie: cookieValue,
        syncStatus: 'success',
        lastError: null
      });
      console.log('[iHacker Sync] Cookie pushed successfully to server:', json);
    } else {
      throw new Error(json.message || `Server returned HTTP ${res.status}`);
    }
  } catch (err) {
    console.error('[iHacker Sync] Failed to sync cookie:', err.message);
    await chrome.storage.local.set({
      syncStatus: 'error',
      lastError: err.message
    });
  }
}

// Check and sync cookie whenever it changes
chrome.cookies.onChanged.addListener((changeInfo) => {
  if (changeInfo.cookie && changeInfo.cookie.domain.includes('ihacker.in') && changeInfo.cookie.name === 'IHKPHONE') {
    if (!changeInfo.removed && changeInfo.cookie.value) {
      console.log('[iHacker Sync] Cookie updated on ihacker.in:', changeInfo.cookie.value);
      syncCookieToServer(changeInfo.cookie.value);
    }
  }
});

// Periodic alarm (every 5 minutes) to ensure server always has active cookie
chrome.alarms.create('checkCookieAlarm', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'checkCookieAlarm') {
    const cookie = await chrome.cookies.get({
      url: 'https://www.ihacker.in/phonelookup/',
      name: 'IHKPHONE'
    });
    if (cookie && cookie.value) {
      syncCookieToServer(cookie.value);
    }
  }
});

// Message listener from content script or popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'syncNow') {
    chrome.cookies.get({
      url: 'https://www.ihacker.in/phonelookup/',
      name: 'IHKPHONE'
    }).then(cookie => {
      if (cookie && cookie.value) {
        syncCookieToServer(cookie.value).then(() => sendResponse({ success: true, cookie: cookie.value }));
      } else {
        sendResponse({ success: false, message: 'IHKPHONE cookie not found. Please visit ihacker.in/phonelookup first.' });
      }
    });
    return true;
  }
});
