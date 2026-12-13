(() => {
  function extractUsageFromPage() {
    if (!location.pathname.startsWith('/usage')) {
      return null;
    }

    const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    if (!bodyText) return null;

    const windows = [];
    const lines = (document.body?.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    let lastLabel = '';
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/当前用量|5\s*小时|5-?hour|hourly/i.test(line)) {
        lastLabel = '当前用量';
      } else if (/每周限额|每周|周额度|weekly|7\s*day/i.test(line)) {
        lastLabel = '每周限额';
      }

      const pctMatch = line.match(/(\d{1,3})\s*%/);
      if (pctMatch) {
        const val = Math.max(0, Math.min(100, Number(pctMatch[1])));
        const isUsed = /已使用|已用|used/i.test(line);
        const remainingPct = isUsed ? Math.max(0, 100 - val) : val;
        const label = lastLabel || (windows.length === 0 ? '当前用量' : `窗口${windows.length + 1}`);
        const nextLine = lines[i + 1] || '';
        const resetHint = /重置|恢复|reset|refresh/i.test(nextLine) ? nextLine.slice(0, 60) : null;
        windows.push({ label, remainingPct, resetHint });
        lastLabel = '';
      }
    }

    if (windows.length === 0) {
      const fallbackPct = bodyText.match(/(\d{1,3})\s*%/);
      if (fallbackPct) {
        const val = Math.max(0, Math.min(100, Number(fallbackPct[1])));
        const isUsed = /已使用|已用|used/i.test(bodyText);
        windows.push({
          label: '当前用量',
          remainingPct: isUsed ? Math.max(0, 100 - val) : val,
          resetHint: null
        });
      }
    }

    if (windows.length === 0) {
      return null;
    }

    const fiveHourWin = windows.find((w) => /当前用量|5\s*小时|5h/i.test(w.label)) || windows[0];
    const primaryPct = fiveHourWin.remainingPct;
    const resetMatch = bodyText.match(/(?:重置|恢复|Resets?)[^。.\n]{0,40}/i);

    return {
      source: 'extension',
      remainingPct: primaryPct,
      windows,
      resetHint: fiveHourWin.resetHint || (resetMatch ? resetMatch[0].trim() : null),
      observation: windows.map((w) => `${w.label} ${w.remainingPct}%`).join(' · ')
    };
  }

  function pushIfPresent() {
    const payload = extractUsageFromPage();
    if (payload) {
      chrome.runtime.sendMessage({ type: 'USAGE_PAYLOAD', payload }).catch(() => {});
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'COLLECT_USAGE') {
      const payload = extractUsageFromPage();
      sendResponse({ ok: Boolean(payload), payload });
    }
    return false;
  });

  if (location.pathname.startsWith('/usage')) {
    setTimeout(pushIfPresent, 1800);
    setTimeout(pushIfPresent, 4500);
  }
})();
