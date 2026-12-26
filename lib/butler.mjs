const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

function formatDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(base, days) {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
  return formatDateYmd(d);
}

function parseChineseTime(text) {
  const hmMatch = text.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (hmMatch) {
    const h = Math.min(23, Number(hmMatch[1]));
    const m = Math.min(59, Number(hmMatch[2]));
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const cnMatch = text.match(/(上午|早上|中午|下午|晚上)?\s*(\d{1,2})\s*点(?:(\d{1,2})分?|半)?/);
  if (cnMatch) {
    let h = Number(cnMatch[2]);
    const period = cnMatch[1] || '';
    if ((period === '下午' || period === '晚上') && h < 12) h += 12;
    if (period === '中午' && h < 11) h += 12;
    const m = cnMatch[0].includes('半') ? 30 : (cnMatch[3] ? Number(cnMatch[3]) : 0);
    return `${String(Math.min(23, h)).padStart(2, '0')}:${String(Math.min(59, m)).padStart(2, '0')}`;
  }
  return '';
}

function parseChineseDate(text, now = new Date()) {
  const iso = text.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}-${String(Number(iso[3])).padStart(2, '0')}`;
  }
  const md = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (md) {
    const year = now.getFullYear();
    const m = Number(md[1]);
    const d = Number(md[2]);
    const candidate = new Date(year, m - 1, d);
    if (candidate < new Date(now.getFullYear(), now.getMonth(), now.getDate())) {
      return `${year + 1}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  if (/大后天/.test(text)) return addDays(now, 3);
  if (/后天/.test(text)) return addDays(now, 2);
  if (/明天/.test(text)) return addDays(now, 1);
  if (/今天|今晚|今早/.test(text)) return formatDateYmd(now);
  return null;
}

function buildContextSummary({ store, telemetry }) {
  const now = new Date();
  const today = formatDateYmd(now);
  const todos = (store.state.todos || []).filter((t) => !t.done);
  const events = (store.state.events || []).slice(0, 8);
  const quotas = (store.state.quotas || []).map((q) => {
    const fiveH = (q.windows || []).filter((w) => /5\s*小时|5h|当前用量|主额度/i.test(w.label));
    const pct = fiveH.length > 0 ? Math.min(...fiveH.map((w) => w.remainingPct)) : q.remainingPct;
    return { provider: q.provider, label: q.label, fiveHourPct: pct, status: q.status };
  });
  const syno = telemetry?.synology || {};
  return {
    today,
    nowTime: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    pendingTodos: todos.map((t) => t.text),
    upcomingEvents: events.map((e) => ({ kind: e.kind, title: e.title, date: e.date, time: e.time })),
    quotas,
    nas: syno.connected
      ? { model: syno.model, tempC: syno.tempC, cpuPct: telemetry.cpuPct, ramPct: telemetry.ramPct }
      : { connected: false, cpuPct: telemetry?.cpuPct, ramPct: telemetry?.ramPct }
  };
}

function sanitizeActions(rawActions) {
  if (!Array.isArray(rawActions)) return [];
  const clean = [];
  for (const a of rawActions.slice(0, 8)) {
    if (!a || typeof a !== 'object') continue;
    if (a.type === 'add_todo' && typeof a.text === 'string' && a.text.trim()) {
      clean.push({ type: 'add_todo', text: a.text.trim().slice(0, 120) });
    } else if (a.type === 'add_event' && typeof a.title === 'string' && a.title.trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || '').trim())) {
      clean.push({
        type: 'add_event',
        kind: a.kind === 'countdown' ? 'countdown' : 'schedule',
        title: a.title.trim().slice(0, 80),
        date: String(a.date).trim(),
        time: typeof a.time === 'string' && /^\d{2}:\d{2}$/.test(a.time.trim()) ? a.time.trim() : '',
        note: typeof a.note === 'string' ? a.note.trim().slice(0, 120) : ''
      });
    } else if (a.type === 'add_idea' && typeof a.text === 'string' && a.text.trim()) {
      clean.push({ type: 'add_idea', text: a.text.trim().slice(0, 240) });
    } else if (a.type === 'add_bookmark' && typeof a.url === 'string' && a.url.trim()) {
      const url = a.url.trim();
      const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim() : url.replace(/^https?:\/\//i, '').split('/')[0];
      clean.push({ type: 'add_bookmark', title: title.slice(0, 50), url: url.slice(0, 300) });
    }
  }
  return clean;
}

function runLocalButler({ message, hasImage, store, telemetry }) {
  const text = String(message || '').trim();
  const ctx = buildContextSummary({ store, telemetry });

  if (hasImage && !text) {
    return {
      mode: 'local',
      mood: 'calm',
      reply: '看懂截图需要配置 GEMINI_API_KEY（双击左上角「AI 工作台」即可填入），文字指令我可以直接帮你记哦～',
      actions: []
    };
  }

  // 1. 纯状态问答
  if (/^(?:今天|现在|目前)?.*(?:有什么|啥安排|待办|日程|群晖|温度|额度|状态|怎么样|情况)[？?]?$/.test(text) && !/提醒我|帮我记|添加|新建|设个|记录/.test(text)) {
    const parts = [];
    const qText = ctx.quotas.filter((q) => q.fiveHourPct !== null).map((q) => `${q.label} 5h 剩 ${q.fiveHourPct}%`).join('，');
    if (qText) parts.push(qText);
    if (ctx.nas.model) parts.push(`${ctx.nas.model} ${ctx.nas.tempC ?? '--'}°C（CPU ${ctx.nas.cpuPct ?? '--'}%）`);
    parts.push(ctx.pendingTodos.length > 0 ? `未完成待办 ${ctx.pendingTodos.length} 项` : '今日暂无待办');
    parts.push(ctx.upcomingEvents.length > 0 ? `近期日程 ${ctx.upcomingEvents.length} 项` : '暂无日程');
    return {
      mode: 'local',
      mood: 'happy',
      reply: `汇报完毕：${parts.join('；')}。`,
      actions: []
    };
  }

  const actions = [];

  // 2. 识别网址收藏
  const urlMatch = text.match(/https?:\/\/[^\s，,]+/i);
  if (urlMatch && /收藏|网址|书签|保存/.test(text)) {
    const url = urlMatch[0];
    const title = text.replace(url, '').replace(/收藏|网址|书签|保存|把|成|常用|到|一下|为/g, '').trim() || url.replace(/^https?:\/\//i, '').split('/')[0];
    actions.push({ type: 'add_bookmark', title, url });
  }

  // 3. 识别灵感
  if (/^(?:记个|记录|写个)?(?:灵感|想法|笔记)[:：\s]*/.test(text) || /记(?:一条|个)灵感/.test(text)) {
    const clean = text.replace(/^(?:帮我)?(?:记个|记录|写个|记一条)?(?:灵感|想法|笔记)[:：\s]*/, '').trim();
    if (clean) actions.push({ type: 'add_idea', text: clean });
  }

  // 4. 识别日程或倒数日
  const parsedDate = parseChineseDate(text);
  const parsedTime = parseChineseTime(text);
  const isCountdown = /倒数|纪念日|生日|还有几天/.test(text);
  const hasScheduleIntent = parsedDate && (parsedTime || isCountdown || /开会|复诊|日程|约|航班|考试|截止|续费|出发/.test(text));
  if (hasScheduleIntent && actions.length === 0) {
    const title = text
      .replace(/(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|大后天|后天|明天|今天|今晚|今早)/g, '')
      .replace(/(上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*[:：]\s*\d{2}/g, '')
      .replace(/(上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*点(?:\d{1,2}分?|半)?/g, '')
      .replace(/^(?:帮我|请)?(?:加个|添加|设个|建个|记个)?(?:日程|倒数日|倒数|提醒我)?[:：\s]*/g, '')
      .trim() || text;
    actions.push({
      type: 'add_event',
      kind: isCountdown ? 'countdown' : 'schedule',
      title,
      date: parsedDate,
      time: parsedTime,
      note: ''
    });
  }

  // 5. 识别待办（支持顿号/逗号拆分）
  if (actions.length === 0 && text) {
    const cleaned = text.replace(/^(?:帮我|请)?(?:提醒我|加个待办|添加待办|待办|记得|今晚|明天)[:：\s]*/, '').trim();
    const items = cleaned.split(/[、，,]+|以及|还有|顺便/).map((s) => s.trim()).filter(Boolean);
    for (const item of items.slice(0, 5)) {
      actions.push({ type: 'add_todo', text: item });
    }
  }

  if (actions.length > 0) {
    return {
      mode: 'local',
      mood: 'happy',
      reply: `整理好啦！准备帮你写入这 ${actions.length} 项，点一下「确认执行」就生效～`,
      actions: sanitizeActions(actions)
    };
  }

  return {
    mode: 'local',
    mood: 'calm',
    reply: '收到！你可以直接说“明天下午3点开会”、“提醒我买咖啡”或问我“今天状态怎么样”。',
    actions: []
  };
}

export async function askButler({ message = '', imageBase64 = '', mimeType = 'image/png', store, telemetry, model = 'gemini-2.5-flash' }) {
  const apiKey = store.getGeminiApiKey();
  const hasImage = Boolean(imageBase64);

  if (!apiKey) {
    return runLocalButler({ message, hasImage, store, telemetry });
  }

  const ctx = buildContextSummary({ store, telemetry });
  const prompt = [
    '你是用户的极简个人 AI 宠物管家，语气亲切简洁、像贴心小精灵，绝不废话。',
    `当前真实状态 JSON：${JSON.stringify(ctx)}`,
    '根据用户输入（和可选截图），你可以：',
    '1) 如果用户是在问现状/闲聊，直接用 1-2 句基于真实数据回答，actions 返回空数组 []。',
    '2) 如果用户想记待办、日程、倒数日、灵感或收藏网址，提取出结构化 actions 供用户确认。',
    '严格只返回 JSON：',
    '{"reply":"简短中文回复","mood":"happy|calm|warn","actions":[{"type":"add_todo","text":"..."},{"type":"add_event","kind":"schedule|countdown","title":"...","date":"YYYY-MM-DD","time":"HH:MM","note":""},{"type":"add_idea","text":"..."},{"type":"add_bookmark","title":"...","url":"https://..."}]}',
    `用户消息：${message || '请帮我提取这张截图里的日程或待办事项'}`
  ].join('\n');

  const parts = [{ text: prompt }];
  if (hasImage) {
    const cleanB64 = String(imageBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    parts.push({
      inlineData: {
        mimeType: mimeType || 'image/png',
        data: cleanB64
      }
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json'
        }
      })
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsed = JSON.parse(raw);
    return {
      mode: 'gemini-api',
      mood: ['happy', 'calm', 'warn'].includes(parsed.mood) ? parsed.mood : 'happy',
      reply: String(parsed.reply || '好嘞，已经帮你整理好了～').slice(0, 240),
      actions: sanitizeActions(parsed.actions)
    };
  } catch {
    return runLocalButler({ message, hasImage, store, telemetry });
  } finally {
    clearTimeout(timer);
  }
}

export async function executeButlerActions({ actions, store }) {
  const valid = sanitizeActions(actions);
  const changed = new Set();
  const created = [];

  for (const act of valid) {
    if (act.type === 'add_todo') {
      const item = await store.addTodo(act.text);
      if (item) { changed.add('todos'); created.push({ type: 'todo', label: item.text }); }
    } else if (act.type === 'add_event') {
      const item = await store.addEvent(act);
      if (item) { changed.add('events'); created.push({ type: 'event', label: `${item.title} (${item.date})` }); }
    } else if (act.type === 'add_idea') {
      const item = await store.addIdea({ text: act.text });
      if (item) { changed.add('ideas'); created.push({ type: 'idea', label: item.text }); }
    } else if (act.type === 'add_bookmark') {
      const item = await store.addBookmark({ title: act.title, url: act.url });
      if (item) { changed.add('bookmarks'); created.push({ type: 'bookmark', label: item.title }); }
    }
  }

  return { created, changed: Array.from(changed) };
}
