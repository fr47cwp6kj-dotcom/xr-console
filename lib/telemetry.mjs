import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectAiWorkloads } from './ai-inspector.mjs';
import { collectGeminiOauthQuota } from './gemini-quota.mjs';

const execFileAsync = promisify(execFile);

const EXCLUDED_FS_PREFIXES = ['/run', '/dev', '/sys', '/proc', '/snap', '/.vm', '/mnt/disks/'];
const EXCLUDED_FS_TYPES = new Set(['tmpfs', 'devtmpfs', 'squashfs']);

function isExcludedMount(fsName, mountPoint) {
  if (!fsName || !mountPoint) return true;
  const lowerFs = fsName.toLowerCase();
  if (EXCLUDED_FS_TYPES.has(lowerFs)) return true;
  if (fsName.startsWith('/dev/loop')) return true;
  if (EXCLUDED_FS_PREFIXES.some((prefix) => mountPoint === prefix || mountPoint.startsWith(`${prefix}/`) || mountPoint.startsWith('/mnt/disks/'))) {
    return true;
  }
  if (process.platform === 'darwin' && mountPoint.startsWith('/System/Volumes/') && mountPoint !== '/System/Volumes/Data') {
    return true;
  }
  return false;
}

function mountPriority(mountPoint, preferredPaths = []) {
  if (mountPoint === '/') return 0;
  if (/^\/volume\d+/.test(mountPoint)) return 1;
  const idx = preferredPaths.indexOf(mountPoint);
  if (idx >= 0) return 2 + idx;
  return 100 + mountPoint.length;
}

async function readLocalDisks(nasMountPaths = ['/volume1', '/']) {
  try {
    const { stdout } = await execFileAsync('df', ['-kP'], { timeout: 2500 });
    const lines = stdout.trim().split('\n').slice(1);
    const candidates = [];

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const fsName = parts[0];
      const totalKb = Number(parts[1]);
      const usedKb = Number(parts[2]);
      const availKb = Number(parts[3]);
      const pctStr = parts[4];
      const mount = parts.slice(5).join(' ');

      if (!Number.isFinite(totalKb) || totalKb <= 0) continue;
      if (isExcludedMount(fsName, mount)) continue;

      const totalBytes = totalKb * 1024;
      const usedBytes = usedKb * 1024;
      const freeBytes = availKb * 1024;
      const usedPct = Number.parseInt(pctStr, 10);

      candidates.push({
        id: mount,
        mount,
        fsName,
        totalBytes,
        usedBytes,
        freeBytes,
        usedPct: Number.isFinite(usedPct) ? usedPct : Math.round((usedBytes / totalBytes) * 100)
      });
    }

    candidates.sort((a, b) => mountPriority(a.mount, nasMountPaths) - mountPriority(b.mount, nasMountPaths));

    const deduped = [];
    const seenCapacity = new Set();
    for (const vol of candidates) {
      const capKey = `${vol.totalBytes}:${vol.usedBytes}`;
      if (seenCapacity.has(capKey)) continue;
      seenCapacity.add(capKey);
      deduped.push(vol);
    }
    return deduped.slice(0, 6);
  } catch {
    return [];
  }
}

async function readLocalNetBytes() {
  if (process.platform === 'linux') {
    try {
      const content = await fs.readFile('/proc/net/dev', 'utf8');
      let rx = 0;
      let tx = 0;
      for (const line of content.split('\n').slice(2)) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const iface = line.slice(0, idx).trim();
        if (!iface || iface === 'lo') continue;
        const cols = line.slice(idx + 1).trim().split(/\s+/);
        if (cols.length >= 9) {
          rx += Number(cols[0]) || 0;
          tx += Number(cols[8]) || 0;
        }
      }
      return { rx, tx };
    } catch {
      return null;
    }
  }
  return null;
}

export class TelemetryCollector {
  constructor({ store, synology }) {
    this.store = store;
    this.synology = synology;
    this.cpuHistory = [];
    this.prevCpuTimes = null;
    this.prevNetSample = null;
    this.lastSnapshot = null;
  }

  #sampleLocalCpuPct() {
    const cpus = os.cpus();
    if (!cpus || cpus.length === 0) return 0;
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      const t = c.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    if (!this.prevCpuTimes) {
      this.prevCpuTimes = { idle, total };
      const load1 = os.loadavg()[0] || 0;
      return Math.max(0, Math.min(100, Math.round((load1 / cpus.length) * 100)));
    }
    const dIdle = idle - this.prevCpuTimes.idle;
    const dTotal = total - this.prevCpuTimes.total;
    this.prevCpuTimes = { idle, total };
    if (dTotal <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
  }

  async #sampleLocalNetRates() {
    const now = Date.now();
    const counters = await readLocalNetBytes();
    if (!counters) return { rxBps: null, txBps: null };
    if (!this.prevNetSample) {
      this.prevNetSample = { ...counters, ts: now };
      return { rxBps: 0, txBps: 0 };
    }
    const dtSec = Math.max(0.5, (now - this.prevNetSample.ts) / 1000);
    const rxBps = Math.max(0, Math.round((counters.rx - this.prevNetSample.rx) / dtSec));
    const txBps = Math.max(0, Math.round((counters.tx - this.prevNetSample.tx) / dtSec));
    this.prevNetSample = { ...counters, ts: now };
    return { rxBps, txBps };
  }

  async collect() {
    const settings = this.store.getPublicSettings();
    const synoCfg = settings.synology || {};
    const synoPassword = this.store.getSynologyPassword();

    const [synoResult, localDisks, localNet, oauthQuota] = await Promise.all([
      this.synology.collect({
        url: synoCfg.url,
        username: synoCfg.username,
        password: synoPassword,
        insecureTls: synoCfg.insecureTls
      }),
      readLocalDisks(settings.nasMountPaths),
      this.#sampleLocalNetRates(),
      collectGeminiOauthQuota({ oauthCredsPath: settings.geminiOauthPath })
    ]);

    const localCpuPct = this.#sampleLocalCpuPct();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const localRamPct = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

    const useDsm = Boolean(synoResult.configured && synoResult.connected);

    const cpuPct = useDsm && synoResult.cpuPct !== null ? synoResult.cpuPct : localCpuPct;
    this.cpuHistory.push(cpuPct);
    if (this.cpuHistory.length > 24) {
      this.cpuHistory = this.cpuHistory.slice(-24);
    }

    const ai = await inspectAiWorkloads({
      ollamaUrl: settings.probes?.ollamaUrl,
      comfyuiUrl: settings.probes?.comfyuiUrl,
      scanDirs: settings.scanDirs,
      monitoredApps: settings.monitoredApps,
      synologyContainers: useDsm ? synoResult.containers : []
    });

    const snapshot = {
      collectedAt: Date.now(),
      source: useDsm ? 'synology-dsm' : 'local',
      sourceLabel: useDsm ? `DSM · ${synoResult.model}` : '未连 DSM · 本机',
      synology: {
        configured: synoResult.configured,
        connected: synoResult.connected,
        error: synoResult.error || null,
        model: synoResult.model || null,
        dsmVersion: synoResult.dsmVersion || null,
        tempC: synoResult.tempC ?? null,
        uptime: synoResult.uptime || null
      },
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        uptimeSec: Math.round(os.uptime())
      },
      cpuPct,
      cpuHistory: [...this.cpuHistory],
      ramPct: useDsm && synoResult.ramPct !== null ? synoResult.ramPct : localRamPct,
      ramTotalBytes: useDsm && synoResult.ramTotalBytes ? synoResult.ramTotalBytes : totalMem,
      ramUsedBytes: useDsm && synoResult.ramUsedBytes !== null ? synoResult.ramUsedBytes : usedMem,
      netRxBps: useDsm ? synoResult.netRxBps : localNet.rxBps,
      netTxBps: useDsm ? synoResult.netTxBps : localNet.txBps,
      volumes: useDsm && Array.isArray(synoResult.volumes) && synoResult.volumes.length > 0
        ? synoResult.volumes
        : localDisks,
      ai,
      oauthQuota
    };

    this.lastSnapshot = snapshot;
    return snapshot;
  }
}
