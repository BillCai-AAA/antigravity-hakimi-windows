'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const zero = () => ({ input: 0, output: 0, cache: 0, calls: 0 });
const tokenCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function add(row, input, output, cache) {
  return {
    input: row.input + input,
    output: row.output + output,
    cache: row.cache + cache,
    calls: row.calls + 1,
  };
}

function dayKey(time) {
  return [
    time.getFullYear(),
    String(time.getMonth() + 1).padStart(2, '0'),
    String(time.getDate()).padStart(2, '0'),
  ].join('-');
}

function median(values) {
  if (!Array.isArray(values) || !values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 10) / 10;
}

/** 根据模型标识推断上下文窗口上限（Token 数） */
function inferContextWindow(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (!m) return 200000;
  if (m.includes('2m') || m.includes('gemini-1.5-pro')) return 2000000;
  if (m.includes('1m') || m.includes('gemini-2.5') || m.includes('gemini-2.0')) return 1000000;
  if (m.includes('gemini-4') || m.includes('gemini-3')) return 512000;
  if (m.includes('gemini')) return 512000;
  if (m.includes('claude')) return 200000;
  if (m.includes('gpt-5') || m.includes('o3') || m.includes('o4')) return 400000;
  if (m.includes('gpt-4') || m.includes('o1')) return 128000;
  if (m.includes('deepseek') || m.includes('qwen')) return 128000;
  return 200000;
}

/** 8 类失败原因自动分类诊断 */
const FAILURE_RULES = [
  {
    code: 'region_or_eligibility',
    label: '地区或账号资格受限',
    hint: '请检查代理节点（建议使用日/美/新/台节点并关闭自动切换）及账号补丁状态',
    pattern: /location is not supported|ineligible|region not supported|checkFreeTierEligibility|PERMISSION_DENIED.{0,80}region/i,
  },
  {
    code: 'network_or_proxy',
    label: '网络或代理连接失败',
    hint: '请到「哈基米设置 → 网络代理」核对代理地址/端口，或确认代理软件已启动',
    pattern: /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|proxyconnect|dial tcp|EOF|TLS handshake|certificate|socket hang up|network error/i,
  },
  {
    code: 'auth_expired',
    label: '身份认证已过期',
    hint: '请重新登录 Google 账号或通过多账号切换刷新登录态',
    pattern: /UNAUTHENTICATED|invalid_grant|token expired|status[=:\s]+401\b|auth.{0,40}failed|unauthorized/i,
  },
  {
    code: 'quota_or_rate_limit',
    label: '额度耗尽或触发限流',
    hint: '当前模型额度紧张或请求过频，可稍候重试或切换其他模型',
    pattern: /RESOURCE_EXHAUSTED|rate[\s_-]?limit|quota|too many requests|status[=:\s]+429\b/i,
  },
  {
    code: 'context_overflow',
    label: '上下文长度超限',
    hint: '当前会话上下文已接近上限，建议点击胶囊上的「压缩」执行 /compact',
    pattern: /context[\s_-]?length|too many tokens|token limit|prompt is too long|max.{0,40}tokens.{0,40}exceeded|INVALID_ARGUMENT.{0,80}token/i,
  },
  {
    code: 'server_overloaded',
    label: '上游服务过载或异常',
    hint: '属于上游模型服务端临时波动，通常等待几十秒后重试即可恢复',
    pattern: /overloaded|UNAVAILABLE|INTERNAL\b|status[=:\s]+50[0234]\b|bad gateway|service unavailable/i,
  },
  {
    code: 'safety_blocked',
    label: '内容被安全策略拦截',
    hint: '模型安全过滤触发拦截，可调整表述或拆分任务后重试',
    pattern: /SAFETY|RECITATION|PROHIBITED_CONTENT|content[\s_-]?filter|blocked by safety/i,
  },
  {
    code: 'aborted_or_tool_error',
    label: '生成中断或工具超时',
    hint: '请求被取消或工具调用超时，可直接继续发送消息恢复',
    pattern: /DEADLINE_EXCEEDED|CANCELLED|CANCELED|ABORTED|context canceled|context deadline/i,
  },
];

function redactJsonCookieArrays(str) {
  const re = /"(?:set-)?cookie"\s*:\s*\[/gi;
  let out = '';
  let lastIdx = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    const arrStart = re.lastIndex - 1; // 指向 '['
    out += str.slice(lastIdx, arrStart);
    let i = arrStart + 1;
    let depth = 1;
    let inStr = false;
    let esc = false;
    while (i < str.length && depth > 0) {
      const ch = str[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '[') depth++;
        else if (ch === ']') depth--;
      }
      i++;
    }
    out += '["***"]';
    lastIdx = i;
    re.lastIndex = i;
  }
  return out + str.slice(lastIdx);
}

function redactLogSnippet(raw) {
  const normalized = String(raw || '').replace(/\s+/g, ' ');
  return redactJsonCookieArrays(normalized)
    // 1) 优先处理完整 JSON 字符串形式（覆盖含空格/逗号/转义引号的敏感字段，P1-B）
    .replace(/("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|authorization|secret|password|passwd|csrf[_-]?token|(?:set-)?cookie)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi, '$1***$3')
    // 2) Bearer / Basic 认证头
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    // 3) 非 JSON 形式的 Cookie / Set-Cookie 头（整段遮盖）
    .replace(/((?:set-)?cookie\s*[:=]\s*["']?)[^"'\r\n}]+/gi, '$1***')
    // 4) 其他非 JSON 键值对敏感参数
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|authorization|secret|password|passwd|csrf[_-]?token)\s*[:=]\s*)[^\s"',;}{]{4,}/gi, '$1***')
    // 5) 常见云/API 密钥前缀与邮箱
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]{16,}|sk-[0-9A-Za-z_-]{16,}|gh[pousr]_[0-9A-Za-z]{16,})\b/g, '***')
    .replace(/\b[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '***@***')
    .slice(0, 180);
}

const MAX_CLASSIFY_MESSAGE_CHARS = 4096;

function classifyFailureMessage(rawText) {
  const text = String(rawText || '').trim().slice(0, MAX_CLASSIFY_MESSAGE_CHARS);
  if (!text) return null;
  for (const rule of FAILURE_RULES) {
    if (rule.pattern.test(text)) {
      return {
        code: rule.code,
        label: rule.label,
        hint: rule.hint,
        excerpt: redactLogSnippet(text),
      };
    }
  }
  return null;
}

function extractLogTimestampMs(line) {
  // 1. ISO8601 (2026-12-14T06:09:13Z)
  const iso = line.match(/\b(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (iso) {
    const ms = Date.parse(iso[1]);
    if (!Number.isNaN(ms)) return ms;
  }
  // 2. YYYY/MM/DD HH:MM:SS
  const slash = line.match(/\b(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}:\d{2}:\d{2})\b/);
  if (slash) {
    const ms = Date.parse(`${slash[1]}-${slash[2]}-${slash[3]}T${slash[4]}`);
    if (!Number.isNaN(ms)) return ms;
  }
  // 3. Go glog 格式: E1214 15:09:13.123456
  const glog = line.match(/^[IWEF](\d{2})(\d{2})\s+(\d{2}:\d{2}:\d{2})/);
  if (glog) {
    const year = new Date().getFullYear();
    const ms = Date.parse(`${year}-${glog[1]}-${glog[2]}T${glog[3]}`);
    if (!Number.isNaN(ms)) return ms;
  }
  return NaN;
}

function diagnoseLogTail(logFilePath, sinceMs = 0, maxBytes = 64 * 1024) {
  try {
    if (!logFilePath || !fs.existsSync(logFilePath)) return [];
    const stat = fs.statSync(logFilePath);
    const now = Date.now();
    // 超过 5 分钟未更新的旧日志不触发活跃红灯
    if (now - stat.mtimeMs > 5 * 60 * 1000) return [];
    const cutoffMs = Math.max(now - 5 * 60 * 1000, sinceMs || 0);
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) return [];
    const fd = fs.openSync(logFilePath, 'r');
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/).reverse();
    const found = [];
    const seenCodes = new Set();
    for (const line of lines) {
      if (!line) continue;
      // 跳过 Go glog Info 级别常规日志（I 开头的非报错行）
      if (/^I\d{4}\s/.test(line)) continue;
      if (!/(error|err=|fail|status[=:\s]+(?:401|403|429|500|502|503|504)|denied|exhausted|timeout|refused|ineligible|unsupported)/i.test(line)) {
        continue;
      }
      // 过滤正常的手动取消/切换连接关闭噪音
      if (/context canceled|canceled by user|graceful shutdown|client closed/i.test(line)) {
        continue;
      }
      const lineMs = extractLogTimestampMs(line);
      // 必须有明确时间戳且在 cutoffMs 之后，绝不拿无法定时的残片常亮红灯
      if (Number.isNaN(lineMs) || lineMs < cutoffMs) {
        continue;
      }
      const cls = classifyFailureMessage(line);
      if (cls && !seenCodes.has(cls.code)) {
        seenCodes.add(cls.code);
        found.push(cls);
        if (found.length >= 3) break;
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function collectTranscriptFiles(rootDir) {
  const files = [];
  let unavailable = 0;

  let entries;
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code !== 'ENOENT') unavailable++;
    return { files, unavailable };
  }

  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const brainLog = path.join(full, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const info = await fs.promises.lstat(brainLog);
        if (info.isFile()) {
          files.push({ convId: entry.name, filePath: brainLog, mtimeMs: info.mtimeMs });
          continue;
        }
      } catch (error) {
        if (error && error.code !== 'ENOENT') unavailable++;
      }
    } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
      try {
        const info = await fs.promises.lstat(full);
        files.push({ convId: entry.name, filePath: full, mtimeMs: info.mtimeMs });
      } catch {}
    }
  }

  return { files, unavailable };
}

function extractEventUsage(event) {
  const usage = event?.chatModel?.usage || event?.usage || event?.message?.usage;
  const input = tokenCount(
    event?.input_tokens ?? event?.inputTokens ?? usage?.inputTokens ?? usage?.input_tokens ?? usage?.prompt_tokens
  );
  const output = tokenCount(
    event?.output_tokens ?? event?.outputTokens ?? usage?.outputTokens ?? usage?.output_tokens ?? usage?.completion_tokens
  );
  const cache = tokenCount(
    event?.cache_read_tokens ?? event?.cacheReadTokens ?? usage?.cacheReadTokens ?? usage?.cache_read_input_tokens
  );
  const model = String(event?.model ?? event?.chatModel?.model ?? event?.message?.model ?? '').trim();
  const timeRaw = event?.created_at ?? event?.createdAt ?? event?.timestamp;
  const timeMs = timeRaw ? Date.parse(timeRaw) : NaN;
  const durationMs = Number(event?.duration_ms ?? event?.durationMs ?? event?.chatModel?.durationMs ?? 0) || 0;
  return { input, output, cache, model, timeMs, durationMs };
}

/**
 * 读取历史多来源 Token 用量、365 天热力图、来源分桶及按模型中位数速率对比。
 * sourceSpecs: Array<{ id: string, label: string, roots: string[] }>
 */
async function readUsage(sourceSpecs) {
  const normalizedSpecs = Array.isArray(sourceSpecs) && sourceSpecs.length > 0 && typeof sourceSpecs[0] === 'string'
    ? [{ id: 'hakimi', label: '哈基米', roots: sourceSpecs }]
    : (Array.isArray(sourceSpecs) ? sourceSpecs : []);

  const days = new Map();
  const sourceDays = {};
  const modelsMap = new Map();
  const seen = new Set();
  const total = zero();
  const bySource = {};
  let conversations = 0;
  let unavailable = 0;

  for (const spec of normalizedSpecs) {
    const sourceId = String(spec.id || 'other');
    if (!bySource[sourceId]) {
      bySource[sourceId] = { id: sourceId, label: spec.label || sourceId, ...zero(), conversations: 0 };
      sourceDays[sourceId] = new Map();
    }
    const bucket = bySource[sourceId];
    const sDayMap = sourceDays[sourceId];
    const uniqueRoots = [...new Set((spec.roots || []).filter(Boolean))];

    for (const rootDir of uniqueRoots) {
      const discovered = await collectTranscriptFiles(rootDir);
      unavailable += discovered.unavailable;

      for (const item of discovered.files) {
        let canonicalFile = item.filePath;
        try { canonicalFile = fs.realpathSync(item.filePath); } catch {}
        const fileKey = canonicalFile.toLowerCase();
        // 避免用户把同一目录重复配置到多个来源时重复计数（P1-10）
        if (seen.has(`__file__:${fileKey}`)) continue;
        seen.add(`__file__:${fileKey}`);

        conversations++;
        bucket.conversations++;
        try {
          const lines = readline.createInterface({
            input: fs.createReadStream(item.filePath),
            crlfDelay: Infinity,
          });
          let prevStepTimeMs = NaN;
          for await (const line of lines) {
            if (!line || line[0] !== '{') continue;
            let event;
            try {
              event = JSON.parse(line);
            } catch {
              continue;
            }
            const { input, output, cache, model, timeMs, durationMs } = extractEventUsage(event);
            const hasUsage = Boolean(input || output || cache);

            if (!hasUsage) {
              if (!Number.isNaN(timeMs)) prevStepTimeMs = timeMs;
              continue;
            }

            // 以「来源 + 规范文件路径 + 事件唯一标识」去重，确保两独立来源同名同序号不会互相吞掉（P1-10）
            const dedupeKey =
              typeof event.callId === 'string' && event.callId
                ? `${fileKey}:call:${event.callId}`
                : typeof event.responseId === 'string' && event.responseId
                  ? `${fileKey}:resp:${event.responseId}`
                  : Number.isSafeInteger(event.step_index)
                    ? `${fileKey}:step:${event.step_index}`
                    : typeof event.id === 'string' && event.id
                      ? `${fileKey}:id:${event.id}`
                      : null;
            if (dedupeKey) {
              if (seen.has(dedupeKey)) {
                if (!Number.isNaN(timeMs)) prevStepTimeMs = timeMs;
                continue;
              }
              seen.add(dedupeKey);
            }

            total.input += input;
            total.output += output;
            total.cache += cache;
            total.calls++;

            bucket.input += input;
            bucket.output += output;
            bucket.cache += cache;
            bucket.calls++;

            // 估算本步生成耗时与输出速率 (tok/s)
            let elapsedSec = 0;
            if (durationMs >= 200 && durationMs <= 300000) {
              elapsedSec = durationMs / 1000;
            } else if (!Number.isNaN(timeMs) && !Number.isNaN(prevStepTimeMs)) {
              const deltaSec = (timeMs - prevStepTimeMs) / 1000;
              if (deltaSec >= 1 && deltaSec <= 180) {
                elapsedSec = deltaSec;
              }
            }
            if (!Number.isNaN(timeMs)) prevStepTimeMs = timeMs;

            const modelKey = model || 'unknown';
            let mStat = modelsMap.get(modelKey);
            if (!mStat) {
              mStat = { model: modelKey, ...zero(), speeds: [], sources: new Set(), bySource: {} };
              modelsMap.set(modelKey, mStat);
            }
            mStat.input += input;
            mStat.output += output;
            mStat.cache += cache;
            mStat.calls++;
            mStat.sources.add(sourceId);

            if (!mStat.bySource[sourceId]) {
              mStat.bySource[sourceId] = { ...zero(), speeds: [] };
            }
            const ms = mStat.bySource[sourceId];
            ms.input += input;
            ms.output += output;
            ms.cache += cache;
            ms.calls++;

            if (elapsedSec > 0 && output >= 15) {
              const tps = output / elapsedSec;
              if (tps > 0.5 && tps < 1000) {
                mStat.speeds.push(tps);
                ms.speeds.push(tps);
              }
            }

            if (!Number.isNaN(timeMs)) {
              const day = dayKey(new Date(timeMs));
              days.set(day, add(days.get(day) ?? zero(), input, output, cache));
              sDayMap.set(day, add(sDayMap.get(day) ?? zero(), input, output, cache));
            }
          }
        } catch (error) {
          if (error && error.code !== 'ENOENT') unavailable++;
        }
      }
    }
  }

  const end = new Date();
  end.setHours(12, 0, 0, 0);
  const daily365 = Array.from({ length: 365 }, (_, index) => {
    const date = new Date(end);
    date.setDate(end.getDate() + index - 364);
    const day = dayKey(date);
    const bySrc = {};
    for (const sid of Object.keys(sourceDays)) {
      const r = sourceDays[sid].get(day);
      if (r) bySrc[sid] = r;
    }
    return { day, ...(days.get(day) ?? zero()), bySource: bySrc };
  });

  const recent = daily365.slice(-30).map(({ day, input, output, cache, calls }) => ({
    day,
    input,
    output,
    cache,
    calls,
  }));

  const models = [...modelsMap.values()]
    .map((m) => {
      const bySourceSummary = {};
      for (const [sid, s] of Object.entries(m.bySource || {})) {
        bySourceSummary[sid] = {
          input: s.input,
          output: s.output,
          cache: s.cache,
          calls: s.calls,
          cacheHitRate: s.input + s.cache > 0 ? Math.round((s.cache / (s.input + s.cache)) * 1000) / 10 : 0,
          medianOutputTps: median(s.speeds),
          speedSamples: s.speeds.length,
        };
      }
      return {
        model: m.model,
        input: m.input,
        output: m.output,
        cache: m.cache,
        calls: m.calls,
        cacheHitRate: m.input + m.cache > 0 ? Math.round((m.cache / (m.input + m.cache)) * 1000) / 10 : 0,
        medianOutputTps: median(m.speeds),
        speedSamples: m.speeds.length,
        sources: [...m.sources],
        bySource: bySourceSummary,
      };
    })
    .sort((a, b) => (b.input + b.output + b.cache) - (a.input + a.output + a.cache));

  return {
    total,
    recent,
    daily365,
    bySource,
    models,
    conversations,
    unavailable,
    generatedAt: new Date().toISOString(),
  };
}

// 实时监控文件级缓存：未发生变化且诊断未超窗时直接返回；同时纳入时间窗口校验，避免过期红灯长留（P2）
const LIVE_DIAG_WINDOW_MS = 5 * 60 * 1000;
let liveSessionCache = {
  filePath: '',
  size: -1,
  mtimeMs: -1,
  logPath: '',
  logMtimeMs: -1,
  cachedAt: 0,
  result: null,
};

/**
 * 读取当前活动会话的实时上下文占用、速率、缓存诊断与近期失败诊断。
 */
async function readLiveSession(brainRoots, conversationId, logFilePath) {
  const roots = [...new Set((brainRoots || []).filter(Boolean))];
  let targetFile = '';
  const requestedConvId = String(conversationId || '').trim();
  let resolvedConvId = requestedConvId;
  let targetStat = null;
  let latestMtime = 0;

  if (requestedConvId) {
    for (const root of roots) {
      const candidate = path.join(root, requestedConvId, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = await fs.promises.lstat(candidate);
        if (st.isFile()) {
          targetFile = candidate;
          targetStat = st;
          latestMtime = st.mtimeMs;
          break;
        }
      } catch {}
    }
    // 明确指定了新会话 ID 但尚未落盘时，直接返回等待状态，绝不错误展示其他旧会话的数据（P1-10）
    if (!targetFile) {
      return {
        found: false,
        conversationId: requestedConvId,
        turnCount: 0,
        diagnostics: diagnoseLogTail(logFilePath),
      };
    }
  }

  // 仅当未指定会话 ID 时，回退到最近活跃会话
  if (!targetFile) {
    for (const root of roots) {
      const discovered = await collectTranscriptFiles(root);
      for (const item of discovered.files) {
        if (item.mtimeMs > latestMtime) {
          latestMtime = item.mtimeMs;
          targetFile = item.filePath;
          resolvedConvId = item.convId;
        }
      }
    }
    if (targetFile) {
      try { targetStat = await fs.promises.lstat(targetFile); } catch {}
    }
  }

  if (!targetFile || !targetStat) {
    return {
      found: false,
      conversationId: resolvedConvId || null,
      diagnostics: diagnoseLogTail(logFilePath),
    };
  }

  let logMtimeMs = 0;
  if (logFilePath) {
    try {
      const lst = await fs.promises.lstat(logFilePath);
      if (lst.isFile()) logMtimeMs = lst.mtimeMs;
    } catch {}
  }

  const nowMs = Date.now();
  const hasCachedDiag = Boolean(liveSessionCache.result?.diagnostics?.length);
  const logStillFresh = !logMtimeMs || nowMs - logMtimeMs <= LIVE_DIAG_WINDOW_MS;
  const diagNotExpired = !hasCachedDiag || (logStillFresh && nowMs - liveSessionCache.cachedAt < 60 * 1000);
  if (
    liveSessionCache.result &&
    liveSessionCache.filePath === targetFile &&
    liveSessionCache.size === targetStat.size &&
    liveSessionCache.mtimeMs === targetStat.mtimeMs &&
    liveSessionCache.logPath === (logFilePath || '') &&
    liveSessionCache.logMtimeMs === logMtimeMs &&
    diagNotExpired
  ) {
    return liveSessionCache.result;
  }

  const turns = [];
  const stepErrors = [];
  let lastNonModelTimeMs = NaN;
  let lastAnyTimeMs = NaN;
  let lastSuccessTimeMs = 0;

  try {
    const lines = readline.createInterface({
      input: fs.createReadStream(targetFile),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!line || line[0] !== '{') continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const { input, output, cache, model, timeMs, durationMs } = extractEventUsage(event);
      if (event.error || (event.status && !['DONE', 'COMPLETED', 'OK'].includes(String(event.status).toUpperCase()))) {
        const cls = classifyFailureMessage(
          typeof event.error === 'string' ? event.error : JSON.stringify(event.error || event.status)
        );
        if (cls) stepErrors.push({ ...cls, timeMs: Number.isNaN(timeMs) ? 0 : timeMs });
      }
      if (!(input || output || cache)) {
        if (!Number.isNaN(timeMs)) {
          lastNonModelTimeMs = timeMs;
          lastAnyTimeMs = timeMs;
        }
        continue;
      }

      if (!Number.isNaN(timeMs) && (!event.status || ['DONE', 'COMPLETED', 'OK'].includes(String(event.status).toUpperCase()))) {
        lastSuccessTimeMs = Math.max(lastSuccessTimeMs, timeMs);
      }

      let elapsedSec = 0;
      if (durationMs >= 200 && durationMs <= 300000) {
        elapsedSec = durationMs / 1000;
      } else if (!Number.isNaN(timeMs)) {
        const refMs = !Number.isNaN(lastNonModelTimeMs) ? lastNonModelTimeMs : lastAnyTimeMs;
        if (!Number.isNaN(refMs)) {
          const delta = (timeMs - refMs) / 1000;
          if (delta >= 0.8 && delta <= 180) elapsedSec = delta;
        }
      }
      if (!Number.isNaN(timeMs)) {
        lastAnyTimeMs = timeMs;
        lastNonModelTimeMs = NaN;
      }

      const promptTokens = input + cache;
      const cacheHitRate = promptTokens > 0 ? Math.round((cache / promptTokens) * 1000) / 10 : 0;
      turns.push({
        stepIndex: event.step_index ?? turns.length,
        model: model || '',
        input,
        output,
        cache,
        promptTokens,
        totalContext: promptTokens + output,
        cacheHitRate,
        elapsedSec,
        outputTps: elapsedSec > 0 && output > 0 ? Math.round((output / elapsedSec) * 10) / 10 : 0,
        inputTps: elapsedSec > 0 && promptTokens > 0 ? Math.round((promptTokens / elapsedSec) * 10) / 10 : 0,
        timeMs: Number.isNaN(timeMs) ? 0 : timeMs,
      });
    }
  } catch {
    return { found: false, conversationId: resolvedConvId, diagnostics: diagnoseLogTail(logFilePath) };
  }

  const recentLogDiagnostics = diagnoseLogTail(logFilePath, lastSuccessTimeMs);
  const activeStepErrors = stepErrors.filter((e) => !lastSuccessTimeMs || e.timeMs > lastSuccessTimeMs);

  if (!turns.length) {
    return {
      found: true,
      conversationId: resolvedConvId,
      turnCount: 0,
      model: '',
      contextTokens: 0,
      contextWindow: 200000,
      contextPercent: 0,
      cacheState: 'cold',
      cacheHitRate: 0,
      outputTps: 0,
      inputTps: 0,
      sessionTotals: zero(),
      diagnostics: [...activeStepErrors.slice(-2), ...recentLogDiagnostics].slice(0, 3),
    };
  }

  const latest = turns[turns.length - 1];
  const prev = turns.length >= 2 ? turns[turns.length - 2] : null;
  const contextWindow = inferContextWindow(latest.model);
  const contextTokens = latest.totalContext;
  const contextPercent = Math.min(100, Math.round((contextTokens / contextWindow) * 1000) / 10);

  // 智能区分新会话冷启动 vs 多轮缓存失效告警
  let cacheState = 'normal';
  let cacheNotice = '缓存命中正常';
  if (turns.length === 1 && latest.cache === 0) {
    cacheState = 'cold';
    cacheNotice = '新会话冷启动（首轮无历史缓存属正常现象）';
  } else if (turns.length >= 2 && prev && prev.cacheHitRate >= 50 && latest.cacheHitRate < 20) {
    cacheState = 'drop';
    cacheNotice = `缓存命中率从 ${prev.cacheHitRate}% 骤降至 ${latest.cacheHitRate}%（疑似缓存过期、切换模型或修改前置上下文）`;
  } else if (turns.length >= 2 && latest.cacheHitRate < 25) {
    cacheState = 'low';
    cacheNotice = `多轮缓存命中率偏低（${latest.cacheHitRate}%）`;
  } else if (latest.cacheHitRate >= 70) {
    cacheState = 'good';
    cacheNotice = `上下文缓存命中良好（${latest.cacheHitRate}%）`;
  }

  const sessionTotals = turns.reduce(
    (acc, t) => ({
      input: acc.input + t.input,
      output: acc.output + t.output,
      cache: acc.cache + t.cache,
      calls: acc.calls + 1,
    }),
    zero()
  );

  // 去重合并诊断（仅保留最新成功回复之后的新增异常，避免陈旧日志常亮红灯）
  const diagnostics = [];
  const seenDiag = new Set();
  for (const d of [...activeStepErrors.reverse(), ...recentLogDiagnostics]) {
    if (!seenDiag.has(d.code)) {
      seenDiag.add(d.code);
      diagnostics.push(d);
    }
    if (diagnostics.length >= 3) break;
  }

  const result = {
    found: true,
    conversationId: resolvedConvId,
    updatedAt: latestMtime,
    turnCount: turns.length,
    model: latest.model || 'unknown',
    contextTokens,
    contextWindow,
    contextPercent,
    latestInput: latest.input,
    latestOutput: latest.output,
    latestCache: latest.cache,
    cacheHitRate: latest.cacheHitRate,
    cacheState,
    cacheNotice,
    outputTps: latest.outputTps,
    inputTps: latest.inputTps,
    medianOutputTps: median(turns.map((t) => t.outputTps).filter((v) => v > 0.5 && v < 1000)),
    sessionTotals,
    diagnostics,
  };
  liveSessionCache = {
    filePath: targetFile,
    size: targetStat.size,
    mtimeMs: targetStat.mtimeMs,
    logPath: logFilePath || '',
    logMtimeMs,
    cachedAt: Date.now(),
    result,
  };
  return result;
}

module.exports = {
  readUsage,
  readLiveSession,
  classifyFailureMessage,
  inferContextWindow,
};
