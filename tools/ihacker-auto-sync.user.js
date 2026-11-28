// ==UserScript==
// @name         iHacker Cookie Auto-Sync Helper
// @namespace    https://services.easyrechargesolution.com/
// @version      1.0
// @description  Automatically syncs active iHacker verified session cookie to WhatsApp Automation Server
// @author       WhatsApp Automation
// @match        https://www.ihacker.in/phonelookup/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // 1. Configuration
    const SERVER_URL = 'https://local-whatsapp-eq4i.onrender.com'; // Change to your server URL
    const SYNC_KEY = 'ers_sync_secret_8899'; // Default sync key

    function getCookie(name) {
        const v = document.cookie.match('(^|;) ?' + name + '=([^;]*)(;|$)');
        return v ? v[2] : null;
    }

    function syncCookieToServer(cookieVal) {
        if (!cookieVal) return;
        console.log('[iHacker Sync] Pushing cookie to server:', cookieVal);

        GM_xmlhttpRequest({
            method: 'POST',
            url: SERVER_URL.replace(/\/+$/, '') + '/api/sync/ihacker-cookie',
            headers: {
                'Content-Type': 'application/json',
                'x-sync-key': SYNC_KEY
            },
            data: JSON.stringify({
                cookie: 'IHKPHONE=' + cookieVal
            }),
            onload: function(response) {
                console.log('[iHacker Sync] Server response:', response.responseText);
                showNotification('Cookie Synced to Server ✓');
            },
            onerror: function(err) {
                console.error('[iHacker Sync] Error syncing cookie:', err);
            }
        });
    }

    function showNotification(text) {
        let el = document.getElementById('ihk-userscript-badge');
        if (!el) {
            el = document.createElement('div');
            el.id = 'ihk-userscript-badge';
            el.style.cssText = 'position:fixed;bottom:20px;right:20px;background:#1e293b;color:#38bdf8;padding:8px 14px;border-radius:8px;font-size:12px;font-weight:700;z-index:999999;box-shadow:0 4px 12px rgba(0,0,0,0.4);border:1px solid #38bdf8;';
            document.body.appendChild(el);
        }
        el.textContent = text;
        setTimeout(() => { if (el) el.textContent = 'Auto-Sync Active (Server Connected)'; }, 3000);
    }

    // Check cookie on page load
    const cookie = getCookie('IHKPHONE');
    if (cookie) {
        syncCookieToServer(cookie);
    }

    // Auto-refresh tab every 14 minutes to keep Turnstile session permanently warm
    setInterval(() => {
        location.reload();
    }, 14 * 60 * 1000);
})();
