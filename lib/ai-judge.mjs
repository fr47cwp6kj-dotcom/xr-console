const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

async function callGeminiGenerateContent({ apiKey, model = 'gemini-2.5-flash', parts, responseMimeType = 'application/json', timeoutMs = 15000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType
        }
      })
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || `Gemini API HTTP ${res.status}`;
      throw new Error(msg);
    }
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error('Gemini API 未返回有效内容');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export function buildLocalJudgment({ telemetry, store }) {
  const quota = store.getQuotaSnapshot();
  const tasks = store.state.tasks || [];
  const pendingApproval = tasks.filter((t) => t.status === 'waiting_approval' || t.status === 'pending_approval');
  const runningTasks = tasks.filter((t) => t.status === 'running');
  const ai = telemetry?.ai || {};
  const procs = ai.processes || [];
  const containers = (ai.containers || []).filter((c) => c.up);
  const ollamaModels = ai.ollama?.runningModels || [];

  const highlights = [];
  if (telemetry?.synology?.error) {
    highlights.push(`群晖异常：${telemetry.synology.error}`);
  } else if (telemetry?.synology?.connected) {
    const pv = telemetry.volumes?.[0];
    highlights.push(`DSM ${telemetry.synology.model} 在线${pv ? `，主卷已用 ${pv.usedPct}%` : ''}`);
  } else {
    highlights.push('群晖未连接，当前展示本机实测遥测');
  }

  if (pendingApproval.length > 0) {
    highlights.push(`有 ${pendingApproval.length} 个任务等待 XR 确认`);
  } else if (runningTasks.length > 0 || procs.length > 0 || ollamaModels.length > 0) {
    highlights.push(`运行中负载：任务 ${runningTasks.length} / 进程 ${procs.length} / Ollama ${ollamaModels.length}`);
  } else {
    highlights.push('当前无运行中的 AI 任务');
  }

  if (quota.statusCode === 'unsynced') {
    highlights.push('Gemini 额度未同步');
  } else if (quota.remainingPct !== null) {
    highlights.push(`Gemini 额度${quota.status}：剩 ${quota.remainingPct}%`);
  } else {
    highlights.push(`Gemini 今日已记录打开 ${quota.todaySessions} 次`);
  }

  return {
    mode: 'local',
    modeLabel: '本地实测研判',
    updatedAt: Date.now(),
    headline: highlights[0],
    summary: highlights.join('；'),
    nasStatus: telemetry?.synology?.error
      ? 'error'
      : (telemetry?.synology?.connected ? 'connected' : 'local'),
    activeWorkloadCount: runningTasks.length + procs.length + ollamaModels.length + containers.length,
    pendingApprovalCount: pendingApproval.length,
    quota,
    oauthQuota: telemetry?.oauthQuota || null
  };
}

export async function runJudge({ telemetry, store, model = 'gemini-2.5-flash', preferApi = true }) {
  const local = buildLocalJudgment({ telemetry, store });
  const apiKey = store.getGeminiApiKey();

  if (!preferApi || !apiKey) {
    return local;
  }

  try {
    const prompt = [
      '你是 XR Console 硬件仪表盘的简洁状态研判器。严格基于以下真实 JSON 遥测给出极简中文总结，绝不能编造任何不存在的数字或任务。',
      '请返回 JSON：{"headline":"15字以内核心结论","summary":"45字以内状态摘要"}',
      JSON.stringify({
        source: telemetry?.sourceLabel,
        synologyError: telemetry?.synology?.error || null,
        cpuPct: telemetry?.cpuPct,
        ramPct: telemetry?.ramPct,
        volumes: (telemetry?.volumes || []).map((v) => ({ mount: v.mount, usedPct: v.usedPct })),
        activeTasks: (store.state.tasks || []).slice(0, 5).map((t) => ({ name: t.name, status: t.status })),
        aiProcesses: (telemetry?.ai?.processes || []).length,
        quota: local.quota
      })
    ].join('\n');

    const rawText = await callGeminiGenerateContent({
      apiKey,
      model,
      parts: [{ text: prompt }],
      responseMimeType: 'application/json'
    });
    const parsed = JSON.parse(rawText);
    return {
      ...local,
      mode: 'gemini-api',
      modeLabel: `Gemini (${model})`,
      headline: String(parsed.headline || local.headline).slice(0, 60),
      summary: String(parsed.summary || local.summary).slice(0, 140)
    };
  } catch (err) {
    return {
      ...local,
      apiFallbackError: err?.message || 'Gemini API 研判失败，已回退本地研判'
    };
  }
}

export async function analyzeGeminiScreenshot({ apiKey, model = 'gemini-2.5-flash', buffer, mimeType }) {
  if (!apiKey) {
    throw new Error('未配置 GEMINI_API_KEY，无法执行截图 OCR 识别');
  }
  if (!buffer || buffer.length === 0) {
    throw new Error('截图数据为空');
  }

  const prompt = [
    '请读取这张 Gemini App 或订阅用量截图中的真实额度信息。',
    '严格规则：只提取截图中明确可见的数字和重置时间提示；如果截图中没有某个字段，必须返回 null，严禁猜测或编造数字。',
    '请严格返回 JSON：',
    '{"remaining": number|null, "limit": number|null, "remainingPct": number|null, "resetHint": string|null, "observation": string}'
  ].join('\n');

  const rawText = await callGeminiGenerateContent({
    apiKey,
    model,
    parts: [
      { text: prompt },
      {
        inlineData: {
          mimeType: mimeType || 'image/png',
          data: buffer.toString('base64')
        }
      }
    ],
    responseMimeType: 'application/json',
    timeoutMs: 25000
  });

  const parsed = JSON.parse(rawText);
  const remaining = typeof parsed.remaining === 'number' && Number.isFinite(parsed.remaining) ? parsed.remaining : null;
  const limit = typeof parsed.limit === 'number' && Number.isFinite(parsed.limit) && parsed.limit > 0 ? parsed.limit : null;
  let remainingPct = typeof parsed.remainingPct === 'number' && Number.isFinite(parsed.remainingPct)
    ? Math.max(0, Math.min(100, Math.round(parsed.remainingPct)))
    : null;
  if (remainingPct === null && remaining !== null && limit !== null) {
    remainingPct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
  }

  if (remaining === null && remainingPct === null) {
    throw new Error('截图中未识别到明确的额度数字，请上传包含余量或百分比的清晰截图');
  }

  return {
    remaining,
    limit,
    remainingPct,
    resetHint: typeof parsed.resetHint === 'string' && parsed.resetHint.trim() ? parsed.resetHint.trim() : null,
    observation: typeof parsed.observation === 'string' && parsed.observation.trim()
      ? parsed.observation.trim()
      : '截图 OCR 识别成功',
    ocrModel: model
  };
}
