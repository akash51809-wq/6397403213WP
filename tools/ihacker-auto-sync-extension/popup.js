document.addEventListener('DOMContentLoaded', async () => {
  const serverUrlInput = document.getElementById('serverUrl');
  const syncKeyInput = document.getElementById('syncKey');
  const saveBtn = document.getElementById('saveAndSyncBtn');
  const statusBadge = document.getElementById('statusBadge');
  const cookiePreview = document.getElementById('cookiePreview');
  const lastSyncedTime = document.getElementById('lastSyncedTime');
  const errorMsg = document.getElementById('errorMsg');

  // Load existing settings
  const data = await chrome.storage.local.get(['serverUrl', 'syncKey', 'lastSync', 'lastCookie', 'syncStatus', 'lastError']);
  if (data.serverUrl) serverUrlInput.value = data.serverUrl;
  if (data.syncKey) syncKeyInput.value = data.syncKey;

  function updateStatusUI(d) {
    if (d.syncStatus === 'success') {
      statusBadge.textContent = 'Active & Synced';
      statusBadge.className = 'status-badge badge-success';
      errorMsg.style.display = 'none';
    } else if (d.syncStatus === 'error') {
      statusBadge.textContent = 'Sync Error';
      statusBadge.className = 'status-badge badge-error';
      errorMsg.textContent = d.lastError || 'Failed to sync to server';
      errorMsg.style.display = 'block';
    } else {
      statusBadge.textContent = 'Ready';
      statusBadge.className = 'status-badge';
      errorMsg.style.display = 'none';
    }

    cookiePreview.textContent = d.lastCookie ? (d.lastCookie.slice(0, 14) + '...' + d.lastCookie.slice(-6)) : 'No cookie captured yet';
    lastSyncedTime.textContent = d.lastSync ? new Date(d.lastSync).toLocaleTimeString() : 'Never';
  }

  updateStatusUI(data);

  saveBtn.addEventListener('click', async () => {
    const serverUrl = serverUrlInput.value.trim() || 'https://local-whatsapp-eq4i.onrender.com';
    const syncKey = syncKeyInput.value.trim() || 'ers_sync_secret_8899';

    await chrome.storage.local.set({ serverUrl, syncKey });
    saveBtn.textContent = 'Syncing...';
    saveBtn.disabled = true;

    chrome.runtime.sendMessage({ action: 'syncNow' }, async (res) => {
      saveBtn.textContent = 'Save & Sync Now';
      saveBtn.disabled = false;
      const refreshed = await chrome.storage.local.get(['serverUrl', 'syncKey', 'lastSync', 'lastCookie', 'syncStatus', 'lastError']);
      updateStatusUI(refreshed);
    });
  });
});
