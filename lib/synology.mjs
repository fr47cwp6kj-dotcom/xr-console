import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const SYNO_ERROR_MAP = {
  100: '未知 DSM 错误',
  101: '请求参数无效',
  102: '请求的 API 不存在',
  103: '请求的 Method 不存在',
  104: 'DSM API 版本不支持',
  105: '会话权限不足或已过期',
  106: '会话超时，请重新登录',
  107: '会话被其他登录中断',
  119: 'SID 无效或已失效',
  400: '群晖账号或密码错误',
  401: '账户已停用',
  402: '权限不足',
  403: '账号开启了 2FA 双重验证，请在 DSM 新建免 2FA 的监控专用账号',
  404: '2FA 验证码错误',
  407: 'IP 已被群晖自动封锁',
  408: '密码已过期'
};

const RELOGIN_CODES = new Set([105, 106, 107, 119]);

function translateSynoError(code, fallback = 'DSM 请求失败') {
  const num = Number(code);
  if (SYNO_ERROR_MAP[num]) return `${SYNO_ERROR_MAP[num]} (${num})`;
  return num ? `${fallback} (错误码 ${num})` : fallback;
}

function normalizeBaseUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    u = `http://${u}`;
  }
  return u.replace(/\/+$/, '');
}

export class SynologyClient {
  constructor() {
    this.cacheKey = '';
    this.sid = '';
    this.apiMap = null;
  }

  #getKey({ url, username, insecureTls }) {
    return `${url}|${username}|${Boolean(insecureTls)}`;
  }

  invalidate() {
    this.sid = '';
    this.apiMap = null;
    this.cacheKey = '';
  }

  async #requestJson({ baseUrl, cgiPath, params, insecureTls = true, timeoutMs = 4500 }) {
    const cleanPath = cgiPath.startsWith('/') ? cgiPath : `/webapi/${cgiPath}`;
    const target = new URL(`${baseUrl}${cleanPath}`);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) {
        target.searchParams.set(k, String(v));
      }
    }

    const isHttps = target.protocol === 'https:';
    const lib = isHttps ? https : http;

    return new Promise((resolve, reject) => {
      const req = lib.request(
        target,
        {
          method: 'GET',
          timeout: timeoutMs,
          rejectUnauthorized: !insecureTls,
          headers: {
            Accept: 'application/json'
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode && res.statusCode >= 400) {
              return reject(new Error(`DSM HTTP ${res.statusCode}`));
            }
            try {
              const json = JSON.parse(text);
              resolve(json);
            } catch {
              reject(new Error('DSM 返回了非 JSON 响应'));
            }
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`连接群晖 DSM 超时 (${timeoutMs}ms)`));
      });

      req.on('error', (err) => {
        if (err.code === 'ECONNREFUSED') {
          reject(new Error('无法连接到群晖 DSM（连接被拒绝，请检查 IP 与端口 5000/5001）'));
        } else if (err.code === 'ENOTFOUND' || err.code === 'EHOSTUNREACH') {
          reject(new Error('找不到群晖主机，请检查地址与网络连通性'));
        } else if (err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN') {
          reject(new Error('HTTPS 自签名证书校验失败，请开启「允许自签名证书」'));
        } else {
          reject(err);
        }
      });

      req.end();
    });
  }

  async #discoverApis({ baseUrl, insecureTls }) {
    const queryList = [
      'SYNO.API.Auth',
      'SYNO.Core.System',
      'SYNO.Core.System.Utilization',
      'SYNO.Storage.CGI.Storage',
      'SYNO.Docker.Container'
    ].join(',');

    const res = await this.#requestJson({
      baseUrl,
      cgiPath: '/webapi/query.cgi',
      params: {
        api: 'SYNO.API.Info',
        version: 1,
        method: 'query',
        query: queryList
      },
      insecureTls
    });

    if (!res?.success || !res?.data) {
      throw new Error(translateSynoError(res?.error?.code, 'SYNO.API.Info 查询失败'));
    }
    return res.data;
  }

  async #login({ baseUrl, username, password, insecureTls, apiMap }) {
    const authInfo = apiMap['SYNO.API.Auth'] || { path: 'auth.cgi', maxVersion: 7, minVersion: 1 };
    const version = Math.min(Number(authInfo.maxVersion) || 6, 7);
    const cgiPath = authInfo.path.startsWith('webapi/') ? `/${authInfo.path}` : `/webapi/${authInfo.path}`;

    const res = await this.#requestJson({
      baseUrl,
      cgiPath,
      params: {
        api: 'SYNO.API.Auth',
        version,
        method: 'login',
        account: username,
        passwd: password,
        session: 'XRConsole',
        format: 'sid'
      },
      insecureTls
    });

    if (!res?.success || !res?.data?.sid) {
      throw new Error(translateSynoError(res?.error?.code, '群晖 DSM 登录失败'));
    }
    return res.data.sid;
  }

  async #callApi(cfg, apiName, method, extraParams = {}, retried = false) {
    const baseUrl = normalizeBaseUrl(cfg.url);
    const key = this.#getKey({ url: baseUrl, username: cfg.username, insecureTls: cfg.insecureTls });
    if (this.cacheKey !== key) {
      this.invalidate();
      this.cacheKey = key;
    }

    if (!this.apiMap) {
      this.apiMap = await this.#discoverApis({ baseUrl, insecureTls: cfg.insecureTls });
    }
    if (!this.sid) {
      this.sid = await this.#login({
        baseUrl,
        username: cfg.username,
        password: cfg.password,
        insecureTls: cfg.insecureTls,
        apiMap: this.apiMap
      });
    }

    const info = this.apiMap[apiName];
    if (!info) {
      return { unsupported: true };
    }

    const version = Math.max(1, Number(info.maxVersion) || Number(info.minVersion) || 1);
    const cgiPath = info.path.startsWith('webapi/') ? `/${info.path}` : `/webapi/${info.path}`;

    const res = await this.#requestJson({
      baseUrl,
      cgiPath,
      params: {
        api: apiName,
        version,
        method,
        _sid: this.sid,
        ...extraParams
      },
      insecureTls: cfg.insecureTls
    });

    if (!res?.success) {
      const code = Number(res?.error?.code);
      if (!retried && RELOGIN_CODES.has(code)) {
        this.sid = '';
        return this.#callApi(cfg, apiName, method, extraParams, true);
      }
      throw new Error(translateSynoError(code, `${apiName} 调用失败`));
    }

    return res.data || {};
  }

  #parseStorage(storageData) {
    const rawVolumes = Array.isArray(storageData?.volumes) ? storageData.volumes : [];
    const volumes = rawVolumes.map((v) => {
      const totalBytes = Number(v?.size?.total || 0);
      const usedBytes = Number(v?.size?.used || 0);
      const freeBytes = Math.max(0, totalBytes - usedBytes);
      const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
      const mount = v.vol_path || (v.id ? `/${String(v.id).replace(/^volume_?/, 'volume')}` : '/volume1');
      return {
        id: v.id || mount,
        mount,
        fsType: v.fs_type || 'btrfs',
        status: v.status || 'normal',
        totalBytes,
        usedBytes,
        freeBytes,
        usedPct
      };
    });

    const disks = Array.isArray(storageData?.disks) ? storageData.disks : [];
    const diskTemps = disks
      .map((d) => Number(d.temp))
      .filter((t) => Number.isFinite(t) && t > 0);
    const maxDiskTempC = diskTemps.length > 0 ? Math.max(...diskTemps) : null;

    return { volumes, maxDiskTempC, diskCount: disks.length };
  }

  async testConnection({ url, username, password, insecureTls = true }) {
    const baseUrl = normalizeBaseUrl(url);
    if (!baseUrl) throw new Error('请填写群晖 DSM 地址（如 http://192.168.1.100:5000）');
    if (!username) throw new Error('请填写群晖监控账号');
    if (!password) throw new Error('请填写群晖账号密码');

    const freshClient = new SynologyClient();
    const cfg = { url: baseUrl, username, password, insecureTls };

    const sysInfo = await freshClient.#callApi(cfg, 'SYNO.Core.System', 'info');
    const storageData = await freshClient.#callApi(cfg, 'SYNO.Storage.CGI.Storage', 'load_info').catch(() => null);
    const parsedStorage = storageData && !storageData.unsupported
      ? this.#parseStorage(storageData)
      : { volumes: [], maxDiskTempC: null, diskCount: 0 };

    const tempC = Number.isFinite(Number(sysInfo?.sys_temp))
      ? Number(sysInfo.sys_temp)
      : parsedStorage.maxDiskTempC;

    return {
      ok: true,
      model: sysInfo?.model || 'Synology NAS',
      tempC: Number.isFinite(tempC) ? tempC : null,
      uptime: sysInfo?.up_time || null,
      volumeCount: parsedStorage.volumes.length,
      primaryVolume: parsedStorage.volumes[0] || null
    };
  }

  async collect({ url, username, password, insecureTls = true }) {
    const baseUrl = normalizeBaseUrl(url);
    if (!baseUrl || !username || !password) {
      return { configured: false, connected: false, error: null };
    }

    const cfg = { url: baseUrl, username, password, insecureTls };
    try {
      const sysInfo = await this.#callApi(cfg, 'SYNO.Core.System', 'info');
      const [utilData, storageData, dockerData] = await Promise.all([
        this.#callApi(cfg, 'SYNO.Core.System.Utilization', 'get').catch(() => null),
        this.#callApi(cfg, 'SYNO.Storage.CGI.Storage', 'load_info').catch(() => null),
        this.#callApi(cfg, 'SYNO.Docker.Container', 'list', { limit: 50, offset: 0, type: 'all' }).catch(() => null)
      ]);

      const cpuUser = Number(utilData?.cpu?.user_load ?? 0);
      const cpuSys = Number(utilData?.cpu?.system_load ?? 0);
      const cpuOther = Number(utilData?.cpu?.other_load ?? 0);
      const cpuPct = utilData?.cpu
        ? Math.max(0, Math.min(100, Math.round(cpuUser + cpuSys + cpuOther)))
        : null;

      const realUsagePct = Number(utilData?.memory?.real_usage);
      const totalMemKb = Number(utilData?.memory?.memory_size || sysInfo?.ram_size * 1024 || 0);
      const totalMemBytes = totalMemKb > 0 ? totalMemKb * 1024 : 0;
      const ramPct = Number.isFinite(realUsagePct) ? Math.max(0, Math.min(100, Math.round(realUsagePct))) : null;
      const usedMemBytes = (totalMemBytes > 0 && ramPct !== null)
        ? Math.round((totalMemBytes * ramPct) / 100)
        : null;

      let rxBps = 0;
      let txBps = 0;
      if (Array.isArray(utilData?.network)) {
        const totalNet = utilData.network.find((n) => n.device === 'total') || utilData.network[0];
        if (totalNet) {
          rxBps = Number(totalNet.rx || 0);
          txBps = Number(totalNet.tx || 0);
        }
      }

      const parsedStorage = storageData && !storageData.unsupported
        ? this.#parseStorage(storageData)
        : { volumes: [], maxDiskTempC: null, diskCount: 0 };

      const rawContainers = Array.isArray(dockerData?.containers) ? dockerData.containers : [];
      const containers = rawContainers.map((c) => ({
        id: c.id || c.name,
        name: c.name,
        image: c.image || '',
        status: c.status || (c.up ? 'running' : 'stopped'),
        up: c.status === 'running' || c.up === true
      }));

      const tempC = Number.isFinite(Number(sysInfo?.sys_temp))
        ? Number(sysInfo.sys_temp)
        : parsedStorage.maxDiskTempC;

      return {
        configured: true,
        connected: true,
        error: null,
        model: sysInfo?.model || 'Synology NAS',
        dsmVersion: sysInfo?.firmware_ver || null,
        uptime: sysInfo?.up_time || null,
        tempC: Number.isFinite(tempC) ? tempC : null,
        cpuPct,
        ramPct,
        ramTotalBytes: totalMemBytes || null,
        ramUsedBytes: usedMemBytes,
        netRxBps: rxBps,
        netTxBps: txBps,
        volumes: parsedStorage.volumes,
        diskCount: parsedStorage.diskCount,
        containers
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        error: err?.message || '群晖 DSM 连接失败'
      };
    }
  }
}
