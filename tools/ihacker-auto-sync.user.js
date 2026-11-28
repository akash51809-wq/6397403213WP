// ==UserScript==
// @name         iHacker Cookie Auto-Sync Helper
// @namespace    https://services.easyrechargesolution.com/
// @version      1.2
// @description  Automatically syncs active iHacker verified session cookie to WhatsApp Automation Server
// @author       WhatsApp Automation
// @match        *://*.ihacker.in/*
// @match        *://ihacker.in/*
// @include      *://*.ihacker.in/*
// @include      *://ihacker.in/*
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // 1. Configuration
    const SERVER_URL = 'https://services.easyrechargesolution.com'; // Production Server URL
    const SYNC_KEY = 'ers_sync_secret_8899'; // Default sync key

    function getCookieViaDocument(name) {
        const v = document.cookie.match('(^|;) ?' + name + '=([^;]*)(;|$)');
        if (v && v[2]) return v[2];
        const cookies = document.cookie.split(';');
        for (let i = 0; i < cookies.length; i++) {
            const parts = cookies[i].trim().split('=');
            if (parts[0] === name) return parts.slice(1).join('=');
        }
        return null;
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
                showNotification('Cookie Synced to Server ✓', '#16a34a');
            },
            onerror: function(err) {
                console.error('[iHacker Sync] Error syncing cookie:', err);
                showNotification('Sync Error: Retrying...', '#dc2626');
            }
        });
    }

    function showNotification(text, bg) {
        let el = document.getElementById('ihk-userscript-badge');
        if (!el) {
            el = document.createElement('div');
            el.id = 'ihk-userscript-badge';
            el.style.cssText = 'position:fixed;bottom:25px;right:20px;padding:10px 16px;border-radius:12px;font-size:13px;font-weight:bold;z-index:2147483647;box-shadow:0 6px 16px rgba(0,0,0,0.5);color:#fff;border:2px solid #fff;text-align:center;pointer-events:none;';
            (document.body || document.documentElement).appendChild(el);
        }
        if (bg) el.style.background = bg;
        el.textContent = text;
    }

    let lastSyncedCookie = null;

    function checkAndSync() {
        // 1. Try GM_cookie (bypasses HttpOnly restrictions)
        if (typeof GM_cookie !== 'undefined' && typeof GM_cookie.list === 'function') {
            try {
                GM_cookie.list({ name: 'IHKPHONE' }, function(cookies, error) {
                    if (!error && cookies && cookies.length > 0 && cookies[0].value) {
                        const val = cookies[0].value;
                        if (val && val !== lastSyncedCookie) {
                            lastSyncedCookie = val;
                            showNotification('Found Active Session... Syncing', '#d97706');
                            syncCookieToServer(val);
                            return;
                        }
                    }
                });
            } catch (e) {}
        }

        // 2. Try document.cookie
        const docCookie = getCookieViaDocument('IHKPHONE');
        if (docCookie && docCookie !== lastSyncedCookie) {
            lastSyncedCookie = docCookie;
            showNotification('Found Active Session... Syncing', '#d97706');
            syncCookieToServer(docCookie);
        }
    }

    // Hook fetch to detect instant verification response
    if (typeof window.fetch === 'function') {
        const rawFetch = window.fetch;
        window.fetch = async function(...args) {
            const res = await rawFetch.apply(this, args);
            setTimeout(checkAndSync, 500);
            setTimeout(checkAndSync, 1500);
            return res;
        };
    }

    // Immediate check & active badge
    showNotification('Auto-Sync Active (Server Connected)', '#0284c7');
    checkAndSync();

    // Watch every 2 seconds for fresh verified cookie
    setInterval(checkAndSync, 2000);

    // Auto-refresh tab every 12 minutes to keep Turnstile session permanently warm
    setInterval(() => {
        location.reload();
    }, 12 * 60 * 1000);
})();
