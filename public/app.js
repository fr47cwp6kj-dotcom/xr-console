const state = {
  bootstrap: null,
  activeView: 'overview',
  theme: localStorage.getItem('xr_theme') || 'dark'
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

function formatRate(bps) {
  if (!Number.isFinite(bps) || bps === null) return '--';
  if (bps < 1024) return `${bps} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatTimeHm(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function diffDaysFromToday(dateStr) {
  const today = new Date();
  const base = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const parts = String(dateStr || '').split('-').map(Number);
  if (parts.length !== 3) return null;
  const target = new Date(parts[0], parts[1] - 1, parts[2]);
  return Math.round((target - base) / 86400000);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: options.body && !(options.body instanceof ArrayBuffer) && typeof options.body === 'string'
      ? { 'Content-Type': 'application/json', ...(options.headers || {}) }
      : (options.headers || {}),
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem('xr_theme', state.theme);
  const btn = $('btn-theme');
  if (btn) btn.textContent = state.theme === 'dark' ? '浅色' : '深色';
}

function switchView(viewName) {
  if (!$(`view-${viewName}`)) return;
  state.activeView = viewName;
  const topTab = ['quotas', 'todos', 'events'].includes(viewName) ? 'overview' : viewName;
  document.querySelectorAll('.nav-seg').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === topTab);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function openModal(id) {
  $(id)?.classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

function updateClockAndGreeting() {
  const now = new Date();
  const h = now.getHours();
  const hh = String(h).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const weeks = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  $('clock-hm').textContent = `${hh}:${mm}`;
  $('topbar-date').textContent = `${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${weeks[now.getDay()]}`;

  if (state.bootstrap?.pomodoro?.running) {
    renderPomodoro();
  }
}

function getFiveHourPct(item, oq) {
  const wins = Array.isArray(item?.windows) ? item.windows : [];
  const fiveHourWins = wins.filter(
    (w) => typeof w?.remainingPct === 'number' && /5\s*小时|5h|当前用量|主额度/i.test(String(w.label || ''))
  );
  if (fiveHourWins.length > 0) {
    return Math.min(...fiveHourWins.map((w) => w.remainingPct));
  }
  if (item?.provider === 'gemini' && item.remainingPct === null && oq?.connected) {
    return oq.minRemainingPct;
  }
  return item?.remainingPct ?? null;
}

function updateGreetingSummary() {
  const todos = state.bootstrap?.todos || [];
  const pendingTodos = todos.filter((t) => !t.done);
  const events = state.bootstrap?.events || [];
  const upcomingEvents = events
    .map((e) => ({ ...e, diff: diffDaysFromToday(e.date) }))
    .filter((e) => e.diff !== null && e.diff >= 0)
    .sort((a, b) => a.diff - b.diff);
  const todayEvent = upcomingEvents.find((e) => e.diff === 0);

  const quotas = state.bootstrap?.quotas || [];
  const oq = state.bootstrap?.telemetry?.oauthQuota;
  const resolvedQuotas = quotas.map((q) => ({ ...q, pct: getFiveHourPct(q, oq) }));
  const lowQuota = resolvedQuotas
    .filter((q) => q.pct !== null && q.pct <= 20)
    .sort((a, b) => a.pct - b.pct)[0];

  const tel = state.bootstrap?.telemetry;
  const isDsm = Boolean(tel?.synology?.connected);
  const dsmErr = tel?.synology?.error;

  // 1. 头版头条：按紧急度自动挑出此刻最该看的一件事
  const titleEl = $('headline-title');
  const subEl = $('headline-sub');
  const dotEl = $('headline-dot');
  const labelEl = $('headline-label');

  let title = '一切正常';
  let titleCls = 'headline-title';
  let dotCls = 'status-dot online';
  let label = '状态良好';

  if (lowQuota) {
    title = `${lowQuota.label} 仅剩 ${lowQuota.pct}%`;
    titleCls = 'headline-title urgent';
    dotCls = 'status-dot error';
    label = '额度告急';
  } else if (dsmErr) {
    title = '群晖 NAS 连接异常';
    titleCls = 'headline-title urgent';
    dotCls = 'status-dot error';
    label = '设备告警';
  } else if (todayEvent) {
    title = `今天${todayEvent.time ? ` ${todayEvent.time}` : ''} · ${todayEvent.title}`;
    titleCls = 'headline-title warn';
    dotCls = 'status-dot online';
    label = '今日重点日程';
  } else if (pendingTodos.length > 0) {
    title = `还有 ${pendingTodos.length} 项待办未完成`;
    titleCls = 'headline-title';
    label = '今日待办';
  } else if (upcomingEvents.length > 0) {
    const next = upcomingEvents[0];
    title = `${next.title} · 剩 ${next.diff} 天`;
    titleCls = 'headline-title';
    label = '近期关注';
  }

  if (titleEl) {
    titleEl.textContent = title;
    titleEl.className = titleCls;
  }
  if (dotEl) dotEl.className = dotCls;
  if (labelEl) labelEl.textContent = label;

  const subParts = [];
  if (isDsm) {
    subParts.push(`${tel.synology.model}${tel.synology.tempC !== null ? ` ${tel.synology.tempC}°C` : ''} 在线`);
  }
  if (pendingTodos.length > 0) subParts.push(`未完成待办 ${pendingTodos.length} 项`);
  else subParts.push('今日无待办');
  if (upcomingEvents.length > 0) subParts.push(`近期日程 ${upcomingEvents.length} 项`);
  if (subEl) subEl.textContent = subParts.join(' · ');

  // 2. 一眼扫完状态胶囊行（异常自动置顶高亮）
  const chips = [];
  for (const q of resolvedQuotas) {
    if (q.pct !== null) {
      const cls = q.pct <= 15 ? 'chip-red' : (q.pct <= 35 ? 'chip-orange' : 'chip-green');
      chips.push({
        priority: q.pct <= 15 ? 0 : (q.pct <= 35 ? 1 : 3),
        cls,
        text: `${q.label} ${q.pct}%`,
        jump: 'quotas'
      });
    }
  }
  if (isDsm) {
    chips.push({
      priority: 3,
      cls: 'chip-green',
      text: `${tel.synology.model}${tel.synology.tempC !== null ? ` ${tel.synology.tempC}°C` : ''}`,
      jump: 'nas'
    });
  } else if (dsmErr) {
    chips.push({ priority: 0, cls: 'chip-red', text: '群晖离线', jump: 'nas' });
  }
  chips.push({
    priority: pendingTodos.length > 0 ? 2 : 4,
    cls: pendingTodos.length > 0 ? 'chip-orange' : '',
    text: `待办 ${pendingTodos.length}`,
    jump: 'todos'
  });
  chips.push({
    priority: todayEvent ? 1 : (upcomingEvents.length > 0 ? 2 : 4),
    cls: todayEvent ? 'chip-orange' : '',
    text: todayEvent ? `今天 · ${todayEvent.title}` : `日程 ${upcomingEvents.length}`,
    jump: 'events'
  });

  chips.sort((a, b) => a.priority - b.priority);
  const stripEl = $('glance-strip');
  if (stripEl) {
    stripEl.innerHTML = chips.map((c) => `
      <button class="glance-chip ${c.cls} tabular" data-jump="${escapeHtml(c.jump)}">
        <span class="chip-dot"></span>
        <span>${escapeHtml(c.text)}</span>
      </button>
    `).join('');
  }
  syncPetAmbientMood(Boolean(lowQuota || dsmErr));
}

function renderPomodoro() {
  const p = state.bootstrap?.pomodoro;
  if (!p) return;
  let rem = p.remainingSec;
  if (p.running && p.updatedAt) {
    const elapsed = Math.floor((Date.now() - p.updatedAt) / 1000);
    rem = Math.max(0, p.remainingSec - elapsed);
  }
  const mins = String(Math.floor(rem / 60)).padStart(2, '0');
  const secs = String(rem % 60).padStart(2, '0');
  $('pomo-time').textContent = `${mins}:${secs}`;
  $('btn-pomo-toggle').textContent = p.running ? '暂停' : '开始专注';
  document.querySelectorAll('[data-pomo-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.pomoMode === p.mode);
  });
}

function buildQuotaItemHtml(item, oq, showControls = false) {
  const pct = getFiveHourPct(item, oq);
  const hasVal = pct !== null && pct !== undefined;
  const fillCls = !hasVal ? '' : (pct <= 15 ? 'red' : (pct <= 35 ? 'orange' : 'green'));
  const fromAntigravityCli = item.source === 'antigravity-cli';
  const syncState = item.provider === 'antigravity' ? state.bootstrap?.antigravitySync : null;
  const status = syncState === 'failed' ? '自动同步失败'
    : (syncState === 'unavailable' ? '未找到 Antigravity CLI' : item.status || '未同步');
  const meta = fromAntigravityCli && item.updatedAt
    ? `上次同步：${new Date(item.updatedAt).toLocaleString()}`
    : item.observation
    || (item.resetHint ? `重置：${item.resetHint}` : (item.updatedAt ? `更新于 ${formatTimeHm(item.updatedAt)}` : '尚未同步'));

  const windowsHtml = fromAntigravityCli ? (item.windows || []).map((window) => {
    const resetAt = Date.parse(window.resetHint);
    const reset = Number.isFinite(resetAt) ? ` · ${new Date(resetAt).toLocaleString()} 重置` : '';
    return `<div class="quota-foot"><span>${escapeHtml(window.label)}</span><span class="tabular">${escapeHtml(`${window.remainingPct}%${reset}`)}</span></div>`;
  }).join('') : '';

  const controlsHtml = showControls
    ? `<span class="quota-mini-actions">
         <button class="quota-mini-btn" data-quota-edit="${escapeHtml(item.provider)}" data-quota-label="${escapeHtml(item.label)}">校准</button>
         <button class="quota-mini-btn" data-quota-del="${escapeHtml(item.provider)}">移除</button>
       </span>`
    : '';

  return `
    <div class="quota-item">
      <div class="quota-row">
        <div>
          <span class="quota-name">${escapeHtml(item.label)}</span>
          <span class="quota-status">${escapeHtml(status)}</span>
        </div>
        <span class="quota-pct tabular">${hasVal ? `${pct}%` : '--'}</span>
      </div>
      <div class="quota-track"><div class="quota-fill ${fillCls}" style="width:${hasVal ? pct : 0}%"></div></div>
      ${windowsHtml}
      <div class="quota-foot">
        <span>${escapeHtml(meta)}</span>
        ${controlsHtml}
      </div>
    </div>
  `;
}

function renderQuotas() {
  const quotas = state.bootstrap?.quotas || [];
  const j = state.bootstrap?.judgment;
  const q = j?.quota;
  const oq = state.bootstrap?.telemetry?.oauthQuota;

  $('ov-quota-list').innerHTML = quotas.length > 0
    ? quotas.map((item) => {
        const pct = getFiveHourPct(item, oq);
        const hasVal = pct !== null && pct !== undefined;
        const cls = !hasVal ? '' : (pct <= 15 ? 'red' : (pct <= 35 ? 'orange' : 'green'));
        return `
          <div class="glance-quota-tile">
            <div class="glance-quota-top">
              <span class="glance-quota-name">${escapeHtml(item.label)} <span class="quota-status">5h</span></span>
              <span class="glance-quota-num tabular ${cls}">${hasVal ? `${pct}%` : '--'}</span>
            </div>
            <div class="quota-track"><div class="quota-fill ${cls}" style="width:${hasVal ? pct : 0}%"></div></div>
          </div>
        `;
      }).join('')
    : '<div class="empty-hint">暂无 AI 监控项</div>';

  $('full-quota-list').innerHTML = quotas.length > 0
    ? quotas.map((item) => buildQuotaItemHtml(item, oq, true)).join('')
    : '<div class="empty-hint">点击右上角「+ 添加 AI」接入</div>';

  const oauthHtml = oq?.connected
    ? `<div>OAuth 实时配额：${(oq.buckets || []).map((b) => `<span class="tabular">${escapeHtml(b.modelId)} ${b.remainingPct ?? '--'}%</span>`).join(' · ') || '无数据'}</div>`
    : (oq?.error ? `<div style="color:var(--red)">OAuth 异常：${escapeHtml(oq.error)}</div>` : '<div>OAuth 自动采集：未检测到 ~/.gemini/oauth_creds.json</div>');

  $('quota-detail-card').innerHTML = `
    <div>Gemini 状态：${escapeHtml(q?.status || '未同步')} · 今日打开 ${q?.todaySessions ?? 0} 次</div>
    ${oauthHtml}
  `;
  updateGreetingSummary();
}

function buildTodoRowHtml(t) {
  return `
    <div class="clean-row ${t.done ? 'done' : ''}">
      <label class="clean-left">
        <input class="apple-check" type="checkbox" data-todo-toggle="${escapeHtml(t.id)}" ${t.done ? 'checked' : ''}>
        <span class="clean-title">${escapeHtml(t.text)}</span>
      </label>
      <button class="del-btn" data-todo-del="${escapeHtml(t.id)}">删除</button>
    </div>
  `;
}

function renderTodos() {
  const todos = state.bootstrap?.todos || [];
  const pending = todos.filter((t) => !t.done);
  $('card-ov-todos')?.classList.toggle('compact-empty', pending.length === 0);
  $('ov-todo-list').innerHTML = pending.length === 0
    ? ''
    : pending.slice(0, 4).map((t) => `
        <div class="clean-row">
          <label class="clean-left">
            <input class="apple-check" type="checkbox" data-todo-toggle="${escapeHtml(t.id)}">
            <span class="clean-title">${escapeHtml(t.text)}</span>
          </label>
        </div>
      `).join('');
  $('full-todo-list').innerHTML = todos.length === 0
    ? '<div class="empty-hint">暂无提醒事项</div>'
    : todos.map(buildTodoRowHtml).join('');
  updateGreetingSummary();
}

function buildEventRowHtml(ev, showDel = true) {
  const diff = diffDaysFromToday(ev.date);
  let badgeTxt = ev.date;
  let badgeCls = 'subtle-badge';
  if (diff === 0) {
    badgeTxt = '今天';
    badgeCls = 'subtle-badge orange';
  } else if (diff > 0) {
    badgeTxt = `剩 ${diff} 天`;
    badgeCls = diff <= 3 ? 'subtle-badge orange' : 'subtle-badge accent';
  } else if (diff < 0) {
    badgeTxt = `已过 ${Math.abs(diff)} 天`;
  }

  return `
    <div class="clean-row">
      <div class="clean-left" style="flex-direction:column;align-items:flex-start;gap:2px;">
        <div class="clean-title">${escapeHtml(ev.title)}</div>
        <div class="clean-sub tabular">${ev.kind === 'countdown' ? '倒数日' : '日程'} · ${escapeHtml(ev.date)}${ev.time ? ` ${escapeHtml(ev.time)}` : ''}${ev.note ? ` · ${escapeHtml(ev.note)}` : ''}</div>
      </div>
      <div class="action-row">
        <span class="${badgeCls} tabular">${badgeTxt}</span>
        ${showDel ? `<button class="del-btn" data-evt-del="${escapeHtml(ev.id)}">删除</button>` : ''}
      </div>
    </div>
  `;
}

function renderEvents() {
  const events = state.bootstrap?.events || [];
  $('card-ov-events')?.classList.toggle('compact-empty', events.length === 0);
  $('ov-events-list').innerHTML = events.length === 0
    ? ''
    : events.slice(0, 3).map((e) => buildEventRowHtml(e, false)).join('');
  $('full-events-list').innerHTML = events.length === 0
    ? '<div class="empty-hint">暂无日程或倒数日，点右上角添加</div>'
    : events.map((e) => buildEventRowHtml(e, true)).join('');
  updateGreetingSummary();
}

function renderIdeas() {
  const ideas = state.bootstrap?.ideas || [];
  const statusText = { draft: '草稿', doing: '进行中', done: '已落地' };
  const statusCls = { draft: 'subtle-badge', doing: 'subtle-badge orange', done: 'subtle-badge green' };
  $('full-ideas-list').innerHTML = ideas.length === 0
    ? '<div class="empty-hint">还没有灵感笔记，在上方写下第一条吧</div>'
    : ideas.map((it) => `
        <div class="clean-row">
          <div class="clean-left" style="flex-direction:column;align-items:flex-start;gap:2px;">
            <div class="clean-title">${escapeHtml(it.text)}</div>
            <div class="clean-sub tabular">${formatTimeHm(it.createdAt)}</div>
          </div>
          <div class="action-row">
            <button class="${statusCls[it.status] || 'subtle-badge'}" data-idea-cycle="${escapeHtml(it.id)}" data-idea-status="${escapeHtml(it.status)}">${statusText[it.status] || '草稿'}</button>
            <button class="del-btn" data-idea-del="${escapeHtml(it.id)}">删除</button>
          </div>
        </div>
      `).join('');
}

function renderBookmarks() {
  const bookmarks = state.bootstrap?.bookmarks || [];
  const pinnedPill = $('pinned-link-pill');
  if (pinnedPill) {
    if (bookmarks.length > 0) {
      const first = bookmarks[0];
      pinnedPill.href = first.url;
      $('pinned-link-title').textContent = first.title;
      pinnedPill.classList.remove('hidden');
    } else {
      pinnedPill.classList.add('hidden');
    }
  }

  $('full-bookmarks-grid').innerHTML = bookmarks.length === 0
    ? '<div class="empty-hint">暂无收藏网址，点右上角添加</div>'
    : bookmarks.map((b) => `
        <div class="link-tile">
          <a href="${escapeHtml(b.url)}" target="_blank" rel="noopener noreferrer">
            <div class="link-tile-title">${escapeHtml(b.title)} ↗</div>
            <div class="link-tile-url">${escapeHtml(b.url)}</div>
          </a>
          <button class="del-btn" data-bm-del="${escapeHtml(b.id)}">移除</button>
        </div>
      `).join('');
}

function renderSparkline(values = []) {
  const svg = $('cpu-sparkline');
  if (!svg || !values.length) return;
  const w = 240;
  const h = 42;
  const pts = values.map((v, i) => {
    const x = values.length === 1 ? w : (i / (values.length - 1)) * w;
    const y = h - Math.max(3, Math.min(38, (Number(v) / 100) * (h - 6) + 3));
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  svg.innerHTML = `<polyline fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />`;
}

function renderNasAndLive() {
  const tel = state.bootstrap?.telemetry;
  if (!tel) return;

  const isDsm = Boolean(tel.synology?.connected);
  const label = isDsm
    ? `${tel.synology.model}${tel.synology.tempC !== null ? ` · ${tel.synology.tempC}°C` : ''}`
    : (tel.synology?.error ? '群晖 DSM 离线 · 本机实测' : '未连 DSM · 本机实测');

  if ($('ov-nas-source')) $('ov-nas-source').textContent = label;
  if ($('ov-nas-meta')) $('ov-nas-meta').textContent = `CPU ${tel.cpuPct ?? '--'}% · 内存 ${tel.ramPct ?? '--'}%`;
  $('nas-page-badge').textContent = label;

  const errEl = $('nas-page-error');
  if (tel.synology?.error) {
    errEl.textContent = tel.synology.error;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  $('nas-cpu-val').textContent = `${tel.cpuPct ?? '--'}%`;
  $('nas-ram-val').textContent = `${tel.ramPct ?? '--'}%`;
  $('nas-net-val').textContent = tel.netRxBps !== null ? `↓${formatRate(tel.netRxBps)}` : '本机';
  renderSparkline(tel.cpuHistory || []);

  const vols = tel.volumes || [];
  $('nas-page-volumes').innerHTML = vols.length === 0
    ? '<div class="empty-hint">暂无存储卷信息</div>'
    : vols.map((v) => {
        const cls = v.usedPct >= 90 ? 'red' : (v.usedPct >= 75 ? 'orange' : 'green');
        return `
          <div class="quota-item">
            <div class="quota-row">
              <span class="quota-name">${escapeHtml(v.mount)}</span>
              <span class="quota-pct tabular">${v.usedPct}%</span>
            </div>
            <div class="quota-track"><div class="quota-fill ${cls}" style="width:${v.usedPct}%"></div></div>
            <div class="quota-foot tabular"><span>${formatBytes(v.usedBytes)} / ${formatBytes(v.totalBytes)}</span></div>
          </div>
        `;
      }).join('');

  const tasks = state.bootstrap?.tasks || [];
  const ai = tel.ai || {};
  const liveItems = [];
  for (const t of tasks) liveItems.push({ title: t.name, sub: `${t.source} · ${t.summary || t.status}`, tag: t.status });
  for (const c of (ai.containers || [])) liveItems.push({ title: `容器 · ${c.name}`, sub: c.image || 'Docker', tag: c.up ? '运行中' : '已停止' });
  for (const p of (ai.processes || [])) liveItems.push({ title: p.name, sub: p.command, tag: `CPU ${p.cpuPct}%` });

  $('live-count').textContent = `${liveItems.length} 项`;
  $('live-list').innerHTML = liveItems.length === 0
    ? '<div class="empty-hint">当前无运行中的 AI 任务或容器</div>'
    : liveItems.map((it) => `
        <div class="clean-row">
          <div class="clean-left" style="flex-direction:column;align-items:flex-start;gap:2px;">
            <div class="clean-title">${escapeHtml(it.title)}</div>
            <div class="clean-sub">${escapeHtml(it.sub)}</div>
          </div>
          <span class="subtle-badge">${escapeHtml(it.tag)}</span>
        </div>
      `).join('');
}

function renderSubscriptions() {
  const subs = state.bootstrap?.subscriptions || [];
  $('subs-list').innerHTML = subs.length === 0
    ? '<div class="empty-hint">暂无订阅</div>'
    : subs.map((s) => `
        <div class="clean-row">
          <div class="clean-left" style="flex-direction:column;align-items:flex-start;gap:2px;">
            <div class="clean-title">${escapeHtml(s.name)}</div>
            <div class="clean-sub">${escapeHtml(s.price)} ${s.note ? `· ${escapeHtml(s.note)}` : ''}</div>
          </div>
          <button class="del-btn" data-sub-del="${escapeHtml(s.id)}">移除</button>
        </div>
      `).join('');
}

function renderSettingsForm() {
  const s = state.bootstrap?.settings;
  if (!s) return;
  $('set-syno-url').value = s.synology?.url || '';
  $('set-syno-user').value = s.synology?.username || '';
  $('set-syno-tls').checked = s.synology?.insecureTls !== false;
  $('set-ollama-url').value = s.probes?.ollamaUrl || '';
  $('set-comfy-url').value = s.probes?.comfyuiUrl || '';
  $('set-scan-dirs').value = (s.scanDirs || []).join(', ');
  $('set-gemini-oauth-path').value = s.geminiOauthPath || '~/.gemini/oauth_creds.json';
  if ($('set-llm-url')) $('set-llm-url').value = s.llm?.baseUrl || 'https://api.deepseek.com';
  if ($('set-llm-model')) $('set-llm-model').value = s.llm?.model || 'deepseek-chat';
  $('syno-pwd-hint').textContent = state.bootstrap.hasSynologyPassword ? '(已保存)' : '(未设置)';
  $('gemini-key-hint').textContent = state.bootstrap.hasGeminiApiKey ? '(已保存)' : '(未设置)';
  if ($('llm-key-hint')) $('llm-key-hint').textContent = state.bootstrap.hasLlmApiKey ? '(已保存)' : '(未设置)';
}

function renderAll() {
  if (!state.bootstrap) return;
  renderPomodoro();
  renderQuotas();
  renderTodos();
  renderEvents();
  renderIdeas();
  renderBookmarks();
  renderNasAndLive();
  renderSubscriptions();
  renderSettingsForm();
}

function connectSse() {
  const dot = $('sse-dot');
  const es = new EventSource('/api/stream');
  es.addEventListener('hello', () => { dot.className = 'status-dot online'; });
  const bind = (name, fn) => {
    es.addEventListener(name, (ev) => {
      if (!state.bootstrap) return;
      try { fn(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
  };
  bind('hello', (d) => {
    if (!Array.isArray(d.quotas)) return;
    state.bootstrap.quotas = d.quotas;
    state.bootstrap.antigravitySync = d.antigravitySync;
    renderQuotas();
  });
  bind('telemetry', (d) => { state.bootstrap.telemetry = d; renderNasAndLive(); renderQuotas(); });
  bind('judgment', (d) => { state.bootstrap.judgment = d; renderQuotas(); });
  bind('geminiSignals', (d) => { state.bootstrap.geminiSignals = d; renderQuotas(); });
  bind('quotas', (d) => { state.bootstrap.quotas = d; renderQuotas(); });
  bind('antigravitySync', (d) => { state.bootstrap.antigravitySync = d; renderQuotas(); });
  bind('tasks', (d) => { state.bootstrap.tasks = d; renderNasAndLive(); });
  bind('todos', (d) => { state.bootstrap.todos = d; renderTodos(); });
  bind('events', (d) => { state.bootstrap.events = d; renderEvents(); });
  bind('ideas', (d) => { state.bootstrap.ideas = d; renderIdeas(); });
  bind('bookmarks', (d) => { state.bootstrap.bookmarks = d; renderBookmarks(); });
  bind('subscriptions', (d) => { state.bootstrap.subscriptions = d; renderSubscriptions(); });
  bind('pomodoro', (d) => { state.bootstrap.pomodoro = d; renderPomodoro(); });
  bind('settings', (d) => {
    if (d.settings) state.bootstrap.settings = d.settings;
    if (typeof d.hasGeminiApiKey === 'boolean') state.bootstrap.hasGeminiApiKey = d.hasGeminiApiKey;
    if (typeof d.hasSynologyPassword === 'boolean') state.bootstrap.hasSynologyPassword = d.hasSynologyPassword;
    if (typeof d.hasLlmApiKey === 'boolean') state.bootstrap.hasLlmApiKey = d.hasLlmApiKey;
    renderSettingsForm();
  });
  es.onerror = () => { dot.className = 'status-dot error'; };
}

function bindEvents() {
  $('btn-theme').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));
  $('btn-quick-add').addEventListener('click', () => openModal('modal-quick'));

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.querySelector('.brand-btn')?.addEventListener('dblclick', () => {
    switchView('settings');
  });

  document.body.addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump]');
    if (jump) { switchView(jump.dataset.jump); return; }
    const closeId = e.target.dataset?.closeModal;
    if (closeId) { closeModal(closeId); return; }
    const openFromQuick = e.target.dataset?.openFromQuick;
    if (openFromQuick) {
      closeModal('modal-quick');
      if (openFromQuick === 'modal-add-quota') $('form-add-quota').reset();
      openModal(openFromQuick);
    }
  });

  document.querySelectorAll('[data-pomo-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await apiFetch('/api/pomodoro', { method: 'POST', body: JSON.stringify({ action: 'mode', mode: btn.dataset.pomoMode }) });
      state.bootstrap.pomodoro = res.pomodoro;
      renderPomodoro();
    });
  });
  $('btn-pomo-toggle').addEventListener('click', async () => {
    const res = await apiFetch('/api/pomodoro', { method: 'POST', body: JSON.stringify({ action: 'toggle' }) });
    state.bootstrap.pomodoro = res.pomodoro;
    renderPomodoro();
  });
  $('btn-pomo-reset').addEventListener('click', async () => {
    const res = await apiFetch('/api/pomodoro', { method: 'POST', body: JSON.stringify({ action: 'reset' }) });
    state.bootstrap.pomodoro = res.pomodoro;
    renderPomodoro();
  });

  $('ov-todo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('ov-todo-input').value.trim();
    if (!text) return;
    await apiFetch('/api/todos', { method: 'POST', body: JSON.stringify({ text }) });
    $('ov-todo-input').value = '';
  });

  $('page-idea-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('page-idea-input').value.trim();
    if (!text) return;
    await apiFetch('/api/ideas', { method: 'POST', body: JSON.stringify({ text }) });
    $('page-idea-input').value = '';
  });

  $('form-todo').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/todos', { method: 'POST', body: JSON.stringify({ text: $('input-todo-text').value.trim() }) });
    $('form-todo').reset();
    closeModal('modal-todo');
  });

  $('form-event').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/events', {
      method: 'POST',
      body: JSON.stringify({
        kind: $('input-evt-kind').value,
        date: $('input-evt-date').value,
        title: $('input-evt-title').value.trim(),
        time: $('input-evt-time').value,
        note: $('input-evt-note').value.trim()
      })
    });
    $('form-event').reset();
    closeModal('modal-event');
  });

  $('form-idea').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/ideas', { method: 'POST', body: JSON.stringify({ text: $('input-idea-text').value.trim() }) });
    $('form-idea').reset();
    closeModal('modal-idea');
  });

  $('form-bookmark').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/bookmarks', {
      method: 'POST',
      body: JSON.stringify({ title: $('input-bm-title').value.trim(), url: $('input-bm-url').value.trim() })
    });
    $('form-bookmark').reset();
    closeModal('modal-bookmark');
  });

  $('form-sub').addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        name: $('input-sub-name').value.trim(),
        price: $('input-sub-price').value.trim(),
        note: $('input-sub-note').value.trim()
      })
    });
    $('form-sub').reset();
    closeModal('modal-sub');
  });

  $('form-add-quota').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pctRaw = $('input-quota-pct').value.trim();
    await apiFetch('/api/quotas/report', {
      method: 'POST',
      body: JSON.stringify({
        provider: $('input-quota-provider').value.trim(),
        label: $('input-quota-label').value.trim(),
        remainingPct: pctRaw !== '' ? Number(pctRaw) : null,
        resetHint: $('input-quota-reset').value.trim(),
        source: 'manual'
      })
    });
    closeModal('modal-add-quota');
  });

  $('btn-quotas-calibrate').addEventListener('click', () => openModal('modal-calibrate'));
  $('btn-quotas-add').addEventListener('click', () => { $('form-add-quota').reset(); openModal('modal-add-quota'); });
  $('btn-quotas-oauth').addEventListener('click', () => apiFetch('/api/gemini/oauth/refresh', { method: 'POST' }));
  $('btn-quotas-reset').addEventListener('click', () => apiFetch('/api/gemini/signal', { method: 'POST', body: JSON.stringify({ action: 'reset' }) }));
  $('btn-open-sub').addEventListener('click', () => openModal('modal-sub'));
  $('btn-todos-add').addEventListener('click', () => openModal('modal-todo'));
  $('btn-ov-quick-todo')?.addEventListener('click', () => { openModal('modal-todo'); $('input-todo-text').focus(); });
  $('btn-events-add').addEventListener('click', () => openModal('modal-event'));
  $('btn-ov-quick-event')?.addEventListener('click', () => openModal('modal-event'));
  $('btn-ideas-add').addEventListener('click', () => openModal('modal-idea'));
  $('btn-bookmarks-add').addEventListener('click', () => openModal('modal-bookmark'));

  $('btn-nas-refresh').addEventListener('click', () => apiFetch('/api/actions/refresh-nas/run', { method: 'POST' }));
  $('btn-nas-judge').addEventListener('click', () => apiFetch('/api/judge/run', { method: 'POST', body: JSON.stringify({ preferApi: true }) }));
  $('btn-nas-clear-done').addEventListener('click', () => apiFetch('/api/actions/clear-done/run', { method: 'POST' }));

  $('btn-upload-screenshot').addEventListener('click', async () => {
    const file = $('input-screenshot-file').files?.[0];
    const msg = $('calibrate-msg');
    if (!file) { msg.className = 'test-msg err'; msg.textContent = '请先选择截图'; return; }
    msg.className = 'test-msg'; msg.textContent = '识别中…';
    try {
      const buf = await file.arrayBuffer();
      await apiFetch('/api/gemini/screenshot', {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: buf
      });
      msg.className = 'test-msg ok'; msg.textContent = '识别成功';
      setTimeout(() => closeModal('modal-calibrate'), 600);
    } catch (err) {
      msg.className = 'test-msg err'; msg.textContent = err.message;
    }
  });

  $('btn-submit-calibrate').addEventListener('click', async () => {
    const text = $('input-calibrate-text').value.trim();
    const msg = $('calibrate-msg');
    if (!text) return;
    try {
      await apiFetch('/api/gemini/signal', { method: 'POST', body: JSON.stringify({ observation: text }) });
      msg.className = 'test-msg ok'; msg.textContent = '已保存';
      $('input-calibrate-text').value = '';
      setTimeout(() => closeModal('modal-calibrate'), 500);
    } catch (err) {
      msg.className = 'test-msg err'; msg.textContent = err.message;
    }
  });

  document.body.addEventListener('click', async (e) => {
    const ds = e.target.dataset || {};
    if (ds.todoToggle) {
      await apiFetch(`/api/todos/${encodeURIComponent(ds.todoToggle)}`, { method: 'PATCH', body: JSON.stringify({ done: e.target.checked }) });
      if (e.target.checked) celebratePet('干得漂亮！又划掉一项待办～');
    } else if (ds.todoDel) {
      await apiFetch(`/api/todos/${encodeURIComponent(ds.todoDel)}`, { method: 'DELETE' });
    } else if (ds.evtDel) {
      await apiFetch(`/api/events/${encodeURIComponent(ds.evtDel)}`, { method: 'DELETE' });
    } else if (ds.ideaCycle) {
      const order = ['draft', 'doing', 'done'];
      const next = order[(order.indexOf(ds.ideaStatus || 'draft') + 1) % order.length];
      await apiFetch(`/api/ideas/${encodeURIComponent(ds.ideaCycle)}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
    } else if (ds.ideaDel) {
      await apiFetch(`/api/ideas/${encodeURIComponent(ds.ideaDel)}`, { method: 'DELETE' });
    } else if (ds.bmDel) {
      await apiFetch(`/api/bookmarks/${encodeURIComponent(ds.bmDel)}`, { method: 'DELETE' });
    } else if (ds.subDel) {
      await apiFetch(`/api/subscriptions/${encodeURIComponent(ds.subDel)}`, { method: 'DELETE' });
    } else if (ds.quotaEdit) {
      $('input-quota-provider').value = ds.quotaEdit;
      $('input-quota-label').value = ds.quotaLabel || ds.quotaEdit;
      $('input-quota-pct').value = '';
      $('input-quota-reset').value = '';
      openModal('modal-add-quota');
    } else if (ds.quotaDel) {
      await apiFetch(`/api/quotas/${encodeURIComponent(ds.quotaDel)}`, { method: 'DELETE' });
    }
  });

  $('btn-test-syno').addEventListener('click', async () => {
    const msg = $('syno-test-msg');
    msg.className = 'test-msg'; msg.textContent = '测试中…';
    try {
      const res = await apiFetch('/api/synology/test', {
        method: 'POST',
        body: JSON.stringify({
          url: $('set-syno-url').value.trim(),
          username: $('set-syno-user').value.trim(),
          password: $('set-syno-pwd').value,
          insecureTls: $('set-syno-tls').checked
        })
      });
      msg.className = 'test-msg ok'; msg.textContent = `已连通 ${res.model} (${res.volumeCount} 卷)`;
    } catch (err) {
      msg.className = 'test-msg err'; msg.textContent = err.message;
    }
  });

  $('btn-clear-syno-pwd').addEventListener('click', async () => {
    await apiFetch('/api/settings', { method: 'POST', body: JSON.stringify({ clearSynologyPassword: true }) });
    $('set-syno-pwd').value = '';
    $('syno-test-msg').textContent = '密码已清除';
  });

  $('btn-clear-gemini-key').addEventListener('click', async () => {
    await apiFetch('/api/settings', { method: 'POST', body: JSON.stringify({ clearGeminiApiKey: true }) });
    $('set-gemini-key').value = '';
    $('settings-save-msg').textContent = 'Gemini Key 已清除';
  });

  $('btn-clear-llm-key')?.addEventListener('click', async () => {
    await apiFetch('/api/settings', { method: 'POST', body: JSON.stringify({ clearLlmApiKey: true }) });
    $('set-llm-key').value = '';
    $('settings-save-msg').textContent = 'DeepSeek Key 已清除';
  });

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('settings-save-msg');
    msg.className = 'test-msg'; msg.textContent = '保存中…';
    try {
      const scanDirs = $('set-scan-dirs').value.split(',').map((s) => s.trim()).filter(Boolean);
      const payload = {
        synology: {
          url: $('set-syno-url').value.trim(),
          username: $('set-syno-user').value.trim(),
          insecureTls: $('set-syno-tls').checked
        },
        ollamaUrl: $('set-ollama-url').value.trim(),
        comfyuiUrl: $('set-comfy-url').value.trim(),
        scanDirs,
        geminiOauthPath: $('set-gemini-oauth-path').value.trim(),
        llm: {
          baseUrl: $('set-llm-url')?.value.trim() || 'https://api.deepseek.com',
          model: $('set-llm-model')?.value.trim() || 'deepseek-chat'
        }
      };
      if ($('set-syno-pwd').value) payload.synologyPassword = $('set-syno-pwd').value;
      if ($('set-gemini-key').value.trim()) payload.geminiApiKey = $('set-gemini-key').value.trim();
      if ($('set-llm-key')?.value.trim()) payload.llmApiKey = $('set-llm-key').value.trim();

      await apiFetch('/api/settings', { method: 'POST', body: JSON.stringify(payload) });
      $('set-syno-pwd').value = '';
      $('set-gemini-key').value = '';
      if ($('set-llm-key')) $('set-llm-key').value = '';
      msg.className = 'test-msg ok'; msg.textContent = '已保存';
    } catch (err) {
      msg.className = 'test-msg err'; msg.textContent = err.message;
    }
  });
}

const petState = {
  pendingActions: [],
  history: [],
  imageBase64: '',
  mimeType: '',
  moodTimer: null,
  toastTimer: null,
  ambientWarn: false
};

function pushPetHistory(role, content) {
  petState.history.push({ role, content: String(content || '').slice(0, 400) });
  if (petState.history.length > 10) petState.history = petState.history.slice(-10);
}

function setPetMood(mood, durationMs = 0) {
  const dock = $('pet-dock');
  if (!dock) return;
  if (petState.moodTimer) clearTimeout(petState.moodTimer);
  dock.dataset.mood = mood;
  if (durationMs > 0) {
    petState.moodTimer = setTimeout(() => {
      dock.dataset.mood = petState.ambientWarn ? 'warn' : 'calm';
    }, durationMs);
  }
}

function syncPetAmbientMood(isWarn) {
  petState.ambientWarn = isWarn;
  const dock = $('pet-dock');
  if (!dock) return;
  if (dock.dataset.mood === 'calm' || dock.dataset.mood === 'warn') {
    dock.dataset.mood = isWarn ? 'warn' : 'calm';
  }
}

function showPetToast(text, durationMs = 3400) {
  const el = $('pet-toast');
  if (!el || !$('pet-drawer')?.classList.contains('hidden')) return;
  if (petState.toastTimer) clearTimeout(petState.toastTimer);
  el.textContent = text;
  el.classList.remove('hidden');
  petState.toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function celebratePet(msg) {
  setPetMood('happy', 2400);
  if (msg) showPetToast(msg);
}

function appendPetMsg(role, text) {
  const box = $('pet-messages');
  if (!box) return;
  const div = document.createElement('div');
  div.className = `pet-msg ${role}`;
  div.textContent = text;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function renderPetPreview(actions) {
  petState.pendingActions = actions || [];
  const wrap = $('pet-preview');
  const list = $('pet-preview-list');
  if (!wrap || !list) return;
  if (petState.pendingActions.length === 0) {
    wrap.classList.add('hidden');
    return;
  }
  const typeLabel = {
    add_todo: '待办',
    add_event: '日程',
    add_idea: '灵感',
    add_bookmark: '网址'
  };
  list.innerHTML = petState.pendingActions.map((a) => {
    const isMac = a.type.startsWith('mac_');
    const tagTxt = a.danger ? '高危操控' : (isMac ? '操控 Mac' : (typeLabel[a.type] || '事项'));
    const tagCls = a.danger ? 'subtle-badge orange' : 'subtle-badge accent';
    const desc = a.label
      || (a.type === 'add_event'
        ? `${a.title} (${a.date}${a.time ? ` ${a.time}` : ''})`
        : (a.type === 'add_bookmark' ? `${a.title} · ${a.url}` : a.text));
    return `<div class="pet-preview-item"><span class="${tagCls}">${tagTxt}</span><span>${escapeHtml(desc)}</span></div>`;
  }).join('');
  wrap.classList.remove('hidden');
}

function clearPetImage() {
  petState.imageBase64 = '';
  petState.mimeType = '';
  if ($('pet-file-input')) $('pet-file-input').value = '';
  $('pet-img-chip')?.classList.add('hidden');
}

function attachPetImageFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = () => {
    petState.imageBase64 = String(reader.result || '');
    petState.mimeType = file.type || 'image/png';
    if ($('pet-img-name')) $('pet-img-name').textContent = `已附带图片 (${file.name || '截图'})`;
    $('pet-img-chip')?.classList.remove('hidden');
  };
  reader.readAsDataURL(file);
}

function bindPetEvents() {
  const fab = $('pet-fab');
  const drawer = $('pet-drawer');
  if (!fab || !drawer) return;

  // 眼球轻轻跟随鼠标
  document.addEventListener('mousemove', (e) => {
    const eyes = $('pet-eyes');
    if (!eyes) return;
    const rect = fab.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = Math.max(-2.6, Math.min(2.6, (e.clientX - cx) / 140));
    const dy = Math.max(-2.2, Math.min(2.2, (e.clientY - cy) / 140));
    eyes.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px)`;
  });

  const toggleDrawer = (forceOpen) => {
    const willOpen = typeof forceOpen === 'boolean' ? forceOpen : drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !willOpen);
    if (willOpen) {
      $('pet-toast')?.classList.add('hidden');
      $('pet-input')?.focus();
    } else {
      setPetMood('happy', 900);
    }
  };

  fab.addEventListener('click', () => {
    toggleDrawer();
  });

  $('btn-pet-close')?.addEventListener('click', () => toggleDrawer(false));

  // 快捷键 '/' 唤起宠物管家
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      toggleDrawer(true);
    } else if (e.key === 'Escape' && !drawer.classList.contains('hidden')) {
      toggleDrawer(false);
    }
  });

  $('pet-file-input')?.addEventListener('change', (e) => {
    attachPetImageFile(e.target.files?.[0]);
  });

  $('pet-input')?.addEventListener('paste', (e) => {
    const item = Array.from(e.clipboardData?.items || []).find((it) => it.type.startsWith('image/'));
    if (item) attachPetImageFile(item.getAsFile());
  });

  $('btn-pet-clear-img')?.addEventListener('click', clearPetImage);

  $('pet-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('pet-input');
    const message = input.value.trim();
    if (!message && !petState.imageBase64) return;

    appendPetMsg('user', message || '[已发送图片]');
    input.value = '';
    const imgData = petState.imageBase64;
    const imgMime = petState.mimeType;
    clearPetImage();
    renderPetPreview([]);
    setPetMood('thinking');

    try {
      const res = await apiFetch('/api/butler/chat', {
        method: 'POST',
        body: JSON.stringify({ message, history: petState.history, imageBase64: imgData, mimeType: imgMime })
      });
      const reply = res.reply || '收到啦～';
      pushPetHistory('user', message || '[已发送图片]');
      pushPetHistory('assistant', reply);
      appendPetMsg('bot', reply);
      renderPetPreview(res.actions || []);
      setPetMood(res.mood || 'happy', 2200);
    } catch (err) {
      appendPetMsg('bot', `哎呀出错了：${err.message}`);
      setPetMood('warn', 2500);
    }
  });

  $('btn-pet-confirm')?.addEventListener('click', async () => {
    if (petState.pendingActions.length === 0) return;
    const actions = [...petState.pendingActions];
    renderPetPreview([]);
    try {
      const res = await apiFetch('/api/butler/execute', {
        method: 'POST',
        body: JSON.stringify({ actions })
      });
      const details = (res.created || []).map((c) => c.label).join('；');
      const execText = details ? `执行完成：${details}` : `已执行 ${res.created?.length || 0} 项！`;
      pushPetHistory('assistant', execText);
      appendPetMsg('bot', execText);
      setPetMood((res.created || []).some((c) => c.type === 'mac_error') ? 'warn' : 'happy', 2600);
    } catch (err) {
      appendPetMsg('bot', `执行失败：${err.message}`);
      setPetMood('warn', 2400);
    }
  });

  $('btn-pet-cancel')?.addEventListener('click', () => {
    renderPetPreview([]);
    appendPetMsg('bot', '好哒，已取消操作。');
  });
}

async function init() {
  applyTheme(state.theme);
  bindEvents();
  bindPetEvents();
  updateClockAndGreeting();
  setInterval(updateClockAndGreeting, 1000);
  state.bootstrap = await apiFetch('/api/bootstrap');
  renderAll();
  connectSse();
}

init();
