const urlInput = document.getElementById('xr-url');
const statusEl = document.getElementById('status');

async function loadState() {
  const data = await chrome.storage.local.get({
    xrConsoleUrl: 'http://127.0.0.1:3847',
    lastSyncStatus: '',
    lastSyncError: ''
  });
  urlInput.value = data.xrConsoleUrl;
  if (data.lastSyncError) {
    statusEl.textContent = `状态：${data.lastSyncError}`;
  } else if (data.lastSyncStatus) {
    statusEl.textContent = `状态：${data.lastSyncStatus}`;
  } else {
    statusEl.textContent = '每 5 分钟自动从已打开的 usage 页同步';
  }
}

document.getElementById('btn-save').addEventListener('click', async () => {
  const val = urlInput.value.trim().replace(/\/+$/, '') || 'http://127.0.0.1:3847';
  await chrome.storage.local.set({ xrConsoleUrl: val });
  statusEl.textContent = `已保存地址: ${val}`;
});

document.getElementById('btn-sync').addEventListener('click', async () => {
  statusEl.textContent = '同步中...';
  const resp = await chrome.runtime.sendMessage({ type: 'MANUAL_SYNC' });
  if (resp?.ok) {
    await loadState();
  } else {
    statusEl.textContent = `同步失败：${resp?.error || '未知错误'}`;
  }
});

document.getElementById('btn-open-usage').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://gemini.google.com/usage' });
});

loadState();
