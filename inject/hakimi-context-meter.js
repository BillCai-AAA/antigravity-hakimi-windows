;(() => {
  'use strict';
  if (!process.isMainFrame || window.location.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
    return;
  }
  if (window.__HAKIMI_CONTEXT_METER_LOADED__) return;
  window.__HAKIMI_CONTEXT_METER_LOADED__ = true;

  const { ipcRenderer } = require('electron');
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const POS_STORAGE_KEY = 'hakimi:context-meter-offset-x';
  const POPOVER_BAR_ID = 'hakimi-ctx-popover-actions';

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isZh() {
    if (typeof window.__HAKIMI_DETECT_ZH__ === 'function') {
      return window.__HAKIMI_DETECT_ZH__();
    }
    const lang = (document.documentElement && document.documentElement.lang) || (navigator && navigator.language) || '';
    return !lang || /^zh/i.test(lang);
  }

  function fmtNum(n) {
    return new Intl.NumberFormat(isZh() ? 'zh-CN' : 'en-US').format(Number(n) || 0);
  }

  function t(zh, en) {
    return isZh() ? zh : en;
  }

  function escHtml(s) {
    return String(s ?? '')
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

  function extractConversationId() {
    const href = String(window.location.href || '');
    const m = href.match(UUID_RE);
    return m ? m[0] : '';
  }

  function isVisibleEl(element) {
    if (!element || element.nodeType !== 1) return false;
    const r = element.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(element).visibility !== 'hidden';
  }

  function findComposer() {
    const all = [...document.querySelectorAll(
      '[contenteditable="true"], textarea'
    )].filter((el) => {
      if (!isVisibleEl(el)) return false;
      if (el.closest('#context-meter-root, #hakimi-settings-panel-host, #hakimi-quota-overlay-host')) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width >= 160 && r.height >= 18;
    });
    if (!all.length) return null;

    // 1. 优先匹配含官方占位/语义特征的主对话输入框
    const scored = all.map((el) => {
      const r = el.getBoundingClientRect();
      const meta = [
        el.getAttribute('placeholder') || '',
        el.getAttribute('data-placeholder') || '',
        el.getAttribute('aria-label') || '',
        el.getAttribute('class') || '',
        el.parentElement?.textContent?.slice(0, 80) || '',
      ].join(' ');
      let score = 0;
      if (/ask anything|@ to mention|\/ for|随便问|随时提问|随意提问|输入消息|prosemirror|tiptap/i.test(meta)) score += 100;
      if (el.getAttribute('role') === 'textbox') score += 30;
      if (r.top >= window.innerHeight * 0.4) score += 40;
      if (r.width >= 300) score += 20;
      score += Math.round(r.top / 20); // 越靠近底部的主对话框优先级越高
      return { el, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0].el;
  }

  /**
   * 探测对话输入框右下角工具栏是否存在官方的 Context Window 圆环指示按钮。
   * 关键：绝不要求发送按钮非禁用（输入框为空时发送按钮是 disabled），确保有字/无字都能 100% 稳定识别。
   */
  function hasOfficialContextIndicatorButton() {
    const editor = findComposer();
    if (!editor) return false;
    const editorRect = editor.getBoundingClientRect();

    let card = editor.parentElement;
    for (let depth = 0; card && depth < 6; depth++, card = card.parentElement) {
      if (card === document.body) break;
      const cr = card.getBoundingClientRect();
      if (cr.height > window.innerHeight * 0.55) break;

      // 在输入卡片底部右侧区域扫描所有可见按钮（包含 disabled 态发送按钮用于几何定位）
      const buttons = [...card.querySelectorAll('button, [role="button"]')].filter((el) => {
        if (!isVisibleEl(el)) return false;
        if (el.id === POPOVER_BAR_ID || el.closest(`#${POPOVER_BAR_ID}, #context-meter-root, [data-testid^="model-selector-"]`)) return false;
        const r = el.getBoundingClientRect();
        return r.top >= editorRect.bottom - 12 && r.left >= cr.left + cr.width * 0.45 && r.height >= 16 && r.height <= 44;
      });
      if (!buttons.length) continue;

      // 1) 显式属性命中
      const attrHit = buttons.find((el) => {
        const meta = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
          el.getAttribute('data-testid') || '',
          el.getAttribute('data-tooltip') || '',
        ].join(' ');
        return /context[\s_-]*(window|usage|meter|indicator)|usage|quota|上下文(?:窗口|占用)/i.test(meta);
      });
      if (attrHit) return true;

      // 2) 几何特征命中：右下角工具栏带 SVG 圆环（<circle> 或 >=2 <path>）的紧凑图标按钮，且排除麦克风/发送/停止/Auto
      const iconBtns = buttons.filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.width > 48) return false;
        if (!el.querySelector('svg')) return false;
        const text = (el.textContent || '').trim();
        if (text.length > 6) return false;
        return true;
      });
      // 右下角常见布局：[Auto v] [圆环] [麦克风] [发送] -> 右侧至少有 3 个紧凑 SVG 图标按钮（或带 circle 的独立圆环按钮）
      const ringSvgBtn = iconBtns.find((el) => {
        const meta = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
          el.getAttribute('data-testid') || '',
        ].join(' ');
        if (/send|发送|voice|mic|record|dictat|语音|麦克风|stop|停止|attach|upload/i.test(meta)) return false;
        const svg = el.querySelector('svg');
        return Boolean(svg && svg.querySelectorAll('circle').length >= 1);
      });
      if (ringSvgBtn) return true;

      if (iconBtns.length >= 3) {
        return true;
      }
    }
    return false;
  }

  /**
   * 探测当前打开的官方 Context Window 弹出卡片及其第一行标题元素（红框落点）。
   * 卡片特征：浮层容器内同时出现 "Context Window"（或"上下文窗口"）标题与 "used" / "tokens" / "Usage" 文案。
   */
  function findOpenContextWindowPopover() {
    // 兼容英文原版与官方中文界面（「上下文窗口大小」/「上下文窗口」/「上下文占用」，P1-09）
    const titleRe = /^(?:Context\s+Window|上下文窗口(?:大小)?|上下文占用)$/i;
    const allNodes = document.querySelectorAll('div, span, h1, h2, h3, h4, p, header');
    for (const el of allNodes) {
      if (el.id === POPOVER_BAR_ID || el.closest(`#${POPOVER_BAR_ID}, #context-meter-root, #hakimi-settings-panel-host`)) continue;
      if (el.children.length > 2) continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!titleRe.test(text)) continue;
      if (!isVisibleEl(el)) continue;

      // 向上找弹出卡片容器（宽度 220~560px，包含 tokens/used/Usage 特征文本）
      let card = el.parentElement;
      for (let d = 0; card && d < 6; d++, card = card.parentElement) {
        if (card === document.body) break;
        const r = card.getBoundingClientRect();
        if (r.width < 200 || r.width > 560 || r.height < 90 || r.height > 760) continue;
        const fullText = card.textContent || '';
        const hasContextStats =
          (/(?:used|已用|已使用|已占用)/i.test(fullText) && /(?:tokens|token|of\s+\d|上下文|对话|指令|空闲|可用)/i.test(fullText)) ||
          (/Instructions and tools|Conversation|Free|Usage|指令与工具|指令和工具|使用情况|用量|可用|剩余额度/i.test(fullText));
        if (hasContextStats) {
          // 标题所在行容器：若 el 的父元素横向占满卡片宽的大半且高度紧凑，就是标题行；否则用 el 自身包一层
          const headerRow =
            el.parentElement &&
            el.parentElement !== card &&
            el.parentElement.getBoundingClientRect().height <= 42
              ? el.parentElement
              : el;
          return { card, titleEl: el, headerRow };
        }
      }
    }
    return null;
  }

  /* ---------------- 一键 /compact 会话压缩 ---------------- */

  function findCompactOption() {
    const options = document.querySelectorAll(
      '[role="option"], [role="menuitem"], [cmdk-item], [data-slash-command], button'
    );
    return [...options].find((el) => {
      if (!isVisibleEl(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const label = (el.getAttribute('aria-label') || el.textContent || '').trim();
      const value = el.getAttribute('data-value') || el.getAttribute('data-slash-command');
      return /^(?:\/?compact|压缩)(?:\s|$)/i.test(label) || /^(?:\/?compact)$/i.test(value ?? '');
    });
  }

  function findSendButton(editor) {
    let area = editor.parentElement;
    for (let depth = 0; area && depth < 9; depth++, area = area.parentElement) {
      if (area === document.body) break;
      const buttons = [...area.querySelectorAll('button')].filter((button) => {
        const label =
          button.getAttribute('aria-label') ||
          button.getAttribute('title') ||
          button.getAttribute('data-testid') ||
          button.textContent.trim();
        return (
          isVisibleEl(button) &&
          !button.disabled &&
          button.getAttribute('aria-disabled') !== 'true' &&
          /^(?:send(?: message| prompt|-message|-button)?|发送(?:消息|提示)?)$/i.test(label)
        );
      });
      if (buttons.length === 1) return buttons[0];
    }
    return null;
  }

  function getEditorDraftText(editor) {
    if (!editor) return '';
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      return String(editor.value || '').trim();
    }
    return String(editor.textContent || '').trim();
  }

  async function runCompactConversation() {
    const editor = findComposer();
    if (!editor) return t('请先打开一个会话。', 'Open a conversation first.');
    if (getEditorDraftText(editor) || editor.querySelector('[contenteditable="false"]')) {
      return t('输入框内有草稿，请先清空或发送后再压缩。', 'Clear or send the current draft before compacting.');
    }
    const urlBefore = window.location.href;
    editor.click();
    editor.focus();
    await pause(50);
    if (document.activeElement !== editor && !editor.contains(document.activeElement)) {
      editor.focus();
    }
    await ipcRenderer.invoke('hakimi-win:compact-input');
    let option;
    for (let i = 0; i < 20 && !option; i++) {
      if (window.location.href !== urlBefore || !editor.isConnected) return t('会话已切换。', 'Conversation changed.');
      option = findCompactOption();
      if (!option) await pause(75);
    }
    if (!option) return t('当前会话未提供 /compact，请在输入框查看。', '/compact is unavailable in this conversation.');
    option.click();
    await pause(160);
    if (window.location.href !== urlBefore || !editor.isConnected) return t('会话已切换。', 'Conversation changed.');
    const selected = [...editor.querySelectorAll('[contenteditable="false"], [data-type]')].some((el) =>
      /(?:\bcompact\b|压缩)/i.test(el.textContent || '')
    );
    const curText = getEditorDraftText(editor);
    if (!selected && !/^\/compact$/i.test(curText)) {
      return t('已选择官方压缩命令，请查看会话状态。', 'Selected /compact. Check the conversation status.');
    }
    const send = findSendButton(editor);
    if (send) {
      send.click();
      await pause(120);
      if (window.location.href !== urlBefore || !editor.isConnected) return t('会话已切换。', 'Conversation changed.');
      return getEditorDraftText(editor)
        ? t('已点击发送按钮，请确认会话是否开始压缩。', 'Send clicked. Verify that compaction started.')
        : t('已提交 /compact 压缩当前会话。', 'Submitted /compact for this conversation.');
    }
    // 兜底：若发送按钮选择器未命中，向输入框派发 Enter 尝试提交（P2-05：未确认按钮点击时不宣称一定已提交）
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    return t('已填入 /compact 并发送回车，请确认会话是否已开始压缩。', 'Entered /compact and pressed Enter. Verify compaction status.');
  }

  /* ---------------- 状态管理 ---------------- */

  let bootCfg = null;
  let isRemoteWindow = false;
  let officialContextIndicator = null; // true | false | null（来自原生 GetUserSettings / antigravity_state.pbtxt）
  let officialIndicatorChecked = false;
  try {
    const boot = window.__HAKIMI_BOOT_INFO__ !== undefined
      ? window.__HAKIMI_BOOT_INFO__
      : ipcRenderer.sendSync('hakimi:get-boot-config');
    bootCfg = boot && boot.config;
    isRemoteWindow = Boolean(boot && boot.isRemoteWindow);
    if (boot && typeof boot.officialContextIndicator === 'boolean') {
      officialContextIndicator = boot.officialContextIndicator;
      officialIndicatorChecked = true;
    }
  } catch {}

  let lastHref = String(window.location.href || '');

  let moduleFlags = {
    contextMeter: bootCfg?.modules?.contextMeter !== false,
    compactButton: bootCfg?.modules?.compactButton !== false,
  };

  let hostEl = null;
  let shadow = null;
  let mainStyleSheet = null;
  let mainStyleDark = null;
  let popoverBarHost = null;
  let popoverBarShadow = null;
  let popoverBarStyleSheet = null;
  let popoverBarStyleDark = null;
  let currentOfficialCard = null;
  let pollTimer = null;
  let toastTimer = null;
  let liveSnapshot = null;
  let detailOpen = false;
  let detailFromPopover = false;
  let popoverUserCollapsed = false;
  let offsetX = 0;

  try {
    const savedX = Number(localStorage.getItem(POS_STORAGE_KEY));
    if (Number.isFinite(savedX) && Math.abs(savedX) < 1200) offsetX = savedX;
  } catch {}

  function anyLiveActionEnabled() {
    if (isRemoteWindow) return false;
    return Boolean(moduleFlags.contextMeter || moduleFlags.compactButton);
  }

  function buildMainCss(dark) {
    return `
      :host {
        all: initial;
        font: 12px/1.4 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        color: ${dark ? '#e6edf3' : '#1f2328'};
        user-select: none;
        -webkit-app-region: no-drag;
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }

      .capsule-shell {
        position: fixed;
        top: 6px;
        left: 50%;
        transform: translateX(calc(-50% + ${offsetX}px));
        z-index: 2147482900;
        -webkit-app-region: no-drag;
      }
      .capsule {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 26px;
        padding: 0 8px 0 9px;
        border-radius: 999px;
        border: 1px solid ${dark ? 'rgba(148,163,184,0.26)' : 'rgba(15,23,42,0.14)'};
        background: ${dark ? 'rgba(22,27,34,0.88)' : 'rgba(255,255,255,0.94)'};
        backdrop-filter: blur(12px);
        box-shadow: 0 2px 10px ${dark ? 'rgba(0,0,0,0.4)' : 'rgba(15,23,42,0.08)'};
        white-space: nowrap;
      }
      .drag-grip {
        cursor: grab;
        color: ${dark ? '#6e7681' : '#94a3b8'};
        font-size: 11px;
        letter-spacing: -1px;
        padding-right: 2px;
      }
      .drag-grip:active { cursor: grabbing; }
      .metric-trigger {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        padding: 0 2px;
        height: 22px;
        cursor: pointer;
        border-radius: 6px;
      }
      .metric-trigger:hover {
        background: ${dark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.05)'};
      }
      .bar-track {
        width: 44px;
        height: 6px;
        border-radius: 999px;
        background: ${dark ? '#30363d' : '#e2e8f0'};
        overflow: hidden;
      }
      .bar-fill {
        height: 100%;
        width: 0%;
        border-radius: 999px;
        background: #3b82f6;
        transition: width 0.25s ease, background-color 0.25s ease;
      }
      .bar-fill.warn { background: #f59e0b; }
      .bar-fill.danger { background: #ef4444; }
      .mono { font-variant-numeric: tabular-nums; font-weight: 600; }
      .muted { color: ${dark ? '#8b949e' : '#59636e'}; }
      .sep {
        width: 1px;
        height: 12px;
        background: ${dark ? '#30363d' : '#d0d7de'};
      }
      .chip {
        display: inline-flex;
        align-items: center;
        padding: 0 5px;
        height: 18px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 550;
      }
      .chip-cold { background: ${dark ? '#1f2937' : '#f1f5f9'}; color: ${dark ? '#93c5fd' : '#475569'}; }
      .chip-good { background: ${dark ? '#122b1d' : '#dcfce7'}; color: ${dark ? '#4ade80' : '#166534'}; }
      .chip-warn { background: ${dark ? '#422006' : '#fef3c7'}; color: ${dark ? '#fbbf24' : '#92400e'}; }
      .chip-err  { background: ${dark ? '#450a0a' : '#fee2e2'}; color: ${dark ? '#f87171' : '#b91c1c'}; }

      .act-btn {
        appearance: none;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#21262d' : '#f8fafc'};
        color: inherit;
        font: 11.5px/1 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        height: 20px;
        padding: 0 7px;
        border-radius: 999px;
        cursor: pointer;
      }
      .act-btn:hover { background: ${dark ? '#30363d' : '#e2e8f0'}; }
      .act-btn:disabled { opacity: 0.55; cursor: default; }

      .toast {
        position: fixed;
        top: 38px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483100;
        padding: 6px 12px;
        border-radius: 8px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#ffffff'};
        box-shadow: 0 8px 24px rgba(0,0,0,0.25);
        font-size: 12px;
        white-space: nowrap;
      }

      .detail-pop {
        position: fixed;
        top: 38px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483050;
        width: min(380px, calc(100vw - 24px));
        max-height: calc(100vh - 48px);
        overflow-y: auto;
        border-radius: 12px;
        border: 1px solid ${dark ? '#30363d' : '#d0d7de'};
        background: ${dark ? '#161b22' : '#ffffff'};
        box-shadow: 0 12px 32px ${dark ? 'rgba(0,0,0,0.55)' : 'rgba(15,23,42,0.14)'};
        padding: 12px 14px;
        user-select: text;
      }
      .pop-head {
        display: flex;
        align-items: center;
        margin-bottom: 8px;
        padding-bottom: 6px;
        border-bottom: 1px solid ${dark ? '#21262d' : '#f1f5f9'};
      }
      .pop-head h3 { margin: 0; font-size: 12.5px; font-weight: 650; color: ${dark ? '#c9d1d9' : '#334155'}; }
      .kv-grid {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        align-items: baseline;
        gap: 6px 14px;
        font-size: 12px;
      }
      .kv-k {
        color: ${dark ? '#8b949e' : '#64748b'};
        white-space: nowrap;
      }
      .kv-v {
        min-width: 0;
        overflow-wrap: anywhere;
        word-break: break-word;
        line-height: 1.45;
      }
      .diag-box {
        margin-top: 9px;
        padding: 8px 10px;
        border-radius: 8px;
        background: ${dark ? '#1c1917' : '#fff7ed'};
        border: 1px solid ${dark ? '#7c2d12' : '#fed7aa'};
        font-size: 11.5px;
      }
      .diag-item + .diag-item { margin-top: 6px; padding-top: 6px; border-top: 1px dashed ${dark ? '#44403c' : '#fdba74'}; }
      .diag-title { font-weight: 650; color: ${dark ? '#fb923c' : '#c2410c'}; }
    `;
  }

  function buildPopoverBarCss(dark) {
    return `
      :host {
        all: initial;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        margin-left: auto;
        font: 11.5px/1 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        color: ${dark ? '#c9d1d9' : '#334155'};
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .pbtn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 22px;
        padding: 0 8px;
        border-radius: 6px;
        border: 1px solid ${dark ? '#30363d' : '#d0d7de'};
        background: ${dark ? '#21262d' : '#f8fafc'};
        color: inherit;
        font: inherit;
        cursor: pointer;
        white-space: nowrap;
      }
      .pbtn:hover { background: ${dark ? '#30363d' : '#e2e8f0'}; }
      .pbtn[aria-pressed="true"] {
        background: ${dark ? '#1d4ed8' : '#eff6ff'};
        border-color: ${dark ? '#3b82f6' : '#93c5fd'};
        color: ${dark ? '#ffffff' : '#1d4ed8'};
        font-weight: 600;
      }
      .pbtn:disabled { opacity: 0.55; cursor: default; }
      .dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #94a3b8;
      }
      .dot.good { background: #10b981; }
      .dot.warn { background: #f59e0b; }
      .dot.err  { background: #ef4444; }
    `;
  }

  function showToast(msg) {
    if (!shadow) return;
    const toast = shadow.getElementById('toast');
    if (!toast) return;
    clearTimeout(toastTimer);
    toast.textContent = msg;
    toast.hidden = !msg;
    if (msg) {
      toastTimer = setTimeout(() => { toast.hidden = true; }, 5000);
    }
  }

  async function triggerCompactWithButton(btn, closePopoverFirst = false) {
    if (btn) btn.disabled = true;
    if (closePopoverFirst) {
      detailOpen = false;
      detailFromPopover = false;
      renderDetailPopover();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await pause(150);
    }
    showToast(t('正在触发 /compact 压缩会话…', 'Running /compact…'));
    try {
      const msg = await runCompactConversation();
      showToast(msg);
    } catch {
      showToast(t('当前窗口无法启动会话压缩。', 'Unable to run /compact in this window.'));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderPopoverBar() {
    if (!popoverBarShadow) return;
    const detailBtn = popoverBarShadow.getElementById('pb-detail');
    const compactBtn = popoverBarShadow.getElementById('pb-compact');
    const dot = popoverBarShadow.getElementById('pb-dot');
    const lbl = popoverBarShadow.getElementById('pb-label');

    detailBtn.hidden = !moduleFlags.contextMeter;
    compactBtn.hidden = !moduleFlags.compactButton;
    detailBtn.title = t('展开或收起会话监控明细', 'Toggle session monitor details');
    compactBtn.textContent = t('压缩', 'Compact');
    compactBtn.title = t('一键执行 /compact 压缩当前会话', 'Run /compact in this conversation');
    detailBtn.setAttribute('aria-pressed', String(detailOpen && detailFromPopover));

    const s = liveSnapshot;
    const diagCount = (s && s.diagnostics && s.diagnostics.length) || 0;
    const baseLabel = t('明细', 'Details');
    if (diagCount > 0) {
      dot.className = 'dot err';
      lbl.textContent = `${baseLabel} ⚠${diagCount}`;
    } else if (s && s.found && s.turnCount) {
      dot.className = s.cacheState === 'drop' ? 'dot err' : s.cacheState === 'low' ? 'dot warn' : 'dot good';
      lbl.textContent = baseLabel;
    } else {
      dot.className = 'dot';
      lbl.textContent = baseLabel;
    }
  }

  let mountedHeaderRow = null;
  let savedHeaderStyles = null;

  function unmountPopoverBar() {
    if (popoverBarHost && popoverBarHost.isConnected) {
      popoverBarHost.remove();
    }
    if (mountedHeaderRow && savedHeaderStyles) {
      try {
        mountedHeaderRow.style.display = savedHeaderStyles.display;
        mountedHeaderRow.style.alignItems = savedHeaderStyles.alignItems;
        mountedHeaderRow.style.justifyContent = savedHeaderStyles.justifyContent;
        mountedHeaderRow.style.gap = savedHeaderStyles.gap;
      } catch {}
    }
    mountedHeaderRow = null;
    savedHeaderStyles = null;
    if (detailFromPopover) {
      detailOpen = false;
      detailFromPopover = false;
      renderDetailPopover();
    }
    popoverUserCollapsed = false;
    currentOfficialCard = null;
  }

  /**
   * 核心编排（严格依据原生设置 + 哈基米设置，绝不在新建会话页弹出顶部浮窗）：
   * 1) 哈基米两项开关全关 -> 顶栏无、卡片内也无；
   * 2) 严格读取原生 Context and quota indicator 开关：一旦原生开启（officialContextIndicator === true）或正打开原生卡片，
   *    直接隐藏顶栏浮窗（不依赖右下角圆环 DOM 是否已渲染），仅在原生卡片打开时挂「明细」「压缩」；
   * 3) 未进入具体会话页（URL 无会话 ID，如新建会话/首页/设置页）-> 顶栏始终隐藏；
   * 4) 仅当已进入具体会话、且原生 Context and quota indicator 关闭时，才在顶栏显示悬浮胶囊。
   */
  function syncPlacement() {
    if (!shadow) return;
    const capsuleShell = shadow.getElementById('capsule-shell');

    if (!anyLiveActionEnabled()) {
      unmountPopoverBar();
      capsuleShell.hidden = true;
      detailOpen = false;
      renderDetailPopover();
      return;
    }

    const openPopover = findOpenContextWindowPopover();
    const convId = extractConversationId();
    const hasRecordedTurns = Boolean(
      liveSnapshot &&
      liveSnapshot.found &&
      Number(liveSnapshot.turnCount) > 0 &&
      (!convId || !liveSnapshot.conversationId || liveSnapshot.conversationId === convId)
    );
    const inSpecificConversation = Boolean(convId) && Boolean(findComposer()) && hasRecordedTurns;

    if (officialContextIndicator === true || Boolean(openPopover)) {
      capsuleShell.hidden = true;
      if (detailOpen && !detailFromPopover) {
        detailOpen = false;
        renderDetailPopover();
      }

      if (openPopover) {
        const justOpened = !currentOfficialCard || !currentOfficialCard.isConnected || currentOfficialCard !== openPopover.card;
        currentOfficialCard = openPopover.card;
        if (!popoverBarHost) {
          popoverBarHost = document.createElement('span');
          popoverBarHost.id = POPOVER_BAR_ID;
          popoverBarShadow = popoverBarHost.attachShadow({ mode: 'open' });
          popoverBarShadow.innerHTML = `
            <button type="button" class="pbtn" id="pb-detail" aria-pressed="false">
              <span class="dot" id="pb-dot"></span><span id="pb-label"></span>
            </button>
            <button type="button" class="pbtn" id="pb-compact"></button>
          `;
          popoverBarShadow.getElementById('pb-detail').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            detailFromPopover = true;
            detailOpen = !detailOpen;
            popoverUserCollapsed = !detailOpen;
            if (detailOpen) void refreshLive();
            renderPopoverBar();
            renderDetailPopover();
          });
          popoverBarShadow.getElementById('pb-compact').addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            void triggerCompactWithButton(e.currentTarget, true);
          });
        }

        const darkNow = detectDarkTheme();
        if (!popoverBarStyleSheet || popoverBarStyleDark !== darkNow) {
          popoverBarStyleSheet = popoverBarStyleSheet || new CSSStyleSheet();
          popoverBarStyleSheet.replaceSync(buildPopoverBarCss(darkNow));
          popoverBarShadow.adoptedStyleSheets = [popoverBarStyleSheet];
          popoverBarStyleDark = darkNow;
        }

        const { headerRow } = openPopover;
        if (popoverBarHost.parentElement !== headerRow) {
          if (mountedHeaderRow && mountedHeaderRow !== headerRow && savedHeaderStyles) {
            try {
              mountedHeaderRow.style.display = savedHeaderStyles.display;
              mountedHeaderRow.style.alignItems = savedHeaderStyles.alignItems;
              mountedHeaderRow.style.justifyContent = savedHeaderStyles.justifyContent;
              mountedHeaderRow.style.gap = savedHeaderStyles.gap;
            } catch {}
          }
          mountedHeaderRow = headerRow;
          savedHeaderStyles = {
            display: headerRow.style.display || '',
            alignItems: headerRow.style.alignItems || '',
            justifyContent: headerRow.style.justifyContent || '',
            gap: headerRow.style.gap || '',
          };
          headerRow.style.display = 'flex';
          headerRow.style.alignItems = 'center';
          headerRow.style.justifyContent = 'space-between';
          headerRow.style.gap = '8px';
          headerRow.appendChild(popoverBarHost);
        }

        // 打开 Context Window 时默认自动展开明细，用户点击「明细」可收起/再展开
        if (justOpened && moduleFlags.contextMeter && !popoverUserCollapsed) {
          detailFromPopover = true;
          detailOpen = true;
          void refreshLive();
        }

        renderPopoverBar();
        if (detailOpen && detailFromPopover) renderDetailPopover();
      } else {
        unmountPopoverBar();
      }
      return;
    }

    // 非具体会话页（含新建会话页）一律不显示顶部浮窗
    unmountPopoverBar();
    if (!inSpecificConversation) {
      capsuleShell.hidden = true;
      if (detailOpen) {
        detailOpen = false;
        renderDetailPopover();
      }
      return;
    }

    // 首次读取原生配置返回前保持隐藏，避免闪烁；若返回 null（旧/未知格式）再用圆环兜底
    if (!officialIndicatorChecked) {
      capsuleShell.hidden = true;
      return;
    }
    if (officialContextIndicator === null && hasOfficialContextIndicatorButton()) {
      capsuleShell.hidden = true;
      return;
    }

    // 仅当进入具体会话页且原生 Context and quota indicator 关闭时，显示顶栏浮窗
    applyThemeStyles();
    if (lastAppliedZh !== isZh()) applyStaticUiCopy();
    capsuleShell.hidden = false;
    renderLiveCapsule();
  }

  let lastAppliedZh = null;

  function applyStaticUiCopy() {
    if (!shadow) return;
    lastAppliedZh = isZh();
    const grip = shadow.getElementById('drag-grip');
    const trigger = shadow.getElementById('metric-trigger');
    const compactBtn = shadow.getElementById('btn-compact');
    const popTitle = shadow.getElementById('detail-title');
    if (grip) grip.title = t('按住拖动位置，双击居中', 'Drag to reposition, double-click to center');
    if (trigger) trigger.title = t('查看当前会话上下文与诊断详情', 'View session context and diagnostics');
    if (compactBtn) {
      compactBtn.textContent = t('压缩', 'Compact');
      compactBtn.title = t('执行 /compact 压缩当前会话', 'Run /compact in this conversation');
    }
    if (popTitle) popTitle.textContent = t('当前会话实时监控', 'Session Monitor');
  }

  function renderLiveCapsule() {
    if (!shadow) return;
    const metricBtn = shadow.getElementById('metric-trigger');
    const compactBtn = shadow.getElementById('btn-compact');
    const sep1 = shadow.getElementById('sep-1');
    const barFill = shadow.getElementById('bar-fill');
    const ctxText = shadow.getElementById('ctx-text');
    const tpsText = shadow.getElementById('tps-text');
    const cacheChip = shadow.getElementById('cache-chip');
    const diagChip = shadow.getElementById('diag-chip');

    metricBtn.hidden = !moduleFlags.contextMeter;
    compactBtn.hidden = !moduleFlags.compactButton;
    sep1.hidden = !moduleFlags.contextMeter || !moduleFlags.compactButton;

    if (!moduleFlags.contextMeter) {
      detailOpen = false;
      renderDetailPopover();
      return;
    }

    const s = liveSnapshot;
    if (!s || !s.found || !s.turnCount) {
      barFill.style.width = '0%';
      barFill.className = 'bar-fill';
      ctxText.textContent = t('上下文就绪', 'Context ready');
      tpsText.hidden = true;
      cacheChip.className = 'chip chip-cold';
      cacheChip.textContent = t('待开始', 'Idle');
      diagChip.hidden = !(s && s.diagnostics && s.diagnostics.length);
      if (!diagChip.hidden) diagChip.textContent = `⚠ ${s.diagnostics.length}`;
      renderDetailPopover();
      return;
    }

    const pct = Math.max(0, Math.min(100, s.contextPercent || 0));
    barFill.style.width = Math.max(3, pct) + '%';
    barFill.className = 'bar-fill' + (pct >= 85 ? ' danger' : pct >= 65 ? ' warn' : '');
    ctxText.textContent = `${fmtCompact(s.contextTokens)}/${fmtCompact(s.contextWindow)} (${pct.toFixed(pct >= 10 ? 0 : 1)}%)`;

    if (s.outputTps > 0) {
      tpsText.hidden = false;
      tpsText.textContent = `${s.outputTps} tok/s`;
    } else {
      tpsText.hidden = true;
    }

    if (s.cacheState === 'cold') {
      cacheChip.className = 'chip chip-cold';
      cacheChip.textContent = t('冷启动', 'Cold');
    } else if (s.cacheState === 'drop') {
      cacheChip.className = 'chip chip-err';
      cacheChip.textContent = t(`缓存失效 ${s.cacheHitRate}%`, `Cache drop ${s.cacheHitRate}%`);
    } else if (s.cacheState === 'low') {
      cacheChip.className = 'chip chip-warn';
      cacheChip.textContent = t(`缓存 ${s.cacheHitRate}%`, `Cache ${s.cacheHitRate}%`);
    } else {
      cacheChip.className = 'chip chip-good';
      cacheChip.textContent = t(`缓存 ${s.cacheHitRate}%`, `Cache ${s.cacheHitRate}%`);
    }

    const diagCount = (s.diagnostics || []).length;
    diagChip.hidden = diagCount === 0;
    if (diagCount > 0) diagChip.textContent = `⚠ ${diagCount}`;

    renderDetailPopover();
  }

  function renderDetailPopover() {
    if (!shadow) return;
    const pop = shadow.getElementById('detail-pop');
    pop.hidden = !detailOpen;
    if (!detailOpen) return;

    applyThemeStyles();

    // 若从官方 Context Window 卡片红框「明细」打开 -> 紧贴在官方卡片正上方、同宽对齐，且严格限制不超出视口顶边
    if (detailFromPopover && currentOfficialCard && currentOfficialCard.isConnected) {
      const cr = currentOfficialCard.getBoundingClientRect();
      const width = Math.max(300, Math.min(420, Math.round(cr.width)));
      const left = Math.max(12, Math.min(window.innerWidth - width - 12, Math.round(cr.right - width)));
      const availAbove = Math.round(cr.top - 16);
      const bottom = Math.max(12, Math.min(window.innerHeight - 120, Math.round(window.innerHeight - cr.top + 8)));
      pop.style.width = width + 'px';
      pop.style.maxHeight = Math.max(110, availAbove) + 'px';
      pop.style.top = 'auto';
      pop.style.bottom = bottom + 'px';
      pop.style.left = left + 'px';
      pop.style.transform = 'none';
    } else {
      pop.style.width = '';
      pop.style.maxHeight = '';
      pop.style.top = '38px';
      pop.style.bottom = 'auto';
      pop.style.left = '50%';
      pop.style.transform = 'translateX(-50%)';
    }

    const body = shadow.getElementById('detail-body');
    const s = liveSnapshot;
    if (!s || !s.found) {
      body.innerHTML = `<div class="muted">${escHtml(t('当前尚未检测到活跃会话的 Token 记录，发送一条消息后会自动更新。', 'No token metrics recorded for this conversation yet.'))}</div>`;
      return;
    }

    const diagHtml = (s.diagnostics && s.diagnostics.length)
      ? `<div class="diag-box">
          ${s.diagnostics.map((d) => `
            <div class="diag-item">
              <div class="diag-title">⚠ ${escHtml(d.label)}</div>
              <div>${escHtml(d.hint)}</div>
              ${d.excerpt ? `<div class="muted" style="margin-top:2px;font-family:Consolas,monospace;font-size:10.5px;word-break:break-all;">${escHtml(t('原文：', 'Raw: '))}${escHtml(d.excerpt)}</div>` : ''}
            </div>
          `).join('')}
        </div>`
      : '';

    body.innerHTML = `
      <div class="kv-grid">
        <span class="kv-k">${escHtml(t('当前模型', 'Model'))}</span><span class="kv-v mono">${escHtml(s.model || t('未知', 'Unknown'))}</span>
        <span class="kv-k">${escHtml(t('上下文占用', 'Context'))}</span><span class="kv-v mono">${fmtNum(s.contextTokens || 0)} / ${fmtNum(s.contextWindow || 200000)} (${s.contextPercent || 0}%)</span>
        <span class="kv-k">${escHtml(t('最新一轮', 'Last Turn'))}</span><span class="kv-v mono">${escHtml(t('入', 'In'))} ${fmtCompact(s.latestInput)} · ${escHtml(t('缓存', 'Cache'))} ${fmtCompact(s.latestCache)} · ${escHtml(t('出', 'Out'))} ${fmtCompact(s.latestOutput)}</span>
        <span class="kv-k">${escHtml(t('估算速率', 'Speed'))}</span><span class="kv-v mono">${s.outputTps ? `${s.outputTps} tok/s` : '—'}${s.medianOutputTps ? t(`（中位数 ${s.medianOutputTps} tok/s）`, ` (median ${s.medianOutputTps} tok/s)`) : ''}</span>
        <span class="kv-k">${escHtml(t('缓存诊断', 'Cache'))}</span><span class="kv-v">${escHtml(s.cacheNotice || '—')}</span>
        <span class="kv-k">${escHtml(t('会话累计', 'Session'))}</span><span class="kv-v mono">${s.turnCount || 0} ${escHtml(t('轮', 'turns'))} · ${escHtml(t('总', 'Total'))} ${fmtCompact((s.sessionTotals?.input || 0) + (s.sessionTotals?.output || 0) + (s.sessionTotals?.cache || 0))}</span>
      </div>
      ${diagHtml}
    `;
  }

  let liveReqSeq = 0;

  async function refreshLive() {
    if (isRemoteWindow || !anyLiveActionEnabled() || document.hidden) return;
    const reqId = ++liveReqSeq;
    const requestedConvId = extractConversationId();
    try {
      const resp = await ipcRenderer.invoke('hakimi:live-session', requestedConvId);
      // 丢弃过期或已切换会话（含空编号新页面过渡）的乱序响应，杜绝旧会话 A 覆盖新页面/新会话 B（N-P1-03）
      if (reqId !== liveReqSeq) return;
      const currentConvId = extractConversationId();
      if (requestedConvId !== currentConvId) return;

      liveSnapshot = resp;
      const nextOfficial = typeof resp?.officialContextIndicator === 'boolean' ? resp.officialContextIndicator : null;
      officialContextIndicator = nextOfficial;
      officialIndicatorChecked = true;
      // 每次拉取到最新会话轮次与原生开关状态后同步布局（确保新会话首轮落盘或原生开关变化时即时显隐）
      syncPlacement();
      if (popoverBarHost && popoverBarHost.isConnected) {
        renderPopoverBar();
        if (detailOpen) renderDetailPopover();
      } else if (!shadow?.getElementById('capsule-shell')?.hidden) {
        renderLiveCapsule();
      }
    } catch {}
  }

  function applyThemeStyles() {
    if (!shadow) return;
    const darkNow = detectDarkTheme();
    if (mainStyleSheet && mainStyleDark === darkNow) return;
    mainStyleSheet = mainStyleSheet || new CSSStyleSheet();
    mainStyleSheet.replaceSync(buildMainCss(darkNow));
    shadow.adoptedStyleSheets = [mainStyleSheet];
    mainStyleDark = darkNow;
  }

  function ensureMounted() {
    if (!document.body) return;

    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = 'context-meter-root';
      shadow = hostEl.attachShadow({ mode: 'open' });
      applyThemeStyles();

      shadow.innerHTML = `
        <div class="capsule-shell" id="capsule-shell" hidden>
          <div class="capsule" id="capsule">
            <span class="drag-grip" id="drag-grip">⋮⋮</span>
            <button type="button" class="metric-trigger" id="metric-trigger">
              <span class="bar-track"><span class="bar-fill" id="bar-fill"></span></span>
              <span class="mono" id="ctx-text"></span>
              <span class="muted mono" id="tps-text" hidden></span>
              <span class="chip chip-cold" id="cache-chip"></span>
              <span class="chip chip-err" id="diag-chip" hidden></span>
            </button>
            <span class="sep" id="sep-1"></span>
            <button type="button" class="act-btn" id="btn-compact"></button>
          </div>
        </div>
        <div id="toast" class="toast" hidden></div>
        <div id="detail-pop" class="detail-pop" hidden>
          <div class="pop-head">
            <h3 id="detail-title"></h3>
          </div>
          <div id="detail-body"></div>
        </div>
      `;
      applyStaticUiCopy();

      document.body.appendChild(hostEl);

      const shell = shadow.getElementById('capsule-shell');
      const grip = shadow.getElementById('drag-grip');
      let dragging = false;
      let startX = 0;
      let startOffset = 0;
      grip.addEventListener('pointerdown', (e) => {
        dragging = true;
        startX = e.clientX;
        startOffset = offsetX;
        grip.setPointerCapture(e.pointerId);
      });
      grip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        offsetX = Math.max(-500, Math.min(500, Math.round(startOffset + (e.clientX - startX))));
        shell.style.transform = `translateX(calc(-50% + ${offsetX}px))`;
      });
      grip.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        try { localStorage.setItem(POS_STORAGE_KEY, String(offsetX)); } catch {}
      });
      grip.addEventListener('dblclick', () => {
        offsetX = 0;
        shell.style.transform = 'translateX(-50%)';
        try { localStorage.setItem(POS_STORAGE_KEY, '0'); } catch {}
      });

      shadow.getElementById('metric-trigger').addEventListener('click', () => {
        detailFromPopover = false;
        detailOpen = !detailOpen;
        if (detailOpen) void refreshLive();
        renderDetailPopover();
      });

      shadow.getElementById('detail-pop').addEventListener('pointerdown', (e) => {
        e.stopPropagation();
      });

      document.addEventListener('pointerdown', (e) => {
        if (!detailOpen) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        const popEl = shadow.getElementById('detail-pop');
        const triggerEl = shadow.getElementById('metric-trigger');
        if (
          path.includes(popEl) ||
          path.includes(triggerEl) ||
          (popoverBarHost && path.includes(popoverBarHost)) ||
          (currentOfficialCard && path.includes(currentOfficialCard))
        ) {
          return;
        }
        detailOpen = false;
        detailFromPopover = false;
        renderPopoverBar();
        renderDetailPopover();
      }, true);

      shadow.getElementById('btn-compact').addEventListener('click', (e) => {
        void triggerCompactWithButton(e.currentTarget, false);
      });

      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && detailOpen) {
          detailOpen = false;
          detailFromPopover = false;
          renderPopoverBar();
          renderDetailPopover();
        }
      });
    }

    syncPlacement();
    if (anyLiveActionEnabled()) {
      startPolling();
    } else {
      stopPolling();
    }
  }

  function startPolling() {
    if (isRemoteWindow || pollTimer) return;
    void refreshLive();
    pollTimer = setInterval(() => {
      if (isRemoteWindow) {
        stopPolling();
        return;
      }
      syncPlacement();
      void refreshLive();
    }, 3500);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  let domTimer = null;
  function handleLocationCheck() {
    const hrefNow = String(window.location.href || '');
    if (hrefNow !== lastHref) {
      lastHref = hrefNow;
      liveSnapshot = null;
      syncPlacement();
      if (anyLiveActionEnabled()) void refreshLive();
    }
  }

  function startDomObserver() {
    ensureMounted();
    window.addEventListener('popstate', handleLocationCheck);
    window.addEventListener('hashchange', handleLocationCheck);
    const obs = new MutationObserver(() => {
      if (domTimer) return;
      domTimer = setTimeout(() => {
        domTimer = null;
        handleLocationCheck();
        if (anyLiveActionEnabled()) syncPlacement();
      }, 120);
    });
    if (document.body) {
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  ipcRenderer.on('hakimi:config-changed', (_event, payload) => {
    if (typeof payload?.isRemoteWindow === 'boolean') {
      isRemoteWindow = payload.isRemoteWindow;
    }
    const cfg = payload && payload.config;
    const mods = cfg && cfg.modules;
    if (mods) {
      moduleFlags = {
        contextMeter: mods.contextMeter !== false,
        compactButton: mods.compactButton !== false,
      };
    }
    ensureMounted();
    if (lastAppliedZh !== isZh()) {
      applyStaticUiCopy();
      if (popoverBarHost && popoverBarHost.isConnected) renderPopoverBar();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && anyLiveActionEnabled()) {
      applyThemeStyles();
      syncPlacement();
      void refreshLive();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startDomObserver, { once: true });
  } else {
    startDomObserver();
  }
})();
