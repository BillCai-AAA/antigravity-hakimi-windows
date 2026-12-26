;(() => {
  'use strict';
  if (!process.isMainFrame || window.location.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
    return;
  }
  if (window.__HAKIMI_SETTINGS_UI_LOADED__) return;
  window.__HAKIMI_SETTINGS_UI_LOADED__ = true;

  const { ipcRenderer } = require('electron');

  const NAV_ATTR = 'data-hakimi-settings-nav';
  const HOST_ID = 'hakimi-settings-panel-host';
  const ACC_QUICK_HOST_ID = 'hakimi-account-quick-switch-host';
  const HIDDEN_ATTR = 'data-hakimi-hidden-sibling';

  const SETTINGS_NAV_KEYWORDS = new Set([
    'general', '通用', '常规',
    'preferences', '偏好设置',
    'permissions', '权限',
    'agent', '智能体',
    'browser', '浏览器',
    'customizations', 'customization', '自定义扩展', '自定义项', '自定义',
    'account', '账户', '账号', 'auth and billing', '身份验证与计费', '身份验证和结算',
    'appearance', '外观', 'theme', '主题',
    'notifications', '通知',
    'terminal', '终端',
    'shortcuts', 'keyboard shortcuts', 'keybindings', '快捷键', '键盘快捷键',
    'privacy', '隐私',
    'advanced', '高级', '高级设置',
    'about', '关于',
    'app', 'application', '应用', '应用设置',
    'plugins', '插件', 'extensions', '扩展插件',
    'automations', '自动化', '自动化操作',
    'models', 'models & usage', '模型', '模型与用量', 'editor', '编辑器',
    'environments', '运行环境', 'voice', '语音', 'import', '导入', 'system', '系统',
  ]);

  const EXCLUDED_SIDEBAR_KEYWORDS = [
    'new chat', 'new conversation', '新建会话', '新建对话', '发起新对话', '新对话',
  ];

  const MODULE_META = [
    {
      key: 'contextMeter',
      zh: { title: '实时上下文监控', desc: '查看上下文占用、输出速率与缓存诊断。原生指示器开启时融入其卡片，关闭时在会话内顶栏显示。' },
      en: { title: 'Context Monitor', desc: 'Track context usage, throughput, and cache diagnostics. Integrates into Context Window when enabled, or floats in active conversations.' },
    },
    {
      key: 'compactButton',
      zh: { title: '一键压缩会话', desc: '提供快捷按钮一键执行官方 /compact 命令。' },
      en: { title: 'Quick Compact', desc: 'Add a quick button to run /compact in the current conversation.' },
    },
    {
      key: 'effortShortcuts',
      zh: { title: '模型与档位快捷键', desc: '使用全局快捷键切换模型与思考档位。' },
      en: { title: 'Model & Effort Shortcuts', desc: 'Switch models and thinking effort with keyboard shortcuts.' },
      subpage: { id: 'shortcuts', zh: '配置', en: 'Configure' },
    },
    {
      key: 'modelVisibility',
      zh: { title: '模型显示管理', desc: '隐藏不常用模型并同步过滤快捷键循环。' },
      en: { title: 'Model Visibility', desc: 'Hide unused models from the picker and shortcut cycle.' },
      subpage: { id: 'model-visibility', zh: '管理', en: 'Manage' },
    },
    {
      key: 'accountSwitcher',
      zh: { title: '多账号切换', desc: '使用 Windows DPAPI 加密保存并冷切换账号，保留界面设置与历史对话。' },
      en: { title: 'Account Switcher', desc: 'Encrypt and cold-switch accounts with Windows DPAPI while keeping settings and history.' },
      subpage: { id: 'accounts', zh: '管理', en: 'Manage' },
    },
    {
      key: 'explorerLocate',
      zh: { title: '资源管理器定位', desc: '在对话中的本地路径与文件链接旁显示定位按钮。' },
      en: { title: 'Reveal in Explorer', desc: 'Show a reveal button beside local paths and file links in conversations.' },
    },
    {
      key: 'codeBlockRunner',
      zh: { title: '代码块一键运行', desc: '在脚本代码块右上角显示运行按钮，执行前经系统原生弹窗完整确认。' },
      en: { title: 'Code Block Runner', desc: 'Run script blocks from conversations after full native confirmation.' },
    },
  ];

  function isZhMode() {
    if (typeof window.__HAKIMI_DETECT_ZH__ === 'function') {
      return window.__HAKIMI_DETECT_ZH__();
    }
    const lang = (document.documentElement && document.documentElement.lang) || (navigator && navigator.language) || '';
    return !lang || /^zh/i.test(lang);
  }

  function tr(zhMode, zhText, enText) {
    return zhMode ? zhText : enText;
  }

  function fmtNum(zhMode, n) {
    return new Intl.NumberFormat(zhMode ? 'zh-CN' : 'en-US').format(Number(n) || 0);
  }

  function formatSourceLabel(zhMode, src) {
    const map = {
      hakimi: tr(zhMode, '哈基米本机', 'Hakimi Local'),
      official: tr(zhMode, '官方 Antigravity', 'Official Antigravity'),
      remoteSsh: tr(zhMode, 'Remote SSH 远端', 'Remote SSH'),
      custom: tr(zhMode, '扩展目录', 'Custom Directories'),
    };
    return map[src?.id] || src?.label || src?.id || '';
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtCompact(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(2).replace(/\.00$/, '') + 'B';
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    if (num >= 1_000) return (num / 1_000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return String(num);
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function normalizeLabel(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function detectDarkTheme() {
    try {
      const rootEl = document.documentElement;
      const themeAttr = (rootEl?.getAttribute('data-theme') || document.body?.getAttribute('data-theme') || '').toLowerCase();
      if (themeAttr.includes('light')) return false;
      if (themeAttr.includes('dark')) return true;
      if (rootEl?.classList?.contains('dark')) return true;
      if (rootEl?.classList?.contains('light')) return false;

      const probeNodes = [
        document.body,
        document.documentElement,
        document.getElementById('root'),
        document.querySelector('main'),
        document.body?.firstElementChild,
      ].filter(Boolean);
      for (const el of probeNodes) {
        const bg = window.getComputedStyle(el).backgroundColor;
        const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m) continue;
        const alpha = m[4] === undefined ? 1 : Number(m[4]);
        if (alpha < 0.1) continue;
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128;
      }
    } catch {}
    return false;
  }

  function eventToCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');

    const code = e.code || '';
    let mainKey = '';
    if (/^Digit([0-9])$/.test(code)) {
      mainKey = code.slice(5);
    } else if (/^Key([A-Z])$/.test(code)) {
      mainKey = code.slice(3);
    } else if (code === 'BracketLeft') {
      mainKey = '[';
    } else if (code === 'BracketRight') {
      mainKey = ']';
    } else if (code === 'Minus') {
      mainKey = '-';
    } else if (code === 'Equal') {
      mainKey = '=';
    } else if (code === 'Comma') {
      mainKey = ',';
    } else if (code === 'Period') {
      mainKey = '.';
    } else if (code === 'Slash') {
      mainKey = '/';
    } else if (code === 'Backslash') {
      mainKey = '\\';
    } else if (code === 'Semicolon') {
      mainKey = ';';
    } else if (code === 'Quote') {
      mainKey = "'";
    } else if (code === 'Backquote') {
      mainKey = '`';
    } else if (/^(ArrowUp|ArrowDown|ArrowLeft|ArrowRight|F\d{1,2}|Home|End|PageUp|PageDown|Tab|Space|Enter|Backspace|Delete|Insert)$/.test(code)) {
      mainKey = code;
    } else {
      const k = e.key || '';
      if (!['Control', 'Alt', 'Shift', 'Meta', 'Dead', 'Process', 'Unidentified'].includes(k)) {
        mainKey = k.length === 1 ? k.toUpperCase() : k;
      }
    }
    if (mainKey) parts.push(mainKey);
    return parts.join('+');
  }

  function findSettingsLayout() {
    const candidates = document.querySelectorAll('nav, [role="tablist"], aside, div');
    let best = null;

    for (const nav of candidates) {
      if (!isVisible(nav)) continue;
      if (nav.id === HOST_ID || nav.closest(`#${HOST_ID}`)) continue;

      const rect = nav.getBoundingClientRect();
      if (rect.width < 100 || rect.width > 360 || rect.height < 140) continue;

      const items = [...nav.querySelectorAll('button, a, [role="tab"], [role="menuitem"]')].filter((el) => {
        if (!isVisible(el)) return false;
        if (el.hasAttribute(NAV_ATTR)) return false;
        const r = el.getBoundingClientRect();
        return r.height >= 20 && r.height <= 64;
      });
      if (items.length < 3 || items.length > 25) continue;

      const labels = items.map((el) => normalizeLabel(el.textContent));
      if (labels.some((l) => EXCLUDED_SIDEBAR_KEYWORDS.some((ex) => l.includes(ex)))) continue;

      let hits = 0;
      for (const label of labels) {
        if (SETTINGS_NAV_KEYWORDS.has(label)) {
          hits++;
          continue;
        }
        const shortLabel = label.replace(/\s+\d+$/, '').trim();
        if (SETTINGS_NAV_KEYWORDS.has(shortLabel)) hits++;
      }
      if (hits < 3) continue;

      let contentPane = null;
      let cur = nav;
      for (let depth = 0; depth < 4 && cur && cur.parentElement; depth++) {
        const parent = cur.parentElement;
        const siblings = [...parent.children].filter((c) => c !== cur && isVisible(c));
        for (const sib of siblings) {
          const sr = sib.getBoundingClientRect();
          if (sr.left >= rect.right - 20 && sr.width >= 260 && sr.height >= 200) {
            contentPane = sib;
            break;
          }
        }
        if (contentPane) break;
        cur = parent;
      }
      if (!contentPane) continue;

      const score = hits * 100 - items.length;
      if (!best || score > best.score || (score === best.score && !nav.contains(best.nav) && best.nav.contains(nav))) {
        best = { nav, items, contentPane, score };
      }
    }
    return best;
  }

  let activeLayout = null;
  let hakimiActive = false;
  let currentSubpage = ''; // '' | 'token-board' | 'shortcuts' | 'model-visibility' | 'accounts'
  let boardReport = null;
  let boardLoading = false;
  let boardRange = '90';
  let boardSource = 'all';
  let quotaSnapshot = null;
  let accountsState = null;
  let renamingAccountId = '';
  let dualUpdateResult = null;
  let cachedBootInfo = null;
  try {
    cachedBootInfo = window.__HAKIMI_BOOT_INFO__ !== undefined
      ? window.__HAKIMI_BOOT_INFO__
      : ipcRenderer.sendSync('hakimi:get-boot-config');
  } catch {}
  const activeTextFlushers = new Set();
  let patchQueue = Promise.resolve();
  let recordingKey = '';
  let activeKeyHandler = null;
  let shortcutSearchQuery = '';
  const DEFAULT_SHORTCUTS = {
    toggleOverlay: 'Alt+Shift+M',
    nextModel: 'Alt+Shift+]',
    prevModel: 'Alt+Shift+[',
    effortUp: 'Alt+Shift+ArrowUp',
    effortDown: 'Alt+Shift+ArrowDown',
  };

  function clearTextFlushers() {
    for (const flusher of [...activeTextFlushers]) {
      try { flusher.cancel?.(); } catch {}
    }
    activeTextFlushers.clear();
  }

  async function flushPendingTextInputs() {
    const tasks = [];
    for (const flusher of [...activeTextFlushers]) {
      try {
        const res = flusher.flush?.();
        if (res && typeof res.then === 'function') tasks.push(res);
      } catch {}
    }
    if (tasks.length) {
      await Promise.allSettled(tasks);
    }
    await patchQueue.catch(() => {});
  }

  function formatComboDisplay(combo) {
    return String(combo || '')
      .split('+')
      .map((p) => {
        if (p === 'ArrowUp') return '↑';
        if (p === 'ArrowDown') return '↓';
        if (p === 'ArrowLeft') return '←';
        if (p === 'ArrowRight') return '→';
        return p;
      })
      .join(' + ');
  }

  function renderSwitch(id, checked, extraAttrs = '') {
    return `<label class="h-switch"><input type="checkbox"${id ? ` id="${id}"` : ''}${extraAttrs ? ' ' + extraAttrs : ''}${checked ? ' checked' : ''} /><span class="h-slider"></span></label>`;
  }

  const CHEVRON_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.25 6.25L8 10L11.75 6.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const TRASH_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.75 4.25H13.25M6 4.25V3C6 2.586 6.336 2.25 6.75 2.25H9.25C9.664 2.25 10 2.586 10 3V4.25M12 4.25L11.45 12.6C11.41 13.25 10.87 13.75 10.22 13.75H5.78C5.13 13.75 4.59 13.25 4.55 12.6L4 4.25M6.75 7V11M9.25 7V11" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const SEARCH_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" stroke-width="1.4"/><path d="M10.8 10.8L13.75 13.75" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

  /**
   * 渲染与原生 Antigravity 一致的胶囊下拉选择器（圆角胶囊触发器 + 浮出圆角卡片菜单 + 选中 ✓）。
   * options: Array<{ value: string, label: string, desc?: string }>
   */
  function renderPillSelect(id, options, selectedValue, extraAttrs = '', disabled = false) {
    const cur = options.find((o) => o.value === selectedValue) || options[0] || { value: '', label: '' };
    const menuItems = options.map((o) => {
      const active = o.value === cur.value;
      return `
        <button type="button" class="select-opt${active ? ' is-selected' : ''}" data-opt-val="${escHtml(o.value)}" role="option" aria-selected="${active}">
          <span class="select-opt-body">
            <span class="select-opt-label">${escHtml(o.label)}</span>
            ${o.desc ? `<span class="select-opt-desc">${escHtml(o.desc)}</span>` : ''}
          </span>
          <span class="select-opt-check">${active ? CHECK_SVG : ''}</span>
        </button>
      `;
    }).join('');
    return `
      <div class="h-select"${id ? ` id="${id}"` : ''}${extraAttrs ? ' ' + extraAttrs : ''} data-value="${escHtml(cur.value)}">
        <button type="button" class="select-trigger" aria-haspopup="listbox" aria-expanded="false"${disabled ? ' disabled' : ''}>
          <span class="select-trigger-text">${escHtml(cur.label)}</span>
          <span class="select-chevron">${CHEVRON_SVG}</span>
        </button>
        <div class="select-menu" role="listbox" hidden>${menuItems}</div>
      </div>
    `;
  }

  let activeSelectCloseHandler = null;
  function clearSelectListeners() {
    if (activeSelectCloseHandler) {
      document.removeEventListener('pointerdown', activeSelectCloseHandler, true);
      window.removeEventListener('keydown', activeSelectCloseHandler, true);
      activeSelectCloseHandler = null;
    }
  }

  function bindPillSelects(shadow, onChangeMap = {}) {
    clearSelectListeners();
    const closeAll = (except) => {
      for (const box of shadow.querySelectorAll('.h-select')) {
        if (box === except) continue;
        const menu = box.querySelector('.select-menu');
        const trig = box.querySelector('.select-trigger');
        if (menu) menu.hidden = true;
        if (trig) trig.setAttribute('aria-expanded', 'false');
      }
    };

    for (const box of shadow.querySelectorAll('.h-select')) {
      const trig = box.querySelector('.select-trigger');
      const menu = box.querySelector('.select-menu');
      if (!trig || !menu) continue;
      trig.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const willOpen = menu.hidden;
        closeAll(willOpen ? box : null);
        menu.hidden = !willOpen;
        trig.setAttribute('aria-expanded', String(willOpen));
      });
      for (const opt of menu.querySelectorAll('.select-opt')) {
        opt.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const val = opt.dataset.optVal || '';
          const lbl = opt.querySelector('.select-opt-label')?.textContent || '';
          box.dataset.value = val;
          const textEl = trig.querySelector('.select-trigger-text');
          if (textEl) textEl.textContent = lbl;
          for (const sib of menu.querySelectorAll('.select-opt')) {
            const isSel = sib === opt;
            sib.classList.toggle('is-selected', isSel);
            sib.setAttribute('aria-selected', String(isSel));
            const chk = sib.querySelector('.select-opt-check');
            if (chk) chk.innerHTML = isSel ? CHECK_SVG : '';
          }
          menu.hidden = true;
          trig.setAttribute('aria-expanded', 'false');
          const key = box.id || box.dataset.selectKey || '';
          const cb = onChangeMap[key] || onChangeMap['*'];
          if (typeof cb === 'function') cb(val, box);
        });
      }
    }

    activeSelectCloseHandler = (e) => {
      if (e.type === 'keydown') {
        if (e.key === 'Escape') closeAll(null);
        return;
      }
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const inside = [...shadow.querySelectorAll('.h-select')].some((box) => path.includes(box));
      if (!inside) closeAll(null);
    };
    document.addEventListener('pointerdown', activeSelectCloseHandler, true);
    window.addEventListener('keydown', activeSelectCloseHandler, true);
  }

  function clearKeyRecorder() {
    recordingKey = '';
    if (activeKeyHandler) {
      window.removeEventListener('keydown', activeKeyHandler, true);
      activeKeyHandler = null;
    }
  }

  function deactivateHakimiPanel(layout) {
    void flushPendingTextInputs();
    clearTextFlushers();
    clearKeyRecorder();
    clearSelectListeners();
    hakimiActive = false;
    currentSubpage = '';
    shortcutSearchQuery = '';
    for (const navBtn of document.querySelectorAll(`[${NAV_ATTR}="true"]`)) {
      navBtn.setAttribute('aria-selected', 'false');
      navBtn.style.background = '';
      navBtn.style.fontWeight = '';
    }
    const host = document.getElementById(HOST_ID);
    if (host) host.hidden = true;
    const scope = (layout && layout.contentPane) || (host && host.parentElement) || document;
    for (const child of scope.querySelectorAll(`[${HIDDEN_ATTR}="1"]`)) {
      child.style.display = child.dataset.hakimiPrevDisplay || '';
      child.removeAttribute(HIDDEN_ATTR);
      delete child.dataset.hakimiPrevDisplay;
    }
  }

  function normalizeCssColor(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'transparent' || s === 'initial' || s === 'inherit' || s === 'none') return '';
    if (/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(s)) return '';
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
      if (CSS.supports('color', s)) return s;
      // 兼容 Tailwind/shadcn 裸 HSL 或 RGB 通道值（例如 "211 61% 47%"）
      if (/^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/.test(s) && CSS.supports('color', `hsl(${s})`)) {
        return `hsl(${s})`;
      }
      if (/^\d+\s+\d+\s+\d+$/.test(s) && CSS.supports('color', `rgb(${s})`)) {
        return `rgb(${s})`;
      }
    }
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s) ? s : '';
  }

  function parseHexRgb(hex) {
    const s = String(hex || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) {
      return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    }
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
    }
    const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
    return null;
  }

  function pickContrastingText(bgColor, fallback = '#ffffff') {
    const rgb = parseHexRgb(bgColor);
    if (!rgb) return fallback;
    const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    return lum > 165 ? '#0a0a0c' : '#ffffff';
  }

  function readRootCssVar(rootStyle, names) {
    if (!rootStyle) return '';
    for (const name of names) {
      const val = normalizeCssColor(rootStyle.getPropertyValue(name));
      if (val) return val;
    }
    return '';
  }

  /**
   * 对齐原生 Appearance（Light Theme / Dark Theme）的 Background / Foreground / Accent 配色：
   * 1) 优先读取页面实时 :root CSS 变量与实际面板计算色；
   * 2) 其次读取主进程同步下来的 config.json customThemeSeedsLight / Dark；
   * 3) 最后回退官方 Default Light (#FFFFFF / #0A0A0C / #2F75C3) 与 Default Dark。
   */
  function resolveNativePalette(dark, officialTheme) {
    const seeds = (officialTheme && (dark ? officialTheme.dark : officialTheme.light)) || {};
    let rootStyle = null;
    try {
      rootStyle = window.getComputedStyle(document.documentElement);
    } catch {}

    let liveBg = readRootCssVar(rootStyle, ['--background', '--color-background', '--bg', '--surface', '--card', '--color-surface']);
    if (!liveBg) {
      for (const el of [activeLayout?.contentPane, document.body, document.documentElement].filter(Boolean)) {
        try {
          const c = normalizeCssColor(window.getComputedStyle(el).backgroundColor);
          if (c) { liveBg = c; break; }
        } catch {}
      }
    }
    let liveFg = readRootCssVar(rootStyle, ['--foreground', '--color-foreground', '--fg', '--text-primary', '--color-text']);
    if (!liveFg) {
      for (const el of [activeLayout?.contentPane, document.body].filter(Boolean)) {
        try {
          const c = normalizeCssColor(window.getComputedStyle(el).color);
          if (c) { liveFg = c; break; }
        } catch {}
      }
    }
    const liveAccent = readRootCssVar(rootStyle, ['--primary', '--color-primary', '--accent-color', '--color-accent', '--brand', '--ring']);
    const liveAccentFg = readRootCssVar(rootStyle, ['--primary-foreground', '--color-primary-foreground']);

    const bg = seeds.background || liveBg || (dark ? '#0d1117' : '#ffffff');
    const fg = seeds.foreground || liveFg || (dark ? '#e6edf3' : '#0a0a0c');
    const accent = seeds.primary || liveAccent || (dark ? '#3b82f6' : '#2f75c3');
    const accentFg = seeds.primaryForeground || liveAccentFg || pickContrastingText(accent, '#ffffff');
    const sig = `${dark ? 'd' : 'l'}|${bg}|${fg}|${accent}|${accentFg}`;
    return { dark, bg, fg, accent, accentFg, sig };
  }

  function buildStyles(palette) {
    const { dark, bg, fg, accent, accentFg } = palette;
    const surface = bg;
    const textPrimary = fg;
    const textMuted = `color-mix(in srgb, ${fg} 56%, ${bg})`;
    const pillBg = `color-mix(in srgb, ${fg} ${dark ? '10%' : '6%'}, ${bg})`;
    const pillHover = `color-mix(in srgb, ${fg} ${dark ? '16%' : '11%'}, ${bg})`;
    const disabledBg = `color-mix(in srgb, ${fg} ${dark ? '6%' : '4%'}, ${bg})`;
    const disabledFg = `color-mix(in srgb, ${fg} 34%, ${bg})`;
    const borderHair = `color-mix(in srgb, ${fg} ${dark ? '13%' : '10%'}, transparent)`;
    const borderStrong = `color-mix(in srgb, ${fg} ${dark ? '18%' : '14%'}, transparent)`;
    const dividerHair = `color-mix(in srgb, ${fg} ${dark ? '10%' : '8%'}, transparent)`;
    const inputBg = `color-mix(in srgb, ${fg} ${dark ? '8%' : '5%'}, ${bg})`;
    const switchOff = `color-mix(in srgb, ${fg} ${dark ? '26%' : '18%'}, ${bg})`;
    const accentHover = `color-mix(in srgb, ${accent} 86%, ${fg})`;
    const accentSoft = `color-mix(in srgb, ${accent} ${dark ? '20%' : '13%'}, ${bg})`;
    const accentBorder = `color-mix(in srgb, ${accent} 38%, transparent)`;
    const menuBg = dark ? `color-mix(in srgb, ${bg} 92%, #ffffff)` : bg;

    return `
      :host {
        display: block;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        font: 13.5px/1.5 "Segoe UI", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
        color: ${textPrimary};
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .wrap {
        max-width: 740px;
        margin: 0 auto;
        padding: 26px 52px 52px 28px;
      }
      .sub-nav {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 10px;
      }
      .back-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 10px;
        margin-left: -10px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: ${textMuted};
        font: 13px/1 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        cursor: pointer;
      }
      .back-btn:hover {
        background: ${pillBg};
        color: ${textPrimary};
      }
      .top-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        margin-bottom: 20px;
      }
      .top-header h1 {
        margin: 0;
        font-size: 22px;
        font-weight: 600;
        letter-spacing: -0.01em;
      }
      .subtitle {
        margin: 4px 0 0;
        font-size: 13px;
        color: ${textMuted};
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        padding: 2px 10px;
        border-radius: 999px;
        background: ${pillBg};
        color: ${textMuted};
        white-space: nowrap;
      }
      .sec-title {
        margin: 22px 0 8px 2px;
        font-size: 13.5px;
        font-weight: 600;
        color: ${textPrimary};
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .sec-title:first-of-type { margin-top: 8px; }
      .card {
        position: relative;
        border: 1px solid ${borderHair};
        border-radius: 14px;
        padding: 0;
        margin-bottom: 6px;
        background: ${surface};
      }
      .card-pad {
        padding: 16px 18px;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 14px 18px;
        border-top: 1px solid ${dividerHair};
      }
      .row:first-child, .field-col:first-child { border-top: none; }
      .row-info { flex: 1; min-width: 0; }
      .row-label {
        font-size: 13.5px;
        font-weight: 500;
        color: ${textPrimary};
      }
      .row-desc {
        font-size: 12.5px;
        color: ${textMuted};
        margin-top: 2px;
        line-height: 1.45;
      }
      .row-actions {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        flex-shrink: 0;
      }
      .tag {
        display: inline-flex;
        align-items: center;
        font-size: 11px;
        font-weight: 500;
        padding: 1px 8px;
        margin-left: 8px;
        border-radius: 999px;
        background: ${pillBg};
        color: ${textMuted};
      }
      .tag-ready {
        background: ${accentSoft};
        color: ${accent};
      }

      /* 原生风格滑块开关 */
      .h-switch {
        position: relative;
        display: inline-flex;
        align-items: center;
        width: 38px;
        height: 22px;
        flex-shrink: 0;
        cursor: pointer;
      }
      .h-switch input {
        position: absolute;
        opacity: 0;
        width: 0;
        height: 0;
        margin: 0;
      }
      .h-slider {
        position: absolute;
        inset: 0;
        border-radius: 999px;
        background: ${switchOff};
        transition: background-color 0.18s ease;
      }
      .h-slider::before {
        content: '';
        position: absolute;
        left: 2px;
        top: 2px;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: #ffffff;
        box-shadow: 0 1px 3px rgba(0,0,0,0.22);
        transition: transform 0.18s ease;
      }
      .h-switch input:checked + .h-slider {
        background: ${accent};
      }
      .h-switch input:checked + .h-slider::before {
        transform: translateX(16px);
      }
      .h-switch input:focus-visible + .h-slider {
        outline: 2px solid ${accent};
        outline-offset: 2px;
      }
      .h-switch input:disabled + .h-slider {
        opacity: 0.45;
        cursor: not-allowed;
      }

      /* 原生风格胶囊下拉选择器 */
      .h-select {
        position: relative;
        display: inline-block;
        flex-shrink: 0;
      }
      .select-trigger {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        height: 32px;
        min-width: 108px;
        max-width: 240px;
        padding: 0 12px 0 14px;
        border: none;
        border-radius: 999px;
        background: ${pillBg};
        color: ${textPrimary};
        font: 13px/1 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.15s ease;
      }
      .select-trigger:hover:not(:disabled) { background: ${pillHover}; }
      .select-trigger:disabled {
        background: ${disabledBg};
        color: ${disabledFg};
        cursor: not-allowed;
      }
      .select-trigger-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .select-chevron {
        display: inline-flex;
        align-items: center;
        color: ${textMuted};
        flex-shrink: 0;
      }
      .select-menu {
        position: absolute;
        top: calc(100% + 6px);
        right: 0;
        min-width: 210px;
        max-width: 300px;
        max-height: 280px;
        overflow-y: auto;
        z-index: 60;
        padding: 6px;
        border-radius: 14px;
        border: 1px solid ${borderHair};
        background: ${menuBg};
        box-shadow: 0 12px 32px ${dark ? 'rgba(0,0,0,0.52)' : 'rgba(15,23,42,0.14)'};
      }
      .select-opt {
        appearance: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        padding: 8px 11px;
        border: none;
        border-radius: 10px;
        background: transparent;
        color: ${textPrimary};
        text-align: left;
        cursor: pointer;
        height: auto;
      }
      .select-opt:hover, .select-opt.is-selected {
        background: ${pillBg};
      }
      .select-opt-body {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
      }
      .select-opt-label {
        font-size: 13px;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .select-opt-desc {
        font-size: 11.5px;
        color: ${textMuted};
        line-height: 1.35;
      }
      .select-opt-check {
        display: inline-flex;
        align-items: center;
        color: ${textPrimary};
        flex-shrink: 0;
        width: 16px;
      }

      /* 原生风格输入框与搜索栏 */
      input[type="text"], input[type="number"] {
        height: 34px;
        padding: 0 12px;
        border-radius: 10px;
        border: 1px solid ${borderHair};
        background: ${inputBg};
        color: inherit;
        font: 13px/1.4 "Segoe UI", "Microsoft YaHei UI", sans-serif;
      }
      input[type="text"] { width: 100%; max-width: 360px; }
      input[type="text"]:focus, input[type="number"]:focus {
        outline: 2px solid ${accent};
        outline-offset: 0;
        background: ${surface};
      }
      input[type="text"]:disabled, input[type="number"]:disabled {
        background: ${disabledBg};
        color: ${disabledFg};
        cursor: not-allowed;
      }
      input[type="text"].is-invalid {
        border-color: ${dark ? '#f87171' : '#dc2626'};
      }
      .field-msg {
        font-size: 12px;
        line-height: 1.45;
        color: ${textMuted};
      }
      .field-msg.is-error {
        color: ${dark ? '#f87171' : '#dc2626'};
      }
      .search-box {
        position: relative;
        margin-bottom: 18px;
      }
      .search-box .search-icon {
        position: absolute;
        left: 13px;
        top: 50%;
        transform: translateY(-50%);
        color: ${textMuted};
        display: inline-flex;
        pointer-events: none;
      }
      .search-box input {
        width: 100%;
        max-width: 100%;
        height: 38px;
        padding-left: 36px;
        border-radius: 10px;
        border: 1px solid ${borderHair};
        background: ${inputBg};
      }

      .field-col {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 14px 18px;
        border-top: 1px solid ${dividerHair};
      }
      .field-col input[type="text"] { max-width: 100%; }

      /* 原生风格胶囊按钮体系（普通 / 主色 / 不可用，严格对齐主题 Accent & Background） */
      button {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 32px;
        padding: 0 14px;
        border: none;
        border-radius: 999px;
        background: ${pillBg};
        color: ${textPrimary};
        font: 13px/1 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease, color 0.15s ease;
      }
      button:hover:not(:disabled) { background: ${pillHover}; }
      button:disabled {
        background: ${disabledBg};
        color: ${disabledFg};
        cursor: not-allowed;
      }
      button.primary {
        background: ${accent};
        color: ${accentFg};
      }
      button.primary:hover:not(:disabled) { background: ${accentHover}; }
      button.primary:disabled {
        background: ${disabledBg};
        color: ${disabledFg};
      }
      button.warn-btn {
        background: ${accentSoft};
        color: ${accent};
      }
      button.warn-btn:hover:not(:disabled) {
        background: ${accent};
        color: ${accentFg};
      }

      /* 原生快捷键胶囊键帽与清空图标按钮（inline-flex 确保 button 与 span 均严格垂直居中） */
      .key-cell {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .key-pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 30px;
        padding: 0 13px;
        border-radius: 999px;
        border: 1px solid ${borderStrong};
        background: ${surface};
        color: ${textPrimary};
        font: 12.5px/1 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        font-weight: 500;
        white-space: nowrap;
      }
      .key-pill:hover:not(:disabled) {
        background: ${pillBg};
      }
      .key-pill.is-recording {
        border-color: ${accent};
        background: ${accentSoft};
        color: ${accent};
      }
      .icon-btn {
        width: 28px;
        height: 28px;
        padding: 0;
        border-radius: 999px;
        background: transparent;
        color: ${textMuted};
      }
      .icon-btn:hover:not(:disabled) {
        background: ${pillBg};
        color: ${textPrimary};
      }
      .icon-btn:disabled {
        background: transparent;
        color: ${disabledFg};
      }

      .dir-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
      .dir-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 12px;
        border-radius: 10px;
        background: ${inputBg};
        border: 1px solid ${dividerHair};
        font-size: 12.5px;
      }
      .dir-item span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .actions-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-top: 22px;
      }
      .btn-group { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .banner {
        margin-bottom: 16px;
        padding: 10px 14px;
        border-radius: 12px;
        font-size: 12.5px;
        border: 1px solid ${accentBorder};
        background: ${accentSoft};
        color: ${textPrimary};
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      /* Token 看板次级页：分段胶囊控件 + 卡片 */
      .board-toolbar {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: center;
        gap: 10px;
        margin-bottom: 14px;
      }
      .filter-row {
        display: inline-flex;
        align-items: center;
        gap: 8px;
      }
      .seg-group {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 3px;
        border-radius: 999px;
        background: ${pillBg};
      }
      .seg-btn {
        height: 26px;
        padding: 0 12px;
        border-radius: 999px;
        background: transparent;
        color: ${textMuted};
        font-size: 12px;
        font-weight: 500;
      }
      .seg-btn:hover:not(:disabled) {
        background: transparent;
        color: ${textPrimary};
      }
      .seg-btn[aria-pressed="true"] {
        background: ${surface};
        color: ${textPrimary};
        box-shadow: 0 1px 3px rgba(0,0,0,0.1);
      }
      .kpi-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 10px;
        margin-bottom: 14px;
      }
      .kpi-card {
        border: 1px solid ${borderHair};
        background: ${surface};
        border-radius: 14px;
        padding: 12px 14px;
      }
      .kpi-label { font-size: 11.5px; color: ${textMuted}; }
      .kpi-value { font-size: 18px; font-weight: 650; margin-top: 2px; font-variant-numeric: tabular-nums; }
      .kpi-sub { font-size: 11px; color: ${textMuted}; margin-top: 2px; }
      .heatmap-wrap { overflow-x: auto; padding-bottom: 4px; }
      .heatmap-grid {
        display: grid;
        grid-template-rows: repeat(7, 11px);
        grid-auto-flow: column;
        grid-auto-columns: 11px;
        gap: 3px;
        width: max-content;
      }
      .hm-cell {
        width: 11px;
        height: 11px;
        border-radius: 2px;
        background: ${dark ? '#1f242c' : '#ebedf0'};
      }
      .hm-cell.l1 { background: ${dark ? '#0e4429' : '#9be9a8'}; }
      .hm-cell.l2 { background: ${dark ? '#006d32' : '#40c463'}; }
      .hm-cell.l3 { background: ${dark ? '#26a641' : '#30a14e'}; }
      .hm-cell.l4 { background: ${dark ? '#39d353' : '#216e39'}; }
      .bars-chart {
        display: flex;
        align-items: flex-end;
        gap: 4px;
        height: 104px;
        padding-top: 8px;
        border-bottom: 1px solid ${dividerHair};
      }
      .bar-col { flex: 1; min-width: 0; height: 100%; display: flex; align-items: flex-end; }
      .bar-stick { width: 100%; border-radius: 3px 3px 0 0; background: ${accent}; }
      .chart-tip {
        position: absolute;
        z-index: 30;
        pointer-events: none;
        padding: 5px 9px;
        border-radius: 8px;
        font-size: 11.5px;
        line-height: 1.4;
        width: max-content;
        max-width: calc(100% - 16px);
        white-space: normal;
        word-break: break-word;
        background: ${dark ? 'rgba(13,17,23,0.96)' : 'rgba(15,23,42,0.92)'};
        color: #f8fafc;
        border: 1px solid rgba(148,163,184,0.28);
        box-shadow: 0 6px 18px rgba(0,0,0,0.28);
      }
      .model-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
      .model-table th, .model-table td {
        text-align: left;
        padding: 9px 10px;
        border-bottom: 1px solid ${dividerHair};
      }
      .model-table tr:last-child td { border-bottom: none; }
      .model-table th { color: ${textMuted}; font-weight: 500; font-size: 12px; }
      .model-table td.num, .model-table th.num { text-align: right; font-variant-numeric: tabular-nums; }
      .share-bar {
        display: inline-block;
        width: 58px;
        height: 6px;
        border-radius: 999px;
        background: ${pillBg};
        overflow: hidden;
        vertical-align: middle;
        margin-right: 6px;
      }
      .share-bar i { display: block; height: 100%; background: ${accent}; }
      .mono { font-variant-numeric: tabular-nums; font-weight: 550; }
      .muted { color: ${textMuted}; font-size: 12px; }
    `;
  }

  const shadowSheetMap = new WeakMap();
  function applyShadowCss(shadow, palette, cssBuilder) {
    let entry = shadowSheetMap.get(shadow);
    if (!entry) {
      entry = { sheet: new CSSStyleSheet(), sig: null };
      shadowSheetMap.set(shadow, entry);
    }
    if (entry.sig !== palette.sig) {
      entry.sheet.replaceSync(cssBuilder(palette));
      entry.sig = palette.sig;
    }
    if (shadow.adoptedStyleSheets[0] !== entry.sheet) {
      shadow.adoptedStyleSheets = [entry.sheet];
    }
  }

  function renderPanel(shadow, state) {
    clearTextFlushers();
    clearKeyRecorder();
    clearSelectListeners();
    const dark = detectDarkTheme();
    const palette = resolveNativePalette(dark, state && state.officialTheme);
    applyShadowCss(shadow, palette, buildStyles);

    const goHome = async () => {
      currentSubpage = '';
      const latest = await ipcRenderer.invoke('hakimi:get-state').catch(() => state);
      renderPanel(shadow, latest);
    };

    const openSubpage = async (pageId) => {
      await flushPendingTextInputs();
      currentSubpage = pageId;
      if (pageId === 'token-board') {
        renderTokenBoardSubpage(shadow, state, goHome);
        if (!boardReport && !boardLoading) {
          boardLoading = true;
          renderTokenBoardSubpage(shadow, state, goHome);
          try {
            boardReport = await ipcRenderer.invoke('hakimi-win:usage');
          } catch {
            boardReport = null;
          } finally {
            boardLoading = false;
            if (currentSubpage === 'token-board') renderTokenBoardSubpage(shadow, state, goHome);
          }
        }
        return;
      }
      if (pageId === 'accounts') {
        accountsState = await ipcRenderer.invoke('hakimi:accounts-list').catch(() => ({ activeId: '', accounts: [], lastError: '' }));
        const latest = await ipcRenderer.invoke('hakimi:get-state').catch(() => state);
        renderAccountsSubpage(shadow, latest, goHome);
        return;
      }
      if (pageId === 'shortcuts' || pageId === 'model-visibility') {
        if (!quotaSnapshot) {
          quotaSnapshot = await ipcRenderer.invoke('hakimi:quota-snapshot').catch(() => null);
        }
        const latest = await ipcRenderer.invoke('hakimi:get-state').catch(() => state);
        if (pageId === 'shortcuts') renderShortcutsSubpage(shadow, latest, goHome);
        else renderVisibilitySubpage(shadow, latest, goHome);
      }
    };

    if (currentSubpage === 'token-board') {
      renderTokenBoardSubpage(shadow, state, goHome);
      return;
    }
    if (currentSubpage === 'accounts') {
      renderAccountsSubpage(shadow, state, goHome);
      return;
    }
    if (currentSubpage === 'shortcuts') {
      renderShortcutsSubpage(shadow, state, goHome);
      return;
    }
    if (currentSubpage === 'model-visibility') {
      renderVisibilitySubpage(shadow, state, goHome);
      return;
    }

    renderMainSettings(shadow, state, openSubpage);
  }

  /* ---------------- 次级页面 1：Token 看板（带 ← 返回 & 下拉来源筛选） ---------------- */

  function renderTokenBoardSubpage(shadow, state, goHome) {
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    const refreshBoard = async () => {
      boardLoading = true;
      renderTokenBoardSubpage(shadow, state, goHome);
      try {
        boardReport = await ipcRenderer.invoke('hakimi-win:usage');
      } catch {
        boardReport = null;
      } finally {
        boardLoading = false;
        if (currentSubpage === 'token-board') renderTokenBoardSubpage(shadow, state, goHome);
      }
    };

    if (boardLoading || !boardReport) {
      shadow.innerHTML = `
        <div class="wrap">
          <div class="sub-nav">
            <button type="button" class="back-btn" id="sub-back">${t('← 返回', '← Back')}</button>
          </div>
          <div class="top-header">
            <div>
              <h1>${t('Token 看板', 'Token Dashboard')}</h1>
              <p class="subtitle">${t('按来源和时间查看 Token 消耗热力图与模型速率。', 'View token heatmaps and model throughput by source and time range.')}</p>
            </div>
          </div>
          <div class="card muted" style="padding:36px 16px;text-align:center;">
            ${boardLoading ? t('正在汇总 Token 历史记录…', 'Loading token usage history…') : t('暂无统计数据。', 'No usage data available.')}
          </div>
        </div>
      `;
      shadow.getElementById('sub-back').addEventListener('click', () => void goHome());
      return;
    }

    const report = boardReport;
    const sourceEntries = Object.values(report.bySource || {});
    if (boardSource !== 'all' && !report.bySource?.[boardSource]) {
      boardSource = 'all';
    }

    const rangeDays = Number(boardRange) || 90;
    const slice = (report.daily365 || []).slice(-rangeDays);
    const rows = slice.map((d) => {
      if (boardSource === 'all') {
        return { day: d.day, input: d.input, output: d.output, cache: d.cache, calls: d.calls };
      }
      const sub = d.bySource?.[boardSource];
      return sub ? { day: d.day, ...sub } : { day: d.day, input: 0, output: 0, cache: 0, calls: 0 };
    });

    const sum = rows.reduce(
      (acc, r) => ({
        input: acc.input + r.input,
        output: acc.output + r.output,
        cache: acc.cache + r.cache,
        calls: acc.calls + r.calls,
      }),
      { input: 0, output: 0, cache: 0, calls: 0 }
    );
    const grandTotal = sum.input + sum.output + sum.cache;
    const avgCacheRate = sum.input + sum.cache > 0
      ? ((sum.cache / (sum.input + sum.cache)) * 100).toFixed(1) + '%'
      : '—';

    const sourceOpts = [
      { value: 'all', label: t(`全部来源 (${report.conversations || 0})`, `All Sources (${report.conversations || 0})`) },
      ...sourceEntries.map((s) => ({
        value: String(s.id),
        label: `${formatSourceLabel(zh, s)} (${s.conversations})`,
      })),
    ];

    const rangeTabsHtml = [
      { k: '7', label: t('近 7 天', '7d') },
      { k: '28', label: t('近 4 周', '4w') },
      { k: '90', label: t('近 90 天', '90d') },
      { k: '365', label: t('近 365 天', '365d') },
    ]
      .map((r) => `<button type="button" class="seg-btn" data-range="${r.k}" aria-pressed="${boardRange === r.k}">${r.label}</button>`)
      .join('');

    const volumes = rows.map((r) => r.input + r.output + r.cache);
    const maxVol = Math.max(1, ...volumes);
    const makeDayTip = (r, v) =>
      zh
        ? `${r.day} · 总 ${fmtNum(zh, v)}（入 ${fmtCompact(r.input)} / 出 ${fmtCompact(r.output)} / 缓存 ${fmtCompact(r.cache)} · ${r.calls} 次）`
        : `${r.day} · Total ${fmtNum(zh, v)} (In ${fmtCompact(r.input)} / Out ${fmtCompact(r.output)} / Cache ${fmtCompact(r.cache)} · ${r.calls} calls)`;

    let chartHtml = '';
    if (rangeDays >= 90) {
      const cells = rows.map((r, idx) => {
        const v = volumes[idx];
        const ratio = v / maxVol;
        const lv = v === 0 ? '' : ratio > 0.75 ? ' l4' : ratio > 0.45 ? ' l3' : ratio > 0.15 ? ' l2' : ' l1';
        return `<div class="hm-cell${lv}" data-tip="${escHtml(makeDayTip(r, v))}"></div>`;
      }).join('');
      chartHtml = `
        <div class="heatmap-wrap"><div class="heatmap-grid">${cells}</div></div>
        <div style="display:flex;justify-content:space-between;margin-top:6px;" class="muted">
          <span>${escHtml(rows[0]?.day || '')}</span>
          <span>${t('颜色越深代表当日消耗越高', 'Darker cells indicate higher daily token usage')}</span>
          <span>${escHtml(rows[rows.length - 1]?.day || '')}</span>
        </div>
      `;
    } else {
      const bars = rows.map((r, idx) => {
        const v = volumes[idx];
        const h = v > 0 ? Math.max(4, Math.round((v / maxVol) * 100)) : 2;
        return `<div class="bar-col" data-tip="${escHtml(makeDayTip(r, v))}"><div class="bar-stick" style="height:${h}%;opacity:${v > 0 ? 1 : 0.2}"></div></div>`;
      }).join('');
      chartHtml = `
        <div class="bars-chart">${bars}</div>
        <div style="display:flex;justify-content:space-between;margin-top:6px;" class="muted">
          <span>${escHtml(rows[0]?.day || '')}</span>
          <span>${t(`近 ${rangeDays} 天趋势`, `Last ${rangeDays} days`)}</span>
          <span>${escHtml(rows[rows.length - 1]?.day || '')}</span>
        </div>
      `;
    }

    const filteredModels = (report.models || [])
      .map((m) => {
        if (boardSource === 'all') {
          return {
            model: m.model,
            input: m.input || 0,
            output: m.output || 0,
            cache: m.cache || 0,
            calls: m.calls || 0,
            cacheHitRate: m.cacheHitRate || 0,
            medianOutputTps: m.medianOutputTps || 0,
          };
        }
        const sub = m.bySource && m.bySource[boardSource];
        if (!sub) return null;
        return {
          model: m.model,
          input: sub.input || 0,
          output: sub.output || 0,
          cache: sub.cache || 0,
          calls: sub.calls || 0,
          cacheHitRate: sub.cacheHitRate || 0,
          medianOutputTps: sub.medianOutputTps || 0,
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.input + b.output + b.cache) - (a.input + a.output + a.cache));
    const totalModelTokens = Math.max(1, filteredModels.reduce((a, m) => a + m.input + m.output + m.cache, 0));
    const modelsHtml = filteredModels.length
      ? `<table class="model-table">
          <thead>
            <tr>
              <th>${t('模型', 'Model')}</th>
              <th class="num">${t('总 Token / 占比', 'Tokens / Share')}</th>
              <th class="num">${t('调用次数', 'Calls')}</th>
              <th class="num">${t('缓存命中率', 'Cache Hit')}</th>
              <th class="num">${t('输出速率', 'Median Speed')}</th>
            </tr>
          </thead>
          <tbody>
            ${filteredModels.slice(0, 15).map((m) => {
              const mv = m.input + m.output + m.cache;
              const share = Math.round((mv / totalModelTokens) * 1000) / 10;
              const displayName = m.model === 'unknown' ? t('其他', 'Other') : m.model;
              return `<tr>
                <td class="mono">${escHtml(displayName)}</td>
                <td class="num"><span class="share-bar"><i style="width:${Math.max(2, share)}%"></i></span>${fmtCompact(mv)} (${share}%)</td>
                <td class="num">${fmtNum(zh, m.calls)}</td>
                <td class="num">${m.cacheHitRate}%</td>
                <td class="num">${m.medianOutputTps > 0 ? `${m.medianOutputTps} tok/s` : '—'}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>`
      : `<div class="muted">${t('当前来源下暂无模型用量数据。', 'No per-model usage data for this source.')}</div>`;

    shadow.innerHTML = `
      <div class="wrap">
        <div class="sub-nav">
          <button type="button" class="back-btn" id="sub-back">${t('← 返回', '← Back')}</button>
          <button type="button" id="board-refresh">${t('刷新', 'Refresh')}</button>
        </div>
        <div class="top-header">
          <div>
            <h1>${t('Token 看板', 'Token Dashboard')}</h1>
            <p class="subtitle">${t('按来源和时间查看 Token 消耗热力图与模型速率。', 'View token heatmaps and model throughput by source and time range.')}</p>
          </div>
        </div>

        <div class="board-toolbar">
          <div class="filter-row">
            <span class="muted">${t('来源', 'Source')}</span>
            ${renderPillSelect('board-source', sourceOpts, boardSource)}
          </div>
          <div class="seg-group">${rangeTabsHtml}</div>
        </div>

        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">${t('区间总 Token', 'Total Tokens')}</div>
            <div class="kpi-value">${fmtCompact(grandTotal)}</div>
            <div class="kpi-sub">${t(`${fmtNum(zh, sum.calls)} 次调用`, `${fmtNum(zh, sum.calls)} calls`)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">${t('非缓存输入', 'Uncached Input')}</div>
            <div class="kpi-value">${fmtCompact(sum.input)}</div>
            <div class="kpi-sub">${t('新增上下文', 'New context')}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">${t('模型输出', 'Output')}</div>
            <div class="kpi-value">${fmtCompact(sum.output)}</div>
            <div class="kpi-sub">${t('生成内容', 'Generated')}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">${t('缓存读取', 'Cache Read')}</div>
            <div class="kpi-value">${fmtCompact(sum.cache)}</div>
            <div class="kpi-sub">${t(`命中率 ${avgCacheRate}`, `Hit rate ${avgCacheRate}`)}</div>
          </div>
        </div>

        <h2 class="sec-title">${rangeDays >= 90 ? t('Token 消耗热力图', 'Token Heatmap') : t('每日 Token 趋势', 'Daily Usage')}</h2>
        <section class="card card-pad" id="board-chart-card">
          ${chartHtml}
          <div id="chart-tip" class="chart-tip" hidden></div>
        </section>

        <h2 class="sec-title">${t('模型用量与速率（全量）', 'Models & Throughput (All Time)')}<span class="muted" style="font-weight:400;">${t('有效样本中位数', 'Median speed')}</span></h2>
        <section class="card card-pad">
          ${modelsHtml}
        </section>
      </div>
    `;

    shadow.getElementById('sub-back').addEventListener('click', () => void goHome());
    shadow.getElementById('board-refresh').addEventListener('click', () => void refreshBoard());
    bindPillSelects(shadow, {
      'board-source': (val) => {
        boardSource = val;
        renderTokenBoardSubpage(shadow, state, goHome);
      },
    });
    for (const btn of shadow.querySelectorAll('[data-range]')) {
      btn.addEventListener('click', () => {
        boardRange = btn.dataset.range;
        renderTokenBoardSubpage(shadow, state, goHome);
      });
    }

    // 0 延迟自定义瞬时悬浮提示（相对图表卡片局部定位，免疫官方弹窗 transform / overflow 漂移）
    const chartCard = shadow.getElementById('board-chart-card');
    const tipEl = shadow.getElementById('chart-tip');
    if (chartCard && tipEl) {
      chartCard.addEventListener('mousemove', (e) => {
        const t = e.target && e.target.closest && e.target.closest('[data-tip]');
        if (!t) {
          tipEl.hidden = true;
          return;
        }
        tipEl.textContent = t.dataset.tip;
        tipEl.hidden = false;
        const pad = 8;
        const cardRect = chartCard.getBoundingClientRect();
        const relX = e.clientX - cardRect.left;
        const relY = e.clientY - cardRect.top;
        const tw = tipEl.offsetWidth || 220;
        const th = tipEl.offsetHeight || 28;
        const maxLeft = Math.max(pad, cardRect.width - tw - pad);
        const left = Math.min(maxLeft, Math.max(pad, relX - tw / 2));
        const top = relY - th - 10 >= pad ? relY - th - 10 : relY + 14;
        tipEl.style.left = Math.round(left) + 'px';
        tipEl.style.top = Math.round(top) + 'px';
      });
      chartCard.addEventListener('mouseleave', () => { tipEl.hidden = true; });
    }
  }

  /* ---------------- 次级页面 2：快捷键配置（带 ← 返回） ---------------- */

  function renderShortcutsSubpage(shadow, state, goHome) {
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    const quota = state.config.quota || {};
    const sc = quota.shortcuts || {};
    const allModels = [...new Set((quotaSnapshot?.models || []).map((m) => m.label).filter(Boolean))];
    const q = shortcutSearchQuery.trim().toLowerCase();

    const items = [
      { k: 'toggleOverlay', label: t('打开 / 关闭速切面板', 'Toggle quick switcher'), val: sc.toggleOverlay || DEFAULT_SHORTCUTS.toggleOverlay, def: DEFAULT_SHORTCUTS.toggleOverlay },
      { k: 'nextModel', label: t('下一个可见模型', 'Next visible model'), val: sc.nextModel || DEFAULT_SHORTCUTS.nextModel, def: DEFAULT_SHORTCUTS.nextModel },
      { k: 'prevModel', label: t('上一个可见模型', 'Previous visible model'), val: sc.prevModel || DEFAULT_SHORTCUTS.prevModel, def: DEFAULT_SHORTCUTS.prevModel },
      { k: 'effortUp', label: t('提高思考档位', 'Increase effort level'), val: sc.effortUp || DEFAULT_SHORTCUTS.effortUp, def: DEFAULT_SHORTCUTS.effortUp },
      { k: 'effortDown', label: t('降低思考档位', 'Decrease effort level'), val: sc.effortDown || DEFAULT_SHORTCUTS.effortDown, def: DEFAULT_SHORTCUTS.effortDown },
    ].filter((it) => !q || it.label.toLowerCase().includes(q) || it.val.toLowerCase().includes(q));

    const directSlots = ['1', '2', '3', '4', '5'].filter((slot) => {
      if (!q) return true;
      const cur = (sc.directModels && sc.directModels[slot]) || '';
      return `alt+shift+${slot}`.includes(q) || cur.toLowerCase().includes(q) || t('直达模型', 'direct model').toLowerCase().includes(q);
    });

    const directRows = directSlots.map((slot) => {
      const cur = (sc.directModels && sc.directModels[slot]) || '';
      const opts = [
        { value: '', label: t(`自动（第 ${slot} 个）`, `Auto (#${slot})`) },
        ...allModels.map((m) => ({ value: m, label: m })),
      ];
      return `
        <div class="row">
          <div class="row-info">
            <div class="row-label" style="display:flex;align-items:center;gap:10px;">
              <span class="key-pill" style="cursor:default;pointer-events:none;">Alt + Shift + ${slot}</span>
              <span>${t('直达模型', 'Direct model')}</span>
            </div>
          </div>
          ${renderPillSelect('', opts, cur, `data-select-key="slot-${slot}" data-slot="${slot}"`)}
        </div>
      `;
    }).join('');

    const coreRowsHtml = items.length
      ? items.map((it) => {
          const isDefault = it.val === it.def;
          const isRec = recordingKey === it.k;
          return `
            <div class="row">
              <div class="row-info"><div class="row-label">${escHtml(it.label)}</div></div>
              <div class="key-cell">
                <button type="button" class="key-pill${isRec ? ' is-recording' : ''}" data-rec="${it.k}">
                  ${isRec ? t('请按下组合键…', 'Press keys…') : escHtml(formatComboDisplay(it.val))}
                </button>
                <button type="button" class="icon-btn" data-reset-key="${it.k}" ${isDefault ? 'disabled' : ''} title="${t('恢复默认', 'Reset to default')}">${TRASH_SVG}</button>
              </div>
            </div>
          `;
        }).join('')
      : `<div class="row"><div class="muted">${t('无匹配快捷键。', 'No matching shortcuts.')}</div></div>`;

    shadow.innerHTML = `
      <div class="wrap">
        <div class="sub-nav">
          <button type="button" class="back-btn" id="sub-back">${t('← 返回', '← Back')}</button>
        </div>
        <div class="top-header">
          <div>
            <h1>${t('快捷键', 'Shortcuts')}</h1>
            <p class="subtitle">${t('用于快速切换模型与思考档位的键盘快捷键。点击按键录制，按 Esc 取消。', 'Keyboard shortcuts for switching models and thinking effort. Click a keycap to record.')}</p>
          </div>
        </div>

        <div class="search-box">
          <span class="search-icon">${SEARCH_SVG}</span>
          <input id="sc-search" type="text" placeholder="${t('搜索快捷键…', 'Search shortcuts…')}" value="${escHtml(shortcutSearchQuery)}" />
        </div>

        <h2 class="sec-title">${t('模型与档位', 'Models & Effort')}</h2>
        <section class="card">
          ${coreRowsHtml}
        </section>

        ${directRows ? `
          <h2 class="sec-title">${t('数字键直达', 'Direct Model Slots')}</h2>
          <section class="card">
            ${directRows}
          </section>
        ` : ''}
      </div>
    `;

    shadow.getElementById('sub-back').addEventListener('click', () => {
      shortcutSearchQuery = '';
      void goHome();
    });

    const searchInput = shadow.getElementById('sc-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const pos = e.target.selectionStart;
        shortcutSearchQuery = e.target.value;
        renderShortcutsSubpage(shadow, state, goHome);
        const nextInp = shadow.getElementById('sc-search');
        if (nextInp) {
          nextInp.focus();
          try { nextInp.setSelectionRange(pos, pos); } catch {}
        }
      });
    }

    for (const btn of shadow.querySelectorAll('[data-rec]')) {
      btn.addEventListener('click', () => {
        clearKeyRecorder();
        recordingKey = btn.dataset.rec;
        renderShortcutsSubpage(shadow, state, goHome);
        activeKeyHandler = async (e) => {
          if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            clearKeyRecorder();
            renderShortcutsSubpage(shadow, state, goHome);
            return;
          }
          const combo = eventToCombo(e);
          if (!combo.includes('+')) return;
          const targetKey = recordingKey;
          clearKeyRecorder();
          // 仅下发单字段增量补丁，配合主进程深合并，防止快速连改互相覆盖（P1-C）
          const updated = await ipcRenderer.invoke('hakimi:quota-patch-prefs', { quota: { shortcuts: { [targetKey]: combo } } });
          state = updated;
          renderShortcutsSubpage(shadow, updated, goHome);
        };
        window.addEventListener('keydown', activeKeyHandler, true);
      });
    }

    for (const btn of shadow.querySelectorAll('[data-reset-key]')) {
      btn.addEventListener('click', async () => {
        const k = btn.dataset.resetKey;
        if (!DEFAULT_SHORTCUTS[k]) return;
        const updated = await ipcRenderer.invoke('hakimi:quota-patch-prefs', { quota: { shortcuts: { [k]: DEFAULT_SHORTCUTS[k] } } });
        state = updated;
        renderShortcutsSubpage(shadow, updated, goHome);
      });
    }

    bindPillSelects(shadow, {
      '*': async (val, box) => {
        const slot = box.dataset.slot;
        if (!slot) return;
        const updated = await ipcRenderer.invoke('hakimi:quota-patch-prefs', {
          quota: { shortcuts: { directModels: { [slot]: val || '' } } },
        });
        state = updated;
      },
    });
  }

  /* ---------------- 次级页面 3：模型列表显示/隐藏管理（带 ← 返回） ---------------- */

  function renderVisibilitySubpage(shadow, state, goHome) {
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    const hiddenList = Array.isArray(state.config.quota?.hiddenModels) ? state.config.quota.hiddenModels : [];
    const allModels = [...new Set([...(quotaSnapshot?.models || []).map((m) => m.label), ...hiddenList].filter(Boolean))];
    const isHidden = (label) => hiddenList.some((h) => h.toLowerCase() === label.toLowerCase());

    const rowsHtml = allModels.length
      ? allModels.map((label) => `
          <div class="row">
            <div class="row-info"><div class="row-label">${escHtml(label)}</div></div>
            ${renderSwitch('', !isHidden(label), `data-vis-model="${escHtml(label)}"`)}
          </div>
        `).join('')
      : `<div class="row"><div class="muted">${t('未获取到模型列表，请登录后刷新或在对话中打开一次模型选择器。', 'No models found yet. Refresh after signing in or open the model picker once.')}</div></div>`;

    shadow.innerHTML = `
      <div class="wrap">
        <div class="sub-nav">
          <button type="button" class="back-btn" id="sub-back">${t('← 返回', '← Back')}</button>
          <div class="btn-group">
            <button type="button" id="vis-refresh">${t('刷新', 'Refresh')}</button>
            <button type="button" id="vis-reset" ${hiddenList.length === 0 ? 'disabled' : ''}>${t('全部显示', 'Show All')}</button>
          </div>
        </div>
        <div class="top-header">
          <div>
            <h1>${t('模型显示管理', 'Model Visibility')}</h1>
            <p class="subtitle">${t('关闭对应开关即可在模型选择器和快捷键循环中隐藏。更改立即保存。', 'Turn off models to hide them from the picker and shortcut cycle. Changes save immediately.')}</p>
          </div>
        </div>

        <h2 class="sec-title">${t('可用模型', 'Available Models')}</h2>
        <section class="card">
          ${rowsHtml}
        </section>
      </div>
    `;

    shadow.getElementById('sub-back').addEventListener('click', () => void goHome());
    shadow.getElementById('vis-refresh').addEventListener('click', async () => {
      quotaSnapshot = await ipcRenderer.invoke('hakimi:quota-snapshot').catch(() => null);
      renderVisibilitySubpage(shadow, state, goHome);
    });
    shadow.getElementById('vis-reset').addEventListener('click', async () => {
      const updated = await ipcRenderer.invoke('hakimi:quota-patch-prefs', { quota: { hiddenModels: [] } });
      renderVisibilitySubpage(shadow, updated, goHome);
    });
    for (const cb of shadow.querySelectorAll('[data-vis-model]')) {
      cb.addEventListener('change', async () => {
        const target = cb.dataset.visModel;
        const latestHidden = Array.isArray(state.config?.quota?.hiddenModels) ? state.config.quota.hiddenModels : [];
        const next = new Set(latestHidden);
        if (cb.checked) {
          for (const h of [...next]) {
            if (h.toLowerCase() === target.toLowerCase()) next.delete(h);
          }
        } else {
          next.add(target);
        }
        const updated = await ipcRenderer.invoke('hakimi:quota-patch-prefs', { quota: { hiddenModels: [...next] } });
        state = updated;
        const resetBtn = shadow.getElementById('vis-reset');
        if (resetBtn) resetBtn.disabled = next.size === 0;
      });
    }
  }

  /* ---------------- 次级页面 4：Windows 多账号冷切换（带 ← 返回） ---------------- */

  function renderAccountsSubpage(shadow, state, goHome) {
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    const isRemote = Boolean(state.isRemoteWindow);
    const data = accountsState || { activeId: '', accounts: [], lastError: '' };
    const list = Array.isArray(data.accounts) ? data.accounts : [];

    const fmtTime = (iso) => {
      if (!iso) return t('未知', 'Unknown');
      try {
        return new Date(iso).toLocaleString(zh ? 'zh-CN' : 'en-US', { hour12: false });
      } catch {
        return iso;
      }
    };

    const rowsHtml = list.length
      ? list.map((acc) => {
          const isActive = acc.id === data.activeId;
          const isRenaming = acc.id === renamingAccountId;
          const metaParts = [
            acc.planName || '',
            acc.maskedEmail || '',
            acc.credentialCount ? t(`DPAPI 凭据 ${acc.credentialCount} 条`, `${acc.credentialCount} DPAPI credentials`) : '',
            acc.sharesOfficialSlot ? t('共用系统登录槽位', 'Shares system login slot') : '',
            `${t('最近使用', 'Last used')}: ${fmtTime(acc.lastUsedAt || acc.updatedAt)}`,
          ].filter(Boolean);
          if (isRenaming) {
            return `
              <div class="row">
                <div class="row-info" style="display:flex;align-items:center;gap:8px;">
                  <input type="text" id="acc-rename-input" value="${escHtml(acc.name)}" style="max-width:260px;" />
                </div>
                <div class="btn-group" style="flex-shrink:0;">
                  <button type="button" class="primary" data-acc-rename-save="${escHtml(acc.id)}">${t('保存', 'Save')}</button>
                  <button type="button" id="acc-rename-cancel">${t('取消', 'Cancel')}</button>
                </div>
              </div>
            `;
          }
          return `
            <div class="row">
              <div class="row-info">
                <div class="row-label">
                  ${escHtml(acc.name)}
                  ${isActive ? `<span class="tag tag-ready">${t('当前', 'Active')}</span>` : ''}
                </div>
                <div class="row-desc">${metaParts.map(escHtml).join(' · ')}</div>
              </div>
              <div class="btn-group" style="flex-shrink:0;">
                ${isActive
                  ? `<button type="button" data-acc-refresh="${escHtml(acc.id)}" ${isRemote ? 'disabled' : ''}>${t('更新快照', 'Refresh')}</button>`
                  : `<button type="button" class="primary" data-acc-switch="${escHtml(acc.id)}" ${isRemote ? 'disabled' : ''}>${t('切换', 'Switch')}</button>`}
                <button type="button" data-acc-rename="${escHtml(acc.id)}">${t('改名', 'Rename')}</button>
                <button type="button" data-acc-del="${escHtml(acc.id)}" data-acc-name="${escHtml(acc.name)}">${t('删除', 'Delete')}</button>
              </div>
            </div>
          `;
        }).join('')
      : `<div class="row"><div class="muted">${t('暂未保存任何账号。点击上方按钮备份当前登录状态。', 'No saved accounts yet. Save your current sign-in above.')}</div></div>`;

    shadow.innerHTML = `
      <div class="wrap">
        <div class="sub-nav">
          <button type="button" class="back-btn" id="sub-back">${t('← 返回', '← Back')}</button>
        </div>
        <div class="top-header">
          <div>
            <h1>${t('多账号切换', 'Account Switcher')}</h1>
            <p class="subtitle">${t('使用 Windows DPAPI 加密保存登录凭据，冷切换时自动留存回滚备份并保留设置与历史对话。', 'Encrypt sign-in credentials with Windows DPAPI. Cold switching preserves settings, history, and rollback backups.')}</p>
          </div>
        </div>

        <div id="acc-banner" class="banner" ${isRemote || data.lastError ? '' : 'hidden'}>
          <span id="acc-banner-text">${
            isRemote
              ? t('仅支持在本地桌面窗口中管理账号。', 'Account switching is available only in local desktop windows.')
              : escHtml(data.lastError || '')
          }</span>
        </div>

        <h2 class="sec-title">${t('保存当前账号', 'Save Current Account')}</h2>
        <section class="card">
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('账号名称', 'Account Name')}</div>
              <div class="row-desc">${t('如需添加新号，请先在「账户」页退出登录并登录新号后再保存。', 'To add another account, sign out from Account, sign in to the new one, then save.')}</div>
            </div>
            <div class="btn-group">
              <input id="acc-new-name" type="text" placeholder="${t('输入名称…', 'Account name…')}" style="width:180px;" ${isRemote ? 'disabled' : ''} />
              <button type="button" id="acc-save-btn" class="primary" ${isRemote ? 'disabled' : ''}>${t('保存当前账号', 'Save Current')}</button>
            </div>
          </div>
        </section>

        <h2 class="sec-title">${t(`已保存账号（${list.length}）`, `Saved Accounts (${list.length})`)}</h2>
        <section class="card">
          ${rowsHtml}
        </section>
      </div>
    `;

    const showAccMsg = (txt) => {
      shadow.getElementById('acc-banner-text').textContent = txt;
      shadow.getElementById('acc-banner').hidden = false;
    };

    shadow.getElementById('sub-back').addEventListener('click', () => void goHome());

    shadow.getElementById('acc-save-btn')?.addEventListener('click', async () => {
      const btn = shadow.getElementById('acc-save-btn');
      const name = shadow.getElementById('acc-new-name').value.trim();
      btn.disabled = true;
      btn.textContent = t('保存中…', 'Saving…');
      try {
        const res = await ipcRenderer.invoke('hakimi:accounts-save-current', { name });
        accountsState = res.state;
        renderAccountsSubpage(shadow, state, goHome);
        showAccMsg(t(`已加密保存账号「${res.account.name}」。`, `Saved "${res.account.name}" with Windows DPAPI.`));
      } catch (e) {
        showAccMsg(t('保存失败：', 'Save failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
        btn.disabled = false;
        btn.textContent = t('保存当前账号', 'Save Current');
      }
    });

    for (const b of shadow.querySelectorAll('[data-acc-refresh]')) {
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const res = await ipcRenderer.invoke('hakimi:accounts-save-current', { overwriteId: b.dataset.accRefresh });
          accountsState = res.state;
          renderAccountsSubpage(shadow, state, goHome);
          showAccMsg(t(`已更新「${res.account.name}」的凭据快照。`, `Refreshed snapshot for "${res.account.name}".`));
        } catch (e) {
          showAccMsg(t('更新失败：', 'Refresh failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
          b.disabled = false;
        }
      });
    }

    for (const b of shadow.querySelectorAll('[data-acc-switch]')) {
      b.addEventListener('click', async () => {
        b.disabled = true;
        showAccMsg(t('等待系统确认…', 'Waiting for confirmation…'));
        try {
          const r = await ipcRenderer.invoke('hakimi:accounts-switch', b.dataset.accSwitch);
          if (r && r.canceled) {
            showAccMsg(t('已取消切换。', 'Switch canceled.'));
            b.disabled = false;
          } else {
            showAccMsg(t('正在切换账号，应用即将重启…', 'Switching account. App will restart shortly…'));
          }
        } catch (e) {
          showAccMsg(t('切换失败：', 'Switch failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
          b.disabled = false;
        }
      });
    }

    for (const b of shadow.querySelectorAll('[data-acc-rename]')) {
      b.addEventListener('click', () => {
        renamingAccountId = b.dataset.accRename;
        renderAccountsSubpage(shadow, state, goHome);
        const inp = shadow.getElementById('acc-rename-input');
        if (inp) {
          inp.focus();
          inp.select();
        }
      });
    }

    const commitInlineRename = async (accountId) => {
      const inp = shadow.getElementById('acc-rename-input');
      const nextName = inp ? inp.value.trim() : '';
      if (!nextName) {
        renamingAccountId = '';
        renderAccountsSubpage(shadow, state, goHome);
        return;
      }
      try {
        accountsState = await ipcRenderer.invoke('hakimi:accounts-rename', {
          accountId,
          newName: nextName,
        });
        renamingAccountId = '';
        renderAccountsSubpage(shadow, state, goHome);
        showAccMsg(t(`已重命名为「${nextName}」。`, `Renamed to "${nextName}".`));
      } catch (e) {
        showAccMsg(t('改名失败：', 'Rename failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
      }
    };

    const renameSaveBtn = shadow.querySelector('[data-acc-rename-save]');
    if (renameSaveBtn) {
      const targetId = renameSaveBtn.dataset.accRenameSave;
      renameSaveBtn.addEventListener('click', () => void commitInlineRename(targetId));
      shadow.getElementById('acc-rename-cancel')?.addEventListener('click', () => {
        renamingAccountId = '';
        renderAccountsSubpage(shadow, state, goHome);
      });
      shadow.getElementById('acc-rename-input')?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          void commitInlineRename(targetId);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          renamingAccountId = '';
          renderAccountsSubpage(shadow, state, goHome);
        }
      });
    }

    for (const b of shadow.querySelectorAll('[data-acc-del]')) {
      b.addEventListener('click', async () => {
        if (!window.confirm(t(`确认删除账号快照「${b.dataset.accName}」？（不影响当前登录状态与历史对话）`, `Delete saved snapshot "${b.dataset.accName}"? Your current session and history will not be affected.`))) {
          return;
        }
        try {
          accountsState = await ipcRenderer.invoke('hakimi:accounts-delete', b.dataset.accDel);
          renderAccountsSubpage(shadow, state, goHome);
        } catch (e) {
          showAccMsg(t('删除失败：', 'Delete failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
        }
      });
    }
  }

  /* ---------------- 主视图：哈基米设置 ---------------- */

  function renderMainSettings(shadow, state, openSubpage) {
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    const isRemote = Boolean(state.isRemoteWindow);
    const roAttr = isRemote ? 'disabled' : '';
    const cfg = state.config;

    const moduleRowsHtml = MODULE_META.map((m) => {
      const enabled = Boolean(cfg.modules[m.key]);
      const copy = zh ? m.zh : m.en;
      const subLabel = m.subpage ? (zh ? m.subpage.zh : m.subpage.en) : '';
      return `
      <div class="row">
        <div class="row-info">
          <div class="row-label">${escHtml(copy.title)}</div>
          <div class="row-desc">${escHtml(copy.desc)}</div>
        </div>
        <div class="row-actions">
          ${m.subpage ? `<button type="button" data-open-sub="${escHtml(m.subpage.id)}">${escHtml(subLabel)}</button>` : ''}
          ${renderSwitch('', enabled, `data-module="${escHtml(m.key)}"${roAttr ? ' ' + roAttr : ''}`)}
        </div>
      </div>
    `;
    }).join('');

    const brandOptions = [
      { value: 'hakimi', label: t('哈基米', 'Hakimi'), desc: t('显示「哈基米」品牌名称', 'Show "Hakimi" in the top bar') },
      { value: 'translated', label: t('反重力', 'Antigravity (ZH)'), desc: t('显示中文名称「反重力」', 'Show Chinese brand name') },
      { value: 'english', label: 'Antigravity', desc: t('保持官方英文名称', 'Keep the official English title') },
      { value: 'hidden', label: t('隐藏', 'Hidden'), desc: t('不显示左上角文字', 'Hide the top-left brand text') },
    ];
    const uiLangOptions = [
      { value: 'auto', label: t('跟随官方', 'Auto'), desc: t('自动跟随官方 Antigravity 当前界面语言', 'Follow Antigravity\'s native UI language') },
      { value: 'zh', label: '简体中文', desc: t('哈基米增强面板固定使用简体中文', 'Always display Hakimi panels in Simplified Chinese') },
      { value: 'en', label: 'English', desc: t('哈基米增强面板固定使用英文', 'Always display Hakimi panels in English') },
    ];

    shadow.innerHTML = `
      <div class="wrap">
        <div class="top-header">
          <div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <h1>${t('哈基米设置', 'Hakimi')}</h1>
              <span class="pill">v${escHtml(state.appVersion || '?')}${state.officialVersion ? ` · ${t('官方', 'Official')} v${escHtml(state.officialVersion)}` : ''}</span>
            </div>
            <p class="subtitle">${t('独立增强配置，修改后自动生效，不改动官方安装目录。', 'Standalone enhancement settings. Changes apply automatically without touching official files.')}</p>
          </div>
        </div>

        <div id="remote-notice-banner" class="banner" ${isRemote ? '' : 'hidden'}>
          <span>${t(
            '当前为 Remote SSH 远端窗口（只读模式）：标题、模型隐藏与快捷键已同步本机设置；如需修改全局配置、切换多账号或同步更新，请在本地桌面窗口中操作。',
            'Remote SSH window (read-only): title, model visibility, and shortcuts follow your local settings. Edit global config, accounts, or updates in a local desktop window.'
          )}</span>
        </div>

        <div id="status-banner" class="banner" hidden>
          <span id="status-text"></span>
          <div class="btn-group">
            <button id="banner-reload" type="button" hidden>${t('立即刷新', 'Reload')}</button>
            <button id="banner-relaunch" type="button" class="warn-btn" hidden>${t('立即重启', 'Restart')}</button>
          </div>
        </div>

        <h2 class="sec-title">${t('外观', 'Appearance')}</h2>
        <section class="card">
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('哈基米界面语言', 'Hakimi UI Language')}</div>
              <div class="row-desc">${t('仅控制哈基米自身增强面板的显示语言，不影响官方 Antigravity 语言设置。', 'Controls only Hakimi\'s own enhancement panels without affecting Antigravity\'s native language.')}</div>
            </div>
            ${renderPillSelect('appearance-ui-lang', uiLangOptions, (cfg.appearance && cfg.appearance.uiLanguage) || 'auto', '', isRemote)}
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('应用标题', 'App Title')}</div>
              <div class="row-desc">${t('自定义窗口左上角显示的品牌名称。', 'Customize the brand title shown in the top-left corner.')}</div>
            </div>
            ${renderPillSelect('appearance-brand', brandOptions, (cfg.appearance && cfg.appearance.brandTitle) || 'hakimi', '', isRemote)}
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('应用图标', 'App Icon')}</div>
              <div class="row-desc">${
                isRemote
                  ? t('仅支持在本地桌面窗口中更改。', 'Available only in local desktop windows.')
                  : cfg.appearance && cfg.appearance.customIconPath
                    ? t('已应用自定义图标。', 'Custom icon applied.')
                    : t('使用本地 .ico 或 .png 替换窗口与桌面快捷方式图标。', 'Use a local .ico or .png for the window and desktop shortcut.')
              }</div>
            </div>
            <div class="btn-group">
              <button id="btn-pick-icon" type="button" ${isRemote ? 'disabled' : ''}>${t('更改…', 'Change…')}</button>
              <button id="btn-reset-icon" type="button" ${isRemote || !(cfg.appearance && cfg.appearance.customIconPath) ? 'disabled' : ''}>${t('恢复默认', 'Reset')}</button>
            </div>
          </div>
        </section>

        <h2 class="sec-title">${t('网络代理', 'Network Proxy')}</h2>
        <section class="card">
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('HTTP 代理', 'HTTP Proxy')}</div>
              <div class="row-desc">${t('为语言服务与更新检查配置无认证 HTTP 代理。', 'Route language server and update checks through an unauthenticated HTTP proxy.')}</div>
            </div>
            ${renderSwitch('proxy-enabled', Boolean(cfg.proxy.enabled), roAttr)}
          </div>
          <div class="field-col">
            <label for="proxy-url" class="row-label">${t('代理地址', 'Proxy URL')}</label>
            <input id="proxy-url" type="text" placeholder="http://127.0.0.1:7897" value="${escHtml(cfg.proxy.url || '')}" ${roAttr} />
            <div id="proxy-url-msg" class="field-msg" hidden></div>
            <div id="proxy-status-desc" class="row-desc"></div>
          </div>
          <div class="field-col">
            <label for="proxy-noproxy" class="row-label">${t('以下地址不使用代理', 'Bypass Proxy For')}</label>
            <input id="proxy-noproxy" type="text" placeholder="localhost,127.0.0.1,::1" value="${escHtml(cfg.proxy.noProxy || '')}" ${roAttr} />
          </div>
        </section>

        <h2 class="sec-title">${t('Token 统计', 'Token Usage')}</h2>
        <section class="card">
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('Token 看板', 'Token Dashboard')}</div>
              <div class="row-desc">${t('查看各来源 Token 消耗热力图与模型输出速率。', 'View token heatmaps and model throughput by source.')}</div>
            </div>
            <button id="open-token-board" type="button">${t('查看', 'View')}</button>
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('哈基米本机会话', 'Hakimi Local Sessions')}</div>
              <div class="row-desc">${t('统计独立数据目录下的对话记录。', 'Include conversations from the Hakimi data directory.')}</div>
            </div>
            ${renderSwitch('src-hakimi', Boolean(cfg.usage.sources.hakimi), roAttr)}
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('官方 Antigravity 会话', 'Official Antigravity Sessions')}</div>
              <div class="row-desc">${t('合并统计官方客户端的历史消耗。', 'Include history from the official Antigravity client.')}</div>
            </div>
            ${renderSwitch('src-official', Boolean(cfg.usage.sources.official), roAttr)}
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('Remote SSH 远端会话', 'Remote SSH Sessions')}</div>
              <div class="row-desc">${t('汇总已同步的远端开发机用量。', 'Include synced usage from remote SSH hosts.')}</div>
            </div>
            ${renderSwitch('src-ssh', Boolean(cfg.usage.sources.remoteSsh), roAttr)}
          </div>
          <div class="field-col">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
              <div>
                <div class="row-label">${t('扩展日志目录', 'Additional Log Directories')}</div>
                <div class="row-desc">${t('添加包含兼容 JSONL 用量日志的外部目录。', 'Add external folders containing compatible JSONL usage logs.')}</div>
              </div>
              <button id="add-custom-dir" type="button" ${isRemote ? 'disabled' : ''}>${t('添加…', 'Add…')}</button>
            </div>
            <div id="custom-dir-list" class="dir-list"></div>
          </div>
        </section>

        <h2 class="sec-title">${t('更新', 'Updates')}</h2>
        <section class="card">
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('自动检测官方更新', 'Auto-Check Official Updates')}</div>
              <div class="row-desc">${t('官方发布新版时自动在后台下载并提醒；经你确认后，再检测补丁兼容性并同步升级哈基米副本。', 'Check and download official updates in the background, then verify patches and sync Hakimi after confirmation.')}</div>
            </div>
            ${renderSwitch('updater-enabled', Boolean(cfg.updater.enabled), roAttr)}
          </div>
          <div class="row">
            <div class="row-info">
              <div class="row-label">${t('检查更新', 'Check for Updates')}</div>
              <div class="row-desc">${
                state.blockedStatus
                  ? `${t('上次提示：', 'Last notice: ')}${escHtml(state.blockedStatus.reason || t('存在待处理状态', 'Action required'))}`
                  : t('联网检查官方客户端新版本与补丁兼容性，并只读查询哈基米仓库是否有新版脚本。', 'Check official client updates and patch compatibility, plus read-only Hakimi script updates on GitHub.')
              }</div>
            </div>
            <button id="btn-check-update" type="button" ${isRemote ? 'disabled' : ''}>${t('检查', 'Check')}</button>
          </div>
          <div id="dual-update-box" class="field-col" hidden></div>
          <div class="field-col">
            <label for="updater-repo" class="row-label">${t('哈基米更新源（GitHub 仓库，可选）', 'Hakimi Source Repo (GitHub, Optional)')}</label>
            <div class="row-desc">${t('仅用于只读查询哈基米增强脚本是否有新版本（不在后台自动下载执行）；留空则仅检查官方客户端。', 'Read-only check for Hakimi script updates (never auto-executes remote code). Leave blank to check official client only.')}</div>
            <input id="updater-repo" type="text" placeholder="BillCai-AAA/antigravity-hakimi-windows" value="${escHtml(cfg.updater.githubRepo || '')}" ${roAttr} />
            <div id="updater-repo-msg" class="field-msg" hidden></div>
          </div>
        </section>

        <h2 class="sec-title">${t('功能开关', 'Features')}</h2>
        <section class="card">
          ${moduleRowsHtml}
        </section>

        <div class="actions-bar">
          <div class="btn-group">
            <button id="btn-open-data" type="button" ${isRemote ? 'disabled' : ''}>${t('打开数据目录', 'Open Data Folder')}</button>
            <button id="btn-relaunch" type="button" ${isRemote ? 'disabled' : ''}>${t('重启应用', 'Restart')}</button>
          </div>
        </div>
      </div>
    `;

    const $ = (id) => shadow.getElementById(id);
    const banner = $('status-banner');
    const statusText = $('status-text');
    const bannerReload = $('banner-reload');
    const bannerRelaunch = $('banner-relaunch');
    const dirListEl = $('custom-dir-list');
    const proxyEnabledEl = $('proxy-enabled');
    const proxyUrlEl = $('proxy-url');
    const proxyNoProxyEl = $('proxy-noproxy');
    const proxyUrlMsgEl = $('proxy-url-msg');
    const proxyStatusDescEl = $('proxy-status-desc');
    const updaterRepoEl = $('updater-repo');
    const updaterRepoMsgEl = $('updater-repo-msg');

    let transientBannerActive = false;

    function showBanner(text, { reload = false, relaunch = false, transient = true } = {}) {
      transientBannerActive = transient;
      statusText.textContent = text;
      bannerReload.hidden = !reload;
      bannerRelaunch.hidden = !relaunch;
      banner.hidden = false;
    }

    function syncPersistentBanner({ force = false } = {}) {
      if (transientBannerActive && !force) return;
      const proxyRestartPending = Boolean(state.proxyRestartPending);
      if (proxyRestartPending) {
        showBanner(
          t('代理设置已更新，重启应用后应用于语言服务。', 'Proxy settings updated. Restart to apply to the language server.'),
          { relaunch: true, transient: false }
        );
      } else {
        transientBannerActive = false;
        banner.hidden = true;
      }
    }

    function updateProxyStatusDesc() {
      if (!proxyStatusDescEl) return;
      const applied = state.proxyApplied && state.proxyApplied.applied ? state.proxyApplied.url : '';
      const activeText = applied || t('直连', 'Direct');
      if (state.proxyRestartPending) {
        const nextUrl = state.config?.proxy?.enabled && state.config?.proxy?.url
          ? state.config.proxy.url
          : t('直连', 'Direct');
        proxyStatusDescEl.textContent = t(
          `当前生效：${activeText}（已改为 ${nextUrl}，重启后生效）`,
          `Active: ${activeText} (changed to ${nextUrl}, takes effect after restart)`
        );
      } else {
        proxyStatusDescEl.textContent = t(`当前生效：${activeText}`, `Active: ${activeText}`);
      }
    }

    function setFieldMsg(inputEl, msgEl, text, { isError = false } = {}) {
      if (!msgEl) return;
      if (!text) {
        msgEl.textContent = '';
        msgEl.hidden = true;
        msgEl.classList.remove('is-error');
        if (inputEl) inputEl.classList.remove('is-invalid');
        return;
      }
      msgEl.textContent = text;
      msgEl.hidden = false;
      msgEl.classList.toggle('is-error', isError);
      if (inputEl) inputEl.classList.toggle('is-invalid', isError);
    }

    function applyPatch(patch, { onSuccess, onError } = {}) {
      if (isRemote) {
        showBanner(t('Remote SSH 远端窗口为只读模式，无法修改本机全局配置。', 'Remote SSH windows are read-only and cannot modify local global settings.'));
        return Promise.resolve(null);
      }
      const run = async () => {
        try {
          const result = await ipcRenderer.invoke('hakimi:patch-config', patch);
          state = result.state;
          cachedBootInfo = { ...(cachedBootInfo || {}), config: state.config, isRemoteWindow: state.isRemoteWindow };
          if (typeof window.__HAKIMI_SET_UI_LANGUAGE__ === 'function') {
            window.__HAKIMI_SET_UI_LANGUAGE__((state.config.appearance && state.config.appearance.uiLanguage) || 'auto');
          }
          if (typeof window.__HAKIMI_SET_BRAND_TITLE__ === 'function') {
            window.__HAKIMI_SET_BRAND_TITLE__((state.config.appearance && state.config.appearance.brandTitle) || 'hakimi');
          }
          syncNavButtonLabels(state.config);
          if (typeof onSuccess === 'function') {
            onSuccess(result);
          } else {
            syncPersistentBanner({ force: true });
          }
          return result;
        } catch (err) {
          if (typeof onError === 'function') {
            onError(err);
          } else {
            showBanner(t('更新设置失败：', 'Failed to update setting: ') + ((err && err.message) || t('未知错误', 'Unknown error')));
          }
          return null;
        }
      };
      patchQueue = patchQueue.then(run, run);
      return patchQueue;
    }

    function renderCustomDirs() {
      const dirs = state.config.usage.sources.customDirs || [];
      if (!dirs.length) {
        dirListEl.innerHTML = `<div class="row-desc">${t('未添加目录。', 'No directories added.')}</div>`;
        return;
      }
      dirListEl.innerHTML = '';
      dirs.forEach((dir, idx) => {
        const item = document.createElement('div');
        item.className = 'dir-item';
        const span = document.createElement('span');
        span.textContent = dir;
        span.title = dir;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = t('移除', 'Remove');
        rm.disabled = isRemote;
        rm.addEventListener('click', () => {
          const nextDirs = (state.config.usage.sources.customDirs || []).filter((_d, i) => i !== idx);
          boardReport = null;
          void applyPatch(
            { usage: { sources: { customDirs: nextDirs } } },
            {
              onSuccess: () => {
                renderCustomDirs();
                syncPersistentBanner({ force: true });
              },
            }
          );
        });
        item.append(span, rm);
        dirListEl.append(item);
      });
    }

    updateProxyStatusDesc();
    syncPersistentBanner({ force: true });
    renderCustomDirs();

    $('open-token-board').addEventListener('click', () => void openSubpage('token-board'));
    for (const subBtn of shadow.querySelectorAll('[data-open-sub]')) {
      subBtn.addEventListener('click', () => void openSubpage(subBtn.dataset.openSub));
    }

    bindPillSelects(shadow, {
      'appearance-ui-lang': (val) => {
        const prevLang = (state.config.appearance && state.config.appearance.uiLanguage) || 'auto';
        if (typeof window.__HAKIMI_SET_UI_LANGUAGE__ === 'function') {
          window.__HAKIMI_SET_UI_LANGUAGE__(val);
        }
        syncNavButtonLabels();
        void applyPatch(
          { appearance: { uiLanguage: val } },
          {
            onSuccess: () => {
              renderPanel(shadow, state);
            },
            onError: (err) => {
              if (typeof window.__HAKIMI_SET_UI_LANGUAGE__ === 'function') {
                window.__HAKIMI_SET_UI_LANGUAGE__(prevLang);
              }
              syncNavButtonLabels();
              renderPanel(shadow, state);
              const freshBanner = shadow.getElementById('status-banner');
              const freshTxt = shadow.getElementById('status-text');
              const freshReload = shadow.getElementById('banner-reload');
              const freshRelaunch = shadow.getElementById('banner-relaunch');
              if (freshBanner && freshTxt) {
                freshTxt.textContent = t('更新界面语言失败：', 'Failed to update language: ') + ((err && err.message) || t('未知错误', 'Unknown error'));
                if (freshReload) freshReload.hidden = true;
                if (freshRelaunch) freshRelaunch.hidden = true;
                freshBanner.hidden = false;
              }
            },
          }
        );
      },
      'appearance-brand': (val) => {
        const prevBrand = (state.config.appearance && state.config.appearance.brandTitle) || 'hakimi';
        if (typeof window.__HAKIMI_SET_BRAND_TITLE__ === 'function') {
          window.__HAKIMI_SET_BRAND_TITLE__(val);
        }
        void applyPatch(
          { appearance: { brandTitle: val } },
          {
            onSuccess: () => {
              syncPersistentBanner({ force: true });
            },
            onError: (err) => {
              if (typeof window.__HAKIMI_SET_BRAND_TITLE__ === 'function') {
                window.__HAKIMI_SET_BRAND_TITLE__(prevBrand);
              }
              renderPanel(shadow, state);
              const freshBanner = shadow.getElementById('status-banner');
              const freshTxt = shadow.getElementById('status-text');
              const freshReload = shadow.getElementById('banner-reload');
              const freshRelaunch = shadow.getElementById('banner-relaunch');
              if (freshBanner && freshTxt) {
                freshTxt.textContent = t('更新应用标题失败：', 'Failed to update title: ') + ((err && err.message) || t('未知错误', 'Unknown error'));
                if (freshReload) freshReload.hidden = true;
                if (freshRelaunch) freshRelaunch.hidden = true;
                freshBanner.hidden = false;
              }
            },
          }
        );
      },
    });

    let proxyDebounceTimer = null;
    const cancelProxyDebounce = () => {
      if (proxyDebounceTimer) {
        clearTimeout(proxyDebounceTimer);
        proxyDebounceTimer = null;
      }
    };

    const commitProxy = ({ syncInputs = false, fromToggle = false } = {}) => {
      cancelProxyDebounce();
      if (isRemote) return Promise.resolve(null);
      const wantEnabled = Boolean(proxyEnabledEl.checked);
      const rawUrl = proxyUrlEl.value.trim();
      const rawNoProxy = proxyNoProxyEl.value.trim();

      if (wantEnabled && !rawUrl) {
        setFieldMsg(
          proxyUrlEl,
          proxyUrlMsgEl,
          t('请填写无认证 HTTP 代理地址（例如 http://127.0.0.1:7897）以启用代理。', 'Enter an unauthenticated HTTP proxy URL (e.g. http://127.0.0.1:7897) to enable proxy.'),
          { isError: !fromToggle }
        );
        if (fromToggle) {
          try { proxyUrlEl.focus(); } catch {}
        }
        return Promise.resolve(null);
      }

      const savedProxy = state.config.proxy || {};
      const unchanged =
        wantEnabled === Boolean(savedProxy.enabled) &&
        rawUrl === String(savedProxy.url || '') &&
        (rawNoProxy || 'localhost,127.0.0.1,::1') === String(savedProxy.noProxy || 'localhost,127.0.0.1,::1');
      if (unchanged && !proxyUrlMsgEl.textContent) {
        if (syncInputs) {
          if (shadow.activeElement !== proxyUrlEl) proxyUrlEl.value = savedProxy.url || '';
          if (shadow.activeElement !== proxyNoProxyEl) proxyNoProxyEl.value = savedProxy.noProxy || '';
        }
        return Promise.resolve(null);
      }

      return applyPatch(
        { proxy: { enabled: wantEnabled, url: rawUrl, noProxy: rawNoProxy } },
        {
          onSuccess: () => {
            setFieldMsg(proxyUrlEl, proxyUrlMsgEl, '');
            if (syncInputs) {
              if (shadow.activeElement !== proxyUrlEl) proxyUrlEl.value = state.config.proxy.url || '';
              if (shadow.activeElement !== proxyNoProxyEl) proxyNoProxyEl.value = state.config.proxy.noProxy || '';
            }
            updateProxyStatusDesc();
            syncPersistentBanner({ force: true });
          },
          onError: (err) => {
            // 关闭代理开关时不被输入框里的未填完脏文本卡住：仅保存关闭状态并恢复已保存的合法地址
            if (!wantEnabled && fromToggle && rawUrl) {
              void applyPatch(
                { proxy: { enabled: false, noProxy: rawNoProxy } },
                {
                  onSuccess: () => {
                    setFieldMsg(proxyUrlEl, proxyUrlMsgEl, '');
                    proxyUrlEl.value = state.config.proxy.url || '';
                    if (shadow.activeElement !== proxyNoProxyEl) proxyNoProxyEl.value = state.config.proxy.noProxy || '';
                    updateProxyStatusDesc();
                    syncPersistentBanner({ force: true });
                  },
                }
              );
              return;
            }
            setFieldMsg(
              proxyUrlEl,
              proxyUrlMsgEl,
              (err && err.message) || t('代理地址无效。', 'Invalid proxy URL.'),
              { isError: true }
            );
            if (fromToggle) {
              try { proxyUrlEl.focus(); } catch {}
            }
          },
        }
      );
    };

    const scheduleProxyCommit = () => {
      cancelProxyDebounce();
      proxyDebounceTimer = setTimeout(() => {
        proxyDebounceTimer = null;
        void commitProxy({ syncInputs: false });
      }, 500);
    };

    activeTextFlushers.add({
      flush: () => (proxyDebounceTimer ? commitProxy({ syncInputs: false }) : null),
      cancel: cancelProxyDebounce,
    });

    proxyEnabledEl.addEventListener('change', () => {
      void commitProxy({ syncInputs: true, fromToggle: true });
    });
    proxyUrlEl.addEventListener('input', () => {
      setFieldMsg(proxyUrlEl, proxyUrlMsgEl, '');
      scheduleProxyCommit();
    });
    proxyUrlEl.addEventListener('blur', () => {
      void commitProxy({ syncInputs: true });
    });
    proxyUrlEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void commitProxy({ syncInputs: true });
      }
    });
    proxyNoProxyEl.addEventListener('input', scheduleProxyCommit);
    proxyNoProxyEl.addEventListener('blur', () => {
      void commitProxy({ syncInputs: true });
    });
    proxyNoProxyEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void commitProxy({ syncInputs: true });
      }
    });

    const bindUsageSourceToggle = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', (e) => {
        const nextVal = e.target.checked;
        boardReport = null;
        void applyPatch(
          { usage: { sources: { [key]: nextVal } } },
          {
            onError: (err) => {
              e.target.checked = Boolean(state.config.usage.sources[key]);
              showBanner(t('更新统计来源失败：', 'Failed to update usage source: ') + ((err && err.message) || t('未知错误', 'Unknown error')));
            },
          }
        );
      });
    };
    bindUsageSourceToggle('src-hakimi', 'hakimi');
    bindUsageSourceToggle('src-official', 'official');
    bindUsageSourceToggle('src-ssh', 'remoteSsh');

    $('updater-enabled').addEventListener('change', (e) => {
      const nextVal = e.target.checked;
      void applyPatch(
        { updater: { enabled: nextVal } },
        {
          onError: (err) => {
            e.target.checked = Boolean(state.config.updater.enabled);
            showBanner(t('更新检测开关失败：', 'Failed to update setting: ') + ((err && err.message) || t('未知错误', 'Unknown error')));
          },
        }
      );
    });

    let repoDebounceTimer = null;
    const cancelRepoDebounce = () => {
      if (repoDebounceTimer) {
        clearTimeout(repoDebounceTimer);
        repoDebounceTimer = null;
      }
    };

    const commitUpdaterRepo = ({ syncInput = false } = {}) => {
      cancelRepoDebounce();
      if (isRemote) return Promise.resolve(null);
      const rawRepo = updaterRepoEl.value.trim();
      const savedRepo = String(state.config?.updater?.githubRepo || '');
      if (rawRepo === savedRepo && !updaterRepoMsgEl.textContent) {
        return Promise.resolve(null);
      }
      return applyPatch(
        { updater: { githubRepo: rawRepo } },
        {
          onSuccess: () => {
            setFieldMsg(updaterRepoEl, updaterRepoMsgEl, '');
            if (syncInput && shadow.activeElement !== updaterRepoEl) {
              updaterRepoEl.value = state.config.updater.githubRepo || '';
            }
            syncPersistentBanner({ force: true });
          },
          onError: (err) => {
            setFieldMsg(
              updaterRepoEl,
              updaterRepoMsgEl,
              (err && err.message) || t('GitHub 仓库格式无效。', 'Invalid GitHub repository format.'),
              { isError: true }
            );
          },
        }
      );
    };

    const scheduleRepoCommit = () => {
      cancelRepoDebounce();
      repoDebounceTimer = setTimeout(() => {
        repoDebounceTimer = null;
        void commitUpdaterRepo({ syncInput: false });
      }, 500);
    };

    activeTextFlushers.add({
      flush: () => (repoDebounceTimer ? commitUpdaterRepo({ syncInput: false }) : null),
      cancel: cancelRepoDebounce,
    });

    updaterRepoEl.addEventListener('input', () => {
      setFieldMsg(updaterRepoEl, updaterRepoMsgEl, '');
      scheduleRepoCommit();
    });
    updaterRepoEl.addEventListener('blur', () => {
      void commitUpdaterRepo({ syncInput: true });
    });
    updaterRepoEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void commitUpdaterRepo({ syncInput: true });
      }
    });

    for (const box of shadow.querySelectorAll('[data-module]')) {
      box.addEventListener('change', (e) => {
        const modKey = box.dataset.module;
        const nextVal = e.target.checked;
        void applyPatch(
          { modules: { [modKey]: nextVal } },
          {
            onError: (err) => {
              e.target.checked = Boolean(state.config.modules[modKey]);
              showBanner(t('更新功能开关失败：', 'Failed to update feature toggle: ') + ((err && err.message) || t('未知错误', 'Unknown error')));
            },
          }
        );
      });
    }

    $('add-custom-dir').addEventListener('click', async () => {
      try {
        const picked = await ipcRenderer.invoke('hakimi:pick-folder');
        if (!picked) return;
        const currentDirs = state.config.usage.sources.customDirs || [];
        if (!currentDirs.some((d) => d.toLowerCase() === picked.toLowerCase())) {
          boardReport = null;
          await applyPatch(
            { usage: { sources: { customDirs: [...currentDirs, picked] } } },
            {
              onSuccess: () => {
                renderCustomDirs();
                syncPersistentBanner({ force: true });
              },
            }
          );
        }
      } catch (err) {
        showBanner((err && err.message) || t('无法选择本机目录。', 'Failed to pick local folder.'));
      }
    });

    bannerReload.addEventListener('click', () => window.location.reload());
    bannerRelaunch.addEventListener('click', () => void ipcRenderer.invoke('hakimi:relaunch').catch((e) => showBanner((e && e.message) || t('重启失败。', 'Restart failed.'))));
    $('btn-relaunch').addEventListener('click', () => void ipcRenderer.invoke('hakimi:relaunch').catch((e) => showBanner((e && e.message) || t('重启失败。', 'Restart failed.'))));
    $('btn-open-data').addEventListener('click', () => void ipcRenderer.invoke('hakimi:open-data-dir').catch((e) => showBanner((e && e.message) || t('打开数据目录失败。', 'Failed to open data folder.'))));

    $('btn-pick-icon')?.addEventListener('click', async () => {
      try {
        const res = await ipcRenderer.invoke('hakimi:pick-custom-icon');
        if (res && res.canceled) return;
        if (res && res.ok) {
          state = res.state;
          renderPanel(shadow, state);
          const freshBanner = shadow.getElementById('status-banner');
          const freshTxt = shadow.getElementById('status-text');
          const freshReload = shadow.getElementById('banner-reload');
          const freshRelaunch = shadow.getElementById('banner-relaunch');
          if (freshBanner && freshTxt) {
            freshTxt.textContent = res.shortcutUpdated
              ? t('已应用自定义图标并更新桌面快捷方式。', 'Custom icon applied and desktop shortcut updated.')
              : t('已应用自定义图标。', 'Custom icon applied.');
            if (freshReload) freshReload.hidden = true;
            if (freshRelaunch) freshRelaunch.hidden = true;
            freshBanner.hidden = false;
          }
        } else {
          showBanner(t('更换图标失败：', 'Failed to update icon: ') + (res?.error || t('不支持的格式', 'Unsupported format')));
        }
      } catch (e) {
        showBanner(t('更换图标失败：', 'Failed to update icon: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
      }
    });

    $('btn-reset-icon')?.addEventListener('click', async () => {
      try {
        const res = await ipcRenderer.invoke('hakimi:reset-custom-icon');
        if (res && res.ok) {
          state = res.state;
          renderPanel(shadow, state);
          const freshBanner = shadow.getElementById('status-banner');
          const freshTxt = shadow.getElementById('status-text');
          const freshReload = shadow.getElementById('banner-reload');
          const freshRelaunch = shadow.getElementById('banner-relaunch');
          if (freshBanner && freshTxt) {
            freshTxt.textContent = t('已恢复默认图标。', 'Default icon restored.');
            if (freshReload) freshReload.hidden = true;
            if (freshRelaunch) freshRelaunch.hidden = true;
            freshBanner.hidden = false;
          }
        }
      } catch (e) {
        showBanner(t('恢复失败：', 'Reset failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
      }
    });

    const dualBox = $('dual-update-box');
    const renderDualUpdateBox = (res) => {
      if (!res || !dualBox) return;
      dualBox.hidden = false;
      const off = res.official || {};
      const gh = res.github || {};

      let offDesc = '';
      let offBtn = '';
      if (!off.ok) {
        offDesc = escHtml(off.reason || t('未完成官方客户端检查。', 'Official client check incomplete.'));
      } else if (off.status === 'downloaded_ready') {
        offDesc = t(
          `已下载官方新版 v${escHtml(off.officialVersion)}（当前 v${escHtml(off.currentVersion)}）。点击确认后将升级官方并自动检测补丁与同步哈基米。`,
          `Official v${escHtml(off.officialVersion)} downloaded (current v${escHtml(off.currentVersion)}). Confirm to update official client, verify patches, and sync Hakimi.`
        );
        offBtn = `<button type="button" id="btn-apply-official" class="primary">${t('同步升级', 'Sync Update')}</button>`;
      } else if (off.status === 'downloading') {
        offDesc = t(
          `发现官方新版 v${escHtml(off.officialVersion || '?')}，正在后台下载中，完成后将自动提示同步升级。`,
          `Official v${escHtml(off.officialVersion || '?')} is downloading in the background. You will be prompted once ready.`
        );
      } else if (off.status === 'compatible_ready') {
        offDesc = t(
          `检测到本机官方新版 v${escHtml(off.officialVersion)}（当前 v${escHtml(off.currentVersion)}），注入锚点与账号补丁均兼容。`,
          `Local official v${escHtml(off.officialVersion)} detected (current v${escHtml(off.currentVersion)}). Compatible with local enhancements.`
        );
        offBtn = `<button type="button" id="btn-apply-official" class="primary">${t('同步升级', 'Sync Update')}</button>`;
      } else if (off.status === 'gate_missing') {
        offDesc = t(
          `检测到官方新版 v${escHtml(off.officialVersion)}，账号校验补丁位置已变化（旧版哈基米不受影响）。`,
          `Official v${escHtml(off.officialVersion)} detected, but the account check patch anchor changed.`
        );
        offBtn = `<button type="button" id="btn-apply-official">${t('选择处理…', 'Choose Action…')}</button>`;
      } else if (off.status === 'anchors_broken') {
        offDesc = t(
          `官方 v${escHtml(off.officialVersion || '?')} 核心注入锚点已变化（${escHtml((off.failedAnchors || []).join('；') || '未匹配')}），已保留当前旧版。`,
          `Official v${escHtml(off.officialVersion || '?')} anchors changed (${escHtml((off.failedAnchors || []).join('; ') || 'mismatch')}). Current version kept.`
        );
      } else {
        const onlineHint = off.onlineCheckError
          ? t(`（联网查询提示：${escHtml(off.onlineCheckError)}）`, ` (online check note: ${escHtml(off.onlineCheckError)})`)
          : '';
        offDesc = t(
          `已是最新 v${escHtml(off.officialVersion || state.appVersion)}，注入锚点与账号补丁正常。`,
          `Up to date (v${escHtml(off.officialVersion || state.appVersion)}). All anchors valid.`
        ) + onlineHint;
      }

      let ghDesc = '';
      let ghBtns = '';
      const ghRepo = String(gh.repo || '').trim();
      const ghPageUrl = gh.releaseUrl || gh.htmlUrl || (ghRepo && !gh.invalidFormat ? `https://github.com/${ghRepo}/releases` : '');
      const ghUpdateCmd = gh.updateCommand ? String(gh.updateCommand) : '';
      const modeHint = gh.updateMode === 'zip'
        ? `<div class="row-desc" style="margin-top:4px;">${t('当前工具目录未包含 .git，复制的命令将自动下载最新源码压缩包覆盖并重新装配。', 'Tool folder is not a Git clone; the copied command will fetch the latest source archive and rebuild.')}</div>`
        : '';

      if (!gh.configured) {
        ghDesc = t('未配置哈基米 GitHub 仓库（仅检查官方客户端）。', 'No GitHub repository configured (checking official client only).');
      } else if (gh.invalidFormat) {
        ghDesc = t(`地址格式无效（${escHtml(ghRepo)}）：${escHtml(gh.reason)}`, `Invalid repo (${escHtml(ghRepo)}): ${escHtml(gh.reason)}`);
      } else if (!gh.ok) {
        const fallbackHint = ghUpdateCmd
          ? `<div class="row-desc" style="margin-top:4px;">${t('在线查询未连通，仍可直接复制下方更新命令在终端拉取最新代码并重装。', 'Online query failed, but you can still copy the update command below to pull and rebuild in terminal.')}</div>`
          : '';
        ghDesc = t(`在线查询未完成（${escHtml(ghRepo)}）：${escHtml(gh.reason)}`, `Check failed (${escHtml(ghRepo)}): ${escHtml(gh.reason)}`) + fallbackHint + modeHint;
      } else {
        const pubTime = gh.publishedAt ? ` · ${escHtml(String(gh.publishedAt).slice(0, 10))}` : '';
        let syncNote = '';
        if (gh.localSha && gh.sha) {
          const sameSha = String(gh.localSha).toLowerCase() === String(gh.sha).toLowerCase();
          syncNote = sameSha
            ? t(` · 本地已是最新 (${escHtml(gh.localSha.slice(0, 7))})`, ` · Local up to date (${escHtml(gh.localSha.slice(0, 7))})`)
            : t(` · 本地 ${escHtml(gh.localSha.slice(0, 7))} → 可更新`, ` · Local ${escHtml(gh.localSha.slice(0, 7))} → Update available`);
        }
        const notesLine = gh.notes ? `<div class="row-desc" style="margin-top:4px;white-space:pre-line;">${escHtml(String(gh.notes).slice(0, 260))}</div>` : '';
        ghDesc = `${escHtml(ghRepo)} · ${escHtml(gh.remoteTag)} (${escHtml(gh.title || t('无标题', 'Untitled'))})${pubTime}${syncNote}${notesLine}${modeHint}`;
      }

      if (gh.configured && !gh.invalidFormat) {
        const parts = [];
        if (ghUpdateCmd) {
          parts.push(`<button type="button" id="btn-copy-gh-cmd">${t('复制更新命令', 'Copy Update Command')}</button>`);
        }
        if (ghPageUrl) {
          parts.push(`<button type="button" id="btn-open-gh" class="primary">${t('打开发布页 →', 'Open Release →')}</button>`);
        }
        ghBtns = parts.length ? `<div class="btn-group">${parts.join('')}</div>` : '';
      }

      dualBox.innerHTML = `
        <div class="dir-item" style="align-items:flex-start;flex-direction:column;gap:6px;padding:8px 10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;width:100%;gap:8px;">
            <div><b>${t('官方客户端', 'Official Client')}</b><div class="row-desc">${offDesc}</div></div>
            ${offBtn}
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;width:100%;gap:8px;padding-top:8px;border-top:1px solid color-mix(in srgb, currentColor 9%, transparent);">
            <div><b>${t('哈基米增强脚本（GitHub）', 'Hakimi Enhancements (GitHub)')}</b><div class="row-desc">${ghDesc}</div></div>
            ${ghBtns}
          </div>
        </div>
      `;

      shadow.getElementById('btn-apply-official')?.addEventListener('click', () => {
        void ipcRenderer.invoke('hakimi:dual-update-apply-official');
      });
      shadow.getElementById('btn-copy-gh-cmd')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(ghUpdateCmd);
          showBanner(t('已复制更新命令，请粘贴到 PowerShell 终端中执行。', 'Update command copied. Paste and run it in PowerShell.'));
        } catch {
          showBanner(t('复制失败，请手动执行：', 'Copy failed. Run manually: ') + ghUpdateCmd);
        }
      });
      shadow.getElementById('btn-open-gh')?.addEventListener('click', async () => {
        try {
          const r = await ipcRenderer.invoke('hakimi:open-github-release', { url: ghPageUrl, repo: ghRepo });
          if (!r || !r.ok) {
            showBanner(t('无法打开链接：', 'Cannot open URL: ') + ((r && (r.error || r.reason)) || t('校验未通过', 'Invalid URL')));
          }
        } catch (e) {
          showBanner(t('打开发布页失败：', 'Failed to open release: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
        }
      });
    };

    if (dualUpdateResult) renderDualUpdateBox(dualUpdateResult);

    $('btn-check-update').addEventListener('click', async () => {
      const btn = $('btn-check-update');
      btn.disabled = true;
      btn.textContent = t('检查中…', 'Checking…');
      try {
        await flushPendingTextInputs();
        dualUpdateResult = await ipcRenderer.invoke('hakimi:dual-update-check', {
          githubRepo: updaterRepoEl.value.trim(),
          proxyEnabled: Boolean(proxyEnabledEl.checked),
          proxyUrl: proxyUrlEl.value.trim(),
        });
        renderDualUpdateBox(dualUpdateResult);
      } catch (e) {
        showBanner(t('检查更新失败：', 'Update check failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
      } finally {
        btn.disabled = false;
        btn.textContent = t('检查', 'Check');
      }
    });
  }

  async function activateHakimiPanel(layout, navBtn, initialSubpage = '') {
    activeLayout = layout;
    hakimiActive = true;
    currentSubpage = initialSubpage || '';
    removeAccountQuickSwitchCard();

    const dark = detectDarkTheme();
    navBtn.setAttribute('aria-selected', 'true');
    navBtn.style.background = dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.07)';
    navBtn.style.fontWeight = '500';

    for (const child of layout.contentPane.children) {
      if (child.id === HOST_ID) continue;
      if (child.getAttribute(HIDDEN_ATTR) !== '1') {
        child.dataset.hakimiPrevDisplay = child.style.display || '';
        child.setAttribute(HIDDEN_ATTR, '1');
        child.style.display = 'none';
      }
    }

    let host = layout.contentPane.querySelector(`#${HOST_ID}`);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      // 保持较低 z-index 且不覆盖设置弹窗右上角绝对定位的关闭按钮
      host.style.cssText = 'position:relative;z-index:0;flex:1 1 auto;min-width:0;width:100%;max-width:100%;height:100%;overflow-y:auto;box-sizing:border-box;background:transparent;';
      host.attachShadow({ mode: 'open' });
      layout.contentPane.appendChild(host);
    }
    host.hidden = false;

    try {
      const state = await ipcRenderer.invoke('hakimi:get-state');
      if (currentSubpage === 'accounts') {
        accountsState = await ipcRenderer.invoke('hakimi:accounts-list').catch(() => ({ activeId: '', accounts: [], lastError: '' }));
      }
      renderPanel(host.shadowRoot, state);
    } catch {
      const zh = isZhMode(cachedBootInfo);
      host.shadowRoot.innerHTML = `<div style="padding:24px;">${tr(zh, '无法读取配置，请重启应用后重试。', 'Unable to load settings. Please restart the app.')}</div>`;
    }
  }

  /* ---------------- 官方 Account 页内嵌「多账号快切」卡片 ---------------- */

  let accQuickLoading = false;

  function removeAccountQuickSwitchCard() {
    const old = document.getElementById(ACC_QUICK_HOST_ID);
    if (old) old.remove();
  }

  function isAccountNavSelected(layout) {
    if (!layout || !Array.isArray(layout.items)) return false;
    const accItems = layout.items.filter((el) =>
      /^(?:account|账户|账号|auth\s+and\s+billing|身份验证与计费|身份验证和结算)$/i.test(normalizeLabel(el.textContent))
    );
    if (!accItems.length) return false;
    const accBtn = accItems[0];
    if (
      accBtn.getAttribute('aria-selected') === 'true' ||
      accBtn.getAttribute('aria-current') === 'page' ||
      accBtn.getAttribute('aria-current') === 'true' ||
      accBtn.getAttribute('data-active') === 'true' ||
      accBtn.getAttribute('data-state') === 'active' ||
      accBtn.getAttribute('data-selected') === 'true'
    ) {
      return true;
    }
    // 兜底：比较计算背景色，选中项通常带有非透明高亮底色而多数其他项为透明
    try {
      const accBg = window.getComputedStyle(accBtn).backgroundColor;
      const isTransparent = !accBg || accBg === 'transparent' || /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(accBg);
      if (!isTransparent) {
        const sameBgCount = layout.items.filter((el) => window.getComputedStyle(el).backgroundColor === accBg).length;
        if (sameBgCount === 1) return true;
      }
    } catch {}
    return false;
  }

  function isVerticalFlowContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'flex' || cs.display === 'inline-flex') {
      return cs.flexDirection === 'column' || cs.flexDirection === 'column-reverse';
    }
    if (cs.display === 'grid' || cs.display === 'inline-grid') {
      return false;
    }
    return cs.display === 'block' || cs.display === 'flow-root';
  }

  function findAccountMountTarget(layout) {
    if (!layout || !layout.contentPane || hakimiActive) return null;
    const pane = layout.contentPane;
    const paneRect = pane.getBoundingClientRect();

    // 1) 查找官方 Sign out 按钮（最精准定位锚点）
    const buttons = [...pane.querySelectorAll('button, a, [role="button"]')].filter(
      (b) => isVisible(b) && !b.closest(`#${HOST_ID}, #${ACC_QUICK_HOST_ID}`)
    );
    const signOutBtn = buttons.find((b) =>
      /\b(?:sign\s*out|log\s*out)\b|退出登录|登出|退出账号|^退出$/i.test(normalizeLabel(b.textContent))
    );

    // 2) 查找顶部 Account 标题（兼容 h1/h2/h3 与 div/span 标题）
    let accountHeading = null;
    const titleCandidates = pane.querySelectorAll('h1, h2, h3, [role="heading"], div, span');
    for (const el of titleCandidates) {
      if (el.children.length > 1) continue;
      if (el.closest(`#${HOST_ID}, #${ACC_QUICK_HOST_ID}`)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top - paneRect.top > 140 || r.height > 48) continue;
      const t = normalizeLabel(el.textContent);
      if (/^(?:account|账户|账号|auth\s+and\s+billing|身份验证与计费|身份验证和结算)$/i.test(t)) {
        const fs = parseFloat(window.getComputedStyle(el).fontSize) || 13;
        if (fs >= 14 || /^H[1-3]$/.test(el.tagName)) {
          accountHeading = el;
          break;
        }
      }
    }

    const navSelected = isAccountNavSelected(layout);
    if (!signOutBtn && !accountHeading && !navSelected) return null;

    // 如果命中了 Sign out 按钮：沿其父链找到所在竖排列表容器与直接子块，紧贴插在该块正下方
    if (signOutBtn) {
      let block = signOutBtn;
      let cur = signOutBtn.parentElement;
      for (let d = 0; cur && cur !== pane && d < 8; d++) {
        const cr = cur.getBoundingClientRect();
        if (cr.width >= 300 && isVerticalFlowContainer(cur)) {
          // 优先选择包含多个子块（如账户信息 + Sign out）的竖排主列容器
          const visibleKids = [...cur.children].filter((c) => c.id !== ACC_QUICK_HOST_ID && isVisible(c));
          if (visibleKids.length >= 2 || cr.height >= 180) {
            return { mode: 'after', refEl: block, container: cur };
          }
        }
        block = cur;
        cur = cur.parentElement;
      }
    }

    // 兜底：在 pane 内找最合适的主竖排滚动容器，挂在其末尾
    const scrollables = [...pane.querySelectorAll('div, section, main')].filter((el) => {
      if (el.id === HOST_ID || el.id === ACC_QUICK_HOST_ID || el.closest(`#${HOST_ID}, #${ACC_QUICK_HOST_ID}`)) return false;
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 280 || r.height < 140) return false;
      const cs = window.getComputedStyle(el);
      return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && isVerticalFlowContainer(el);
    });
    const container = scrollables[0] || (accountHeading && accountHeading.parentElement) || pane;
    return { mode: 'append', refEl: null, container };
  }

  function buildAccountQuickCardStyles(palette) {
    const { dark, bg, fg, accent, accentFg } = palette;
    const accentHover = `color-mix(in srgb, ${accent} 86%, ${fg})`;
    const accentSoft = `color-mix(in srgb, ${accent} ${dark ? '20%' : '13%'}, ${bg})`;
    const accentBorder = `color-mix(in srgb, ${accent} 38%, transparent)`;
    const pillBg = `color-mix(in srgb, ${fg} ${dark ? '10%' : '6%'}, ${bg})`;
    const pillHover = `color-mix(in srgb, ${fg} ${dark ? '16%' : '11%'}, ${bg})`;
    const disabledBg = `color-mix(in srgb, ${fg} ${dark ? '6%' : '4%'}, ${bg})`;
    const disabledFg = `color-mix(in srgb, ${fg} 34%, ${bg})`;
    const borderHair = `color-mix(in srgb, ${fg} ${dark ? '13%' : '10%'}, transparent)`;
    const dividerHair = `color-mix(in srgb, ${fg} ${dark ? '10%' : '8%'}, transparent)`;
    const textMuted = `color-mix(in srgb, ${fg} 56%, ${bg})`;

    return `
      :host {
        all: initial;
        display: block;
        width: 100%;
        margin-top: 18px;
        font: 13.5px/1.5 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        color: ${fg};
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .qcard {
        border: 1px solid ${borderHair};
        border-radius: 14px;
        padding: 0;
        background: ${bg};
        overflow: hidden;
      }
      .qhead {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 14px 18px;
      }
      .qtitle {
        font-size: 13.5px;
        font-weight: 600;
      }
      .qsub {
        font-size: 12px;
        color: ${textMuted};
        margin-top: 2px;
      }
      .qacts { display: flex; gap: 8px; flex-shrink: 0; }
      .qrow {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 18px;
        border-top: 1px solid ${dividerHair};
      }
      .qname { font-weight: 500; font-size: 13.5px; }
      .qmeta { font-size: 12px; color: ${textMuted}; }
      .tag-active {
        display: inline-flex;
        align-items: center;
        font-size: 11px;
        font-weight: 500;
        padding: 1px 8px;
        margin-left: 8px;
        border-radius: 999px;
        background: ${accentSoft};
        color: ${accent};
      }
      button {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 30px;
        padding: 0 13px;
        border: none;
        border-radius: 999px;
        background: ${pillBg};
        color: inherit;
        font: 12.5px/1 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease;
      }
      button:hover:not(:disabled) { background: ${pillHover}; }
      button:disabled {
        background: ${disabledBg};
        color: ${disabledFg};
        cursor: not-allowed;
      }
      button.primary {
        background: ${accent};
        color: ${accentFg};
      }
      button.primary:hover:not(:disabled) { background: ${accentHover}; }
      .qmsg {
        margin: 0 18px 12px;
        padding: 8px 12px;
        border-radius: 10px;
        font-size: 12px;
        background: ${accentSoft};
        border: 1px solid ${accentBorder};
        color: ${fg};
      }
    `;
  }

  function renderAccountQuickCard(shadow, state, accData, layout) {
    const dark = detectDarkTheme();
    const palette = resolveNativePalette(dark, state && state.officialTheme);
    const zh = isZhMode(state);
    const t = (z, e) => tr(zh, z, e);
    applyShadowCss(shadow, palette, buildAccountQuickCardStyles);

    const list = Array.isArray(accData?.accounts) ? accData.accounts : [];
    const activeId = accData?.activeId || '';
    const rowsHtml = list.length
      ? list.map((acc) => {
          const isActive = acc.id === activeId;
          const metaParts = [
            acc.planName || '',
            acc.maskedEmail || '',
            acc.sharesOfficialSlot ? t('共用系统登录槽位', 'Shares system login slot') : '',
          ].filter(Boolean);
          const meta = metaParts.map(escHtml).join(' · ');
          return `
            <div class="qrow">
              <div>
                <div class="qname">${escHtml(acc.name)}${isActive ? `<span class="tag-active">${t('当前', 'Active')}</span>` : ''}</div>
                ${meta ? `<div class="qmeta">${meta}</div>` : ''}
              </div>
              ${isActive
                ? `<button type="button" data-q-refresh="${escHtml(acc.id)}">${t('更新快照', 'Refresh')}</button>`
                : `<button type="button" class="primary" data-q-switch="${escHtml(acc.id)}">${t('切换', 'Switch')}</button>`}
            </div>
          `;
        }).join('')
      : `<div class="qrow"><div class="qmeta">${t('暂未保存账号。保存当前号后，点上方 Sign out 登录新号即可快切。', 'No saved accounts yet. Save this account, then sign out above to add another.')}</div></div>`;

    shadow.innerHTML = `
      <div class="qcard">
        <div class="qhead">
          <div>
            <div class="qtitle">${t('哈基米多账号快切', 'Hakimi Account Switch')}</div>
            <div class="qsub">${t('DPAPI 加密保存，切换保留界面设置与历史对话。', 'Encrypted with Windows DPAPI. Preserves settings and history.')}</div>
          </div>
          <div class="qacts">
            <button type="button" id="q-save-cur">${t('保存当前号', 'Save Current')}</button>
            <button type="button" id="q-manage">${t('管理 →', 'Manage →')}</button>
          </div>
        </div>
        <div id="q-msg" class="qmsg" hidden></div>
        ${rowsHtml}
      </div>
    `;

    const showMsg = (txt) => {
      const m = shadow.getElementById('q-msg');
      if (m) {
        m.textContent = txt;
        m.hidden = !txt;
      }
    };

    shadow.getElementById('q-manage')?.addEventListener('click', () => {
      const navBtn = layout.nav.querySelector(`[${NAV_ATTR}="true"]`);
      if (navBtn) void activateHakimiPanel(layout, navBtn, 'accounts');
    });

    shadow.getElementById('q-save-cur')?.addEventListener('click', async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      b.textContent = t('保存中…', 'Saving…');
      try {
        const res = await ipcRenderer.invoke('hakimi:accounts-save-current', {});
        accountsState = res.state;
        renderAccountQuickCard(shadow, state, accountsState, layout);
        showMsg(t(`已保存账号「${res.account.name}」。`, `Saved "${res.account.name}".`));
      } catch (e) {
        showMsg(t('保存失败：', 'Save failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
        b.disabled = false;
        b.textContent = t('保存当前号', 'Save Current');
      }
    });

    for (const b of shadow.querySelectorAll('[data-q-refresh]')) {
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const res = await ipcRenderer.invoke('hakimi:accounts-save-current', { overwriteId: b.dataset.qRefresh });
          accountsState = res.state;
          renderAccountQuickCard(shadow, state, accountsState, layout);
          showMsg(t(`已更新「${res.account.name}」的凭据快照。`, `Refreshed "${res.account.name}".`));
        } catch (e) {
          showMsg(t('更新失败：', 'Refresh failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
          b.disabled = false;
        }
      });
    }

    for (const b of shadow.querySelectorAll('[data-q-switch]')) {
      b.addEventListener('click', async () => {
        b.disabled = true;
        showMsg(t('等待系统确认…', 'Waiting for confirmation…'));
        try {
          const r = await ipcRenderer.invoke('hakimi:accounts-switch', b.dataset.qSwitch);
          if (r && r.canceled) {
            showMsg(t('已取消切换。', 'Switch canceled.'));
            b.disabled = false;
          } else {
            showMsg(t('正在切换账号，应用即将重启…', 'Switching account. App will restart shortly…'));
          }
        } catch (e) {
          showMsg(t('切换失败：', 'Switch failed: ') + ((e && e.message) || t('未知错误', 'Unknown error')));
          b.disabled = false;
        }
      });
    }
  }

  async function syncAccountQuickSwitchCard(layout) {
    const target = findAccountMountTarget(layout);
    if (!target) {
      removeAccountQuickSwitchCard();
      return;
    }

    // fail-closed：无法读取 bootInfo、处于 Remote SSH 远端窗口、或模块关闭时均不挂载快切卡片
    if (!cachedBootInfo || cachedBootInfo.isRemoteWindow || cachedBootInfo.config?.modules?.accountSwitcher === false) {
      removeAccountQuickSwitchCard();
      return;
    }

    const existing = document.getElementById(ACC_QUICK_HOST_ID);
    if (existing && existing.isConnected && existing.parentElement === target.container) return;

    const mountWithData = (accData, stateObj) => {
      const stillTarget = findAccountMountTarget(layout);
      if (!stillTarget) {
        removeAccountQuickSwitchCard();
        return;
      }
      removeAccountQuickSwitchCard();
      const host = document.createElement('div');
      host.id = ACC_QUICK_HOST_ID;
      host.style.cssText = 'display:block;width:100%;max-width:760px;box-sizing:border-box;flex-shrink:0;';
      const sh = host.attachShadow({ mode: 'open' });
      if (stillTarget.mode === 'after' && stillTarget.refEl && stillTarget.refEl.parentElement === stillTarget.container) {
        stillTarget.refEl.insertAdjacentElement('afterend', host);
      } else {
        stillTarget.container.appendChild(host);
      }
      renderAccountQuickCard(sh, stateObj, accData, layout);
    };

    const quickState = cachedBootInfo || { config: { modules: { accountSwitcher: true } }, isRemoteWindow: false };

    // 命中缓存时 0ms 同帧立刻渲染，随后后台静默校验更新
    if (accountsState) {
      mountWithData(accountsState, quickState);
    }

    if (accQuickLoading) return;
    accQuickLoading = true;
    try {
      const freshAcc = await ipcRenderer.invoke('hakimi:accounts-list').catch(() => ({ activeId: '', accounts: [] }));
      const changed = !accountsState || JSON.stringify(freshAcc) !== JSON.stringify(accountsState);
      accountsState = freshAcc;
      if (changed || !document.getElementById(ACC_QUICK_HOST_ID)) {
        mountWithData(accountsState, quickState);
      }
    } catch {
      if (!accountsState) removeAccountQuickSwitchCard();
    } finally {
      accQuickLoading = false;
    }
  }

  function syncNavButtonLabels(cfgOverride) {
    const label = tr(isZhMode(cfgOverride || cachedBootInfo), '哈基米设置', 'Hakimi');
    for (const navBtn of document.querySelectorAll(`[${NAV_ATTR}="true"]`)) {
      if (navBtn.textContent !== label) navBtn.textContent = label;
    }
  }

  function ensureHakimiSettingsMounted() {
    const layout = findSettingsLayout();
    if (!layout) {
      removeAccountQuickSwitchCard();
      if (activeLayout && !activeLayout.nav.isConnected) {
        void flushPendingTextInputs();
        clearTextFlushers();
        clearSelectListeners();
        clearKeyRecorder();
        activeLayout = null;
        hakimiActive = false;
        currentSubpage = '';
      }
      return;
    }

    if (!layout.nav.querySelector(`[${NAV_ATTR}="true"]`)) {
      const templateItem = layout.items[layout.items.length - 1];
      const btn = document.createElement(templateItem.tagName.toLowerCase() === 'a' ? 'button' : templateItem.tagName.toLowerCase());
      if (btn.tagName === 'BUTTON') btn.type = 'button';
      btn.className = templateItem.className;
      btn.setAttribute(NAV_ATTR, 'true');
      btn.setAttribute('aria-selected', 'false');
      btn.style.cursor = 'pointer';
      btn.textContent = tr(isZhMode(cachedBootInfo), '哈基米设置', 'Hakimi');

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void activateHakimiPanel(layout, btn);
      });

      if (!layout.nav.dataset.hakimiNavBound) {
        layout.nav.dataset.hakimiNavBound = '1';
        layout.nav.addEventListener('click', (e) => {
          const clickedHakimi = e.target && e.target.closest && e.target.closest(`[${NAV_ATTR}="true"]`);
          if (!clickedHakimi && hakimiActive) {
            deactivateHakimiPanel(layout);
          }
          if (!clickedHakimi) {
            requestAnimationFrame(() => void syncAccountQuickSwitchCard(layout));
            setTimeout(() => void syncAccountQuickSwitchCard(layout), 100);
          }
        }, true);
      }

      templateItem.parentElement.appendChild(btn);
      // 设置弹窗刚打开时后台静默预热账号列表，点到 Account 瞬间 0ms 渲染
      if (!accountsState && cachedBootInfo && !cachedBootInfo.isRemoteWindow) {
        ipcRenderer.invoke('hakimi:accounts-list').then((d) => { accountsState = d; }).catch(() => {});
      }
    }

    syncNavButtonLabels();
    void syncAccountQuickSwitchCard(layout);
  }

  // 全局捕获监听：无论 Account / 其他设置项与「哈基米设置」是否在同一个子分组容器内，点击左侧任意其他设置项均立即切回官方页
  document.addEventListener('click', (e) => {
    const target = e.target && e.target.nodeType === 1 ? e.target : null;
    if (!target) return;
    if (target.closest(`#${HOST_ID}, #${ACC_QUICK_HOST_ID}, [${NAV_ATTR}="true"]`)) return;
    const clickedBtn = target.closest('button, a, [role="tab"], [role="menuitem"]');
    if (!clickedBtn) return;

    const layout = findSettingsLayout() || activeLayout;
    if (!layout || !layout.nav || !layout.nav.isConnected) return;

    // 判断被点击的按钮位于设置左侧导航栏区域内（即使属于不同分组，横向范围与左侧栏一致）
    const navRect = layout.nav.getBoundingClientRect();
    const btnRect = clickedBtn.getBoundingClientRect();
    const inSettingsLeftColumn =
      btnRect.width > 0 &&
      btnRect.left >= navRect.left - 24 &&
      btnRect.right <= navRect.right + 24 &&
      btnRect.height >= 18 &&
      btnRect.height <= 68;
    if (!inSettingsLeftColumn) return;

    if (hakimiActive) {
      deactivateHakimiPanel(layout);
    }
    requestAnimationFrame(() => void syncAccountQuickSwitchCard(findSettingsLayout() || layout));
    setTimeout(() => void syncAccountQuickSwitchCard(findSettingsLayout() || layout), 100);
  }, true);

  ipcRenderer.on('hakimi:config-changed', (_event, payload) => {
    if (payload && payload.config) {
      const prevBrand = cachedBootInfo?.config?.appearance?.brandTitle;
      const prevUiLang = cachedBootInfo?.config?.appearance?.uiLanguage;
      cachedBootInfo = { ...(cachedBootInfo || {}), config: payload.config, isRemoteWindow: payload.isRemoteWindow };
      if (typeof window.__HAKIMI_SET_UI_LANGUAGE__ === 'function') {
        window.__HAKIMI_SET_UI_LANGUAGE__((payload.config.appearance && payload.config.appearance.uiLanguage) || 'auto');
      }
      if (prevBrand !== payload.config.appearance?.brandTitle && typeof window.__HAKIMI_SET_BRAND_TITLE__ === 'function') {
        window.__HAKIMI_SET_BRAND_TITLE__((payload.config.appearance && payload.config.appearance.brandTitle) || 'hakimi');
      }
      syncNavButtonLabels(payload.config);
      if (prevUiLang !== payload.config.appearance?.uiLanguage && hakimiActive) {
        const host = document.getElementById(HOST_ID);
        if (host && host.shadowRoot) {
          renderPanel(host.shadowRoot, payload);
        }
      }
    }
  });

  let scanTimer = null;
  function scheduleMountCheck() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      try { ensureHakimiSettingsMounted(); } catch {}
    }, 60);
  }

  function startSettingsWatcher() {
    scheduleMountCheck();
    const obs = new MutationObserver(scheduleMountCheck);
    if (document.body) obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startSettingsWatcher, { once: true });
  } else {
    startSettingsWatcher();
  }
})();
