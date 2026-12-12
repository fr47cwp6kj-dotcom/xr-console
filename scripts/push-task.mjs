#!/usr/bin/env node
import process from 'node:process';

function parseArgs(argv) {
  const args = {
    url: process.env.XR_CONSOLE_URL || 'http://127.0.0.1:3847',
    wait: false,
    timeoutSec: 600
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a === '--id' && argv[i + 1]) args.id = argv[++i];
    else if (a === '--name' && argv[i + 1]) args.name = argv[++i];
    else if (a === '--source' && argv[i + 1]) args.source = argv[++i];
    else if (a === '--status' && argv[i + 1]) args.status = argv[++i];
    else if (a === '--progress' && argv[i + 1]) args.progress = Number(argv[++i]);
    else if (a === '--summary' && argv[i + 1]) args.summary = argv[++i];
    else if (a === '--log' && argv[i + 1]) args.log = argv[++i];
    else if (a === '--wait') args.wait = true;
    else if (a === '--timeout' && argv[i + 1]) args.timeoutSec = Number(argv[++i]);
  }
  return args;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.name) {
    console.error('用法: node scripts/push-task.mjs --name "任务名" [--status running|waiting_approval|done] [--wait]');
    process.exit(1);
  }

  const baseUrl = opts.url.replace(/\/+$/, '');
  const status = opts.status || (opts.wait ? 'waiting_approval' : 'running');

  const res = await fetch(`${baseUrl}/api/tasks/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: opts.id,
      name: opts.name,
      source: opts.source || 'nas-script',
      status,
      progress: Number.isFinite(opts.progress) ? opts.progress : null,
      summary: opts.summary || '',
      log: opts.log ? [opts.log] : []
    })
  });

  const data = await res.json();
  if (!res.ok || !data.ok) {
    console.error('上报失败:', data.error || res.status);
    process.exit(1);
  }

  const taskId = data.task.id;
  console.log(`已上报任务 [${taskId}] (${data.task.status})`);

  if (!opts.wait) return;

  const deadline = Date.now() + opts.timeoutSec * 1000;
  console.log(`等待 XR 端确认中 (最长 ${opts.timeoutSec}s)...`);

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const snapRes = await fetch(`${baseUrl}/api/bootstrap`);
    if (!snapRes.ok) continue;
    const snap = await snapRes.json();
    const found = (snap.tasks || []).find((t) => t.id === taskId);
    if (!found) {
      console.log('任务已被 XR 端移除');
      process.exit(2);
    }
    if (found.status === 'approved') {
      console.log('XR 端已确认通过 (approved)');
      process.exit(0);
    }
    if (found.status === 'rejected' || found.status === 'cancelled') {
      console.log(`XR 端已拒绝 (${found.status})`);
      process.exit(3);
    }
  }

  console.error('等待 XR 端确认超时');
  process.exit(4);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
