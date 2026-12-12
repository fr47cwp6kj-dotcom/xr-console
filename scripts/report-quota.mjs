#!/usr/bin/env node
import process from 'node:process';

function parseArgs(argv) {
  const args = {
    url: process.env.XR_CONSOLE_URL || 'http://127.0.0.1:3847',
    provider: '',
    label: '',
    pct: null,
    resetHint: '',
    observation: '',
    source: 'cli-sync'
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a === '--provider' && argv[i + 1]) args.provider = argv[++i];
    else if (a === '--label' && argv[i + 1]) args.label = argv[++i];
    else if (a === '--pct' && argv[i + 1]) args.pct = Number(argv[++i]);
    else if (a === '--reset' && argv[i + 1]) args.resetHint = argv[++i];
    else if (a === '--note' && argv[i + 1]) args.observation = argv[++i];
    else if (a === '--source' && argv[i + 1]) args.source = argv[++i];
  }
  return args;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.provider) {
    console.error('用法: node scripts/report-quota.mjs --provider antigravity --label "Antigravity" --pct 75 [--reset "14:30 重置"]');
    process.exit(1);
  }
  const baseUrl = opts.url.replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/api/quotas/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: opts.provider,
      label: opts.label || opts.provider,
      remainingPct: Number.isFinite(opts.pct) ? opts.pct : null,
      resetHint: opts.resetHint || null,
      observation: opts.observation || null,
      source: opts.source
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    console.error('上报失败:', data.error || res.status);
    process.exit(1);
  }
  console.log(`已同步 [${data.quota.label}] -> ${data.quota.status}${data.quota.remainingPct !== null ? ` (${data.quota.remainingPct}%)` : ''}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
