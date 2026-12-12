import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_QUOTA_ENDPOINT = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota';

function resolvePath(rawPath) {
  const p = String(rawPath || '').trim() || '~/.gemini/oauth_creds.json';
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export async function collectGeminiOauthQuota({ oauthCredsPath, endpoint } = {}) {
  const targetPath = resolvePath(process.env.GEMINI_OAUTH_CREDS_PATH || oauthCredsPath);
  const targetEndpoint = (process.env.GEMINI_QUOTA_ENDPOINT || endpoint || DEFAULT_QUOTA_ENDPOINT).trim();

  let raw;
  try {
    raw = await fs.readFile(targetPath, 'utf8');
  } catch {
    return {
      configured: false,
      connected: false,
      buckets: [],
      minRemainingPct: null,
      error: null
    };
  }

  let creds;
  try {
    creds = JSON.parse(raw);
  } catch {
    return {
      configured: true,
      connected: false,
      buckets: [],
      minRemainingPct: null,
      error: 'OAuth 凭据文件格式无效'
    };
  }

  const accessToken = typeof creds?.access_token === 'string' ? creds.access_token.trim() : '';
  if (!accessToken) {
    return {
      configured: false,
      connected: false,
      buckets: [],
      minRemainingPct: null,
      error: null
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(targetEndpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });

    if (!res.ok) {
      return {
        configured: true,
        connected: false,
        buckets: [],
        minRemainingPct: null,
        error: res.status === 401 || res.status === 403
          ? 'OAuth 凭据已过期，请重新登录 Gemini CLI / Antigravity'
          : `OAuth 配额接口 HTTP ${res.status}`
      };
    }

    const data = await res.json().catch(() => null);
    const rawBuckets = Array.isArray(data?.buckets) ? data.buckets : [];
    const buckets = rawBuckets
      .filter((b) => b && (b.modelId || b.model_id))
      .map((b) => {
        const frac = typeof b.remainingFraction === 'number'
          ? b.remainingFraction
          : (typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null);
        const remainingPct = frac !== null
          ? Math.max(0, Math.min(100, Math.round(frac * 100)))
          : (typeof b.remainingPct === 'number' ? Math.max(0, Math.min(100, Math.round(b.remainingPct))) : null);
        return {
          modelId: String(b.modelId || b.model_id),
          remainingPct,
          resetTime: b.resetTime || b.reset_time || null
        };
      });

    const pcts = buckets.map((b) => b.remainingPct).filter((v) => v !== null);
    const minRemainingPct = pcts.length > 0 ? Math.min(...pcts) : null;

    return {
      configured: true,
      connected: true,
      buckets,
      minRemainingPct,
      checkedAt: Date.now(),
      error: null
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      buckets: [],
      minRemainingPct: null,
      error: err?.name === 'AbortError' ? 'OAuth 配额请求超时' : (err?.message || 'OAuth 配额请求失败')
    };
  } finally {
    clearTimeout(timer);
  }
}
