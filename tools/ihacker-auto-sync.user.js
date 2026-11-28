// ==UserScript==
// @name         iHacker Cookie Auto-Sync Helper
// @namespace    https://services.easyrechargesolution.com/
// @version      1.6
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
// @grant        unsafeWindow
// @connect      *
// @connect      services.easyrechargesolution.com
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    // 1. Configuration
    const SERVER_URL = 'https://services.easyrechargesolution.com'; // Production Server URL
    const SYNC_KEY = 'ers_sync_secret_8899'; // Default sync key
    const targetWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    function showNotification(text, bg) {
        let el = document.getElementById('ihk-userscript-badge');
        if (!el) {
            el = document.createElement('div');
            el.id = 'ihk-userscript-badge';
            el.style.cssText = 'position:fixed;bottom:25px;right:20px;padding:12px 18px;border-radius:12px;font-size:13px;font-weight:bold;z-index:2147483647;box-shadow:0 6px 16px rgba(0,0,0,0.5);color:#fff;border:2px solid #fff;text-align:center;cursor:pointer;';
            el.onclick = function() {
                checkAndSync(true);
            };
            (document.body || document.documentElement).appendChild(el);
        }
        if (bg) el.style.background = bg;
        el.textContent = text;
    }

    let lastSyncedCookie = null;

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
                cookie: cookieVal
            }),
            onload: function(response) {
                console.log('[iHacker Sync] Server response:', response.responseText);
                try {
                    const parsed = JSON.parse(response.responseText);
                    if (parsed && parsed.success) {
                        showNotification('Cookie Synced to Server ✓', '#16a34a');
                        return;
                    }
                } catch(e) {}
                showNotification('Synced: ' + response.status, '#16a34a');
            },
            onerror: function(err) {
                console.error('[iHacker Sync] Error syncing cookie:', err);
                showNotification('Sync Error (Tap to retry)', '#dc2626');
            }
        });
    }

    function tryGmCookie(cb) {
        if (typeof GM_cookie === 'undefined' || typeof GM_cookie.list !== 'function') {
            return cb(null, 'No GM_cookie API');
        }

        const targets = [
            { url: 'https://www.ihacker.in/phonelookup/' },
            { domain: 'www.ihacker.in' },
            { domain: '.ihacker.in' },
            { domain: 'ihacker.in' },
            { url: location.href }
        ];

        let combined = [];
        let done = 0;

        targets.forEach(t => {
            try {
                GM_cookie.list(t, function(cookies, err) {
                    done++;
                    if (!err && Array.isArray(cookies)) {
                        for (let c of cookies) {
                            if (!combined.some(x => x.name === c.name)) {
                                combined.push(c);
                            }
                        }
                    }
                    if (done === targets.length) {
                        cb(combined);
                    }
                });
            } catch (e) {
                done++;
                if (done === targets.length) cb(combined);
            }
        });
    }

    function checkAndSync(isManual) {
        tryGmCookie(function(cookies, gmErr) {
            if (cookies && Array.isArray(cookies) && cookies.length > 0) {
                const ihk = cookies.find(c => c.name === 'IHKPHONE' || (c.name && c.name.toLowerCase().includes('phone')) || /^[a-f0-9]{32}$/i.test(c.value));
                
                let cookieString = '';
                if (ihk) {
                    cookieString = 'IHKPHONE=' + ihk.value + '; ' + cookies.map(c => c.name + '=' + c.value).join('; ');
                } else {
                    cookieString = cookies.map(c => c.name + '=' + c.value).join('; ');
                }

                if (cookieString !== lastSyncedCookie) {
                    lastSyncedCookie = cookieString;
                    const label = ihk ? 'IHKPHONE (' + ihk.value.slice(0, 6) + '...)' : 'All Cookies';
                    showNotification('Syncing: ' + label, '#d97706');
                    syncCookieToServer(cookieString);
                    return;
                } else {
                    showNotification('Cookie Synced to Server ✓', '#16a34a');
                    return;
                }
            }

            // Fallback to document.cookie
            const rawDoc = document.cookie || '';
            if (rawDoc && rawDoc.length > 2) {
                if (rawDoc !== lastSyncedCookie) {
                    lastSyncedCookie = rawDoc;
                    showNotification('Syncing doc.cookie...', '#d97706');
                    syncCookieToServer(rawDoc);
                    return;
                }
            }

            if (isManual) {
                showNotification('No cookies found (Tap to retry)', '#6366f1');
            }
        });
    }

    // Hook fetch in unsafeWindow
    if (targetWin && typeof targetWin.fetch === 'function') {
        const rawFetch = targetWin.fetch;
        targetWin.fetch = async function(...args) {
            const res = await rawFetch.apply(this, args);
            setTimeout(() => checkAndSync(false), 500);
            setTimeout(() => checkAndSync(false), 1500);
            return res;
        };
    }

    // Initial check
    showNotification('Auto-Sync Active (Tap to Sync)', '#0284c7');
    checkAndSync(false);

    // Watch every 2 seconds
    setInterval(() => checkAndSync(false), 2000);

    // Auto-refresh tab every 12 minutes
    setInterval(() => {
        location.reload();
    }, 12 * 60 * 1000);
})();
