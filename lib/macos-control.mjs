import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const APP_ALIASES = {
  微信: 'WeChat',
  音乐: 'Music',
  网易云: 'NeteaseMusic',
  网易云音乐: 'NeteaseMusic',
  备忘录: 'Notes',
  终端: 'Terminal',
  访达: 'Finder',
  设置: 'System Settings',
  系统设置: 'System Settings',
  日历: 'Calendar',
  计算器: 'Calculator',
  浏览器: 'Google Chrome',
  谷歌浏览器: 'Google Chrome',
  飞书: 'Lark',
  钉钉: 'DingTalk',
  剪映: 'CapCut'
};

function resolveMacosCuBin() {
  const candidates = [
    process.env.MACOS_CU_BIN,
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'macos-computer-use', 'bin', 'macos-cu')
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // try next
    }
  }
  return null;
}

export function isMacosCuAvailable() {
  return process.platform === 'darwin' && Boolean(resolveMacosCuBin());
}

const SUBCMD_MAP = {
  permissions: 'permissions',
  list_apps: 'list-apps',
  list_windows: 'list-windows',
  activate_app: 'activate-app',
  screenshot: 'screenshot',
  ui_tree: 'ui-tree',
  ocr_screen: 'ocr',
  click: 'click',
  click_element: 'click-element',
  set_element_value: 'set-element-value',
  move_mouse: 'move',
  drag: 'drag',
  scroll: 'scroll',
  type_text: 'type-text',
  press_key: 'press-key'
};

export function runMacosCu(subcommand, payload = {}, timeoutMs = 12000) {
  const binPath = resolveMacosCuBin();
  if (!binPath) {
    return Promise.resolve({ ok: false, error: '未检测到本地 macos-computer-use 原生组件' });
  }
  const actualCmd = SUBCMD_MAP[subcommand] || subcommand;
  return new Promise((resolve) => {
    const child = spawn(binPath, [actualCmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ ok: false, error: `macos-cu ${subcommand} 执行超时` });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) {
        return resolve({ ok: false, error: stderr.trim() || '未返回数据' });
      }
      try {
        resolve(JSON.parse(trimmed));
      } catch {
        resolve({ ok: false, error: trimmed.slice(0, 200) });
      }
    });

    try {
      child.stdin.write(JSON.stringify(payload || {}));
      child.stdin.end();
    } catch {
      // ignore
    }
  });
}

export function normalizeAppName(raw) {
  const clean = String(raw || '').trim();
  return APP_ALIASES[clean] || clean;
}

export async function getMacosControlStatus() {
  if (process.platform !== 'darwin') {
    return { supported: false, macosCu: false };
  }
  if (!isMacosCuAvailable()) {
    return { supported: true, macosCu: false };
  }
  const perms = await runMacosCu('permissions', {}, 4000);
  return {
    supported: true,
    macosCu: true,
    accessibility: Boolean(perms.accessibility),
    screenRecording: Boolean(perms.screenRecording)
  };
}

export async function listActiveWindowsSummary(appFilter = '') {
  if (!isMacosCuAvailable()) {
    return { ok: false, error: '未安装 macos-computer-use 插件', windows: [] };
  }
  const res = await runMacosCu('list_windows', appFilter ? { app: normalizeAppName(appFilter) } : {}, 6000);
  if (!res.ok) return { ok: false, error: res.error || '读取窗口失败', windows: [] };
  const wins = (res.windows || [])
    .filter((w) => (w.owner || w.app || w.ownerName || w.title || w.name))
    .slice(0, 12)
    .map((w) => ({
      app: w.owner || w.app || w.ownerName || '应用',
      title: w.title || w.name || '',
      windowId: w.windowId || w.id
    }));
  return { ok: true, windows: wins };
}

export async function executeMacAction(action) {
  if (process.platform !== 'darwin') {
    return { ok: false, error: '当前运行环境不是 macOS，无法执行桌面操控' };
  }

  switch (action.type) {
    case 'mac_wait': {
      const ms = Math.max(100, Math.min(5000, Number(action.ms ?? 500)));
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, summary: `等待 ${ms}ms` };
    }

    case 'mac_open_app': {
      const app = normalizeAppName(action.app);
      if (isMacosCuAvailable()) {
        const res = await runMacosCu('activate_app', { app });
        if (res.ok) return { ok: true, summary: `已打开 ${action.app}` };
      }
      await execFileAsync('open', ['-a', app], { timeout: 6000 });
      return { ok: true, summary: `已打开 ${action.app}` };
    }

    case 'mac_open_folder': {
      const map = {
        desktop: path.join(os.homedir(), 'Desktop'),
        downloads: path.join(os.homedir(), 'Downloads'),
        documents: path.join(os.homedir(), 'Documents'),
        home: os.homedir()
      };
      const target = map[action.folder] || map.downloads;
      await execFileAsync('open', [target], { timeout: 5000 });
      return { ok: true, summary: `已打开目录 ${action.label || action.folder}` };
    }

    case 'mac_set_volume': {
      if (action.mute === true) {
        await execFileAsync('osascript', ['-e', 'set volume with output muted'], { timeout: 4000 });
        return { ok: true, summary: '已静音' };
      }
      if (action.mute === false) {
        await execFileAsync('osascript', ['-e', 'set volume without output muted'], { timeout: 4000 });
        return { ok: true, summary: '已取消静音' };
      }
      const level = Math.max(0, Math.min(100, Number(action.level ?? 50)));
      await execFileAsync('osascript', ['-e', `set volume output volume ${level}`], { timeout: 4000 });
      return { ok: true, summary: `音量已设为 ${level}%` };
    }

    case 'mac_toggle_dark_mode': {
      const script = 'tell application "System Events" to tell appearance preferences to set dark mode to not dark mode';
      await execFileAsync('osascript', ['-e', script], { timeout: 5000 });
      return { ok: true, summary: '已切换 macOS 深浅色外观' };
    }

    case 'mac_screenshot': {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const outPath = path.join(os.homedir(), 'Desktop', `screenshot-${stamp}.png`);
      await execFileAsync('screencapture', ['-x', outPath], { timeout: 6000 });
      return { ok: true, summary: `已截屏保存至桌面 (${path.basename(outPath)})` };
    }

    case 'mac_lock_screen': {
      await execFileAsync('pmset', ['displaysleepnow'], { timeout: 4000 });
      return { ok: true, summary: '已息屏锁定' };
    }

    case 'mac_web_search': {
      const q = encodeURIComponent(String(action.query || '').trim());
      const url = `https://www.google.com/search?q=${q}`;
      await execFileAsync('open', [url], { timeout: 5000 });
      return { ok: true, summary: `已在浏览器搜索：${action.query}` };
    }

    case 'mac_click_text': {
      const query = String(action.text || '').trim();
      const app = action.app ? normalizeAppName(action.app) : '';
      if (!query) return { ok: false, error: '未指定要点击的文字' };

      // 优先走苹果原生 Accessibility 树静默点击（AXPress）
      const tree = await runMacosCu('ui_tree', { ...(app ? { app } : {}), query, onlyInteractive: true, limit: 20 });
      const treeHits = Array.isArray(tree.elements) ? tree.elements : [];
      if (tree.ok && treeHits.length > 0 && treeHits[0].id) {
        const hit = treeHits[0];
        const clicked = await runMacosCu('click_element', { elementId: hit.id, restoreCursor: true });
        if (clicked.ok) {
          return { ok: true, summary: `已静默点击控件「${query}」` };
        }
      }

      // 回退至本地 Vision OCR 定位后定向点击
      const ocr = await runMacosCu('ocr_screen', {
        mode: app ? 'window' : 'full',
        ...(app ? { app } : {}),
        query
      });
      const items = Array.isArray(ocr.items) ? ocr.items : (Array.isArray(ocr.texts) ? ocr.texts : []);
      if (!ocr.ok || items.length === 0) {
        return { ok: false, error: `屏幕上未找到文字「${query}」` };
      }
      const target = items[0];
      const cx = Number(target.cx ?? target.x);
      const cy = Number(target.cy ?? target.y);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
        return { ok: false, error: `找到文字「${query}」但坐标无效` };
      }
      const clickRes = await runMacosCu('click', {
        x: cx,
        y: cy,
        ...(app ? { app } : {}),
        restoreCursor: true
      });
      if (!clickRes.ok) return { ok: false, error: clickRes.error || '点击失败' };
      return { ok: true, summary: `已点击「${query}」(${Math.round(cx)}, ${Math.round(cy)})` };
    }

    case 'mac_type_text': {
      const text = String(action.text || '');
      const app = action.app ? normalizeAppName(action.app) : '';
      const res = await runMacosCu('type_text', { text, ...(app ? { app } : {}) });
      if (!res.ok) return { ok: false, error: res.error || '输入文字失败' };
      return { ok: true, summary: `已输入文字（${text.length} 字）` };
    }

    case 'mac_press_key': {
      const key = String(action.key || '').trim().toLowerCase();
      const modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
      const app = action.app ? normalizeAppName(action.app) : '';
      const res = await runMacosCu('press_key', { key, modifiers, ...(app ? { app } : {}) });
      if (!res.ok) return { ok: false, error: res.error || '按键失败' };
      const combo = modifiers.length ? `${modifiers.join('+')}+${key}` : key;
      return { ok: true, summary: `已按下快捷键 ${combo}` };
    }

    default:
      return { ok: false, error: `不支持的桌面动作: ${action.type}` };
  }
}
