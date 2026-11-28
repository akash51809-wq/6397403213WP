/**
 * iHacker Auto-Sync Helper - Content Script
 * Runs on https://www.ihacker.in/phonelookup/*
 * Detects verified Turnstile status and notifies background worker to sync cookie
 */

(function() {
  'use strict';

  console.log('[iHacker Auto-Sync] Content script loaded.');

  // Inject a small status badge at bottom right
  const badge = document.createElement('div');
  badge.id = 'ihk-sync-badge';
  badge.style.cssText = `
    position: fixed;
    bottom: 16px;
    right: 16px;
    z-index: 999999;
    background: #0f172a;
    color: #e2e8f0;
    padding: 10px 14px;
    border-radius: 8px;
    font-family: system-ui, -apple-system, sans-serif;
    font-size: 12px;
    font-weight: 600;
    box-shadow: 0 4px 12px rgba(0,0,0,0.5);
    border: 1px solid #334155;
    display: flex;
    align-items: center;
    gap: 8px;
  `;
  badge.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;"></span> Auto-Sync: Ready`;
  document.body.appendChild(badge);

  function notifySync(status, text) {
    if (badge) {
      const color = status === 'success' ? '#22c55e' : (status === 'syncing' ? '#eab308' : '#ef4444');
      badge.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};"></span> ${text}`;
    }
  }

  // Trigger sync via background script
  function triggerSync() {
    notifySync('syncing', 'Syncing cookie to WhatsApp server...');
    chrome.runtime.sendMessage({ action: 'syncNow' }, (res) => {
      if (res && res.success) {
        notifySync('success', 'Cookie Synced to Server ✓');
      } else {
        notifySync('error', (res && res.message) || 'Sync failed');
      }
    });
  }

  // Watch for Turnstile verification hint on page
  const observer = new MutationObserver(() => {
    const hint = document.getElementById('tsHint');
    if (hint && hint.textContent && hint.textContent.includes('Verified')) {
      console.log('[iHacker Auto-Sync] Detected Turnstile Verification!');
      triggerSync();
    }
  });

  observer.observe(document.body, { childList: true, subtree: true, characterData: true });

  // Initial sync check on page load
  setTimeout(triggerSync, 1500);

  // Auto-refresh the page tab every 14 minutes to keep session permanently warm
  setInterval(() => {
    console.log('[iHacker Auto-Sync] Refreshing tab to refresh verification pass...');
    location.reload();
  }, 14 * 60 * 1000);
})();
