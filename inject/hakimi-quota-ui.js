;(() => {
  'use strict';
  if (!process.isMainFrame || window.location.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
    return;
  }
  if (window.__HAKIMI_QUOTA_UI_LOADED__) return;
  window.__HAKIMI_QUOTA_UI_LOADED__ = true;

  const { ipcRenderer } = require('electron');
  const OVERLAY_HOST_ID = 'hakimi-quota-overlay-host';
  const HIDDEN_MODEL_MARK = 'data-hakimi-hidden-model';
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = window.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }

  function fmtCountdown(resetAt) {
    if (!resetAt || resetAt <= Date.now()) return '';
    const diffMin = Math.max(1, Math.round((resetAt - Date.now()) / 60000));
    const days = Math.floor(diffMin / (60 * 24));
    const hours = Math.floor((diffMin % (60 * 24)) / 60);
    const mins = diffMin % 60;
    if (days > 0) return `${days}天${hours}小时后重置`;
    if (hours > 0) return `${hours}小时${mins}分后重置`;
    return `${mins}分钟后重置`;
  }

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeModelLabel(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  /* ---------------- 配置与状态 ---------------- */

  let bootInfo = null;
  let bootCfg = null;
  try {
    bootInfo = window.__HAKIMI_BOOT_INFO__ !== undefined
      ? window.__HAKIMI_BOOT_INFO__
      : ipcRenderer.sendSync('hakimi:get-boot-config');
    bootCfg = bootInfo && bootInfo.config;
  } catch {}

  let isRemoteWindow = Boolean(bootInfo && bootInfo.isRemoteWindow);
  const isZh = () => {
    if (typeof window.__HAKIMI_DETECT_ZH__ === 'function') {
      return window.__HAKIMI_DETECT_ZH__();
    }
    const lang = (document.documentElement && document.documentElement.lang) || (navigator && navigator.language) || '';
    return !lang || /^zh/i.test(lang);
  };
  const t = (zh, en) => (isZh() ? zh : en);

  let modules = {
    effortShortcuts: bootCfg?.modules?.effortShortcuts !== false,
    modelVisibility: bootCfg?.modules?.modelVisibility !== false,
  };

  let quotaPrefs = {
    hiddenModels: Array.isArray(bootCfg?.quota?.hiddenModels) ? [...bootCfg.quota.hiddenModels] : [],
    shortcuts: {
      toggleOverlay: bootCfg?.quota?.shortcuts?.toggleOverlay || 'Alt+Shift+M',
      nextModel: bootCfg?.quota?.shortcuts?.nextModel || 'Alt+Shift+]',
      prevModel: bootCfg?.quota?.shortcuts?.prevModel || 'Alt+Shift+[',
      effortUp: bootCfg?.quota?.shortcuts?.effortUp || 'Alt+Shift+ArrowUp',
      effortDown: bootCfg?.quota?.shortcuts?.effortDown || 'Alt+Shift+ArrowDown',
      directModels: { ...(bootCfg?.quota?.shortcuts?.directModels || {}) },
    },
  };

  let quotaData = null;
  let discoveredDomModels = [];
  let overlayHost = null;
  let overlayShadow = null;
  let overlayMode = ''; // '' | 'shortcuts' | 'visibility'
  let recordingShortcutKey = '';
  let toastTimer = null;

  async function patchPrefs(patch) {
    if (isRemoteWindow) {
      showToast(t('Remote SSH 远端窗口不支持修改本机配置，请在本地窗口中调整。', 'Remote SSH windows are read-only; edit settings in a local window.'));
      return;
    }
    if (patch && patch.quota) {
      quotaPrefs = {
        ...quotaPrefs,
        ...patch.quota,
        shortcuts: {
          ...quotaPrefs.shortcuts,
          ...(patch.quota.shortcuts || {}),
        },
      };
      if (overlayMode) renderOverlay();
    }
    try {
      const fullPatch = {
        ...(patch || {}),
        quota: JSON.parse(JSON.stringify(quotaPrefs)),
      };
      const state = await ipcRenderer.invoke('hakimi:quota-patch-prefs', fullPatch);
      applyStateUpdate(state);
    } catch {}
  }

  function applyStateUpdate(state) {
    if (typeof state?.isRemoteWindow === 'boolean') {
      isRemoteWindow = state.isRemoteWindow;
    }
    const cfg = state && state.config;
    if (!cfg) return;
    if (cfg.modules) {
      modules = {
        effortShortcuts: cfg.modules.effortShortcuts !== false,
        modelVisibility: cfg.modules.modelVisibility !== false,
      };
    }
    if (cfg.quota) {
      quotaPrefs = {
        hiddenModels: Array.isArray(cfg.quota.hiddenModels) ? [...cfg.quota.hiddenModels] : [],
        shortcuts: {
          toggleOverlay: cfg.quota.shortcuts?.toggleOverlay || 'Alt+Shift+M',
          nextModel: cfg.quota.shortcuts?.nextModel || 'Alt+Shift+]',
          prevModel: cfg.quota.shortcuts?.prevModel || 'Alt+Shift+[',
          effortUp: cfg.quota.shortcuts?.effortUp || 'Alt+Shift+ArrowUp',
          effortDown: cfg.quota.shortcuts?.effortDown || 'Alt+Shift+ArrowDown',
          directModels: { ...(cfg.quota.shortcuts?.directModels || {}) },
        },
      };
    }
    applyModelVisibilityToDom();
    if (overlayMode) renderOverlay();
  }

  /* ---------------- 原生模型选择器读写与隐藏过滤 ---------------- */

  function getModelTrigger() {
    const list = [...document.querySelectorAll('[data-testid="model-selector-trigger"]')].filter(isVisible);
    return list[0] || null;
  }

  function readCurrentModelAndEffort() {
    const trigger = getModelTrigger();
    if (!trigger) return { model: '', effort: '' };
    const text = normalizeModelLabel(trigger.textContent);
    const effortAttr = trigger.getAttribute('data-effort') || trigger.querySelector('[data-effort]')?.getAttribute('data-effort') || '';
    let effort = effortAttr;
    if (!effort) {
      const m = text.match(/\b(Minimal|Low|Medium|High|Max|Extreme|None)\b/i);
      if (m) effort = m[1];
    }
    return { model: text, effort };
  }

  function getAllKnownModelLabels() {
    const set = new Set();
    for (const m of quotaData?.models || []) {
      if (m.label) set.add(normalizeModelLabel(m.label));
    }
    for (const label of discoveredDomModels) {
      if (label) set.add(label);
    }
    return [...set];
  }

  function isModelHidden(label) {
    if (!modules.modelVisibility) return false;
    const norm = normalizeModelLabel(label).toLowerCase();
    return quotaPrefs.hiddenModels.some((h) => h.toLowerCase() === norm || norm.includes(h.toLowerCase()));
  }

  function applyModelVisibilityToDom() {
    const items = [...document.querySelectorAll('[data-testid="model-selector-item"]')];
    if (!items.length) return;

    const labels = [];
    for (const el of items) {
      const label = normalizeModelLabel(el.textContent);
      if (label && !labels.includes(label)) labels.push(label);
    }
    if (labels.length) {
      discoveredDomModels = labels;
    }

    if (!modules.modelVisibility || overlayMode === 'visibility') {
      for (const el of items) {
        if (el.getAttribute(HIDDEN_MODEL_MARK) === '1') {
          el.style.display = '';
          el.removeAttribute(HIDDEN_MODEL_MARK);
        }
      }
      return;
    }

    // 防止用户不小心隐藏了所有模型，至少保留 1 个可见项
    const visibleCandidates = items.filter((el) => !isModelHidden(el.textContent));
    if (visibleCandidates.length === 0) {
      for (const el of items) {
        if (el.getAttribute(HIDDEN_MODEL_MARK) === '1') {
          el.style.display = '';
          el.removeAttribute(HIDDEN_MODEL_MARK);
        }
      }
      return;
    }

    for (const el of items) {
      if (isModelHidden(el.textContent)) {
        el.style.display = 'none';
        el.setAttribute(HIDDEN_MODEL_MARK, '1');
      } else if (el.getAttribute(HIDDEN_MODEL_MARK) === '1') {
        el.style.display = '';
        el.removeAttribute(HIDDEN_MODEL_MARK);
      }
    }
  }

  async function withOpenModelSelector(fn) {
    const trigger = getModelTrigger();
    if (!trigger) return { ok: false, msg: '当前页面未找到模型选择器，请先进入对话页。' };

    const alreadyOpen = Boolean(document.querySelector('[data-testid="model-selector-list"]'));
    if (!alreadyOpen) {
      trigger.click();
      for (let i = 0; i < 16; i++) {
        if (document.querySelector('[data-testid="model-selector-list"], [data-testid="model-selector-item"], [data-testid="model-selector-effort-option"]')) {
          break;
        }
        await pause(45);
      }
    }
    applyModelVisibilityToDom();
    const res = await fn();
    // 若菜单仍开着且操作失败，按 ESC 关掉避免留在页面上
    if (!res.ok && !alreadyOpen && document.querySelector('[data-testid="model-selector-list"]')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    return res;
  }

  async function stepEffort(delta) {
    return withOpenModelSelector(async () => {
      const opts = [...document.querySelectorAll('[data-testid="model-selector-effort-option"], [data-effort]')]
        .filter((el) => isVisible(el) && el.getAttribute('data-testid') !== 'model-selector-trigger');
      if (opts.length < 2) {
        return { ok: false, msg: '当前模型不支持多档位 Effort 思考调节。' };
      }
      let curIdx = opts.findIndex(
        (el) =>
          el.getAttribute('aria-selected') === 'true' ||
          el.getAttribute('aria-checked') === 'true' ||
          el.getAttribute('aria-pressed') === 'true' ||
          el.getAttribute('data-state') === 'checked' ||
          el.getAttribute('data-active') === 'true'
      );
      if (curIdx < 0) curIdx = 0;
      const nextIdx = Math.max(0, Math.min(opts.length - 1, curIdx + delta));
      if (nextIdx === curIdx) {
        const label = normalizeModelLabel(opts[curIdx].textContent || opts[curIdx].getAttribute('data-effort'));
        return { ok: false, msg: delta > 0 ? `已是最高思考档位（${label}）` : `已是最低思考档位（${label}）` };
      }
      const target = opts[nextIdx];
      const nextLabel = normalizeModelLabel(target.textContent || target.getAttribute('data-effort'));
      target.click();
      return { ok: true, msg: `思考档位已切换为：${nextLabel}` };
    });
  }

  async function switchModelByDirection(delta) {
    return withOpenModelSelector(async () => {
      const items = [...document.querySelectorAll('[data-testid="model-selector-item"]')].filter(
        (el) => isVisible(el) && el.getAttribute(HIDDEN_MODEL_MARK) !== '1'
      );
      if (!items.length) return { ok: false, msg: '未找到可切换的模型列表。' };
      const curLabel = normalizeModelLabel(getModelTrigger()?.textContent).toLowerCase();
      let curIdx = items.findIndex(
        (el) =>
          el.getAttribute('aria-selected') === 'true' ||
          el.getAttribute('data-selected') === 'true' ||
          (curLabel && normalizeModelLabel(el.textContent).toLowerCase() === curLabel)
      );
      if (curIdx < 0 && curLabel) {
        curIdx = items.findIndex((el) => {
          const itemLbl = normalizeModelLabel(el.textContent).toLowerCase();
          return itemLbl && (curLabel.includes(itemLbl) || itemLbl.includes(curLabel));
        });
      }
      if (curIdx < 0) curIdx = 0;
      const nextIdx = (curIdx + delta + items.length) % items.length;
      const target = items[nextIdx];
      const label = normalizeModelLabel(target.textContent);
      target.click();
      return { ok: true, msg: `已切换模型：${label}` };
    });
  }

  async function switchModelByLabel(targetLabel) {
    const needle = normalizeModelLabel(targetLabel).toLowerCase();
    if (!needle) return { ok: false, msg: '未绑定目标模型。' };
    return withOpenModelSelector(async () => {
      const items = [...document.querySelectorAll('[data-testid="model-selector-item"]')].filter(isVisible);
      // 优先精确匹配，避免同前缀模型误命中（P1-11）
      const hit =
        items.find((el) => normalizeModelLabel(el.textContent).toLowerCase() === needle) ||
        items.find((el) => normalizeModelLabel(el.textContent).toLowerCase().includes(needle));
      if (!hit) return { ok: false, msg: `当前列表未找到模型：${targetLabel}` };
      const label = normalizeModelLabel(hit.textContent);
      hit.click();
      return { ok: true, msg: `已直达模型：${label}` };
    });
  }

  async function switchModelBySlot(slot) {
    const bound = quotaPrefs.shortcuts.directModels?.[slot];
    if (bound) return switchModelByLabel(bound);
    const visibleModels = getAllKnownModelLabels().filter((l) => !isModelHidden(l));
    const idx = Number(slot) - 1;
    if (visibleModels[idx]) return switchModelByLabel(visibleModels[idx]);
    return { ok: false, msg: `快捷键位 ${slot} 尚未绑定模型（按 ${quotaPrefs.shortcuts.toggleOverlay} 打开浮层配置）` };
  }

  /* ---------------- 快捷键匹配与全局监听 ---------------- */

  const CODE_KEY_MAP = {
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
    Backquote: '`',
    Space: 'Space',
  };

  function normalizeEventKey(e) {
    const code = String(e.code || '');
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (CODE_KEY_MAP[code]) return CODE_KEY_MAP[code];
    if (/^(ArrowUp|ArrowDown|ArrowLeft|ArrowRight|F\d{1,2}|Home|End|PageUp|PageDown|Tab|Enter|Backspace|Delete|Insert)$/.test(code)) {
      return code;
    }
    const k = String(e.key || '');
    if (k === ' ') return 'Space';
    return k.length === 1 ? k.toUpperCase() : k;
  }

  function eventToCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');
    const key = e.key;
    if (!['Control', 'Alt', 'Shift', 'Meta'].includes(key)) {
      parts.push(normalizeEventKey(e));
    }
    return parts.join('+');
  }

  function showToast(msg) {
    ensureOverlayHost();
    const el = overlayShadow && overlayShadow.getElementById('q-toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.textContent = msg;
    el.hidden = !msg;
    if (msg) {
      toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
    }
  }

  window.addEventListener('keydown', (e) => {
    // 快捷键录制态
    if (recordingShortcutKey) {
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        recordingShortcutKey = '';
        renderOverlay();
        return;
      }
      const combo = eventToCombo(e);
      if (!combo.includes('+')) {
        showToast('请使用带 Alt / Ctrl / Shift 的组合键，避免与打字冲突。');
        return;
      }
      const key = recordingShortcutKey;
      recordingShortcutKey = '';
      void patchPrefs({ quota: { shortcuts: { [key]: combo } } });
      showToast(`已更新快捷键：${combo}`);
      return;
    }

    if (e.key === 'Escape' && overlayMode) {
      overlayMode = '';
      renderOverlay();
      return;
    }

    if (!modules.effortShortcuts) return;
    if (!e.altKey && !e.ctrlKey && !e.metaKey) return;

    const combo = eventToCombo(e);
    const sc = quotaPrefs.shortcuts;
    if (combo === sc.toggleOverlay) {
      e.preventDefault();
      overlayMode = overlayMode === 'shortcuts' ? '' : 'shortcuts';
      if (overlayMode && !quotaData) void refreshModelListLazy();
      renderOverlay();
    } else if (combo === sc.nextModel) {
      e.preventDefault();
      void switchModelByDirection(1).then((r) => showToast(r.msg));
    } else if (combo === sc.prevModel) {
      e.preventDefault();
      void switchModelByDirection(-1).then((r) => showToast(r.msg));
    } else if (combo === sc.effortUp) {
      e.preventDefault();
      void stepEffort(1).then((r) => showToast(r.msg));
    } else if (combo === sc.effortDown) {
      e.preventDefault();
      void stepEffort(-1).then((r) => showToast(r.msg));
    } else if (e.altKey && e.shiftKey && /^Digit[1-5]$/.test(String(e.code || ''))) {
      e.preventDefault();
      void switchModelBySlot(String(e.code).slice(5)).then((r) => showToast(r.msg));
    } else if (e.altKey && e.shiftKey && /^[1-5]$/.test(e.key)) {
      e.preventDefault();
      void switchModelBySlot(e.key).then((r) => showToast(r.msg));
    }
  }, true);

  /* ---------------- 快捷键浮层 / 模型隐藏编辑 ---------------- */

  let overlayStyleSheet = null;
  let overlayStyleDark = null;

  function ensureOverlayHost() {
    if (!document.body) return;
    if (!overlayHost) {
      overlayHost = document.createElement('div');
      overlayHost.id = OVERLAY_HOST_ID;
      overlayShadow = overlayHost.attachShadow({ mode: 'open' });
      document.body.appendChild(overlayHost);
    }
    const dark = detectDarkTheme();
    if (!overlayStyleSheet || overlayStyleDark !== dark) {
      overlayStyleSheet = overlayStyleSheet || new CSSStyleSheet();
      overlayStyleSheet.replaceSync(`
      :host {
        all: initial;
        font: 12.5px/1.5 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        color: ${dark ? '#e6edf3' : '#1f2328'};
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .toast {
        position: fixed;
        top: 40px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483100;
        padding: 6px 13px;
        border-radius: 8px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#ffffff'};
        box-shadow: 0 8px 24px rgba(0,0,0,0.28);
        white-space: nowrap;
      }
      .mask {
        position: fixed;
        top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.45);
        backdrop-filter: blur(3px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        z-index: 2147483050;
      }
      .box {
        width: min(560px, 92vw);
        max-height: 82vh;
        overflow-y: auto;
        border-radius: 14px;
        border: 1px solid ${dark ? '#30363d' : '#d0d7de'};
        background: ${dark ? '#0d1117' : '#ffffff'};
        box-shadow: 0 20px 56px rgba(0,0,0,0.45);
        padding: 16px 20px 20px;
      }
      .box-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding-bottom: 10px;
        margin-bottom: 12px;
        border-bottom: 1px solid ${dark ? '#21262d' : '#e5e7eb'};
      }
      .box-head h3 { margin: 0; font-size: 15.5px; font-weight: 650; }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 7px 0;
        border-bottom: 1px solid ${dark ? '#21262d' : '#f1f5f9'};
      }
      .muted { color: ${dark ? '#8b949e' : '#59636e'}; font-size: 11.5px; }
      button {
        appearance: none;
        font: inherit;
        cursor: pointer;
        padding: 4px 10px;
        border-radius: 6px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#21262d' : '#f8fafc'};
        color: inherit;
      }
      button:hover { background: ${dark ? '#30363d' : '#e2e8f0'}; }
      button.primary { background: #2563eb; border-color: #2563eb; color: #fff; font-weight: 600; }
      kbd {
        font-family: Consolas, monospace;
        font-size: 11.5px;
        padding: 2px 7px;
        border-radius: 5px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#f1f5f9'};
      }
      select, input[type="number"] {
        padding: 4px 8px;
        border-radius: 6px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#ffffff'};
        color: inherit;
        font: inherit;
      }
      .sec-title { margin: 12px 0 6px; font-size: 12.5px; font-weight: 650; color: ${dark ? '#93c5fd' : '#1d4ed8'}; }
    `);
      overlayShadow.adoptedStyleSheets = [overlayStyleSheet];
      overlayStyleDark = dark;
    }
    if (!overlayShadow.getElementById('q-toast')) {
      overlayShadow.innerHTML = `<div id="q-toast" class="toast" hidden></div><div id="q-mask" class="mask" hidden><div class="box" id="q-box"></div></div>`;
      overlayShadow.getElementById('q-mask').addEventListener('click', (e) => {
        if (e.target && e.target.id === 'q-mask') {
          overlayMode = '';
          recordingShortcutKey = '';
          renderOverlay();
        }
      });
    }
  }

  function renderOverlay() {
    ensureOverlayHost();
    const mask = overlayShadow.getElementById('q-mask');
    const box = overlayShadow.getElementById('q-box');
    if (!overlayMode) {
      mask.hidden = true;
      return;
    }
    mask.hidden = false;

    const allModels = getAllKnownModelLabels();

    if (overlayMode === 'shortcuts') {
      const sc = quotaPrefs.shortcuts;
      const items = [
        { k: 'toggleOverlay', label: t('打开 / 关闭速切面板', 'Toggle quick switcher') },
        { k: 'nextModel', label: t('下一个可见模型', 'Next visible model') },
        { k: 'prevModel', label: t('上一个可见模型', 'Previous visible model') },
        { k: 'effortUp', label: t('提高思考档位', 'Increase effort level') },
        { k: 'effortDown', label: t('降低思考档位', 'Decrease effort level') },
      ];
      const slotRows = ['1', '2', '3', '4', '5'].map((slot) => {
        const cur = sc.directModels?.[slot] || '';
        const options = [
          `<option value="">${t(`自动（第 ${slot} 个可见模型）`, `Auto (visible model #${slot})`)}</option>`,
          ...allModels.map((m) => `<option value="${escHtml(m)}" ${cur === m ? 'selected' : ''}>${escHtml(m)}</option>`),
        ].join('');
        return `<div class="row">
          <span><kbd>Alt+Shift+${slot}</kbd> ${t('直达模型', 'Direct model')}</span>
          <select data-slot="${slot}">${options}</select>
        </div>`;
      }).join('');

      box.innerHTML = `
        <div class="box-head">
          <h3>${t('模型与档位快捷键', 'Model & Effort Shortcuts')}</h3>
          <button type="button" id="ov-close">${t('关闭 (Esc)', 'Close (Esc)')}</button>
        </div>
        <div class="sec-title">${t('快捷键绑定（点击录制）', 'Keybindings (click to record)')}</div>
        ${items.map((it) => `
          <div class="row">
            <span>${it.label}</span>
            <button type="button" data-rec="${it.k}">${recordingShortcutKey === it.k ? t('请按下组合键…', 'Press keys…') : `<kbd>${escHtml(sc[it.k])}</kbd>`}</button>
          </div>
        `).join('')}
        <div class="sec-title">${t('数字键直达', 'Direct Model Slots')}</div>
        ${slotRows}
        <div class="sec-title">${t('立即操作', 'Quick Actions')}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">
          <button type="button" id="act-prev-m">${t('上一个模型', 'Prev Model')}</button>
          <button type="button" id="act-next-m">${t('下一个模型', 'Next Model')}</button>
          <button type="button" id="act-eff-d">${t('降低档位', 'Effort -')}</button>
          <button type="button" id="act-eff-u">${t('提高档位', 'Effort +')}</button>
        </div>
      `;

      box.querySelector('#ov-close').addEventListener('click', () => { overlayMode = ''; recordingShortcutKey = ''; renderOverlay(); });
      for (const b of box.querySelectorAll('[data-rec]')) {
        b.addEventListener('click', () => {
          recordingShortcutKey = b.dataset.rec;
          renderOverlay();
        });
      }
      for (const sel of box.querySelectorAll('[data-slot]')) {
        sel.addEventListener('change', () => {
          void patchPrefs({ quota: { shortcuts: { directModels: { [sel.dataset.slot]: sel.value || '' } } } });
        });
      }
      box.querySelector('#act-prev-m').addEventListener('click', () => { overlayMode = ''; renderOverlay(); void switchModelByDirection(-1).then((r) => showToast(r.msg)); });
      box.querySelector('#act-next-m').addEventListener('click', () => { overlayMode = ''; renderOverlay(); void switchModelByDirection(1).then((r) => showToast(r.msg)); });
      box.querySelector('#act-eff-d').addEventListener('click', () => { overlayMode = ''; renderOverlay(); void stepEffort(-1).then((r) => showToast(r.msg)); });
      box.querySelector('#act-eff-u').addEventListener('click', () => { overlayMode = ''; renderOverlay(); void stepEffort(1).then((r) => showToast(r.msg)); });
      return;
    }

    if (overlayMode === 'visibility') {
      const rows = allModels.length
        ? allModels.map((label) => {
            const hidden = isModelHidden(label);
            return `<label class="row" style="cursor:pointer;">
              <span>${escHtml(label)}</span>
              <input type="checkbox" data-vis-model="${escHtml(label)}" ${hidden ? '' : 'checked'} />
            </label>`;
          }).join('')
        : `<div class="muted" style="padding:12px 0;">${t('暂未扫描到模型列表。请先点击一次对话输入框下方的模型选择器，或点击下方「扫描原生列表」。', 'No models scanned yet. Open the native model selector below the chat input or click "Scan Native List".')}</div>`;

      box.innerHTML = `
        <div class="box-head">
          <h3>${t('原生模型列表显示 / 隐藏管理', 'Model Visibility')}</h3>
          <div style="display:flex;gap:6px;">
            <button type="button" id="vis-scan">${t('扫描原生列表', 'Scan Native List')}</button>
            <button type="button" id="vis-reset">${t('全部显示', 'Show All')}</button>
            <button type="button" id="ov-close">${t('完成', 'Done')}</button>
          </div>
        </div>
        <div class="muted" style="margin-bottom:8px;">${t('取消勾选即可在原生模型选择器中隐藏该模型，并同步从快捷键循环中排除（全局持久化）。', 'Uncheck to hide a model from the native picker and exclude it from shortcut cycling (saved globally).')}</div>
        ${rows}
      `;

      box.querySelector('#ov-close').addEventListener('click', () => {
        overlayMode = '';
        applyModelVisibilityToDom();
        renderOverlay();
      });
      box.querySelector('#vis-reset').addEventListener('click', () => {
        void patchPrefs({ quota: { hiddenModels: [] } });
      });
      box.querySelector('#vis-scan').addEventListener('click', async () => {
        await withOpenModelSelector(async () => ({ ok: false, msg: '' }));
        renderOverlay();
      });
      for (const cb of box.querySelectorAll('[data-vis-model]')) {
        cb.addEventListener('change', () => {
          const target = cb.dataset.visModel;
          const next = new Set(quotaPrefs.hiddenModels);
          if (cb.checked) {
            for (const h of [...next]) {
              if (h.toLowerCase() === target.toLowerCase()) next.delete(h);
            }
          } else {
            next.add(target);
          }
          void patchPrefs({ quota: { hiddenModels: [...next] } });
        });
      }
      return;
    }
  }

  /* ---------------- 按需模型拉取与 DOM 隐藏监听（无常驻卡片、不占侧边栏） ---------------- */

  async function refreshModelListLazy() {
    if (document.hidden) return;
    try {
      quotaData = await ipcRenderer.invoke('hakimi:quota-snapshot');
      if (overlayMode) renderOverlay();
    } catch {}
  }

  function start() {
    applyModelVisibilityToDom();

    let domTimer = null;
    const obs = new MutationObserver(() => {
      if (domTimer) return;
      domTimer = setTimeout(() => {
        domTimer = null;
        applyModelVisibilityToDom();
      }, 160);
    });
    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  ipcRenderer.on('hakimi:config-changed', (_event, state) => {
    applyStateUpdate(state);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
