import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const AI_KEYWORDS = [
  'ollama',
  'comfyui',
  'llama',
  'vllm',
  'whisper',
  'stable-diffusion',
  'gemini',
  'pytorch',
  'transformers'
];

export function redactCommandSecrets(cmd) {
  if (!cmd) return '';
  return String(cmd)
    .replace(/(api[_-]?key|token|password|passwd|secret|auth)\s*[=:]\s*([^\s'"]+)/gi, '$1=***')
    .replace(/(bearer\s+)[a-z0-9._-]+/gi, '$1***')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***');
}

async function fetchJsonWithTimeout(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function scanLocalProcesses(monitoredApps = []) {
  const keywords = new Set([
    ...AI_KEYWORDS,
    ...monitoredApps.map((s) => String(s).toLowerCase()).filter(Boolean)
  ]);

  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid,pcpu,pmem,comm,args'], {
      timeout: 2500,
      maxBuffer: 1024 * 1024
    });
    const lines = stdout.split('\n').slice(1);
    const items = [];
    for (const line of lines) {
      const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s*(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      const cpu = Number(m[2]);
      const mem = Number(m[3]);
      const comm = m[4];
      const args = m[5] || comm;
      const lower = `${comm} ${args}`.toLowerCase();

      if (lower.includes('xr-console/server.mjs') || lower.includes('node server.mjs')) continue;

      const matched = Array.from(keywords).find((kw) => lower.includes(kw));
      if (!matched) continue;

      items.push({
        id: `proc_${pid}`,
        pid,
        name: path.basename(comm),
        keyword: matched,
        cpuPct: cpu,
        memPct: mem,
        command: redactCommandSecrets(args).slice(0, 140),
        source: 'local-process',
        status: 'running'
      });
    }
    return items.slice(0, 12);
  } catch {
    return [];
  }
}

async function scanGeminiDirs(scanDirs = ['~/.gemini']) {
  const results = [];
  const home = os.homedir();
  const now = Date.now();

  for (const rawDir of scanDirs) {
    const resolved = rawDir.startsWith('~/') ? path.join(home, rawDir.slice(2)) : rawDir;
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) continue;
      const entries = await fs.readdir(resolved, { withFileTypes: true });
      let latestMtimeMs = stat.mtimeMs;
      let latestEntry = path.basename(resolved);
      for (const ent of entries.slice(0, 40)) {
        try {
          const st = await fs.stat(path.join(resolved, ent.name));
          if (st.mtimeMs > latestMtimeMs) {
            latestMtimeMs = st.mtimeMs;
            latestEntry = ent.name;
          }
        } catch {
          // ignore unreadable entry
        }
      }
      const ageSec = Math.max(0, Math.round((now - latestMtimeMs) / 1000));
      results.push({
        dir: rawDir,
        latestEntry,
        ageSec,
        activeRecently: ageSec <= 300,
        mtimeMs: Math.round(latestMtimeMs)
      });
    } catch {
      // directory missing or inaccessible
    }
  }
  return results;
}

export async function inspectAiWorkloads({
  ollamaUrl = 'http://127.0.0.1:11434',
  comfyuiUrl = 'http://127.0.0.1:8188',
  scanDirs = ['~/.gemini'],
  monitoredApps = [],
  synologyContainers = []
} = {}) {
  const [processes, ollamaPs, comfyQueue, dirActivity] = await Promise.all([
    scanLocalProcesses(monitoredApps),
    ollamaUrl ? fetchJsonWithTimeout(`${ollamaUrl.replace(/\/+$/, '')}/api/ps`) : null,
    comfyuiUrl ? fetchJsonWithTimeout(`${comfyuiUrl.replace(/\/+$/, '')}/queue`) : null,
    scanGeminiDirs(scanDirs)
  ]);

  const ollamaModels = Array.isArray(ollamaPs?.models)
    ? ollamaPs.models.map((m) => ({
        name: m.name || m.model || 'unknown',
        sizeBytes: Number(m.size || 0),
        vramBytes: Number(m.size_vram || 0)
      }))
    : [];

  const comfyRunning = Array.isArray(comfyQueue?.queue_running) ? comfyQueue.queue_running.length : 0;
  const comfyPending = Array.isArray(comfyQueue?.queue_pending) ? comfyQueue.queue_pending.length : 0;

  const containers = Array.isArray(synologyContainers) ? synologyContainers : [];

  return {
    checkedAt: Date.now(),
    processes,
    containers,
    ollama: {
      url: ollamaUrl,
      online: Boolean(ollamaPs),
      runningModels: ollamaModels
    },
    comfyui: {
      url: comfyuiUrl,
      online: Boolean(comfyQueue),
      runningCount: comfyRunning,
      pendingCount: comfyPending
    },
    dirActivity
  };
}
