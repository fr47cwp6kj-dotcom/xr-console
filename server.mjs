import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Store } from './lib/store.mjs';
import { SseHub } from './lib/sse.mjs';
import { SynologyClient } from './lib/synology.mjs';
import { TelemetryCollector } from './lib/telemetry.mjs';
import { buildLocalJudgment, runJudge, analyzeGeminiScreenshot } from './lib/ai-judge.mjs';
import { askButler, executeButlerActions } from './lib/butler.mjs';
import { readAntigravityQuota } from './lib/antigravity-quota.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_JSON_BODY = 12 * 1024 * 1024;
const MAX_IMAGE_BODY = 8 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

async function loadDefaultConfig() {
  const raw = await fs.readFile(path.join(__dirname, 'config.default.json'), 'utf8');
  return JSON.parse(raw);
}

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        req.destroy();
        reject(Object.assign(new Error(`请求体超过限制 (${Math.round(limitBytes / 1024 / 1024)}MB)`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, limitBytes = MAX_JSON_BODY) {
  const buf = await readRawBody(req, limitBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('无效的 JSON 请求体'), { statusCode: 400 });
  }
}

async function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    sendJson(res, 400, { error: '无效路径' });
    return;
  }

  const normalized = path.posix.normalize(relPath);
  if (normalized.includes('..')) {
    sendJson(res, 403, { error: '禁止访问' });
    return;
  }

  const filePath = path.join(PUBLIC_DIR, normalized);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: '禁止访问' });
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Content-Length': stat.size
    };
    if (ext === '.html' || ext === '.css' || ext === '.js' || ext === '.webmanifest') {
      headers['Cache-Control'] = 'no-cache';
    }
    const content = await fs.readFile(filePath);
    res.writeHead(200, headers);
    res.end(content);
  } catch {
    sendJson(res, 404, { error: 'Not Found' });
  }
}

async function main() {
  const defaultConfig = await loadDefaultConfig();
  const port = Number(process.env.PORT || defaultConfig.port || 3847);
  const store = new Store({ rootDir: __dirname, defaultConfig });
  await store.init();

  const sse = new SseHub();
  const synology = new SynologyClient();
  const collector = new TelemetryCollector({ store, synology });

  let currentTelemetry = await collector.collect();
  let currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
  const startedAt = Date.now();
  let antigravitySync = null;
  const syncAntigravityQuota = async () => {
    let nextStatus = 'ok';
    try {
      const quota = await readAntigravityQuota();
      await store.reportQuota(quota);
      sse.broadcast('quotas', store.state.quotas);
    } catch (err) {
      nextStatus = err.code === 'ENOENT' ? 'unavailable' : 'failed';
    }
    if (nextStatus !== antigravitySync) {
      antigravitySync = nextStatus;
      sse.broadcast('antigravitySync', antigravitySync);
    }
  };

  const refreshTelemetryAndBroadcast = async () => {
    currentTelemetry = await collector.collect();
    currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
    sse.broadcast('telemetry', currentTelemetry);
    sse.broadcast('judgment', currentJudgment);
    return { telemetry: currentTelemetry, judgment: currentJudgment };
  };

  const telemetryTimer = setInterval(() => {
    refreshTelemetryAndBroadcast().catch((err) => {
      console.error('[telemetry]', err.message);
    });
  }, 5000);
  if (typeof telemetryTimer.unref === 'function') telemetryTimer.unref();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'xr-console',
          port,
          sseClients: sse.clientCount,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          lanIp: getLanIp()
        });
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        return sendJson(
          res,
          200,
          {
            ...store.getBootstrapSnapshot({
              telemetry: currentTelemetry,
              judgment: currentJudgment
            }),
            antigravitySync
          }
        );
      }

      if (method === 'GET' && pathname === '/api/stream') {
        sse.addClient(req, res, {
          service: 'xr-console',
          lanIp: getLanIp(),
          port,
          quotas: store.state.quotas,
          antigravitySync
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/synology/test') {
        const body = await readJsonBody(req);
        const settings = store.getPublicSettings();
        const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : settings.synology.url;
        const username = typeof body.username === 'string' && body.username.trim()
          ? body.username.trim()
          : settings.synology.username;
        const password = typeof body.password === 'string' && body.password.length > 0
          ? body.password
          : store.getSynologyPassword();
        const insecureTls = typeof body.insecureTls === 'boolean'
          ? body.insecureTls
          : settings.synology.insecureTls;

        try {
          const result = await synology.testConnection({ url, username, password, insecureTls });
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || '群晖连接测试失败' });
        }
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const updated = await store.updateSettings(body);
        synology.invalidate();
        sse.broadcast('settings', updated);
        await refreshTelemetryAndBroadcast();
        return sendJson(res, 200, { ok: true, ...updated });
      }

      if (method === 'POST' && pathname === '/api/butler/chat') {
        const body = await readJsonBody(req, MAX_JSON_BODY);
        const result = await askButler({
          message: body.message || '',
          history: Array.isArray(body.history) ? body.history : [],
          imageBase64: body.imageBase64 || '',
          mimeType: body.mimeType || 'image/png',
          store,
          telemetry: currentTelemetry,
          model: defaultConfig.aiJudge?.model || 'gemini-2.5-flash'
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === 'POST' && pathname === '/api/butler/execute') {
        const body = await readJsonBody(req);
        const result = await executeButlerActions({ actions: body.actions, store });
        for (const key of result.changed) {
          sse.broadcast(key, store.state[key]);
        }
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === 'POST' && pathname === '/api/judge/run') {
        const body = await readJsonBody(req);
        const preferApi = body.preferApi !== false;
        currentTelemetry = await collector.collect();
        currentJudgment = await runJudge({
          telemetry: currentTelemetry,
          store,
          model: defaultConfig.aiJudge?.model || 'gemini-2.5-flash',
          preferApi
        });
        sse.broadcast('telemetry', currentTelemetry);
        sse.broadcast('judgment', currentJudgment);
        return sendJson(res, 200, { ok: true, judgment: currentJudgment });
      }

      if (method === 'POST' && pathname === '/api/gemini/signal') {
        const body = await readJsonBody(req);
        const result = await store.recordGeminiSignal(body);
        if (!result.ok) {
          return sendJson(res, 400, result);
        }
        if (result.quota) {
          await store.reportQuota({
            provider: 'gemini',
            label: 'Gemini',
            remainingPct: result.quota.remainingPct,
            resetHint: result.quota.resetHint,
            observation: result.quota.observation || (result.quota.todaySessions ? `今日打开 ${result.quota.todaySessions} 次` : null),
            windows: result.quota.windows || [],
            source: result.quota.statusCode === 'extension'
              ? 'extension'
              : (result.quota.statusCode === 'screenshot' ? 'screenshot' : 'manual')
          });
          sse.broadcast('quotas', store.state.quotas);
        }
        currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
        sse.broadcast('geminiSignals', result.geminiSignals);
        sse.broadcast('judgment', currentJudgment);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/quotas/report') {
        const body = await readJsonBody(req);
        const quota = await store.reportQuota(body);
        if (!quota) {
          return sendJson(res, 400, { ok: false, error: 'provider 不能为空（仅限字母/数字/-/_）' });
        }
        sse.broadcast('quotas', store.state.quotas);
        return sendJson(res, 200, { ok: true, quota, quotas: store.state.quotas });
      }

      const quotaDelMatch = pathname.match(/^\/api\/quotas\/([^/]+)$/);
      if (method === 'DELETE' && quotaDelMatch) {
        const provider = decodeURIComponent(quotaDelMatch[1]);
        const ok = await store.deleteQuota(provider);
        if (!ok) return sendJson(res, 404, { ok: false, error: 'AI 额度项不存在' });
        sse.broadcast('quotas', store.state.quotas);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/gemini/oauth/refresh') {
        const data = await refreshTelemetryAndBroadcast();
        return sendJson(res, 200, {
          ok: true,
          oauthQuota: data.telemetry?.oauthQuota || null
        });
      }

      if (method === 'POST' && pathname === '/api/gemini/screenshot') {
        const apiKey = store.getGeminiApiKey();
        if (!apiKey) {
          return sendJson(res, 400, {
            ok: false,
            error: '未配置 GEMINI_API_KEY，请先在「设置」页保存密钥后再上传截图识别'
          });
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let buffer;
        let mimeType = 'image/png';

        if (contentType.startsWith('image/')) {
          mimeType = contentType.split(';')[0].trim();
          buffer = await readRawBody(req, MAX_IMAGE_BODY);
        } else {
          const body = await readJsonBody(req, MAX_JSON_BODY);
          const b64 = String(body.imageBase64 || '').replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
          if (!b64) {
            return sendJson(res, 400, { ok: false, error: '请提供图片二进制数据或 imageBase64' });
          }
          buffer = Buffer.from(b64, 'base64');
          if (buffer.length > MAX_IMAGE_BODY) {
            return sendJson(res, 413, { ok: false, error: '截图大小超过 8MB 上限' });
          }
          if (typeof body.mimeType === 'string' && body.mimeType.startsWith('image/')) {
            mimeType = body.mimeType;
          }
        }

        try {
          const ocr = await analyzeGeminiScreenshot({
            apiKey,
            model: defaultConfig.aiJudge?.model || 'gemini-2.5-flash',
            buffer,
            mimeType
          });
          const saved = await store.recordGeminiSignal({
            remaining: ocr.remaining,
            limit: ocr.limit,
            remainingPct: ocr.remainingPct,
            resetHint: ocr.resetHint,
            observation: ocr.observation,
            ocrModel: ocr.ocrModel,
            source: 'screenshot'
          });
          currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
          sse.broadcast('geminiSignals', saved.geminiSignals);
          sse.broadcast('judgment', currentJudgment);
          return sendJson(res, 200, { ok: true, ocr, ...saved });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || '截图识别失败' });
        }
      }

      if (method === 'POST' && pathname === '/api/tasks/report') {
        const body = await readJsonBody(req);
        if (!body.name) {
          return sendJson(res, 400, { ok: false, error: '任务名称 name 不能为空' });
        }
        const task = await store.reportTask(body);
        currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
        sse.broadcast('tasks', store.state.tasks);
        sse.broadcast('judgment', currentJudgment);
        return sendJson(res, 200, { ok: true, task });
      }

      const decisionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/decision$/);
      if (method === 'POST' && decisionMatch) {
        const id = decodeURIComponent(decisionMatch[1]);
        const body = await readJsonBody(req);
        const result = await store.decideTask(id, body.decision);
        if (!result) {
          return sendJson(res, 404, { ok: false, error: '任务不存在' });
        }
        if (result.invalid) {
          return sendJson(res, 400, { ok: false, error: 'decision 必须为 approve、reject 或 dismiss' });
        }
        currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
        sse.broadcast('tasks', store.state.tasks);
        sse.broadcast('judgment', currentJudgment);
        return sendJson(res, 200, { ok: true, result });
      }

      const taskDeleteMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'DELETE' && taskDeleteMatch) {
        const id = decodeURIComponent(taskDeleteMatch[1]);
        const removed = await store.deleteTask(id);
        if (!removed) return sendJson(res, 404, { ok: false, error: '任务不存在' });
        currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
        sse.broadcast('tasks', store.state.tasks);
        sse.broadcast('judgment', currentJudgment);
        return sendJson(res, 200, { ok: true });
      }

      const actionRunMatch = pathname.match(/^\/api\/actions\/([^/]+)\/run$/);
      if (method === 'POST' && actionRunMatch) {
        const actionId = decodeURIComponent(actionRunMatch[1]);
        const action = (store.state.actions || []).find((a) => a.id === actionId);
        if (!action) {
          return sendJson(res, 404, { ok: false, error: '未定义的按键动作' });
        }
        if (action.type === 'shell') {
          return sendJson(res, 403, { ok: false, error: '出于安全策略，shell 类型动作默认禁用' });
        }

        if (action.kind === 'refresh_telemetry') {
          const data = await refreshTelemetryAndBroadcast();
          return sendJson(res, 200, { ok: true, actionId, telemetry: data.telemetry });
        }
        if (action.kind === 'run_judge') {
          currentTelemetry = await collector.collect();
          currentJudgment = await runJudge({
            telemetry: currentTelemetry,
            store,
            model: defaultConfig.aiJudge?.model || 'gemini-2.5-flash',
            preferApi: true
          });
          sse.broadcast('telemetry', currentTelemetry);
          sse.broadcast('judgment', currentJudgment);
          return sendJson(res, 200, { ok: true, actionId, judgment: currentJudgment });
        }
        if (action.kind === 'toggle_pomodoro') {
          const pomodoro = await store.controlPomodoro({ action: 'toggle' });
          sse.broadcast('pomodoro', pomodoro);
          return sendJson(res, 200, { ok: true, actionId, pomodoro });
        }
        if (action.kind === 'clear_done_tasks') {
          const cleared = await store.clearDoneTasks();
          currentJudgment = buildLocalJudgment({ telemetry: currentTelemetry, store });
          sse.broadcast('tasks', cleared.tasks);
          sse.broadcast('judgment', currentJudgment);
          return sendJson(res, 200, { ok: true, actionId, ...cleared });
        }

        return sendJson(res, 400, { ok: false, error: '不支持的内置动作类型' });
      }

      if (pathname === '/api/subscriptions') {
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const sub = await store.addSubscription(body);
          if (!sub) return sendJson(res, 400, { ok: false, error: '订阅名称不能为空' });
          sse.broadcast('subscriptions', store.state.subscriptions);
          return sendJson(res, 200, { ok: true, subscription: sub });
        }
      }

      const subMatch = pathname.match(/^\/api\/subscriptions\/([^/]+)$/);
      if (subMatch) {
        const id = decodeURIComponent(subMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const sub = await store.updateSubscription(id, body);
          if (!sub) return sendJson(res, 404, { ok: false, error: '订阅不存在' });
          sse.broadcast('subscriptions', store.state.subscriptions);
          return sendJson(res, 200, { ok: true, subscription: sub });
        }
        if (method === 'DELETE') {
          const ok = await store.deleteSubscription(id);
          if (!ok) return sendJson(res, 404, { ok: false, error: '订阅不存在' });
          sse.broadcast('subscriptions', store.state.subscriptions);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname === '/api/todos' && method === 'POST') {
        const body = await readJsonBody(req);
        const todo = await store.addTodo(body.text);
        if (!todo) return sendJson(res, 400, { ok: false, error: '待办内容不能为空' });
        sse.broadcast('todos', store.state.todos);
        return sendJson(res, 200, { ok: true, todo });
      }

      const todoMatch = pathname.match(/^\/api\/todos\/([^/]+)$/);
      if (todoMatch) {
        const id = decodeURIComponent(todoMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const todo = await store.updateTodo(id, body);
          if (!todo) return sendJson(res, 404, { ok: false, error: '待办不存在' });
          sse.broadcast('todos', store.state.todos);
          return sendJson(res, 200, { ok: true, todo });
        }
        if (method === 'DELETE') {
          const ok = await store.deleteTodo(id);
          if (!ok) return sendJson(res, 404, { ok: false, error: '待办不存在' });
          sse.broadcast('todos', store.state.todos);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname === '/api/briefing' && method === 'POST') {
        const body = await readJsonBody(req);
        const item = await store.pushBriefing(body);
        if (!item) return sendJson(res, 400, { ok: false, error: '消息内容不能为空' });
        sse.broadcast('briefing', store.state.briefing);
        return sendJson(res, 200, { ok: true, item });
      }

      if (pathname === '/api/pomodoro' && method === 'POST') {
        const body = await readJsonBody(req);
        const pomodoro = await store.controlPomodoro(body);
        if (!pomodoro) return sendJson(res, 400, { ok: false, error: '无效的番茄钟指令' });
        sse.broadcast('pomodoro', pomodoro);
        return sendJson(res, 200, { ok: true, pomodoro });
      }

      if (pathname === '/api/events' && method === 'POST') {
        const body = await readJsonBody(req);
        const event = await store.addEvent(body);
        if (!event) return sendJson(res, 400, { ok: false, error: '请填写标题和有效日期 (YYYY-MM-DD)' });
        sse.broadcast('events', store.state.events);
        return sendJson(res, 200, { ok: true, event });
      }

      const eventMatch = pathname.match(/^\/api\/events\/([^/]+)$/);
      if (eventMatch) {
        const id = decodeURIComponent(eventMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const event = await store.updateEvent(id, body);
          if (!event) return sendJson(res, 404, { ok: false, error: '日程不存在' });
          sse.broadcast('events', store.state.events);
          return sendJson(res, 200, { ok: true, event });
        }
        if (method === 'DELETE') {
          const ok = await store.deleteEvent(id);
          if (!ok) return sendJson(res, 404, { ok: false, error: '日程不存在' });
          sse.broadcast('events', store.state.events);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname === '/api/ideas' && method === 'POST') {
        const body = await readJsonBody(req);
        const idea = await store.addIdea(body);
        if (!idea) return sendJson(res, 400, { ok: false, error: '灵感内容不能为空' });
        sse.broadcast('ideas', store.state.ideas);
        return sendJson(res, 200, { ok: true, idea });
      }

      const ideaMatch = pathname.match(/^\/api\/ideas\/([^/]+)$/);
      if (ideaMatch) {
        const id = decodeURIComponent(ideaMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const idea = await store.updateIdea(id, body);
          if (!idea) return sendJson(res, 404, { ok: false, error: '灵感不存在' });
          sse.broadcast('ideas', store.state.ideas);
          return sendJson(res, 200, { ok: true, idea });
        }
        if (method === 'DELETE') {
          const ok = await store.deleteIdea(id);
          if (!ok) return sendJson(res, 404, { ok: false, error: '灵感不存在' });
          sse.broadcast('ideas', store.state.ideas);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname === '/api/bookmarks' && method === 'POST') {
        const body = await readJsonBody(req);
        const bookmark = await store.addBookmark(body);
        if (!bookmark) return sendJson(res, 400, { ok: false, error: '名称和网址不能为空' });
        sse.broadcast('bookmarks', store.state.bookmarks);
        return sendJson(res, 200, { ok: true, bookmark });
      }

      const bmMatch = pathname.match(/^\/api\/bookmarks\/([^/]+)$/);
      if (bmMatch && method === 'DELETE') {
        const id = decodeURIComponent(bmMatch[1]);
        const ok = await store.deleteBookmark(id);
        if (!ok) return sendJson(res, 404, { ok: false, error: '网址不存在' });
        sse.broadcast('bookmarks', store.state.bookmarks);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: 'API Not Found' });
      }

      if (method === 'GET' || method === 'HEAD') {
        return await serveStatic(req, res, pathname);
      }

      return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    } catch (err) {
      const status = err?.statusCode || 500;
      return sendJson(res, status, { ok: false, error: err?.message || '服务器内部错误' });
    }
  });

  let antigravityTimer;
  const scheduleAntigravitySync = async () => {
    await syncAntigravityQuota();
    if (!server.listening) return;
    const delay = antigravitySync === 'failed' ? 30_000 : 5 * 60_000;
    antigravityTimer = setTimeout(scheduleAntigravitySync, delay).unref();
  };
  server.on('close', () => clearTimeout(antigravityTimer));
  server.listen(port, '0.0.0.0', () => {
    console.log(`XR Console listening on http://0.0.0.0:${port} (LAN: http://${getLanIp()}:${port})`);
    void scheduleAntigravitySync();
  });
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
