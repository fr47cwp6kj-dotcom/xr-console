const DEFAULT_URL = 'http://127.0.0.1:3847';
const ALARM_NAME = 'xr_gemini_quota_sync';

async function getConfig() {
  const res = await chrome.storage.local.get({ xrConsoleUrl: DEFAULT_URL });
  return (res.xrConsoleUrl || DEFAULT_URL).replace(/\/+$/, '');
}

async function postToXrConsole(payload) {
  const baseUrl = await getConfig();
  try {
    const res = await fetch(`${baseUrl}/api/gemini/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    await chrome.storage.local.set({
      lastSyncAt: Date.now(),
      lastSyncStatus: `已同步: ${payload.observation || `${payload.remainingPct}%`}`,
      lastSyncError: ''
    });
    return { ok: true, data };
  } catch (err) {
    await chrome.storage.local.set({
      lastSyncError: err?.message || '推送失败'
    });
    return { ok: false, error: err?.message || '推送失败' };
  }
}

async function syncFromOpenUsageTab({ reloadFirst = false } = {}) {
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/usage*' });
  if (!tabs || tabs.length === 0) {
    await chrome.storage.local.set({
      lastSyncError: '未检测到打开的 gemini.google.com/usage 标签页'
    });
    return { ok: false, error: '请先在浏览器中打开 gemini.google.com/usage' };
  }

  if (reloadFirst) {
    // 静默刷新首个 usage 标签页；页面加载完成后 content.js 会自动提取最新额度并推送
    try {
      await chrome.tabs.reload(tabs[0].id);
      return { ok: true, reloaded: true };
    } catch {
      // fallback to direct message
    }
  }

  for (const tab of tabs) {
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'COLLECT_USAGE' });
      if (resp?.ok && resp.payload) {
        return await postToXrConsole(resp.payload);
      }
    } catch {
      // try next tab
    }
  }
  return { ok: false, error: '未能从页面提取到额度百分比，请刷新 usage 页面后重试' };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 5 });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 5 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    syncFromOpenUsageTab({ reloadFirst: true });
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'USAGE_PAYLOAD' && msg.payload) {
    postToXrConsole(msg.payload).then(sendResponse);
    return true;
  }
  if (msg?.type === 'MANUAL_SYNC') {
    syncFromOpenUsageTab({ reloadFirst: false }).then(sendResponse);
    return true;
  }
  return false;
});
