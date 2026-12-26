'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DATA_FOLDER_NAME = 'Antigravity Hakimi';
const DEFAULT_REPO_NAME = 'antigravity-hakimi-windows';
const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';
const HAKIMI_APP_USER_MODEL_ID = 'com.antigravity.hakimi';
const HAKIMI_SHORTCUT_NAME = 'Antigravity 哈基米.lnk';

const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  appearance: {
    brandTitle: 'hakimi', // 'hakimi' | 'translated' | 'english' | 'hidden'
    uiLanguage: 'auto', // 'auto' | 'zh' | 'en'（仅控制哈基米自身增强面板语言）
    customIconPath: '', // 自定义图标路径（保存在 dataDir/custom-icon.ico）
  },
  proxy: {
    enabled: false,
    url: '',
    noProxy: DEFAULT_NO_PROXY,
  },
  updater: {
    enabled: true,
    githubRepo: 'BillCai-AAA/antigravity-hakimi-windows', // 留空则仅检查本地官方源
  },
  usage: {
    sources: {
      hakimi: true,
      official: false,
      remoteSsh: false,
      customDirs: [],
    },
  },
  modules: {
    contextMeter: true,
    compactButton: true,
    effortShortcuts: true,
    modelVisibility: true,
    accountSwitcher: true,
    explorerLocate: true,
    codeBlockRunner: false,
  },
  quota: {
    hiddenModels: [],
    shortcuts: {
      toggleOverlay: 'Alt+Shift+M',
      nextModel: 'Alt+Shift+]',
      prevModel: 'Alt+Shift+[',
      effortUp: 'Alt+Shift+ArrowUp',
      effortDown: 'Alt+Shift+ArrowDown',
      directModels: {},
    },
  },
});

const VALID_BRAND_TITLES = new Set(['hakimi', 'translated', 'english', 'hidden']);
const VALID_UI_LANGUAGES = new Set(['auto', 'zh', 'en']);

function resolveDataDir(overrideDir) {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.HAKIMI_WIN_DATA) return path.resolve(process.env.HAKIMI_WIN_DATA);
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.resolve(path.join(appData, APP_DATA_FOLDER_NAME));
}

function getConfigPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'hakimi-config.json');
}

function getRuntimePath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'hakimi-runtime.json');
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

/**
 * 仅接受无明文账号密码的 HTTP 代理地址（如 http://127.0.0.1:7897），
 * 避免认证秘密落盘/广播以及不支持的协议被静默降级直连（P1-07）。
 */
function normalizeProxyUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = 'http://' + candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    if (!parsed.hostname) return '';
    if (parsed.port === '0') return '';
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      return '';
    }
    return `http://${parsed.host}`;
  } catch {
    return '';
  }
}

const GITHUB_SUBPAGE_HEADS = new Set([
  'releases',
  'tree',
  'commits',
  'commit',
  'blob',
  'tags',
  'issues',
  'pulls',
  'actions',
  'wiki',
]);

function normalizeGithubRepo(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let pathPart = '';
  let fromGithubUrl = false;

  const sshMatch = trimmed.match(/^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i);
  if (sshMatch) {
    pathPart = sshMatch[1].split(/[?#]/)[0];
    fromGithubUrl = true;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname.toLowerCase() !== 'github.com') {
        return '';
      }
      pathPart = u.pathname;
      fromGithubUrl = true;
    } catch {
      return '';
    }
  } else if (/^github\.com\//i.test(trimmed)) {
    pathPart = trimmed.replace(/^github\.com\//i, '').split(/[?#]/)[0];
    fromGithubUrl = true;
  } else {
    pathPart = trimmed;
  }

  const segs = pathPart.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (segs.length < 2) return '';
  if (segs.length > 2) {
    if (!fromGithubUrl || !GITHUB_SUBPAGE_HEADS.has(segs[2].toLowerCase())) {
      return '';
    }
  }
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/i, '');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return '';
  }
  if (/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo)) {
    return `${owner}/${repo}`;
  }
  return '';
}

function normalizeCustomDirs(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * 保存前强校验用户输入配置：遇到非法代理或仓库格式明确拒绝，绝不静默关闭并误报保存成功（P1-07）
 */
function validateConfigBeforeSave(input) {
  if (!input || typeof input !== 'object') return { ok: true };
  if (input.proxy && typeof input.proxy === 'object') {
    const rawUrl = String(input.proxy.url || '').trim();
    if (input.proxy.enabled) {
      if (!rawUrl || !normalizeProxyUrl(rawUrl)) {
        return {
          ok: false,
          error: '代理地址无效：仅支持无认证 HTTP 代理（例如 http://127.0.0.1:7897），不支持带账号密码或 HTTPS/SOCKS5 协议；已保留原配置。',
        };
      }
    } else if (rawUrl && !normalizeProxyUrl(rawUrl)) {
      return {
        ok: false,
        error: '代理地址无效：仅支持无认证 HTTP 代理（例如 http://127.0.0.1:7897），不支持带账号密码或 HTTPS/SOCKS5 协议；已保留原配置。',
      };
    }
  }
  if (input.updater && typeof input.updater === 'object') {
    const rawRepo = String(input.updater.githubRepo || '').trim();
    if (rawRepo && !normalizeGithubRepo(rawRepo)) {
      return {
        ok: false,
        error: 'GitHub 仓库格式无效：请填写 owner/repo（例如 BillCai-AAA/antigravity-hakimi-windows）或留空。',
      };
    }
  }
  return { ok: true };
}

function normalizeConfig(input) {
  const base = cloneDefaults();
  if (!input || typeof input !== 'object') return base;

  if (input.appearance && typeof input.appearance === 'object') {
    if (VALID_BRAND_TITLES.has(input.appearance.brandTitle)) {
      base.appearance.brandTitle = input.appearance.brandTitle;
    }
    if (VALID_UI_LANGUAGES.has(input.appearance.uiLanguage)) {
      base.appearance.uiLanguage = input.appearance.uiLanguage;
    }
    if (typeof input.appearance.customIconPath === 'string') {
      base.appearance.customIconPath = input.appearance.customIconPath.trim().slice(0, 500);
    }
  }
  // 兼容旧版配置中的 i18n.brandTitle 自动迁移至 appearance.brandTitle
  if (
    (!input.appearance || !VALID_BRAND_TITLES.has(input.appearance.brandTitle)) &&
    input.i18n &&
    typeof input.i18n === 'object' &&
    VALID_BRAND_TITLES.has(input.i18n.brandTitle)
  ) {
    base.appearance.brandTitle = input.i18n.brandTitle;
  }

  if (input.proxy && typeof input.proxy === 'object') {
    const normalizedUrl = normalizeProxyUrl(input.proxy.url);
    base.proxy.url = normalizedUrl;
    base.proxy.enabled = Boolean(input.proxy.enabled && normalizedUrl);
    if (typeof input.proxy.noProxy === 'string' && input.proxy.noProxy.trim()) {
      base.proxy.noProxy = input.proxy.noProxy.trim();
    }
  }

  if (input.updater && typeof input.updater === 'object') {
    if (typeof input.updater.enabled === 'boolean') {
      base.updater.enabled = input.updater.enabled;
    }
    if (typeof input.updater.githubRepo === 'string') {
      base.updater.githubRepo = normalizeGithubRepo(input.updater.githubRepo);
    }
  }

  if (input.usage && typeof input.usage === 'object' && input.usage.sources && typeof input.usage.sources === 'object') {
    const src = input.usage.sources;
    if (typeof src.hakimi === 'boolean') base.usage.sources.hakimi = src.hakimi;
    if (typeof src.official === 'boolean') base.usage.sources.official = src.official;
    if (typeof src.remoteSsh === 'boolean') base.usage.sources.remoteSsh = src.remoteSsh;
    if (Array.isArray(src.customDirs)) {
      base.usage.sources.customDirs = normalizeCustomDirs(src.customDirs);
    }
  }

  if (input.modules && typeof input.modules === 'object') {
    for (const key of Object.keys(base.modules)) {
      if (typeof input.modules[key] === 'boolean') {
        base.modules[key] = input.modules[key];
      }
    }
  }

  if (input.quota && typeof input.quota === 'object') {
    if (Array.isArray(input.quota.hiddenModels)) {
      base.quota.hiddenModels = [...new Set(input.quota.hiddenModels.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 100);
    }
    if (input.quota.shortcuts && typeof input.quota.shortcuts === 'object') {
      const sc = input.quota.shortcuts;
      for (const k of ['toggleOverlay', 'nextModel', 'prevModel', 'effortUp', 'effortDown']) {
        if (typeof sc[k] === 'string' && sc[k].trim()) {
          base.quota.shortcuts[k] = sc[k].trim().slice(0, 40);
        }
      }
      if (sc.directModels && typeof sc.directModels === 'object') {
        const cleanMap = {};
        for (const slot of ['1', '2', '3', '4', '5']) {
          if (typeof sc.directModels[slot] === 'string' && sc.directModels[slot].trim()) {
            cleanMap[slot] = sc.directModels[slot].trim().slice(0, 120);
          }
        }
        base.quota.shortcuts.directModels = cleanMap;
      }
    }
  }

  return base;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function readConfig(dataDir) {
  const filePath = getConfigPath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return cloneDefaults();
    const raw = fs.readFileSync(filePath, 'utf8');
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return cloneDefaults();
  }
}

function saveConfig(nextConfig, dataDir) {
  const normalized = normalizeConfig(nextConfig);
  const filePath = getConfigPath(dataDir);
  writeJsonAtomic(filePath, normalized);
  return normalized;
}

function readRuntimeInfo(dataDir) {
  const filePath = getRuntimePath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveRuntimeInfo(info, dataDir) {
  const filePath = getRuntimePath(dataDir);
  const merged = {
    ...readRuntimeInfo(dataDir),
    ...info,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(filePath, merged);
  return merged;
}

/**
 * 将用户代理设置应用到当前进程环境变量（供后续启动的 language_server.exe 继承）。
 */
function applyProxyEnv(config, targetEnv = process.env) {
  const cfg = normalizeConfig(config);
  if (cfg.proxy.enabled && cfg.proxy.url) {
    const url = cfg.proxy.url;
    const noProxy = cfg.proxy.noProxy || DEFAULT_NO_PROXY;
    targetEnv.HTTP_PROXY = url;
    targetEnv.HTTPS_PROXY = url;
    targetEnv.http_proxy = url;
    targetEnv.https_proxy = url;
    targetEnv.NO_PROXY = noProxy;
    targetEnv.no_proxy = noProxy;
    return { applied: true, url, noProxy };
  }
  return { applied: false, url: '', noProxy: '' };
}

/**
 * 从旧版副本的 run-with-proxy.cmd 中尝试提取用户原先配置的代理地址（仅用于首次无感迁移）。
 */
function parseLegacyProxyFromCmd(cmdPath) {
  try {
    if (!cmdPath || !fs.existsSync(cmdPath)) return '';
    const text = fs.readFileSync(cmdPath, 'utf8');
    const m = text.match(/set\s+"?HTTPS?_PROXY=([^"\r\n]+)"?/i);
    return m ? normalizeProxyUrl(m[1]) : '';
  } catch {
    return '';
  }
}

module.exports = {
  APP_DATA_FOLDER_NAME,
  DEFAULT_REPO_NAME,
  DEFAULT_NO_PROXY,
  HAKIMI_APP_USER_MODEL_ID,
  HAKIMI_SHORTCUT_NAME,
  DEFAULT_CONFIG,
  resolveDataDir,
  getConfigPath,
  getRuntimePath,
  normalizeProxyUrl,
  normalizeGithubRepo,
  validateConfigBeforeSave,
  normalizeConfig,
  readConfig,
  saveConfig,
  readRuntimeInfo,
  saveRuntimeInfo,
  applyProxyEnv,
  parseLegacyProxyFromCmd,
};
