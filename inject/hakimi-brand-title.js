;(() => {
  'use strict';
  if (
    !process.isMainFrame ||
    window.location.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(window.location.hostname)
  ) {
    return;
  }
  if (window.__HAKIMI_BRAND_TITLE_LOADED__) return;
  window.__HAKIMI_BRAND_TITLE_LOADED__ = true;

  const { ipcRenderer } = require('electron');

  const VALID_MODES = new Set(['hakimi', 'translated', 'english', 'hidden']);
  const VALID_UI_LANGUAGES = new Set(['auto', 'zh', 'en']);
  const EXCLUDED_CONTAINERS =
    'p, pre, code, blockquote, [class*="message"], [class*="chat"], [class*="content"], [class*="markdown"], [class*="artifact"], #context-meter-root, #hakimi-settings-panel-host';
  const BRAND_CANDIDATE_SELECTOR =
    '[data-agy-brand-item="true"], [data-testid="title-menu-bar-item"], .window-title, .titlebar-container, .part.titlebar, .titlebar-left, .titlebar, [class*="titlebar"], [class*="top-bar"], [class*="app-bar"], [class*="sidebar-header"], [style*="-webkit-app-region: drag"], [style*="-webkit-app-region:drag"]';
  const HAKIMI_OWN_SELECTOR =
    '#context-meter-root, #hakimi-ctx-popover-actions, #hakimi-settings-panel-host, #hakimi-account-quick-switch-host, #hakimi-quota-overlay-host, #hakimi-win-tools-host, [data-hakimi-settings-nav="true"], [data-agy-brand-item="true"], [data-hakimi-code-run="1"]';

  const OFFICIAL_ZH_UI_LABELS = new Set([
    '通用', '常规', '偏好设置', '权限', '智能体', '浏览器', '自定义', '自定义项', '自定义扩展',
    '账户', '账号', '身份验证与计费', '身份验证和结算', '外观', '主题', '通知', '终端',
    '快捷键', '键盘快捷键', '隐私', '高级', '高级设置', '关于', '插件', '扩展插件',
    '自动化', '自动化操作', '模型', '模型与用量', '运行环境', '语音', '导入', '系统',
    '设置', '新建对话', '新建会话', '发起新对话', '新对话', '工作区', '收件箱', '语言',
  ]);
  const OFFICIAL_EN_UI_LABELS = new Set([
    'general', 'preferences', 'permissions', 'agent', 'browser', 'customizations', 'customization',
    'account', 'auth and billing', 'appearance', 'theme', 'notifications', 'terminal',
    'shortcuts', 'keyboard shortcuts', 'keybindings', 'privacy', 'advanced', 'about',
    'plugins', 'extensions', 'automations', 'models', 'models & usage', 'environments',
    'voice', 'import', 'system', 'settings', 'new chat', 'new conversation', 'workspaces',
    'inbox', 'language',
  ]);

  let bootInfo = null;
  try {
    bootInfo = ipcRenderer.sendSync('hakimi:get-boot-config') || null;
  } catch {
    bootInfo = null;
  }
  window.__HAKIMI_BOOT_INFO__ = bootInfo;

  function resolveBrandMode(cfg) {
    const raw = cfg?.appearance?.brandTitle ?? cfg?.i18n?.brandTitle;
    return VALID_MODES.has(raw) ? raw : 'hakimi';
  }

  function resolveUiLanguage(cfg) {
    const raw = cfg?.appearance?.uiLanguage;
    return VALID_UI_LANGUAGES.has(raw) ? raw : 'auto';
  }

  let currentBrandMode = resolveBrandMode(bootInfo && bootInfo.config);
  let currentUiLanguage = resolveUiLanguage(bootInfo && bootInfo.config);

  function detectFromOfficialDom() {
    try {
      if (!document.body) return null;
      const nodes = document.querySelectorAll('nav button, nav a, aside button, aside a, [role="tab"], [role="menuitem"], [role="navigation"] button, [role="navigation"] a, h1, h2');
      let zhHits = 0;
      let enHits = 0;
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!el || (el.closest && el.closest(HAKIMI_OWN_SELECTOR))) continue;
        const raw = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!raw || raw.length > 28) continue;
        if (OFFICIAL_ZH_UI_LABELS.has(raw)) {
          zhHits++;
        } else if (OFFICIAL_EN_UI_LABELS.has(raw.toLowerCase())) {
          enHits++;
        }
      }
      if (zhHits > 0 && zhHits >= enHits) return true;
      if (enHits >= 2 && zhHits === 0) return false;
    } catch {}
    return null;
  }

  function detectFromI18nResources() {
    try {
      if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
        const entries = performance.getEntriesByType('resource');
        let lastZhAt = -1;
        let lastOtherAt = -1;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const name = entry && entry.name;
          if (!name) continue;
          const m = String(name).match(/\/i18n\/([^/?#]+)\.json(?:[?#]|$)/i);
          if (!m || !m[1]) continue;
          const t = typeof entry.startTime === 'number' ? entry.startTime : i;
          if (/^zh/i.test(m[1])) {
            lastZhAt = Math.max(lastZhAt, t);
          } else {
            lastOtherAt = Math.max(lastOtherAt, t);
          }
        }
        // 若同时加载 zh-CN.json 与兜底 en.json（间隔 <= 2s），判定为中文；仅当明显后置切换至非中文包时才判英文
        if (lastZhAt >= 0) {
          return !(lastOtherAt > lastZhAt + 2000);
        }
        if (lastOtherAt >= 0) {
          return false;
        }
      }
    } catch {}
    return null;
  }

  /**
   * 决定哈基米自身增强面板的显示语言（零劫持、不影响官方 Antigravity 语言）：
   * - 若用户在「哈基米设置 → 外观」显式选择了简体中文或 English，直接遵从；
   * - 默认 auto（跟随官方）：
   *   1) 优先识别官方界面已渲染的导航/侧栏文案（最真实，不受静态 <html lang="en"> 误导）；
   *   2) 其次检查页面实际加载的 /i18n/<locale>.json 资源（兼容 en.json 并发兜底）；
   *   3) 若 <html lang> 明确声明为 zh*，直接判定中文；
   *   4) 兜底读取系统 navigator.language（中文系统默认简体中文）。
   */
  function detectNativeZh() {
    if (currentUiLanguage === 'zh') return true;
    if (currentUiLanguage === 'en') return false;

    const domGuess = detectFromOfficialDom();
    if (typeof domGuess === 'boolean') return domGuess;

    const resGuess = detectFromI18nResources();
    if (typeof resGuess === 'boolean') return resGuess;

    try {
      const docLang = String((document.documentElement && document.documentElement.lang) || '').trim();
      if (/^zh/i.test(docLang)) return true;
    } catch {}

    try {
      const navLang = String((navigator && navigator.language) || '').trim();
      if (navLang) return /^zh/i.test(navLang);
    } catch {}
    return true;
  }

  window.__HAKIMI_DETECT_ZH__ = detectNativeZh;
  window.__HAKIMI_SET_UI_LANGUAGE__ = (mode) => {
    if (VALID_UI_LANGUAGES.has(mode)) {
      currentUiLanguage = mode;
    }
  };

  function mapBrandText(trimmed, mode) {
    const hasGoogle = /^Google\s+/.test(trimmed);
    const baseName = hasGoogle ? trimmed.replace(/^Google\s+/, '') : trimmed;
    if (baseName !== 'Antigravity' && baseName !== '反重力' && baseName !== '哈基米') {
      return null;
    }
    if (mode === 'hidden') return '';
    let targetBase = baseName;
    if (mode === 'english') targetBase = 'Antigravity';
    else if (mode === 'translated') targetBase = '反重力';
    else if (mode === 'hakimi') targetBase = '哈基米';
    return hasGoogle ? `Google ${targetBase}` : targetBase;
  }

  function isTopLeftBrandContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'CODE' || tag === 'PRE' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SCRIPT' || tag === 'STYLE') {
      return false;
    }
    if (el.closest && el.closest(EXCLUDED_CONTAINERS)) return false;
    if (
      (el.getAttribute && (el.getAttribute('data-agy-brand-item') === 'true' || el.getAttribute('data-testid') === 'title-menu-bar-item')) ||
      (el.closest && el.closest('[data-agy-brand-item="true"], [data-testid="title-menu-bar-item"]'))
    ) {
      return true;
    }
    try {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top <= 70 && r.left <= 300) {
        return true;
      }
    } catch {}
    return false;
  }

  function processTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    const parent = node.parentElement;
    if (!parent || !isTopLeftBrandContainer(parent)) return;

    const original = node.nodeValue || '';
    const source = original.trim() || node._hakimiBrandSource || '';
    if (!source) return;
    if (node._hakimiBrandAppliedMode === currentBrandMode && node._hakimiBrandAppliedValue === original) return;

    const mapped = mapBrandText(source, currentBrandMode);
    if (mapped === null) return;

    if (!node._hakimiBrandSource) node._hakimiBrandSource = source;
    const lead = original.match(/^\s*/)[0];
    const trail = original.match(/\s*$/)[0];
    const nextVal = mapped === '' ? '' : (lead + mapped + trail);
    if (node.nodeValue !== nextVal) {
      node.nodeValue = nextVal;
    }
    node._hakimiBrandAppliedMode = currentBrandMode;
    node._hakimiBrandAppliedValue = node.nodeValue;

    const exactItem =
      (parent.getAttribute && (parent.getAttribute('data-agy-brand-item') === 'true' || parent.getAttribute('data-testid') === 'title-menu-bar-item'))
        ? parent
        : (parent.closest ? parent.closest('[data-agy-brand-item="true"], [data-testid="title-menu-bar-item"]') : null);
    if (exactItem && exactItem.setAttribute) {
      try {
        exactItem.setAttribute('data-agy-brand-item', 'true');
        exactItem.style.display = '';
      } catch {}
    }
  }

  function walkElement(rootEl) {
    if (!rootEl || rootEl.nodeType !== 1) return;
    if (rootEl.closest && rootEl.closest(EXCLUDED_CONTAINERS)) return;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      processTextNode(node);
    }
  }

  function applyBrandTitleScan() {
    if (!document.body) return;
    try {
      const candidates = document.querySelectorAll(BRAND_CANDIDATE_SELECTOR);
      for (let i = 0; i < candidates.length; i++) {
        walkElement(candidates[i]);
      }
    } catch {}
  }

  window.__HAKIMI_SET_BRAND_TITLE__ = (mode) => {
    if (VALID_MODES.has(mode)) {
      currentBrandMode = mode;
      applyBrandTitleScan();
    }
  };

  ipcRenderer.on('hakimi:config-changed', (_event, payload) => {
    if (payload && payload.config) {
      window.__HAKIMI_BOOT_INFO__ = {
        ...(window.__HAKIMI_BOOT_INFO__ || {}),
        config: payload.config,
        isRemoteWindow: payload.isRemoteWindow,
      };
      currentBrandMode = resolveBrandMode(payload.config);
      currentUiLanguage = resolveUiLanguage(payload.config);
      applyBrandTitleScan();
    }
  });

  let scanTimer = null;
  function scheduleBrandScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      applyBrandTitleScan();
    }, 120);
  }

  function start() {
    applyBrandTitleScan();
    setTimeout(applyBrandTitleScan, 400);
    setTimeout(applyBrandTitleScan, 1500);
    if (document.body) {
      const obs = new MutationObserver(scheduleBrandScan);
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
