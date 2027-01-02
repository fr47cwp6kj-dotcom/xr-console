import {
  executeMacAction,
  getMacosControlStatus,
  listActiveWindowsSummary,
  runMacosCu
} from './macos-control.mjs';

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const DANGER_KEYWORDS = /删除|清空|发送|付款|转账|提交|确认支付|锁屏|关机|重启/i;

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
  for (const raw of rawActions.slice(0, 12)) {
    if (!raw || typeof raw !== 'object') continue;
    const nested = (raw.params && typeof raw.params === 'object')
      ? raw.params
      : ((raw.args && typeof raw.args === 'object') ? raw.args : {});
    const a = { ...nested, ...raw, type: raw.type || raw.action };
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
    } else if (a.type === 'mac_wait') {
      const ms = Math.max(100, Math.min(5000, Number(a.ms ?? 500)));
      clean.push({ type: 'mac_wait', ms, label: `等待 ${(ms / 1000).toFixed(1)} 秒` });
    } else if (a.type === 'mac_open_app' && typeof a.app === 'string' && a.app.trim()) {
      clean.push({ type: 'mac_open_app', app: a.app.trim().slice(0, 60), label: `打开应用：${a.app.trim()}` });
    } else if (a.type === 'mac_open_folder' && typeof a.folder === 'string') {
      const folder = ['desktop', 'downloads', 'documents', 'home'].includes(a.folder) ? a.folder : 'downloads';
      const names = { desktop: '桌面', downloads: '下载', documents: '文稿', home: '主目录' };
      clean.push({ type: 'mac_open_folder', folder, label: `打开目录：${names[folder]}` });
    } else if (a.type === 'mac_set_volume') {
      const mute = typeof a.mute === 'boolean' ? a.mute : undefined;
      const level = typeof a.level === 'number' ? Math.max(0, Math.min(100, Math.round(a.level))) : undefined;
      clean.push({
        type: 'mac_set_volume',
        ...(mute !== undefined ? { mute } : { level: level ?? 50 }),
        label: mute === true ? '系统静音' : (mute === false ? '取消静音' : `音量设为 ${level ?? 50}%`)
      });
    } else if (a.type === 'mac_toggle_dark_mode') {
      clean.push({ type: 'mac_toggle_dark_mode', label: '切换 macOS 深浅色外观' });
    } else if (a.type === 'mac_screenshot') {
      clean.push({ type: 'mac_screenshot', label: '全屏截屏并保存到桌面' });
    } else if (a.type === 'mac_lock_screen') {
      clean.push({ type: 'mac_lock_screen', label: '息屏锁定 Mac', danger: true });
    } else if (a.type === 'mac_web_search' && typeof a.query === 'string' && a.query.trim()) {
      clean.push({ type: 'mac_web_search', query: a.query.trim().slice(0, 120), label: `浏览器搜索：${a.query.trim().slice(0, 40)}` });
    } else if (a.type === 'mac_click_text' && typeof a.text === 'string' && a.text.trim()) {
      const txt = a.text.trim().slice(0, 60);
      const app = typeof a.app === 'string' ? a.app.trim().slice(0, 50) : '';
      const danger = Boolean(a.danger) || DANGER_KEYWORDS.test(txt);
      clean.push({
        type: 'mac_click_text',
        text: txt,
        ...(app ? { app } : {}),
        label: app ? `在 ${app} 中点击「${txt}」` : `点击屏幕文字「${txt}」`,
        danger
      });
    } else if (a.type === 'mac_type_text' && typeof a.text === 'string' && a.text.length > 0) {
      const txt = a.text.slice(0, 300);
      const app = typeof a.app === 'string' ? a.app.trim().slice(0, 50) : '';
      clean.push({
        type: 'mac_type_text',
        text: txt,
        ...(app ? { app } : {}),
        label: `输入文字：「${txt.slice(0, 24)}${txt.length > 24 ? '…' : ''}」`
      });
    } else if (a.type === 'mac_press_key' && typeof a.key === 'string' && a.key.trim()) {
      const key = a.key.trim().toLowerCase().slice(0, 24);
      const modifiers = Array.isArray(a.modifiers)
        ? a.modifiers.filter((m) => ['cmd', 'shift', 'alt', 'ctrl'].includes(m))
        : [];
      const app = typeof a.app === 'string' ? a.app.trim().slice(0, 50) : '';
      const combo = modifiers.length ? `${modifiers.join('+')}+${key}` : key;
      clean.push({
        type: 'mac_press_key',
        key,
        modifiers,
        ...(app ? { app } : {}),
        label: `按快捷键：${combo}`,
        danger: key === 'delete' || key === 'backspace'
      });
    }
  }
  return clean;
}

async function runLocalButler({ message, hasImage, store, telemetry }) {
  const text = String(message || '').trim();
  const ctx = buildContextSummary({ store, telemetry });

  if (hasImage && !text) {
    return {
      mode: 'local',
      mood: 'calm',
      reply: '看懂上传的截图需要配置 GEMINI_API_KEY（双击左上角「AI 工作台」即可填入），文字指令和本机桌面操控我可以直接帮你办～',
      actions: []
    };
  }

  // 0. 实时只读查看本机窗口 / 屏幕文字 / 权限
  if (/开着哪些窗口|当前窗口|有哪些应用|看看窗口/.test(text)) {
    const winRes = await listActiveWindowsSummary();
    if (!winRes.ok) {
      return { mode: 'local', mood: 'warn', reply: `读取窗口失败：${winRes.error}`, actions: [] };
    }
    const list = winRes.windows.slice(0, 6).map((w) => w.title ? `${w.app}（${w.title.slice(0, 18)}）` : w.app).join('、');
    return { mode: 'local', mood: 'happy', reply: list ? `当前屏幕上的窗口有：${list}。` : '当前没有检测到可见桌面窗口。', actions: [] };
  }

  const ocrFindMatch = text.match(/(?:找一下|查找|定位|看看)(?:屏幕上)?(?:的)?[「“"']?([^「」“”"'\s]+)[」”"']?/);
  if (ocrFindMatch && /找一下|屏幕|按钮|文字|定位/.test(text) && !/点击|点一下|按/.test(text)) {
    const q = ocrFindMatch[1];
    const ocr = await runMacosCu('ocr_screen', { mode: 'full', query: q });
    const items = Array.isArray(ocr.items) ? ocr.items : (Array.isArray(ocr.texts) ? ocr.texts : []);
    if (ocr.ok && items.length > 0) {
      const hit = items[0];
      return {
        mode: 'local',
        mood: 'happy',
        reply: `在屏幕上找到「${q}」啦（坐标 ${Math.round(hit.cx ?? hit.x)}, ${Math.round(hit.cy ?? hit.y)}），要我点一下吗？`,
        actions: sanitizeActions([{ type: 'mac_click_text', text: q }])
      };
    }
    return { mode: 'local', mood: 'calm', reply: `刚才用本地 OCR 扫了一遍屏幕，暂时没找到「${q}」。`, actions: [] };
  }

  // 0.5 档位 1 + 档位 2：直接识别 Mac 桌面操控指令
  const macActions = [];
  if (/静音/.test(text)) {
    macActions.push({ type: 'mac_set_volume', mute: !/取消静音|解除静音/.test(text) });
  } else if (/音量/.test(text)) {
    const num = text.match(/(\d{1,3})/);
    if (num) macActions.push({ type: 'mac_set_volume', level: Number(num[1]) });
  }

  if (/深色模式|浅色模式|深浅色|暗黑模式/.test(text) && /切|换|开|关/.test(text)) {
    macActions.push({ type: 'mac_toggle_dark_mode' });
  }
  if (/截屏|截图存|截个屏/.test(text)) {
    macActions.push({ type: 'mac_screenshot' });
  }
  if (/锁屏|锁定屏幕|息屏/.test(text)) {
    macActions.push({ type: 'mac_lock_screen' });
  }

  const folderMatch = text.match(/打开(?:一下)?(桌面|下载|文稿|主目录)(?:文件夹|目录)?/);
  if (folderMatch) {
    const map = { 桌面: 'desktop', 下载: 'downloads', 文稿: 'documents', 主目录: 'home' };
    macActions.push({ type: 'mac_open_folder', folder: map[folderMatch[1]] || 'downloads' });
  } else {
    // 识别「给 XX 发消息（：内容）」
    const sendMsgMatch = text.match(/^(?:帮我|请)?(?:微信)?给\s*(?:我)?([A-Za-z0-9\u4e00-\u9fa5_-]{1,16})\s*发(?:一条|个)?(?:微信)?消息(?:[:：\s]*(?:说)?\s*(.+))?$/);
    if (sendMsgMatch) {
      const contact = sendMsgMatch[1].trim();
      const content = (sendMsgMatch[2] || '').trim();
      macActions.push({ type: 'mac_open_app', app: '微信' });
      macActions.push({ type: 'mac_wait', ms: 600 });
      macActions.push({ type: 'mac_press_key', app: '微信', key: 'f', modifiers: ['cmd'] });
      macActions.push({ type: 'mac_wait', ms: 300 });
      macActions.push({ type: 'mac_type_text', app: '微信', text: contact });
      macActions.push({ type: 'mac_wait', ms: 500 });
      macActions.push({ type: 'mac_press_key', app: '微信', key: 'return' });
      if (content) {
        macActions.push({ type: 'mac_wait', ms: 400 });
        macActions.push({ type: 'mac_type_text', app: '微信', text: content });
      }
      const sanitized = sanitizeActions(macActions);
      return {
        mode: 'local',
        mood: 'happy',
        reply: content
          ? `准备帮你打开微信搜索「${contact}」并填入文字（不会自动发送），确认后执行～`
          : `准备帮你打开微信并用搜索框直达「${contact}」的聊天窗，确认后我就动手～`,
        actions: sanitized
      };
    }

    // 识别「打开某软件 + 找某人/某对话框/点某项」两步连招
    const knownApps = ['微信', '飞书', '钉钉', 'QQ', '音乐', '网易云音乐', '网易云', '备忘录', '浏览器', 'Chrome', 'Safari', 'Finder', '访达'];
    const openPrefix = text.match(/^(?:帮我|请)?(?:打开|切到|切换到)\s*(.+)$/);
    let matchedCombo = false;
    if (openPrefix) {
      const rest = openPrefix[1].trim();
      for (const appName of knownApps) {
        if (rest.startsWith(appName) && rest.length > appName.length) {
          const tail = rest
            .slice(appName.length)
            .replace(/^(?:里|中|的)?(?:找|点|点击|打开|进|进入)?\s*/, '')
            .replace(/(?:的)?(?:对话框|聊天框|聊天窗口|聊天|窗口|页面|界面)$/, '')
            .trim();
          if (tail) {
            macActions.push({ type: 'mac_open_app', app: appName });
            macActions.push({ type: 'mac_click_text', app: appName, text: tail });
            matchedCombo = true;
            break;
          }
        }
      }
      if (!matchedCombo && !/日程|待办|网址/.test(rest) && rest.length <= 24) {
        macActions.push({ type: 'mac_open_app', app: rest });
      }
    }
  }

  const searchMatch = text.match(/^(?:帮我)?(?:用浏览器)?(?:搜一下|搜索|查一下)\s*(.+)$/);
  if (searchMatch && !/状态|窗口|屏幕上/.test(searchMatch[1])) {
    macActions.push({ type: 'mac_web_search', query: searchMatch[1].trim() });
  }

  const clickInAppMatch = text.match(/在\s*([A-Za-z0-9\u4e00-\u9fa5]+)\s*里?(?:点击|点一下|点)\s*[「“"']?([^「」“”"']+)[」”"']?/);
  const clickMatch = text.match(/^(?:帮我|请)?(?:点击|点一下|按一下按钮)\s*[「“"']?([^「」“”"']+)[」”"']?$/);
  if (clickInAppMatch) {
    macActions.push({ type: 'mac_click_text', app: clickInAppMatch[1].trim(), text: clickInAppMatch[2].trim() });
  } else if (clickMatch) {
    macActions.push({ type: 'mac_click_text', text: clickMatch[1].trim() });
  }

  const typeMatch = text.match(/^(?:帮我)?(?:输入|打字)[:：\s]+(.+)$/);
  if (typeMatch) {
    macActions.push({ type: 'mac_type_text', text: typeMatch[1] });
  }

  const keyMatch = text.match(/^(?:帮我)?(?:按一下|按下|按)\s*(?:(cmd|command|ctrl|alt|shift)\s*\+\s*)?(空格|回车|esc|tab|[a-z0-9])$/i);
  if (keyMatch) {
    const modRaw = (keyMatch[1] || '').toLowerCase();
    const mods = modRaw ? [modRaw === 'command' ? 'cmd' : modRaw] : [];
    const kMap = { 空格: 'space', 回车: 'return' };
    const k = kMap[keyMatch[2]] || keyMatch[2].toLowerCase();
    macActions.push({ type: 'mac_press_key', key: k, modifiers: mods });
  }

  if (macActions.length > 0) {
    const sanitized = sanitizeActions(macActions);
    const hasDanger = sanitized.some((a) => a.danger);
    return {
      mode: 'local',
      mood: hasDanger ? 'warn' : 'happy',
      reply: hasDanger
        ? '注意：包含高风险桌面操控动作，请仔细核对后再点「确认执行」～'
        : `准备好操控你的 Mac 啦，点一下「确认执行」我就动手！`,
      actions: sanitized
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

  // 5. 识别待办（仅当用户明确表达提醒/待办意图时才建待办，绝不把吐槽/闲聊误加为待办）
  if (actions.length === 0 && text && /(?:提醒我|待办|记得|加个任务|要买|要做|别忘了)/.test(text)) {
    const cleaned = text.replace(/^(?:帮我|请)?(?:提醒我|加个待办|添加待办|待办|记得|别忘了|今晚|明天)[:：\s]*/, '').trim();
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

async function callOpenAiCompatibleButler({ apiKey, baseUrl, model, message, history = [], store, telemetry }) {
  const ctx = buildContextSummary({ store, telemetry });
  const macStatus = await getMacosControlStatus();
  const cleanBase = String(baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/v1')
    ? `${cleanBase}/chat/completions`
    : `${cleanBase}/v1/chat/completions`;

  const systemPrompt = [
    '你是用户的 macOS 桌面智能 Agent 宠物管家，具备自主拆解和组合多步电脑操作的能力，回复简短自然（1-2句中文）。',
    `当前真实状态 JSON：${JSON.stringify({ ...ctx, macControl: macStatus })}`,
    '你必须严格输出合法 JSON 对象：',
    '{"reply":"简短中文回复（确认执行前必须说“准备帮你…”，绝不要提前说“已完成”）","mood":"happy|calm|warn","actions":[...]}',
    '你可以自由组合以下平铺格式的原子动作（最多 12 步，所有字段直接平铺在 action 对象内，不要嵌套 params）：',
    '- {"type":"add_todo","text":"买咖啡"}',
    '- {"type":"add_event","kind":"schedule","title":"开会","date":"YYYY-MM-DD","time":"15:00","note":""}',
    '- {"type":"add_idea","text":"..."} / {"type":"add_bookmark","title":"...","url":"https://..."}',
    '- {"type":"mac_open_app","app":"微信"}',
    '- {"type":"mac_wait","ms":500}',
    '- {"type":"mac_press_key","app":"微信","key":"f","modifiers":["cmd"]}',
    '- {"type":"mac_type_text","app":"微信","text":"内容"}',
    '- {"type":"mac_click_text","app":"微信","text":"按钮文字"}',
    '- {"type":"mac_open_folder","folder":"downloads"} / {"type":"mac_set_volume","level":40} / {"type":"mac_toggle_dark_mode"} / {"type":"mac_screenshot"} / {"type":"mac_lock_screen"} / {"type":"mac_web_search","query":"..."}',
    '自主思考与规划策略（非常重要）：',
    '1) 当用户要在某个 App 里找人/找文件/新建内容时，优先用 macOS 原生快捷键组合，不要死等 OCR 扫屏幕！例如：',
    '   - 微信找人/发消息：mac_open_app("微信") → mac_wait(600) → mac_press_key(app:"微信", key:"f", modifiers:["cmd"]) → mac_wait(300) → mac_type_text(app:"微信", text:"联系人名") → mac_wait(500) → mac_press_key(app:"微信", key:"return") →（若用户说了具体内容则再加 mac_wait(400) + mac_type_text(app:"微信", text:"消息内容")，但绝不自动按最后一次回车发送！）。',
    '   - 浏览器开新标签去网址：mac_open_app("Google Chrome") → mac_wait(400) → mac_press_key(app:"Google Chrome", key:"l", modifiers:["cmd"]) → mac_type_text(...) → mac_press_key(key:"return")。',
    '   - 备忘录新建笔记：mac_open_app("备忘录") → mac_wait(500) → mac_press_key(app:"备忘录", key:"n", modifiers:["cmd"]) → mac_wait(300) → mac_type_text(...)。',
    '2) 如果上一轮某个动作执行失败（见对话历史），请主动思考换一种更稳的方法重试，绝不重复同一个失败动作。',
    '3) 严禁把用户的吐槽、追问、疑问或闲聊（如“没发啊”“怎么不行”“哈哈”）误判成 add_todo！只有用户明确表达要记待办/提醒时才生成 add_todo。'
  ].join('\n');

  const safeHistory = Array.isArray(history)
    ? history
        .slice(-8)
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
        .map((h) => ({ role: h.role, content: h.content.slice(0, 400) }))
    : [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: model || 'deepseek-chat',
        temperature: 0.25,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          ...safeHistory,
          { role: 'user', content: String(message || '') }
        ]
      })
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('模型未返回内容');
    const parsed = JSON.parse(content);
    return {
      mode: `llm:${model || 'deepseek-chat'}`,
      mood: ['happy', 'calm', 'warn'].includes(parsed.mood) ? parsed.mood : 'happy',
      reply: String(parsed.reply || '好哒，已经帮你规划好了～').slice(0, 240),
      actions: sanitizeActions(parsed.actions)
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function askButler({ message = '', history = [], imageBase64 = '', mimeType = 'image/png', store, telemetry, model = 'gemini-2.5-flash' }) {
  const llmApiKey = store.getLlmApiKey();
  const geminiApiKey = store.getGeminiApiKey();
  const hasImage = Boolean(imageBase64);

  // 优先走 DeepSeek / OpenAI 兼容大模型（纯文本指令）
  if (llmApiKey && !hasImage) {
    try {
      const llmCfg = store.getPublicSettings().llm || {};
      return await callOpenAiCompatibleButler({
        apiKey: llmApiKey,
        baseUrl: llmCfg.baseUrl || 'https://api.deepseek.com',
        model: llmCfg.model || 'deepseek-chat',
        message,
        history,
        store,
        telemetry
      });
    } catch {
      // fallback below
    }
  }

  if (!geminiApiKey) {
    return await runLocalButler({ message, hasImage, store, telemetry });
  }

  const apiKey = geminiApiKey;

  const ctx = buildContextSummary({ store, telemetry });
  const macStatus = await getMacosControlStatus();
  const prompt = [
    '你是用户的极简个人 AI 宠物管家，同时具备 macOS 原生桌面操控能力（通过 macos-computer-use），语气亲切简洁、绝不废话。',
    `当前真实状态 JSON：${JSON.stringify({ ...ctx, macControl: macStatus })}`,
    '根据用户输入（和可选截图），你可以：',
    '1) 如果用户是在问现状/闲聊，直接用 1-2 句基于真实数据回答，actions 返回空数组 []。',
    '2) 如果用户想记待办/日程/倒数日/灵感/网址，或想操控 Mac 电脑（打开应用、调音量、切深浅色、截屏、锁屏、搜网页、点击屏幕上文字按钮、输入文字、按快捷键），请输出结构化 actions 供用户确认。',
    '严格只返回 JSON：',
    '{"reply":"简短中文回复","mood":"happy|calm|warn","actions":[...]}',
    '支持的 action.type：add_todo, add_event, add_idea, add_bookmark, mac_open_app({app}), mac_open_folder({folder:"desktop|downloads|documents|home"}), mac_set_volume({level?:0-100,mute?:bool}), mac_toggle_dark_mode, mac_screenshot, mac_lock_screen, mac_web_search({query}), mac_click_text({text,app?}), mac_type_text({text,app?}), mac_press_key({key,modifiers?})',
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
    return await runLocalButler({ message, hasImage, store, telemetry });
  } finally {
    clearTimeout(timer);
  }
}

export async function executeButlerActions({ actions, store }) {
  const valid = sanitizeActions(actions);
  const changed = new Set();
  const created = [];

  let prevType = '';
  for (const act of valid) {
    if (prevType === 'mac_open_app' && act.type.startsWith('mac_')) {
      await new Promise((r) => setTimeout(r, 650));
    }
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
    } else if (act.type.startsWith('mac_')) {
      const res = await executeMacAction(act);
      if (res.ok) {
        created.push({ type: 'mac', label: res.summary });
      } else {
        created.push({ type: 'mac_error', label: `失败：${res.error}` });
      }
    }
    prevType = act.type;
  }

  return { created, changed: Array.from(changed) };
}
