'use strict';

const http = require('node:http');
const https = require('node:https');

/**
 * 向本地运行的 Antigravity language_server 发起只读 ConnectRPC JSON 请求。
 * 零外部依赖，仅访问 127.0.0.1 回环地址，不劫持任何外发流量。
 */
function callLocalLsRpc(baseUrl, csrfToken, methodPath, body = {}, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!baseUrl) {
      resolve({ ok: false, error: 'language_server 未就绪' });
      return;
    }
    let url;
    try {
      url = new URL(methodPath, baseUrl);
    } catch {
      resolve({ ok: false, error: '无效的本地服务地址' });
      return;
    }
    if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      resolve({ ok: false, error: '仅允许访问本地回环地址' });
      return;
    }

    const payload = JSON.stringify(body || {});
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          ...(csrfToken ? { 'X-Codeium-Csrf-Token': csrfToken } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve({ ok: true, data: raw ? JSON.parse(raw) : {} });
            } catch {
              resolve({ ok: false, error: '响应 JSON 解析失败' });
            }
          } else {
            resolve({ ok: false, status: res.statusCode, error: raw.slice(0, 160) || `HTTP ${res.statusCode}` });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: '请求超时' });
    });
    req.on('error', (err) => {
      resolve({ ok: false, error: err && err.message ? err.message : '连接失败' });
    });
    req.write(payload);
    req.end();
  });
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n > 1 && n <= 100) return Math.max(0, Math.min(1, n / 100));
  return Math.max(0, Math.min(1, n));
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? 0 : ms;
  }
  if (typeof raw === 'object' && raw.seconds !== undefined) {
    return Number(raw.seconds) * 1000;
  }
  return 0;
}

function classifyWindowKind(label, resetMs) {
  const s = String(label || '').toLowerCase();
  if (/5\s*h|five\s*hour|5\s*小时|short|burst|session/.test(s)) return 'fiveHour';
  if (/week|7\s*d|周|monthly|month/.test(s)) return 'weekly';
  if (resetMs > 0) {
    const deltaHours = (resetMs - Date.now()) / 3600000;
    if (deltaHours > 0 && deltaHours <= 6.5) return 'fiveHour';
    if (deltaHours > 6.5) return 'weekly';
  }
  return 'weekly';
}

/**
 * 解析 GetUserStatus 与 GetCascadeModelConfigData 的返回结构，
 * 兼容 2.38–2.40+ 各类字段命名，返回统一的额度与模型视图。
 */
function normalizeQuotaPayload(userStatusRes, modelConfigRes) {
  const userStatus = userStatusRes?.userStatus || userStatusRes || {};
  const planInfo = userStatus.planStatus?.planInfo || userStatus.planInfo || {};
  const tierCandidates = [
    userStatus.userTier?.displayName,
    userStatus.userTier?.name,
    planInfo.tierDisplayName,
    userStatus.planStatus?.tierDisplayName,
    planInfo.planName,
    userStatus.planStatus?.planName,
    planInfo.teamsTier,
  ]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  // 若多个字段同时存在且其中包含 Ultra / 5x / 20x / Max 等具体档位名，优先选用更具体的名称
  const ultraSpecific = tierCandidates.find((t) => /ultra|5x|20x|max|enterprise/i.test(t));
  const planName = ultraSpecific || tierCandidates[0] || '';

  const configs =
    modelConfigRes?.clientModelConfigs ||
    userStatus?.cascadeModelConfigData?.clientModelConfigs ||
    userStatus?.clientModelConfigs ||
    [];

  const models = [];
  const windows = [];

  for (const cfg of Array.isArray(configs) ? configs : []) {
    if (!cfg || typeof cfg !== 'object') continue;
    const label = String(cfg.label || cfg.displayName || cfg.modelOrAlias?.model || cfg.modelId || '').trim();
    const modelId = String(cfg.modelOrAlias?.model || cfg.modelOrAlias?.alias || cfg.modelId || label).trim();
    if (!label && !modelId) continue;

    const qi = cfg.quotaInfo || {};
    const rem = clamp01(qi.remainingFraction);
    const resetMs = parseTimestampMs(qi.resetTime);
    const winLabel = String(qi.refreshWindowLabel || qi.window || '').trim();
    const kind = classifyWindowKind(winLabel, resetMs);

    const subWindows = [];
    if (rem !== null) {
      subWindows.push({
        kind,
        label: winLabel || (kind === 'fiveHour' ? '5 小时额度' : '周期额度'),
        remainingFraction: rem,
        usedFraction: Math.round((1 - rem) * 10000) / 10000,
        resetAt: resetMs || 0,
        disabled: Boolean(qi.disabled),
      });
    }

    // 兼容部分模型在 quotaInfo 下挂多个窗口数组（如 quotaWindows / bankedQuotaResets）
    for (const arrKey of ['quotaWindows', 'windows', 'buckets']) {
      if (Array.isArray(qi[arrKey])) {
        for (const w of qi[arrKey]) {
          const wr = clamp01(w?.remainingFraction);
          if (wr === null) continue;
          const wReset = parseTimestampMs(w.resetTime);
          const wLabel = String(w.refreshWindowLabel || w.displayName || w.window || '').trim();
          const wKind = classifyWindowKind(wLabel, wReset);
          subWindows.push({
            kind: wKind,
            label: wLabel || (wKind === 'fiveHour' ? '5 小时额度' : '本周额度'),
            remainingFraction: wr,
            usedFraction: Math.round((1 - wr) * 10000) / 10000,
            resetAt: wReset || 0,
            disabled: Boolean(w.disabled),
          });
        }
      }
    }

    models.push({
      id: modelId,
      label: label || modelId,
      isDefault: Boolean(cfg.isDefault),
      disabled: Boolean(cfg.disabled || qi.disabled),
      tagTitle: String(cfg.tagTitle || '').trim(),
      windows: subWindows,
      remainingFraction: rem,
      resetAt: resetMs || 0,
    });
  }

  // 递归补充扫描顶层 userStatus 里可能存在的全局 weekly / fiveHour 额度桶
  const seenWinKey = new Set();
  function walkQuotaBuckets(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 5) return;
    if (Array.isArray(obj)) {
      for (const item of obj) walkQuotaBuckets(item, depth + 1);
      return;
    }
    if (obj.remainingFraction !== undefined && !obj.modelOrAlias) {
      const rem = clamp01(obj.remainingFraction);
      if (rem !== null) {
        const resetMs = parseTimestampMs(obj.resetTime);
        const wLabel = String(obj.refreshWindowLabel || obj.displayName || obj.window || obj.name || '').trim();
        const kind = classifyWindowKind(wLabel, resetMs);
        const key = `${kind}:${wLabel}:${resetMs}:${Math.round(rem * 1000)}`;
        if (!seenWinKey.has(key)) {
          seenWinKey.add(key);
          windows.push({
            kind,
            label: wLabel || (kind === 'fiveHour' ? '5 小时额度' : '本周额度'),
            remainingFraction: rem,
            usedFraction: Math.round((1 - rem) * 10000) / 10000,
            resetAt: resetMs || 0,
            disabled: Boolean(obj.disabled),
          });
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'clientModelConfigs') continue;
      if (v && typeof v === 'object') walkQuotaBuckets(v, depth + 1);
    }
  }
  walkQuotaBuckets(userStatus);

  // 按共享额度池（Gemini Models / Claude & GPT Models）去重聚合，避免展开一堆重复的「模型 × Effort」
  function poolGroupOf(modelLabel, modelId) {
    const s = `${modelLabel} ${modelId}`.toLowerCase();
    if (/gemini|neon|hydrogen|carbon|argon/.test(s)) return { id: 'gemini', label: 'Gemini 模型组' };
    if (/claude|opus|sonnet|haiku|gpt|o1|o3|o4|openai/.test(s)) return { id: 'claude_gpt', label: 'Claude / GPT 模型组' };
    return { id: 'other', label: '其他模型组' };
  }

  const poolMap = new Map();
  for (const m of models) {
    const group = poolGroupOf(m.label, m.id);
    if (!poolMap.has(group.id)) {
      poolMap.set(group.id, { id: group.id, label: group.label, weekly: null, fiveHour: null });
    }
    const pool = poolMap.get(group.id);
    for (const w of m.windows) {
      if (w.kind === 'weekly') {
        if (!pool.weekly || w.remainingFraction < pool.weekly.remainingFraction) pool.weekly = w;
      } else if (w.kind === 'fiveHour') {
        if (!pool.fiveHour || w.remainingFraction < pool.fiveHour.remainingFraction) pool.fiveHour = w;
      }
    }
  }
  const pools = [...poolMap.values()].filter((p) => p.weekly || p.fiveHour);

  // 汇总主周期（weekly）与 5 小时（fiveHour）代表桶
  const allModelWindows = models.flatMap((m) => m.windows.map((w) => ({ ...w, modelLabel: m.label })));
  const weeklyCandidates = [...windows.filter((w) => w.kind === 'weekly'), ...allModelWindows.filter((w) => w.kind === 'weekly')];
  const fiveHourCandidates = [...windows.filter((w) => w.kind === 'fiveHour'), ...allModelWindows.filter((w) => w.kind === 'fiveHour')];

  const pickPrimary = (list) => {
    if (!list.length) return null;
    return [...list].sort((a, b) => a.remainingFraction - b.remainingFraction)[0];
  };

  return {
    available: models.length > 0 || windows.length > 0,
    planName: planName || 'Antigravity',
    email: String(userStatus.email || '').trim(),
    weekly: pickPrimary(weeklyCandidates),
    fiveHour: pickPrimary(fiveHourCandidates),
    pools,
    models,
    fetchedAt: Date.now(),
  };
}

/**
 * 综合拉取本地 language_server 的额度与模型快照。
 */
async function fetchQuotaSnapshot({
  getLsBaseUrl,
  getLsCsrfToken,
} = {}) {
  const baseUrl = typeof getLsBaseUrl === 'function' ? getLsBaseUrl() : '';
  const csrfToken = typeof getLsCsrfToken === 'function' ? getLsCsrfToken() : '';

  if (!baseUrl) {
    return {
      available: false,
      error: '等待本地语言服务启动…',
      planName: 'Antigravity',
      email: '',
      weekly: null,
      fiveHour: null,
      pools: [],
      models: [],
      fetchedAt: Date.now(),
    };
  }

  const [userRes, modelRes] = await Promise.all([
    callLocalLsRpc(baseUrl, csrfToken, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {
      metadata: { ideName: 'antigravity' },
    }),
    callLocalLsRpc(baseUrl, csrfToken, '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData', {}),
  ]);

  const normalized = normalizeQuotaPayload(userRes.ok ? userRes.data : null, modelRes.ok ? modelRes.data : null);

  return {
    ...normalized,
    error: normalized.available ? '' : (userRes.error || modelRes.error || '当前账号暂未返回额度明细'),
  };
}

module.exports = {
  callLocalLsRpc,
  normalizeQuotaPayload,
  fetchQuotaSnapshot,
};
