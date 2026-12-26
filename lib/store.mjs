import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_POMODORO_DURATIONS = {
  focus: 25 * 60,
  short: 5 * 60,
  long: 15 * 60
};

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseObservationText(text) {
  if (!text || typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw) return null;

  let remaining = null;
  let limit = null;
  let resetHint = null;

  const ratioMatch = raw.match(/(\d+)\s*\/\s*(\d+)/);
  if (ratioMatch) {
    remaining = Number(ratioMatch[1]);
    limit = Number(ratioMatch[2]);
  } else {
    const remMatch = raw.match(/(?:还剩|剩余|余量|remaining|left)\D{0,6}(\d+)/i);
    if (remMatch) remaining = Number(remMatch[1]);
    const limMatch = raw.match(/(?:总额|上限|共|limit|total|out of)\D{0,6}(\d+)/i);
    if (limMatch) limit = Number(limMatch[1]);
  }

  const pctMatch = raw.match(/(\d{1,3})\s*%/);
  let remainingPct = null;
  if (pctMatch && remaining === null) {
    remainingPct = Math.max(0, Math.min(100, Number(pctMatch[1])));
  }

  const resetMatch = raw.match(/(?:重置|恢复|reset|刷新)[^,，。;\n]*/i);
  if (resetMatch) {
    resetHint = resetMatch[0].trim();
  }

  if (remaining === null && remainingPct === null) {
    return null;
  }

  if (remaining !== null && limit !== null && limit > 0) {
    remainingPct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
  } else if (remaining !== null && limit === null && remainingPct === null) {
    limit = null;
  }

  return {
    remaining,
    limit,
    remainingPct,
    resetHint,
    observation: raw
  };
}

export class Store {
  constructor({ rootDir, defaultConfig }) {
    this.rootDir = rootDir;
    this.dataDir = path.join(rootDir, 'data');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.secretsPath = path.join(this.dataDir, 'secrets.json');
    this.defaultConfig = deepClone(defaultConfig);
    this.state = null;
    this.secrets = {
      geminiApiKey: '',
      synologyPassword: '',
      llmApiKey: ''
    };
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await this.#loadSecrets();
    await this.#loadState();
  }

  async #loadSecrets() {
    let fileSecrets = {};
    try {
      const raw = await fs.readFile(this.secretsPath, 'utf8');
      fileSecrets = JSON.parse(raw);
    } catch {
      fileSecrets = {};
    }
    this.secrets = {
      geminiApiKey: typeof fileSecrets.geminiApiKey === 'string' ? fileSecrets.geminiApiKey : '',
      synologyPassword: typeof fileSecrets.synologyPassword === 'string' ? fileSecrets.synologyPassword : '',
      llmApiKey: typeof fileSecrets.llmApiKey === 'string' ? fileSecrets.llmApiKey : ''
    };
  }

  async #saveSecrets() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.secretsPath}.tmp.${process.pid}.${Date.now()}`;
    const content = JSON.stringify(this.secrets, null, 2);
    await fs.writeFile(tmpPath, content, { mode: 0o600, encoding: 'utf8' });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, this.secretsPath);
    await fs.chmod(this.secretsPath, 0o600);
  }

  async #loadState() {
    const initial = this.#createInitialState();
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = this.#mergeWithDefaults(initial, parsed);
    } catch {
      this.state = initial;
      await this.#saveState();
    }
    this.#rolloverDailyIfNeeded();
  }

  #createInitialState() {
    const cfg = this.defaultConfig;
    const envSynoUrl = process.env.SYNO_URL || cfg.synology?.url || '';
    const envSynoUser = process.env.SYNO_USERNAME || cfg.synology?.username || '';
    const envInsecureTls = process.env.SYNO_INSECURE_TLS !== undefined
      ? process.env.SYNO_INSECURE_TLS !== 'false'
      : (cfg.synology?.insecureTls ?? true);

    return {
      tasks: [],
      todos: [],
      briefing: [],
      quotas: (cfg.defaultQuotas || [
        { provider: 'antigravity', label: 'Antigravity' },
        { provider: 'gemini', label: 'Gemini' }
      ]).map((q) => ({
        provider: String(q.provider),
        label: String(q.label || q.provider),
        status: '未同步',
        statusCode: 'unsynced',
        remainingPct: null,
        resetHint: null,
        observation: null,
        windows: [],
        source: null,
        updatedAt: null
      })),
      events: [],
      ideas: [],
      bookmarks: deepClone(cfg.defaultBookmarks || []),
      subscriptions: deepClone(cfg.subscriptions || [
        {
          id: 'gemini-pro',
          name: 'Gemini AI Pro',
          price: '$19.99/月',
          cycle: 'monthly',
          resetDay: 1,
          active: true,
          note: '手机 App 端主力订阅'
        }
      ]),
      actions: deepClone(cfg.actions || []),
      pomodoro: {
        mode: 'focus',
        running: false,
        durationSec: DEFAULT_POMODORO_DURATIONS.focus,
        remainingSec: DEFAULT_POMODORO_DURATIONS.focus,
        updatedAt: Date.now(),
        completedToday: 0,
        lastDate: todayKey()
      },
      geminiSignals: {
        date: todayKey(),
        todaySessions: 0,
        cycleSessions: 0,
        lastAppOpenAt: null,
        lastQueryAt: null,
        calibratedRemaining: null,
        calibratedLimit: null,
        calibratedRemainingPct: null,
        calibratedAt: null,
        calibratedSource: null,
        resetHint: null,
        lastObservation: null,
        ocrModel: null,
        windows: []
      },
      settings: {
        synology: {
          url: envSynoUrl,
          username: envSynoUser,
          insecureTls: envInsecureTls
        },
        probes: {
          ollamaUrl: cfg.probes?.ollamaUrl || 'http://127.0.0.1:11434',
          comfyuiUrl: cfg.probes?.comfyuiUrl || 'http://127.0.0.1:8188'
        },
        llm: {
          baseUrl: process.env.LLM_BASE_URL || 'https://api.deepseek.com',
          model: process.env.LLM_MODEL || 'deepseek-chat'
        },
        geminiOauthPath: cfg.geminiOauthPath || '~/.gemini/oauth_creds.json',
        nasMountPaths: deepClone(cfg.nas?.nasMountPaths || ['/volume1', '/']),
        scanDirs: deepClone(cfg.scanDirs || ['~/.gemini']),
        monitoredApps: deepClone(cfg.monitoredApps || ['gemini', 'ollama', 'comfyui', 'python', 'node'])
      }
    };
  }

  #mergeWithDefaults(initial, parsed) {
    const next = deepClone(initial);
    if (Array.isArray(parsed.tasks)) next.tasks = parsed.tasks;
    if (Array.isArray(parsed.todos)) next.todos = parsed.todos;
    if (Array.isArray(parsed.briefing)) next.briefing = parsed.briefing;
    if (Array.isArray(parsed.quotas) && parsed.quotas.length > 0) next.quotas = parsed.quotas;
    if (Array.isArray(parsed.events)) next.events = parsed.events;
    if (Array.isArray(parsed.ideas)) next.ideas = parsed.ideas;
    if (Array.isArray(parsed.bookmarks)) next.bookmarks = parsed.bookmarks;
    if (Array.isArray(parsed.subscriptions)) next.subscriptions = parsed.subscriptions;
    if (Array.isArray(parsed.actions) && parsed.actions.length > 0) next.actions = parsed.actions;
    if (parsed.pomodoro && typeof parsed.pomodoro === 'object') {
      next.pomodoro = { ...next.pomodoro, ...parsed.pomodoro };
    }
    if (parsed.geminiSignals && typeof parsed.geminiSignals === 'object') {
      next.geminiSignals = { ...next.geminiSignals, ...parsed.geminiSignals };
    }
    if (parsed.settings && typeof parsed.settings === 'object') {
      next.settings = {
        ...next.settings,
        ...parsed.settings,
        synology: { ...next.settings.synology, ...(parsed.settings.synology || {}) },
        probes: { ...next.settings.probes, ...(parsed.settings.probes || {}) },
        llm: { ...next.settings.llm, ...(parsed.settings.llm || {}) }
      };
    }
    return next;
  }

  async #saveState() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    await fs.rename(tmpPath, this.statePath);
  }

  #rolloverDailyIfNeeded() {
    const today = todayKey();
    if (this.state.geminiSignals.date !== today) {
      this.state.geminiSignals.date = today;
      this.state.geminiSignals.todaySessions = 0;
    }
    if (this.state.pomodoro.lastDate !== today) {
      this.state.pomodoro.lastDate = today;
      this.state.pomodoro.completedToday = 0;
    }
  }

  getGeminiApiKey() {
    return this.secrets.geminiApiKey || process.env.GEMINI_API_KEY || '';
  }

  getSynologyPassword() {
    return this.secrets.synologyPassword || process.env.SYNO_PASSWORD || '';
  }

  getLlmApiKey() {
    return this.secrets.llmApiKey || process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || '';
  }

  hasGeminiApiKey() {
    return Boolean(this.getGeminiApiKey());
  }

  hasSynologyPassword() {
    return Boolean(this.getSynologyPassword());
  }

  hasLlmApiKey() {
    return Boolean(this.getLlmApiKey());
  }

  getPublicSettings() {
    return deepClone(this.state.settings);
  }

  getPomodoroSnapshot() {
    this.#rolloverDailyIfNeeded();
    const p = deepClone(this.state.pomodoro);
    if (p.running) {
      const elapsed = Math.floor((Date.now() - p.updatedAt) / 1000);
      p.remainingSec = Math.max(0, p.remainingSec - elapsed);
    }
    return p;
  }

  getQuotaSnapshot() {
    this.#rolloverDailyIfNeeded();
    const gs = this.state.geminiSignals;
    if (gs.calibratedSource === 'extension' && gs.calibratedRemainingPct !== null) {
      return {
        status: '扩展实时',
        statusCode: 'extension',
        remainingPct: gs.calibratedRemainingPct,
        estimatedRemaining: gs.calibratedRemaining,
        limit: gs.calibratedLimit,
        resetHint: gs.resetHint,
        windows: Array.isArray(gs.windows) ? gs.windows : [],
        todaySessions: gs.todaySessions,
        cycleSessions: gs.cycleSessions,
        lastAppOpenAt: gs.lastAppOpenAt,
        calibratedAt: gs.calibratedAt,
        observation: gs.lastObservation
      };
    }
    if (gs.calibratedSource === 'screenshot' && gs.calibratedRemainingPct !== null) {
      return {
        status: '截图实测',
        statusCode: 'screenshot',
        remainingPct: gs.calibratedRemainingPct,
        estimatedRemaining: gs.calibratedRemaining,
        limit: gs.calibratedLimit,
        resetHint: gs.resetHint,
        todaySessions: gs.todaySessions,
        cycleSessions: gs.cycleSessions,
        lastAppOpenAt: gs.lastAppOpenAt,
        calibratedAt: gs.calibratedAt,
        observation: gs.lastObservation
      };
    }
    if (gs.calibratedRemainingPct !== null || gs.calibratedRemaining !== null) {
      return {
        status: '已校准',
        statusCode: 'calibrated',
        remainingPct: gs.calibratedRemainingPct,
        estimatedRemaining: gs.calibratedRemaining,
        limit: gs.calibratedLimit,
        resetHint: gs.resetHint,
        todaySessions: gs.todaySessions,
        cycleSessions: gs.cycleSessions,
        lastAppOpenAt: gs.lastAppOpenAt,
        calibratedAt: gs.calibratedAt,
        observation: gs.lastObservation
      };
    }
    if (gs.todaySessions > 0 || gs.cycleSessions > 0 || gs.lastAppOpenAt) {
      return {
        status: 'App 实记',
        statusCode: 'app_recorded',
        remainingPct: null,
        estimatedRemaining: null,
        limit: null,
        resetHint: null,
        todaySessions: gs.todaySessions,
        cycleSessions: gs.cycleSessions,
        lastAppOpenAt: gs.lastAppOpenAt,
        calibratedAt: null,
        observation: null
      };
    }
    return {
      status: '未同步',
      statusCode: 'unsynced',
      remainingPct: null,
      estimatedRemaining: null,
      limit: null,
      resetHint: null,
      todaySessions: 0,
      cycleSessions: 0,
      lastAppOpenAt: null,
      calibratedAt: null,
      observation: null
    };
  }

  getBootstrapSnapshot({ telemetry = null, judgment = null } = {}) {
    return {
      tasks: deepClone(this.state.tasks),
      subscriptions: deepClone(this.state.subscriptions),
      todos: deepClone(this.state.todos),
      briefing: deepClone(this.state.briefing),
      quotas: deepClone(this.state.quotas),
      events: deepClone(this.state.events),
      ideas: deepClone(this.state.ideas),
      bookmarks: deepClone(this.state.bookmarks),
      pomodoro: this.getPomodoroSnapshot(),
      actions: deepClone(this.state.actions),
      geminiSignals: deepClone(this.state.geminiSignals),
      settings: this.getPublicSettings(),
      telemetry,
      judgment,
      hasGeminiApiKey: this.hasGeminiApiKey(),
      hasSynologyPassword: this.hasSynologyPassword(),
      hasLlmApiKey: this.hasLlmApiKey()
    };
  }

  async updateSettings(payload = {}) {
    let secretsChanged = false;
    if (payload.synology && typeof payload.synology === 'object') {
      if (typeof payload.synology.url === 'string') {
        this.state.settings.synology.url = payload.synology.url.trim().replace(/\/+$/, '');
      }
      if (typeof payload.synology.username === 'string') {
        this.state.settings.synology.username = payload.synology.username.trim();
      }
      if (typeof payload.synology.insecureTls === 'boolean') {
        this.state.settings.synology.insecureTls = payload.synology.insecureTls;
      }
      if (typeof payload.synology.password === 'string' && payload.synology.password.length > 0) {
        this.secrets.synologyPassword = payload.synology.password;
        secretsChanged = true;
      }
    }
    if (typeof payload.synologyPassword === 'string' && payload.synologyPassword.length > 0) {
      this.secrets.synologyPassword = payload.synologyPassword;
      secretsChanged = true;
    }
    if (payload.clearSynologyPassword === true) {
      this.secrets.synologyPassword = '';
      secretsChanged = true;
    }

    if (typeof payload.ollamaUrl === 'string') {
      this.state.settings.probes.ollamaUrl = payload.ollamaUrl.trim().replace(/\/+$/, '');
    }
    if (typeof payload.comfyuiUrl === 'string') {
      this.state.settings.probes.comfyuiUrl = payload.comfyuiUrl.trim().replace(/\/+$/, '');
    }
    if (typeof payload.geminiOauthPath === 'string') {
      this.state.settings.geminiOauthPath = payload.geminiOauthPath.trim() || '~/.gemini/oauth_creds.json';
    }
    if (Array.isArray(payload.nasMountPaths)) {
      this.state.settings.nasMountPaths = payload.nasMountPaths.map((s) => String(s).trim()).filter(Boolean);
    }
    if (Array.isArray(payload.scanDirs)) {
      this.state.settings.scanDirs = payload.scanDirs.map((s) => String(s).trim()).filter(Boolean);
    }
    if (Array.isArray(payload.monitoredApps)) {
      this.state.settings.monitoredApps = payload.monitoredApps.map((s) => String(s).trim()).filter(Boolean);
    }

    if (typeof payload.geminiApiKey === 'string' && payload.geminiApiKey.trim().length > 0) {
      this.secrets.geminiApiKey = payload.geminiApiKey.trim();
      secretsChanged = true;
    }
    if (payload.clearGeminiApiKey === true) {
      this.secrets.geminiApiKey = '';
      secretsChanged = true;
    }
    if (payload.llm && typeof payload.llm === 'object') {
      if (!this.state.settings.llm) {
        this.state.settings.llm = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' };
      }
      if (typeof payload.llm.baseUrl === 'string' && payload.llm.baseUrl.trim()) {
        this.state.settings.llm.baseUrl = payload.llm.baseUrl.trim().replace(/\/+$/, '');
      }
      if (typeof payload.llm.model === 'string' && payload.llm.model.trim()) {
        this.state.settings.llm.model = payload.llm.model.trim();
      }
    }
    if (typeof payload.llmApiKey === 'string' && payload.llmApiKey.trim().length > 0) {
      this.secrets.llmApiKey = payload.llmApiKey.trim();
      secretsChanged = true;
    }
    if (payload.clearLlmApiKey === true) {
      this.secrets.llmApiKey = '';
      secretsChanged = true;
    }

    if (secretsChanged) {
      await this.#saveSecrets();
    }
    await this.#saveState();
    return {
      settings: this.getPublicSettings(),
      hasGeminiApiKey: this.hasGeminiApiKey(),
      hasSynologyPassword: this.hasSynologyPassword(),
      hasLlmApiKey: this.hasLlmApiKey()
    };
  }

  async recordGeminiSignal(payload = {}) {
    this.#rolloverDailyIfNeeded();
    const gs = this.state.geminiSignals;
    const now = Date.now();

    if (payload.action === 'reset') {
      this.state.geminiSignals = {
        date: todayKey(),
        todaySessions: 0,
        cycleSessions: 0,
        lastAppOpenAt: null,
        lastQueryAt: null,
        calibratedRemaining: null,
        calibratedLimit: null,
        calibratedRemainingPct: null,
        calibratedAt: null,
        calibratedSource: null,
        resetHint: null,
        lastObservation: null,
        ocrModel: null,
        windows: []
      };
      await this.#saveState();
      return { ok: true, reset: true, geminiSignals: deepClone(this.state.geminiSignals), quota: this.getQuotaSnapshot() };
    }

    if (payload.event === 'app_open') {
      if (gs.lastAppOpenAt && now - gs.lastAppOpenAt < 90_000) {
        return {
          ok: true,
          debounced: true,
          geminiSignals: deepClone(gs),
          quota: this.getQuotaSnapshot()
        };
      }
      gs.todaySessions += 1;
      gs.cycleSessions += 1;
      gs.lastAppOpenAt = now;
      await this.#saveState();
      return {
        ok: true,
        debounced: false,
        geminiSignals: deepClone(gs),
        quota: this.getQuotaSnapshot()
      };
    }

    if (payload.event === 'query') {
      gs.todaySessions += 1;
      gs.cycleSessions += 1;
      gs.lastQueryAt = now;
      await this.#saveState();
      return { ok: true, geminiSignals: deepClone(gs), quota: this.getQuotaSnapshot() };
    }

    if (typeof payload.remaining === 'number' || typeof payload.remainingPct === 'number' || Array.isArray(payload.windows)) {
      const limit = typeof payload.limit === 'number' && payload.limit > 0 ? payload.limit : gs.calibratedLimit;
      const remaining = typeof payload.remaining === 'number' ? Math.max(0, payload.remaining) : null;
      const windows = Array.isArray(payload.windows)
        ? payload.windows
            .filter((w) => w && typeof w.remainingPct === 'number')
            .map((w) => ({
              label: String(w.label || '窗口'),
              remainingPct: Math.max(0, Math.min(100, Math.round(w.remainingPct))),
              resetHint: w.resetHint ? String(w.resetHint) : null
            }))
        : (Array.isArray(gs.windows) ? gs.windows : []);
      let pct = typeof payload.remainingPct === 'number'
        ? Math.max(0, Math.min(100, Math.round(payload.remainingPct)))
        : null;
      if (pct === null && windows.length > 0) {
        const fiveH = windows.filter((w) => /5\s*小时|5h|当前用量|主额度/i.test(w.label));
        const pool = fiveH.length > 0 ? fiveH : windows;
        pct = Math.min(...pool.map((w) => w.remainingPct));
      }
      if (pct === null && remaining !== null && limit) {
        pct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
      }
      gs.calibratedRemaining = remaining;
      gs.calibratedLimit = limit ?? null;
      gs.calibratedRemainingPct = pct;
      gs.calibratedAt = now;
      gs.calibratedSource = payload.source === 'screenshot'
        ? 'screenshot'
        : (payload.source === 'extension' ? 'extension' : 'manual');
      gs.windows = windows;
      gs.resetHint = typeof payload.resetHint === 'string' && payload.resetHint.trim() ? payload.resetHint.trim() : gs.resetHint;
      gs.lastObservation = typeof payload.observation === 'string' ? payload.observation : gs.lastObservation;
      if (payload.ocrModel) gs.ocrModel = payload.ocrModel;
      await this.#saveState();
      return { ok: true, geminiSignals: deepClone(gs), quota: this.getQuotaSnapshot() };
    }

    if (typeof payload.observation === 'string') {
      const parsed = parseObservationText(payload.observation);
      if (!parsed) {
        return { ok: false, error: '未能从文案中解析出有效的剩余次数或百分比数字' };
      }
      gs.calibratedRemaining = parsed.remaining;
      gs.calibratedLimit = parsed.limit;
      gs.calibratedRemainingPct = parsed.remainingPct;
      gs.calibratedAt = now;
      gs.calibratedSource = 'manual';
      if (parsed.resetHint) gs.resetHint = parsed.resetHint;
      gs.lastObservation = parsed.observation;
      await this.#saveState();
      return { ok: true, geminiSignals: deepClone(gs), quota: this.getQuotaSnapshot() };
    }

    return { ok: false, error: '不支持的信号参数' };
  }

  async reportTask(payload = {}) {
    const now = Date.now();
    const id = payload.id ? String(payload.id) : `task_${crypto.randomUUID().slice(0, 8)}`;
    const existingIdx = this.state.tasks.findIndex((t) => t.id === id);
    const task = {
      id,
      name: String(payload.name || '未命名任务').slice(0, 120),
      source: String(payload.source || 'external').slice(0, 48),
      status: String(payload.status || 'running'),
      progress: typeof payload.progress === 'number' ? Math.max(0, Math.min(100, payload.progress)) : null,
      summary: String(payload.summary || '').slice(0, 240),
      log: Array.isArray(payload.log)
        ? payload.log.slice(-20).map((l) => String(l))
        : (payload.log ? [String(payload.log)] : []),
      updatedAt: now,
      createdAt: existingIdx >= 0 ? this.state.tasks[existingIdx].createdAt : now
    };
    if (existingIdx >= 0) {
      this.state.tasks[existingIdx] = task;
    } else {
      this.state.tasks.unshift(task);
      if (this.state.tasks.length > 50) {
        this.state.tasks = this.state.tasks.slice(0, 50);
      }
    }
    await this.#saveState();
    return deepClone(task);
  }

  async decideTask(id, decision) {
    const idx = this.state.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const task = this.state.tasks[idx];
    if (decision === 'approve') {
      task.status = 'approved';
      task.decision = 'approve';
    } else if (decision === 'reject') {
      task.status = 'rejected';
      task.decision = 'reject';
    } else if (decision === 'dismiss') {
      this.state.tasks.splice(idx, 1);
      await this.#saveState();
      return { dismissed: true, id };
    } else {
      return { invalid: true };
    }
    task.decidedAt = Date.now();
    task.updatedAt = Date.now();
    await this.#saveState();
    return deepClone(task);
  }

  async deleteTask(id) {
    const idx = this.state.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.state.tasks.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async clearDoneTasks() {
    const terminal = new Set(['done', 'completed', 'failed', 'error', 'approved', 'rejected', 'cancelled']);
    const before = this.state.tasks.length;
    this.state.tasks = this.state.tasks.filter((t) => !terminal.has(t.status));
    const removed = before - this.state.tasks.length;
    if (removed > 0) {
      await this.#saveState();
    }
    return { removed, tasks: deepClone(this.state.tasks) };
  }

  async addTodo(text) {
    const clean = String(text || '').trim().slice(0, 120);
    if (!clean) return null;
    const item = {
      id: `todo_${crypto.randomUUID().slice(0, 8)}`,
      text: clean,
      done: false,
      createdAt: Date.now()
    };
    this.state.todos.unshift(item);
    await this.#saveState();
    return deepClone(item);
  }

  async updateTodo(id, patch = {}) {
    const todo = this.state.todos.find((t) => t.id === id);
    if (!todo) return null;
    if (typeof patch.done === 'boolean') todo.done = patch.done;
    if (typeof patch.text === 'string' && patch.text.trim()) todo.text = patch.text.trim().slice(0, 120);
    todo.updatedAt = Date.now();
    await this.#saveState();
    return deepClone(todo);
  }

  async deleteTodo(id) {
    const idx = this.state.todos.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.state.todos.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async addSubscription(payload = {}) {
    const name = String(payload.name || '').trim().slice(0, 60);
    if (!name) return null;
    const sub = {
      id: payload.id ? String(payload.id).trim() : `sub_${crypto.randomUUID().slice(0, 8)}`,
      name,
      price: String(payload.price || '').trim().slice(0, 32),
      cycle: String(payload.cycle || 'monthly'),
      resetDay: Number(payload.resetDay) || 1,
      active: payload.active !== false,
      note: String(payload.note || '').trim().slice(0, 100)
    };
    this.state.subscriptions.push(sub);
    await this.#saveState();
    return deepClone(sub);
  }

  async updateSubscription(id, patch = {}) {
    const sub = this.state.subscriptions.find((s) => s.id === id);
    if (!sub) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) sub.name = patch.name.trim().slice(0, 60);
    if (typeof patch.price === 'string') sub.price = patch.price.trim().slice(0, 32);
    if (typeof patch.cycle === 'string') sub.cycle = patch.cycle;
    if (typeof patch.active === 'boolean') sub.active = patch.active;
    if (typeof patch.note === 'string') sub.note = patch.note.trim().slice(0, 100);
    if (patch.resetDay !== undefined) sub.resetDay = Number(patch.resetDay) || 1;
    await this.#saveState();
    return deepClone(sub);
  }

  async deleteSubscription(id) {
    const idx = this.state.subscriptions.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.state.subscriptions.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async pushBriefing(payload = {}) {
    const text = String(payload.text || payload.message || '').trim().slice(0, 200);
    if (!text) return null;
    const item = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      text,
      level: ['info', 'warn', 'error'].includes(payload.level) ? payload.level : 'info',
      source: String(payload.source || 'system').slice(0, 40),
      createdAt: Date.now()
    };
    this.state.briefing.unshift(item);
    if (this.state.briefing.length > 20) {
      this.state.briefing = this.state.briefing.slice(0, 20);
    }
    await this.#saveState();
    return deepClone(item);
  }

  async controlPomodoro({ action, mode } = {}) {
    this.#rolloverDailyIfNeeded();
    const p = this.state.pomodoro;
    const now = Date.now();

    const syncElapsed = () => {
      if (p.running) {
        const elapsed = Math.floor((now - p.updatedAt) / 1000);
        p.remainingSec = Math.max(0, p.remainingSec - elapsed);
        p.updatedAt = now;
      }
    };

    if (action === 'mode' && mode && DEFAULT_POMODORO_DURATIONS[mode]) {
      p.mode = mode;
      p.running = false;
      p.durationSec = DEFAULT_POMODORO_DURATIONS[mode];
      p.remainingSec = DEFAULT_POMODORO_DURATIONS[mode];
      p.updatedAt = now;
    } else if (action === 'start') {
      syncElapsed();
      if (p.remainingSec <= 0) {
        p.remainingSec = p.durationSec;
      }
      p.running = true;
      p.updatedAt = now;
    } else if (action === 'pause') {
      syncElapsed();
      p.running = false;
      p.updatedAt = now;
    } else if (action === 'toggle') {
      syncElapsed();
      if (p.running) {
        p.running = false;
      } else {
        if (p.remainingSec <= 0) p.remainingSec = p.durationSec;
        p.running = true;
      }
      p.updatedAt = now;
    } else if (action === 'reset') {
      p.running = false;
      p.durationSec = DEFAULT_POMODORO_DURATIONS[p.mode] || DEFAULT_POMODORO_DURATIONS.focus;
      p.remainingSec = p.durationSec;
      p.updatedAt = now;
    } else if (action === 'complete') {
      p.running = false;
      if (p.mode === 'focus') {
        p.completedToday += 1;
      }
      p.remainingSec = p.durationSec;
      p.updatedAt = now;
    } else {
      return null;
    }

    await this.#saveState();
    return this.getPomodoroSnapshot();
  }

  async reportQuota(payload = {}) {
    const rawProvider = String(payload.provider || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!rawProvider) return null;
    const label = String(payload.label || rawProvider).trim().slice(0, 40);
    const windows = Array.isArray(payload.windows)
      ? payload.windows
          .filter((w) => w && typeof w.remainingPct === 'number')
          .map((w) => ({
            label: String(w.label || '窗口').slice(0, 30),
            remainingPct: Math.max(0, Math.min(100, Math.round(w.remainingPct))),
            resetHint: w.resetHint ? String(w.resetHint).slice(0, 60) : null
          }))
      : [];

    let remainingPct = typeof payload.remainingPct === 'number' && Number.isFinite(payload.remainingPct)
      ? Math.max(0, Math.min(100, Math.round(payload.remainingPct)))
      : null;
    if (remainingPct === null && windows.length > 0) {
      const fiveH = windows.filter((w) => /5\s*小时|5h|当前用量|主额度/i.test(w.label));
      const pool = fiveH.length > 0 ? fiveH : windows;
      remainingPct = Math.min(...pool.map((w) => w.remainingPct));
    }

    const source = String(payload.source || 'manual').slice(0, 32);
    const hasValue = remainingPct !== null || windows.length > 0;
    const statusMap = {
      extension: '扩展实时',
      screenshot: '截图实测',
      oauth: 'OAuth 实时',
      'cli-sync': '同步实时',
      'antigravity-cli': 'CLI 自动同步',
      manual: '已校准'
    };

    const item = {
      provider: rawProvider,
      label,
      status: hasValue ? (statusMap[source] || '已同步') : '未同步',
      statusCode: hasValue ? source : 'unsynced',
      remainingPct,
      resetHint: typeof payload.resetHint === 'string' && payload.resetHint.trim() ? payload.resetHint.trim().slice(0, 80) : null,
      observation: typeof payload.observation === 'string' && payload.observation.trim() ? payload.observation.trim().slice(0, 120) : null,
      windows,
      source: hasValue ? source : null,
      updatedAt: hasValue ? Date.now() : null
    };

    const idx = this.state.quotas.findIndex((q) => q.provider === rawProvider);
    if (idx >= 0) {
      this.state.quotas[idx] = item;
    } else {
      this.state.quotas.push(item);
    }
    await this.#saveState();
    return deepClone(item);
  }

  async deleteQuota(provider) {
    const idx = this.state.quotas.findIndex((q) => q.provider === provider);
    if (idx < 0) return false;
    this.state.quotas.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async addEvent(payload = {}) {
    const title = String(payload.title || '').trim().slice(0, 80);
    const date = String(payload.date || '').trim();
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const item = {
      id: `evt_${crypto.randomUUID().slice(0, 8)}`,
      kind: payload.kind === 'countdown' ? 'countdown' : 'schedule',
      title,
      date,
      time: typeof payload.time === 'string' && /^\d{2}:\d{2}$/.test(payload.time.trim()) ? payload.time.trim() : '',
      note: String(payload.note || '').trim().slice(0, 120),
      done: false,
      createdAt: Date.now()
    };
    this.state.events.push(item);
    this.state.events.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    await this.#saveState();
    return deepClone(item);
  }

  async updateEvent(id, patch = {}) {
    const item = this.state.events.find((e) => e.id === id);
    if (!item) return null;
    if (typeof patch.done === 'boolean') item.done = patch.done;
    if (typeof patch.title === 'string' && patch.title.trim()) item.title = patch.title.trim().slice(0, 80);
    if (typeof patch.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(patch.date.trim())) item.date = patch.date.trim();
    if (typeof patch.time === 'string') item.time = /^\d{2}:\d{2}$/.test(patch.time.trim()) ? patch.time.trim() : '';
    if (typeof patch.note === 'string') item.note = patch.note.trim().slice(0, 120);
    this.state.events.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    await this.#saveState();
    return deepClone(item);
  }

  async deleteEvent(id) {
    const idx = this.state.events.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    this.state.events.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async addIdea(payload = {}) {
    const text = String(payload.text || '').trim().slice(0, 240);
    if (!text) return null;
    const status = ['draft', 'doing', 'done'].includes(payload.status) ? payload.status : 'draft';
    const item = {
      id: `idea_${crypto.randomUUID().slice(0, 8)}`,
      text,
      status,
      createdAt: Date.now()
    };
    this.state.ideas.unshift(item);
    await this.#saveState();
    return deepClone(item);
  }

  async updateIdea(id, patch = {}) {
    const item = this.state.ideas.find((i) => i.id === id);
    if (!item) return null;
    if (typeof patch.text === 'string' && patch.text.trim()) item.text = patch.text.trim().slice(0, 240);
    if (['draft', 'doing', 'done'].includes(patch.status)) item.status = patch.status;
    item.updatedAt = Date.now();
    await this.#saveState();
    return deepClone(item);
  }

  async deleteIdea(id) {
    const idx = this.state.ideas.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    this.state.ideas.splice(idx, 1);
    await this.#saveState();
    return true;
  }

  async addBookmark(payload = {}) {
    const title = String(payload.title || '').trim().slice(0, 50);
    let url = String(payload.url || '').trim();
    if (!title || !url) return null;
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }
    const item = {
      id: `bm_${crypto.randomUUID().slice(0, 8)}`,
      title,
      url: url.slice(0, 300),
      category: String(payload.category || '常用').trim().slice(0, 24)
    };
    this.state.bookmarks.push(item);
    await this.#saveState();
    return deepClone(item);
  }

  async deleteBookmark(id) {
    const idx = this.state.bookmarks.findIndex((b) => b.id === id);
    if (idx < 0) return false;
    this.state.bookmarks.splice(idx, 1);
    await this.#saveState();
    return true;
  }
}
