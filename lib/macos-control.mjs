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

const UTF8_ENV = { ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' };

function readClipboardText() {
  return new Promise((resolve) => {
    execFile('pbpaste', [], { timeout: 2000, maxBuffer: 2 * 1024 * 1024, env: UTF8_ENV }, (err, stdout) => {
      resolve(err ? null : String(stdout ?? ''));
    });
  });
}

function writeClipboardText(text) {
  return new Promise((resolve) => {
    const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'], env: UTF8_ENV });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.write(String(text ?? ''), 'utf8');
    child.stdin.end();
  });
}

async function pasteTextReliable(text, { restore = true } = {}) {
  const prev = restore ? await readClipboardText() : null;
  const copied = await writeClipboardText(text);
  if (!copied) return { ok: false, error: '写入剪贴板失败' };
  await new Promise((r) => setTimeout(r, 140));
  const pasteRes = await runMacosCu('press_key', { key: 'v', modifiers: ['command'] });
  if (!pasteRes.ok) {
    if (restore && prev !== null) await writeClipboardText(prev);
    return { ok: false, error: pasteRes.error || '触发粘贴快捷键失败' };
  }
  // 给 Qt/WeChat 留足读取剪贴板的缓冲时间，防止剪贴板还原过快导致读空
  await new Promise((r) => setTimeout(r, 340));
  if (restore && prev !== null) {
    await writeClipboardText(prev);
  }
  return { ok: true };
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
    case 'mac_wechat_prepare_msg': {
      const contact = String(action.contact || '').trim();
      const message = String(action.message || '').trim();
      if (!contact) return { ok: false, error: '未指定微信联系人' };

      await execFileAsync('open', ['-a', 'WeChat'], { timeout: 6000 });
      await execFileAsync('osascript', ['-e', 'tell application "WeChat" to activate'], { timeout: 5000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 420));

      const winRes = await runMacosCu('list_windows', { app: '微信' }, 5000);
      const win = (winRes.windows || []).find((w) => w.bounds && w.bounds.width >= 400);
      if (!win) return { ok: false, error: '未找到已打开的微信主窗口' };
      const { x, y, width, height } = win.bounds;
      const windowId = win.windowId;

      const scanWechat = async () => {
        const res = await runMacosCu('ocr_screen', { mode: 'window', ...(windowId ? { windowId } : { app: '微信' }) }, 6000);
        return Array.isArray(res.items) ? res.items : [];
      };
      const isTitleMatched = (items) => {
        const topTexts = items
          .filter((item) => {
            const cx = Number(item.cx ?? item.x);
            const cy = Number(item.cy ?? item.y);
            return cx >= x + 280 && cx <= x + width - 110 && cy >= y + 4 && cy <= y + 65;
          })
          .map((i) => String(i.text || '').trim())
          .join(' ');
        return topTexts.includes(contact);
      };

      const searchAndSelectViaCmdF = async () => {
        await runMacosCu('press_key', { key: 'f', modifiers: ['command'] });
        await new Promise((r) => setTimeout(r, 240));
        await runMacosCu('press_key', { key: 'a', modifiers: ['command'] });
        await runMacosCu('press_key', { key: 'delete', modifiers: [] });
        await new Promise((r) => setTimeout(r, 120));
        const typeContact = await pasteTextReliable(contact);
        if (!typeContact.ok) return { ok: false, error: typeContact.error || '输入联系人失败' };
        await new Promise((r) => setTimeout(r, 750));

        const oFull = await runMacosCu('ocr_screen', { mode: 'full' }, 8000);
        const inDropdown = (oFull.items || []).filter((item) => {
          const cx = Number(item.cx ?? item.x);
          const cy = Number(item.cy ?? item.y);
          return cx >= x + 50 && cx <= x + 340 && cy >= y + 55 && cy <= y + height - 10;
        });
        const sectionTitles = inDropdown.filter((item) =>
          /^(联系人|最常使用|群聊|功能)/.test(String(item.text || '').trim())
        );

        let hit = null;
        if (sectionTitles.length > 0) {
          const sectionY = Math.min(...sectionTitles.map((s) => Number(s.cy ?? s.y)));
          const belowSection = inDropdown
            .filter((item) => Number(item.cy ?? item.y) > sectionY + 12)
            .sort((a, b) => Number(a.cy ?? a.y) - Number(b.cy ?? b.y));
          hit = belowSection.find((item) => String(item.text || '').includes(contact))
            || belowSection.find((item) => Number(item.cy ?? item.y) <= sectionY + 95);
        }
        if (!hit) {
          hit = inDropdown
            .filter((item) => !/^[Q🔍]\s/.test(String(item.text || '').trim()) && String(item.text || '').includes(contact))
            .sort((a, b) => Number(a.cy ?? a.y) - Number(b.cy ?? b.y))[0] || null;
        }

        if (hit) {
          await runMacosCu('click', {
            x: Number(hit.cx ?? hit.x),
            y: Number(hit.cy ?? hit.y),
            restoreCursor: true
          });
        } else {
          await runMacosCu('press_key', { key: 'return', modifiers: [] });
        }
        await new Promise((r) => setTimeout(r, 480));
        return { ok: true };
      };

      // 路径 A：已经在目标聊天窗里 -> 0 次动鼠标
      let items = await scanWechat();
      let matched = isTitleMatched(items);

      // 路径 B：左侧可见聊天列表已有目标联系人 -> 直接点那 1 下，不开搜索框
      if (!matched) {
        const leftCandidates = items
          .filter((item) => {
            const cx = Number(item.cx ?? item.x);
            const cy = Number(item.cy ?? item.y);
            const t = String(item.text || '').trim();
            return cx >= x + 65 && cx <= x + 285 && cy >= y + 65 && cy <= y + height - 20 && (t === contact || t.includes(contact));
          })
          .sort((a, b) => {
            const aExact = String(a.text || '').trim() === contact ? 0 : 1;
            const bExact = String(b.text || '').trim() === contact ? 0 : 1;
            return aExact - bExact || Number(a.cy ?? a.y) - Number(b.cy ?? b.y);
          });
        if (leftCandidates.length > 0) {
          const target = leftCandidates[0];
          await runMacosCu('click', {
            x: Number(target.cx ?? target.x),
            y: Number(target.cy ?? target.y),
            restoreCursor: true
          });
          await new Promise((r) => setTimeout(r, 450));
          items = await scanWechat();
          matched = isTitleMatched(items);
        }
      }

      // 路径 C：键盘 Cmd+F 搜索（不点搜索框）
      if (!matched) {
        const r1 = await searchAndSelectViaCmdF();
        if (!r1.ok) return r1;
        items = await scanWechat();
        matched = isTitleMatched(items);
      }

      // 兜底：若微信停在朋友圈/发现页导致 Cmd+F 无效，点一次左侧聊天 Tab 再搜
      if (!matched) {
        await runMacosCu('click', { x: x + 28, y: y + 115, restoreCursor: true });
        await new Promise((r) => setTimeout(r, 320));
        const r2 = await searchAndSelectViaCmdF();
        if (!r2.ok) return r2;
        items = await scanWechat();
        matched = isTitleMatched(items);
      }

      // 安全防串人红线：没切到目标联系人，绝不往别人窗口填字
      if (!matched) {
        return {
          ok: false,
          error: `未能切换到微信「${contact}」的聊天窗口，为防发错人已停止填入消息`
        };
      }

      // 填入消息（绝不自动发送）：优先利用默认光标 0 点击粘贴；重试前先清空防叠两遍
      if (message) {
        const probeToken = message.replace(/\s+/g, '').slice(0, 4);
        let verified = false;
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (attempt === 1) {
            await new Promise((r) => setTimeout(r, 220));
          } else {
            await execFileAsync('osascript', ['-e', 'tell application "WeChat" to activate'], { timeout: 3000 }).catch(() => {});
            await runMacosCu('click', {
              x: x + Math.round(width * 0.55),
              y: y + height - 105,
              restoreCursor: true
            });
            await new Promise((r) => setTimeout(r, 220));
            await runMacosCu('press_key', { key: 'a', modifiers: ['command'] });
            await runMacosCu('press_key', { key: 'delete', modifiers: [] });
            await new Promise((r) => setTimeout(r, 120));
          }
          const pasteRes = await pasteTextReliable(message);
          if (!pasteRes.ok) {
            if (attempt === 2) return { ok: false, error: pasteRes.error || '填入消息内容失败' };
            continue;
          }
          await new Promise((r) => setTimeout(r, 340));
          const verifyItems = await scanWechat();
          const inputItems = verifyItems.filter((item) => {
            const cx = Number(item.cx ?? item.x);
            const cy = Number(item.cy ?? item.y);
            return cx >= x + 240 && cy >= y + height - 210;
          });
          const joinedInput = inputItems.map((i) => String(i.text || '')).join('').replace(/\s+/g, '');
          if (!probeToken || joinedInput.includes(probeToken)) {
            verified = true;
            break;
          }
        }
        if (!verified) {
          await writeClipboardText(message);
          return {
            ok: false,
            error: `已切换到微信「${contact}」，但输入框未检测到粘贴文字（已为你复制到剪贴板，可直接按 Cmd+V）`
          };
        }
        return { ok: true, summary: `已打开微信「${contact}」并填入消息（待你确认发送）` };
      }
      return { ok: true, summary: `已打开微信「${contact}」的聊天窗口` };
    }

    case 'mac_wait': {
      const ms = Math.max(100, Math.min(5000, Number(action.ms ?? 500)));
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, summary: `等待 ${ms}ms` };
    }

    case 'mac_open_app': {
      const app = normalizeAppName(action.app);
      await execFileAsync('open', ['-a', app], { timeout: 6000 });
      await execFileAsync('osascript', ['-e', `tell application "${app.replace(/"/g, '\\"')}" to activate`], { timeout: 5000 }).catch(() => {});
      return { ok: true, summary: `已激活 ${action.app}` };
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
      // 优先走后台独立鼠标定向点击（绝不移动物理鼠标）
      let targetWindowId = undefined;
      if (app) {
        const wRes = await runMacosCu('list_windows', { app }, 4000);
        const topWin = (wRes.windows || []).find((w) => w.windowId);
        if (topWin) targetWindowId = topWin.windowId;
      }
      const clickRes = await runMacosCu('click', {
        x: cx,
        y: cy,
        ...(app ? { app, ...(targetWindowId ? { windowId: targetWindowId } : {}), neverMoveMouse: true } : { restoreCursor: true })
      });
      if (!clickRes.ok) return { ok: false, error: clickRes.error || '点击失败' };
      return { ok: true, summary: `已点击「${query}」(${Math.round(cx)}, ${Math.round(cy)})` };
    }

    case 'mac_type_text': {
      const text = String(action.text || '');
      // 走前台剪贴板粘贴输入（兼容微信/Electron/Qt 自绘界面，且 macos-cu 会自动恢复原剪贴板）
      const res = await runMacosCu('type_text', { text, paste: true });
      if (!res.ok) return { ok: false, error: res.error || '输入文字失败' };
      return { ok: true, summary: `已输入文字（${text.length} 字）` };
    }

    case 'mac_press_key': {
      const key = String(action.key || '').trim().toLowerCase();
      const modifiers = Array.isArray(action.modifiers) ? action.modifiers : [];
      // 走前台全局按键投递，避免 Qt/微信自绘窗口忽略后台 postToPid 事件
      const res = await runMacosCu('press_key', { key, modifiers });
      if (!res.ok) return { ok: false, error: res.error || '按键失败' };
      const combo = modifiers.length ? `${modifiers.join('+')}+${key}` : key;
      return { ok: true, summary: `已按下快捷键 ${combo}` };
    }

    default:
      return { ok: false, error: `不支持的桌面动作: ${action.type}` };
  }
}
