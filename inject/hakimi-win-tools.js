;(() => {
  'use strict';
  if (!process.isMainFrame || window.location.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(window.location.hostname)) {
    return;
  }
  if (window.__HAKIMI_WIN_TOOLS_LOADED__) return;
  window.__HAKIMI_WIN_TOOLS_LOADED__ = true;

  const { ipcRenderer } = require('electron');

  const HOST_ID = 'hakimi-win-tools-host';
  const RUN_BTN_ATTR = 'data-hakimi-run-btn';
  const CARD_MARK_ATTR = 'data-hakimi-run-card';
  const WIN_ABS_PATH_RE = /[a-zA-Z]:[\\/][^\r\n<>"|*?`']{2,260}/;

  // 仅对 Windows 原生可直接执行的环境提供运行入口（不再把 bash/sh/zsh 误映射到 PowerShell，P2-04）
  const RUNNABLE_LANGS = new Map([
    ['powershell', 'powershell'],
    ['ps1', 'powershell'],
    ['pwsh', 'powershell'],
    ['cmd', 'cmd'],
    ['bat', 'cmd'],
    ['batch', 'cmd'],
    ['dos', 'cmd'],
    ['python', 'python'],
    ['py', 'python'],
    ['node', 'node'],
    ['javascript', 'node'],
    ['js', 'node'],
  ]);

  const DANGEROUS_PATTERNS = [
    /\brm\s+-[a-z]*r[a-z]*f\b/i,
    /\bRemove-Item\b[^\n]*-Recurse/i,
    /\bdel\s+\/[sqf]/i,
    /\brd\s+\/s/i,
    /\bformat\s+[a-z]:/i,
    /\bdiskpart\b/i,
    /\breg\s+delete\b/i,
    /\bshutdown\b/i,
    /\bStop-Computer\b/i,
  ];

  let bootInfo = null;
  try {
    bootInfo = window.__HAKIMI_BOOT_INFO__ !== undefined
      ? window.__HAKIMI_BOOT_INFO__
      : ipcRenderer.sendSync('hakimi:get-boot-config');
  } catch {}

  // fail-closed（P1-05）：启动身份不明或属于 Remote SSH 远端窗口时，一律不启用本机特权工具
  if (!bootInfo || bootInfo.isRemoteWindow) return;

  let flags = {
    explorerLocate: bootInfo?.config?.modules?.explorerLocate !== false,
    codeBlockRunner: bootInfo?.config?.modules?.codeBlockRunner === true,
  };
  const isZh = () => {
    if (typeof window.__HAKIMI_DETECT_ZH__ === 'function') {
      return window.__HAKIMI_DETECT_ZH__();
    }
    const lang = (document.documentElement && document.documentElement.lang) || (navigator && navigator.language) || '';
    return !lang || /^zh/i.test(lang);
  };
  const t = (zh, en) => (isZh() ? zh : en);

  let hostEl = null;
  let shadow = null;
  let hostStyleSheet = null;
  let hostStyleDark = null;
  let toastTimer = null;
  let activePathTarget = null;
  let activePathValue = '';
  let hideTipTimer = null;
  let ctxMenuPath = '';
  let pendingRunPayload = null;

  function detectDarkTheme() {
    try {
      const rootEl = document.documentElement;
      const themeAttr = (rootEl?.getAttribute('data-theme') || document.body?.getAttribute('data-theme') || '').toLowerCase();
      if (themeAttr.includes('light')) return false;
      if (themeAttr.includes('dark')) return true;
      if (rootEl?.classList?.contains('dark')) return true;
      if (rootEl?.classList?.contains('light')) return false;
      const probeNodes = [document.body, document.documentElement, document.getElementById('root'), document.querySelector('main')].filter(Boolean);
      for (const el of probeNodes) {
        const bg = window.getComputedStyle(el).backgroundColor;
        const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m) continue;
        const alpha = m[4] === undefined ? 1 : Number(m[4]);
        if (alpha < 0.1) continue;
        return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]) < 128;
      }
    } catch {}
    return false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
  }

  function isInsideHakimiUi(el) {
    if (!el || !el.closest) return false;
    return Boolean(el.closest(`#${HOST_ID}, #context-meter-root, #hakimi-settings-panel-host, #hakimi-quota-overlay-host`));
  }

  function buildStyles(dark) {
    return `
      :host {
        all: initial;
        font: 12px/1.45 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
        color: ${dark ? '#e6edf3' : '#1f2328'};
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }

      .locate-pop {
        position: fixed;
        z-index: 2147483020;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 3px 8px;
        border-radius: 7px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#ffffff'};
        color: ${dark ? '#e6edf3' : '#1f2328'};
        box-shadow: 0 6px 18px ${dark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.14)'};
        cursor: pointer;
        font: 11.5px/1.2 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        white-space: nowrap;
      }
      .locate-pop:hover {
        background: ${dark ? '#21262d' : '#eff6ff'};
        border-color: ${dark ? '#3b82f6' : '#93c5fd'};
        color: ${dark ? '#93c5fd' : '#1d4ed8'};
      }

      .ctx-menu {
        position: fixed;
        z-index: 2147483140;
        min-width: 180px;
        padding: 4px;
        border-radius: 9px;
        border: 1px solid ${dark ? '#30363d' : '#d0d7de'};
        background: ${dark ? '#161b22' : '#ffffff'};
        box-shadow: 0 12px 28px ${dark ? 'rgba(0,0,0,0.55)' : 'rgba(15,23,42,0.16)'};
      }
      .ctx-item {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 6px 10px;
        border: none;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        font: 12px/1.3 "Segoe UI", "Microsoft YaHei UI", sans-serif;
        text-align: left;
        cursor: pointer;
        white-space: nowrap;
      }
      .ctx-item:hover {
        background: ${dark ? '#21262d' : '#f1f5f9'};
      }
      .ctx-path {
        padding: 4px 10px 6px;
        font-size: 10.5px;
        color: ${dark ? '#8b949e' : '#64748b'};
        border-bottom: 1px solid ${dark ? '#21262d' : '#eef2f6'};
        margin-bottom: 4px;
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .toast {
        position: fixed;
        top: 40px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483150;
        padding: 6px 13px;
        border-radius: 8px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#ffffff'};
        box-shadow: 0 8px 24px rgba(0,0,0,0.28);
        white-space: nowrap;
      }

      .mask {
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.45);
        backdrop-filter: blur(2px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        z-index: 2147483120;
      }
      .dialog {
        width: min(600px, 92vw);
        max-height: 82vh;
        overflow-y: auto;
        border-radius: 12px;
        border: 1px solid ${dark ? '#30363d' : '#d0d7de'};
        background: ${dark ? '#0d1117' : '#ffffff'};
        box-shadow: 0 20px 50px rgba(0,0,0,0.4);
        padding: 16px 18px;
      }
      .dlg-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 10px;
      }
      .dlg-head h3 { margin: 0; font-size: 15px; font-weight: 650; }
      .warn-box {
        margin-bottom: 10px;
        padding: 8px 10px;
        border-radius: 8px;
        background: ${dark ? '#450a0a' : '#fef2f2'};
        border: 1px solid ${dark ? '#dc2626' : '#fca5a5'};
        color: ${dark ? '#fca5a5' : '#b91c1c'};
        font-size: 12px;
      }
      .code-preview {
        margin: 0 0 12px;
        padding: 10px 12px;
        max-height: 240px;
        overflow: auto;
        border-radius: 8px;
        border: 1px solid ${dark ? '#30363d' : '#e2e8f0'};
        background: ${dark ? '#161b22' : '#f8fafc'};
        font: 12px/1.45 Consolas, "Cascadia Code", monospace;
        white-space: pre-wrap;
        word-break: break-all;
        user-select: text;
      }
      .meta-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 10px;
        font-size: 12px;
      }
      .meta-row select, .meta-row input {
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#161b22' : '#f8fafc'};
        color: inherit;
        font: inherit;
      }
      .meta-row input { flex: 1; }
      .dlg-acts {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 12px;
      }
      button.btn {
        appearance: none;
        padding: 6px 13px;
        border-radius: 7px;
        border: 1px solid ${dark ? '#30363d' : '#cbd5e1'};
        background: ${dark ? '#21262d' : '#f8fafc'};
        color: inherit;
        font: inherit;
        cursor: pointer;
      }
      button.btn:hover { background: ${dark ? '#30363d' : '#e2e8f0'}; }
      button.btn.primary {
        background: #2563eb;
        border-color: #2563eb;
        color: #ffffff;
        font-weight: 600;
      }
      button.btn.primary:hover { background: #1d4ed8; }
      button.btn.danger {
        background: #dc2626;
        border-color: #dc2626;
        color: #ffffff;
        font-weight: 600;
      }
    `;
  }

  let lastAppliedZh = null;

  function applyHostCopy() {
    if (!shadow) return;
    lastAppliedZh = isZh();
    const locatePop = shadow.getElementById('locate-pop');
    const ctxReveal = shadow.getElementById('ctx-reveal');
    const ctxCopy = shadow.getElementById('ctx-copy');
    const dlgTitle = shadow.getElementById('run-dlg-title');
    const cancelTop = shadow.getElementById('run-cancel-top');
    const runnerLabel = shadow.getElementById('run-runner-label');
    const cwdLabel = shadow.getElementById('run-cwd-label');
    const cwdInput = shadow.getElementById('run-cwd');
    const cancelBtn = shadow.getElementById('run-cancel');
    const confirmBtn = shadow.getElementById('run-confirm');
    if (locatePop) {
      locatePop.textContent = t('📂 定位', '📂 Reveal');
      locatePop.title = t('在资源管理器中显示', 'Reveal in File Explorer');
    }
    if (ctxReveal) ctxReveal.textContent = t('📂 在资源管理器中显示', '📂 Reveal in File Explorer');
    if (ctxCopy) ctxCopy.textContent = t('📋 复制完整路径', '📋 Copy Full Path');
    if (dlgTitle) dlgTitle.textContent = t('在终端中运行代码块', 'Run Code Block in Terminal');
    if (cancelTop) cancelTop.textContent = t('取消', 'Cancel');
    if (runnerLabel) runnerLabel.textContent = t('运行环境', 'Runtime');
    if (cwdLabel) cwdLabel.textContent = t('工作目录', 'Working Dir');
    if (cwdInput) cwdInput.placeholder = t('留空使用默认目录', 'Leave empty for default directory');
    if (cancelBtn) cancelBtn.textContent = t('取消', 'Cancel');
    if (confirmBtn) confirmBtn.textContent = t('运行', 'Run');
    for (const btn of document.querySelectorAll(`[${RUN_BTN_ATTR}]`)) {
      btn.textContent = t('▷ 运行', '▷ Run');
      btn.title = t('确认后在新终端窗口中运行', 'Run in a new terminal window after confirmation');
    }
  }

  function ensureHost() {
    if (!document.body) return;
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      shadow = hostEl.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <button type="button" id="locate-pop" class="locate-pop" hidden></button>
        <div id="ctx-menu" class="ctx-menu" hidden>
          <div id="ctx-path" class="ctx-path"></div>
          <button type="button" class="ctx-item" id="ctx-reveal"></button>
          <button type="button" class="ctx-item" id="ctx-copy"></button>
        </div>
        <div id="toast" class="toast" hidden></div>
        <div id="run-mask" class="mask" hidden>
          <div class="dialog">
            <div class="dlg-head">
              <h3 id="run-dlg-title"></h3>
              <button type="button" class="btn" id="run-cancel-top"></button>
            </div>
            <div id="run-warn" class="warn-box" hidden></div>
            <div class="meta-row">
              <span id="run-runner-label"></span>
              <select id="run-runner">
                <option value="powershell">PowerShell</option>
                <option value="cmd">CMD</option>
                <option value="node">Node.js</option>
                <option value="python">Python</option>
              </select>
            </div>
            <div class="meta-row">
              <span id="run-cwd-label"></span>
              <input id="run-cwd" type="text" />
            </div>
            <pre id="run-preview" class="code-preview"></pre>
            <div class="dlg-acts">
              <button type="button" class="btn" id="run-cancel"></button>
              <button type="button" class="btn primary" id="run-confirm"></button>
            </div>
          </div>
        </div>
      `;
      applyHostCopy();
      document.body.appendChild(hostEl);

      const revealNow = async (p) => {
        if (!p) return;
        try {
          const res = await ipcRenderer.invoke('hakimi:reveal-path', p);
          if (!res || !res.ok) {
            showToast(res?.error || t('未找到该路径', 'Path not found'));
          } else if (res.fallbackParent) {
            showToast(t('原文件已移动，已打开所在目录', 'File moved; opened parent folder'));
          }
        } catch {
          showToast(t('无法定位该路径', 'Unable to reveal path'));
        }
      };

      const locateBtn = shadow.getElementById('locate-pop');
      locateBtn.addEventListener('mouseenter', () => clearTimeout(hideTipTimer));
      locateBtn.addEventListener('mouseleave', () => scheduleHideLocate());
      locateBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const p = activePathValue;
        locateBtn.hidden = true;
        void revealNow(p);
      });

      const hideCtxMenu = () => {
        shadow.getElementById('ctx-menu').hidden = true;
        ctxMenuPath = '';
      };
      shadow.getElementById('ctx-reveal').addEventListener('click', () => {
        const p = ctxMenuPath;
        hideCtxMenu();
        void revealNow(p);
      });
      shadow.getElementById('ctx-copy').addEventListener('click', async () => {
        const p = ctxMenuPath;
        hideCtxMenu();
        if (!p) return;
        try {
          await navigator.clipboard.writeText(p);
          showToast(t('已复制路径', 'Path copied'));
        } catch {
          showToast(p);
        }
      });
      document.addEventListener('pointerdown', (e) => {
        const menu = shadow && shadow.getElementById('ctx-menu');
        if (!menu || menu.hidden) return;
        const pathArr = typeof e.composedPath === 'function' ? e.composedPath() : [];
        if (!pathArr.includes(menu)) hideCtxMenu();
      }, true);

      const closeRunDlg = () => {
        pendingRunPayload = null;
        shadow.getElementById('run-mask').hidden = true;
      };
      shadow.getElementById('run-cancel').addEventListener('click', closeRunDlg);
      shadow.getElementById('run-cancel-top').addEventListener('click', closeRunDlg);
      shadow.getElementById('run-mask').addEventListener('click', (e) => {
        if (e.target && e.target.id === 'run-mask') closeRunDlg();
      });
      shadow.getElementById('run-confirm').addEventListener('click', async () => {
        if (!pendingRunPayload) return;
        const runner = shadow.getElementById('run-runner').value;
        const cwd = shadow.getElementById('run-cwd').value.trim();
        const code = pendingRunPayload.code;
        closeRunDlg();
        try {
          const res = await ipcRenderer.invoke('hakimi:run-code-block', { runner, code, cwd });
          if (res && res.ok) {
            showToast(t('已在新终端窗口中启动运行', 'Started in a new terminal window'));
          } else {
            showToast(res?.error || t('启动运行失败', 'Failed to run'));
          }
        } catch {
          showToast(t('启动运行失败', 'Failed to run'));
        }
      });
    }
    const darkNow = detectDarkTheme();
    if (!hostStyleSheet || hostStyleDark !== darkNow) {
      hostStyleSheet = hostStyleSheet || new CSSStyleSheet();
      hostStyleSheet.replaceSync(buildStyles(darkNow));
      shadow.adoptedStyleSheets = [hostStyleSheet];
      hostStyleDark = darkNow;
    }
    if (lastAppliedZh !== isZh()) applyHostCopy();
  }

  function showToast(msg) {
    ensureHost();
    const el = shadow && shadow.getElementById('toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.textContent = msg;
    el.hidden = !msg;
    if (msg) toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
  }

  /* ---------------- 1. 资源管理器一键定位（支持文件链接、标准 DOM 属性、行内路径文本与右键菜单） ---------------- */

  function normalizeCandidatePath(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw.trim().replace(/^['"`]|['"`]$/g, '');
    if (!s || s.length > 500) return '';

    if (/^file:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        let decoded = decodeURIComponent(u.pathname || '');
        if (/^\/[a-zA-Z]:/.test(decoded)) decoded = decoded.slice(1);
        s = decoded.replace(/\//g, '\\');
      } catch {
        return '';
      }
    } else if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
      s = s.slice(1);
    }

    // 剥离末尾行号/列号锚点（如 #L10-L20 或 :12:3）
    s = s.replace(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/, '');
    const m = s.match(WIN_ABS_PATH_RE);
    if (!m) return '';
    let hit = m[0].replace(/[),.;]+$/, '').replace(/\//g, '\\');
    if (/%[0-9a-fA-F]{2}/.test(hit)) {
      try { hit = decodeURIComponent(hit); } catch {}
    }
    // 过滤明显不是路径的 URL 片段
    if (/^[a-zA-Z]:\\[^\s\\]/i.test(hit) || /^[a-zA-Z]:\\$/i.test(hit)) {
      return hit;
    }
    return '';
  }

  const STD_PATH_ATTRS = [
    'href',
    'title',
    'aria-label',
    'data-href',
    'data-uri',
    'data-file-uri',
    'data-path',
    'data-file-path',
    'data-filepath',
    'data-full-path',
    'data-fs-path',
  ];

  const IGNORED_PATH_ATTRS = new Set([
    'data-active-file-uri',
    'data-group-key',
  ]);

  const CODE_CONTENT_LOCATE_EXCLUDE_SEL = [
    '.file-viewer-root',
    '.code-line',
    '.line-content',
    '.code-block',
    '.md-code-surface',
    'pre',
    '.cm-editor',
    '.monaco-editor',
    '[data-diff-type]',
    '[data-line-number]',
    '[data-line-start]',
    '[data-testid="comment-box-row"]',
    '[data-testid="comment-thread-row"]',
  ].join(', ');

  function extractFromDomAttributes(node) {
    if (!node || !node.getAttribute) return '';
    for (const attr of STD_PATH_ATTRS) {
      const val = node.getAttribute(attr);
      if (val) {
        const hit = normalizeCandidatePath(val);
        if (hit) return hit;
      }
    }
    if (node.attributes && node.attributes.length) {
      for (const attr of node.attributes) {
        if (!attr || !attr.name || !attr.name.startsWith('data-') || !attr.value) continue;
        if (STD_PATH_ATTRS.includes(attr.name) || IGNORED_PATH_ATTRS.has(attr.name)) continue;
        const hit = normalizeCandidatePath(attr.value);
        if (hit) return hit;
      }
    }
    return '';
  }

  function extractLocalPathWithAnchor(el) {
    if (!el || isInsideHakimiUi(el)) return null;

    let cur = el.nodeType === 1 ? el : el.parentElement;
    // 排除右侧栏代码查看器 / Diff 正文 / 日志行 / Markdown 代码块内部，避免浏览代码时每行都弹出“定位”
    if (!cur || cur.closest(CODE_CONTENT_LOCATE_EXCLUDE_SEL)) return null;

    // 向上检查 6 层祖先（精准覆盖 <a> 文件链接、文件标题栏/变更行/路径芯片与行内路径文本）
    for (let depth = 0; cur && depth < 6 && cur !== document.body; depth++, cur = cur.parentElement) {
      // 跳过代码/Diff 分组大容器本身，保留其内部的 FileTitle / 变更行 / 面包屑定位能力
      if (cur.hasAttribute('data-group-key') || cur.hasAttribute('data-active-file-uri')) continue;
      if (cur.matches && cur.matches(CODE_CONTENT_LOCATE_EXCLUDE_SEL)) break;

      // 1) 标准 DOM 属性（href / title / aria-label / data-*）
      const fromAttr = extractFromDomAttributes(cur);
      if (fromAttr) {
        if (cur.tagName !== 'A') {
          const rect = cur.getBoundingClientRect();
          // 真正的路径项（文件芯片、文件标题栏、变更行、面包屑）高度紧凑；排除整块面板/大容器误判
          if (rect.height <= 0 || rect.height > 72) continue;
        }
        return { path: fromAttr, anchor: cur };
      }
      // 2) 行内 <code> 或 <a> 中的完整本地路径文本（排除大代码块）
      if ((cur.tagName === 'CODE' || cur.tagName === 'A') && !cur.closest('pre')) {
        const text = String(cur.textContent || '').trim();
        if (text && text.length <= 320) {
          const hit = normalizeCandidatePath(text);
          if (hit) return { path: hit, anchor: cur };
        }
      }
      // 3) 紧凑叶子元素（如文件标签 <span> / <button>）直接渲染完整本机路径文本
      if (depth <= 1 && cur.childElementCount === 0 && !cur.closest('pre')) {
        const text = String(cur.textContent || '').trim();
        if (text && text.length <= 300 && /^[a-zA-Z]:[\\/]/.test(text.replace(/^['"`]|['"`]$/g, ''))) {
          const rect = cur.getBoundingClientRect();
          if (rect.height > 0 && rect.height <= 46 && rect.width <= 640) {
            const hit = normalizeCandidatePath(text);
            if (hit) return { path: hit, anchor: cur };
          }
        }
      }
    }
    return null;
  }

  function scheduleHideLocate() {
    clearTimeout(hideTipTimer);
    hideTipTimer = setTimeout(() => {
      if (shadow) shadow.getElementById('locate-pop').hidden = true;
      activePathTarget = null;
      activePathValue = '';
    }, 260);
  }

  document.addEventListener('mouseover', (e) => {
    if (!flags.explorerLocate) return;
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    if (hostEl && (target === hostEl || hostEl.contains(target))) return;

    const found = extractLocalPathWithAnchor(target);
    if (!found) return;

    const { path: extracted, anchor } = found;
    if (anchor === activePathTarget && shadow && !shadow.getElementById('locate-pop').hidden) {
      clearTimeout(hideTipTimer);
      return;
    }

    ensureHost();
    clearTimeout(hideTipTimer);
    activePathTarget = anchor;
    activePathValue = extracted;

    const r = anchor.getBoundingClientRect();
    const pop = shadow.getElementById('locate-pop');
    pop.hidden = false;
    const pw = pop.offsetWidth || 64;
    const ph = pop.offsetHeight || 24;
    const left = Math.min(window.innerWidth - pw - 8, Math.max(8, Math.round(r.right + 4)));
    const top = Math.max(8, Math.round(r.top + (r.height - ph) / 2));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }, true);

  document.addEventListener('mouseout', (e) => {
    if (!activePathTarget) return;
    if (e.target === activePathTarget || activePathTarget.contains(e.target)) {
      scheduleHideLocate();
    }
  }, true);

  // 右键菜单支持（对齐 Mac Finder 右键定位体验）
  document.addEventListener('contextmenu', (e) => {
    if (!flags.explorerLocate) return;
    const found = extractLocalPathWithAnchor(e.target);
    if (!found) return;
    e.preventDefault();
    e.stopPropagation();

    ensureHost();
    ctxMenuPath = found.path;
    shadow.getElementById('locate-pop').hidden = true;
    const menu = shadow.getElementById('ctx-menu');
    const pathEl = shadow.getElementById('ctx-path');
    pathEl.textContent = found.path;
    pathEl.title = found.path;
    menu.hidden = false;
    const mw = menu.offsetWidth || 200;
    const mh = menu.offsetHeight || 96;
    const left = Math.min(window.innerWidth - mw - 8, Math.max(8, e.clientX));
    const top = Math.min(window.innerHeight - mh - 8, Math.max(8, e.clientY));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }, true);

  /* ---------------- 2. 代码块一键运行（兼容官方顶部语言栏卡片 + 通用 <pre>） ---------------- */

  function extractCleanTextExcludingInjected(node, preserveLineIndent = false) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    for (const b of clone.querySelectorAll(`[${RUN_BTN_ATTR}]`)) b.remove();
    const raw = String(clone.textContent || '');
    return preserveLineIndent ? raw.replace(/\r?\n/g, '') : raw.trim();
  }

  function extractCodeBodyFromCard(card, headerRow) {
    // 1) 官方 CodeBlock（.md-code-surface / .code-block）逐行渲染在 .line-content 中：
    //    按行拼接并保留每行前导缩进，避免多行代码粘连成一行或丢失 Python 缩进，也排除行号列
    const lineEls = [...card.querySelectorAll('.line-content, .cm-line')].filter(
      (n) =>
        (!headerRow || !headerRow.contains(n)) &&
        !n.hasAttribute(RUN_BTN_ATTR) &&
        !n.querySelector('.line-content')
    );
    if (lineEls.length > 0) {
      const joined = lineEls
        .map((n) => extractCleanTextExcludingInjected(n, true))
        .join('\n')
        .replace(/^\n+|\n+$/g, '');
      if (joined.trim()) return joined;
    }
    // 2) 优先从嵌套 <pre> / <code> / CodeMirror 正文节点读取（严格剥离注入按钮文本，P2-04）
    const codeNodes = [...card.querySelectorAll('pre, code, .cm-content')].filter(
      (n) => (!headerRow || !headerRow.contains(n)) && !n.hasAttribute(RUN_BTN_ATTR)
    );
    if (codeNodes.length > 0) {
      const primary = codeNodes.find((n) => n.tagName === 'PRE') || codeNodes[0];
      const txt = extractCleanTextExcludingInjected(primary);
      if (txt) return txt;
    }
    // 3) 兼容其它非 <pre> 代码块卡片（逐行 <div> 渲染）：只读 body 子节点，严禁读取列表/正文段落
    const lines = [];
    for (const child of card.children) {
      if (child === headerRow || child.contains(headerRow)) continue;
      if (child.hasAttribute(RUN_BTN_ATTR)) continue;
      const t = extractCleanTextExcludingInjected(child);
      if (t) lines.push(t);
    }
    return lines.join('\n').trim();
  }

  function createInlineHeaderRunButton(dark, getPayload) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(RUN_BTN_ATTR, '1');
    btn.textContent = t('▷ 运行', '▷ Run');
    btn.title = t('确认后在新终端窗口中运行', 'Run in a new terminal window after confirmation');
    Object.assign(btn.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '3px',
      height: '22px',
      padding: '0 7px',
      marginRight: '4px',
      borderRadius: '5px',
      border: `1px solid ${dark ? 'rgba(148,163,184,0.28)' : 'rgba(15,23,42,0.14)'}`,
      background: dark ? 'rgba(33,38,45,0.85)' : 'rgba(255,255,255,0.85)',
      color: dark ? '#c9d1d9' : '#334155',
      fontSize: '11px',
      fontWeight: '500',
      lineHeight: '1',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
      fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif',
      flexShrink: '0',
    });
    btn.addEventListener('mouseenter', () => {
      btn.style.background = dark ? '#1d4ed8' : '#eff6ff';
      btn.style.borderColor = dark ? '#3b82f6' : '#93c5fd';
      btn.style.color = dark ? '#ffffff' : '#1d4ed8';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.background = dark ? 'rgba(33,38,45,0.85)' : 'rgba(255,255,255,0.85)';
      btn.style.borderColor = dark ? 'rgba(148,163,184,0.28)' : 'rgba(15,23,42,0.14)';
      btn.style.color = dark ? '#c9d1d9' : '#334155';
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const payload = getPayload();
      if (payload && payload.code) openRunConfirmDialog(payload);
    });
    return btn;
  }

  function openRunConfirmDialog(payload) {
    ensureHost();
    pendingRunPayload = payload;
    const isDanger = DANGEROUS_PATTERNS.some((re) => re.test(payload.code));
    const warnEl = shadow.getElementById('run-warn');
    const confirmBtn = shadow.getElementById('run-confirm');
    warnEl.hidden = !isDanger;
    if (isDanger) {
      warnEl.textContent = t(
        '⚠ 检测到高风险删除/格式化/系统命令，请仔细核对后再运行。',
        '⚠ Destructive or system-level command detected. Review carefully before running.'
      );
      confirmBtn.className = 'btn danger';
    } else {
      confirmBtn.className = 'btn primary';
    }
    shadow.getElementById('run-runner').value = payload.runner || 'powershell';
    shadow.getElementById('run-preview').textContent = payload.code;
    shadow.getElementById('run-mask').hidden = false;
  }

  function detectLangFromClasses(el) {
    if (!el) return { explicit: false, runner: '' };
    const cls = String(el.className || '').toLowerCase();
    const m = cls.match(/(?:language|lang)-([a-z0-9_+-]+)/);
    if (!m) return { explicit: false, runner: '' };
    const lang = m[1];
    if (lang === 'plaintext' || lang === 'text' || lang === 'txt' || lang === 'none') {
      return { explicit: false, runner: '' };
    }
    return { explicit: true, runner: RUNNABLE_LANGS.has(lang) ? RUNNABLE_LANGS.get(lang) : '' };
  }

  const PROSE_CONTAINER_TAGS = new Set([
    'BODY', 'MAIN', 'ARTICLE', 'SECTION', 'NAV', 'ASIDE', 'HEADER', 'FOOTER',
    'UL', 'OL', 'LI', 'P', 'BLOCKQUOTE', 'TABLE', 'TBODY', 'TR', 'TD', 'FORM',
  ]);

  function getHeaderNonButtonText(headerRow) {
    const clone = headerRow.cloneNode(true);
    for (const b of clone.querySelectorAll('button, [role="button"], a')) b.remove();
    return String(clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function getVisibleButtonLabel(btn) {
    if (!btn) return '';
    const clone = btn.cloneNode(true);
    // 官方顶栏图标使用 Google Symbols 字体（如 alternate_email / content_copy），
    // 其 textContent 为 12~15 字符的图标名而非真实按钮文案，必须先剥离图标节点再判长度
    for (const icon of clone.querySelectorAll(
      '.google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .material-icons, .codicon, svg'
    )) {
      icon.remove();
    }
    return String(clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function findCodeHeaderButtons(headerRow, langRect) {
    return [...headerRow.querySelectorAll('button, [role="button"]')].filter((b) => {
      if (b.hasAttribute(RUN_BTN_ATTR) || !isVisible(b)) return false;
      if (b.tagName === 'A' || b.closest('a[href]')) return false;
      // 代码块顶栏操作按钮（@ / 复制 / 换行等）剥离图标字形后要么无文字，要么极短操作名；绝非 README.md 这类文件芯片
      const txt = getVisibleButtonLabel(b);
      if (txt.length > 10 || /\.[a-z0-9]{1,6}$/i.test(txt)) return false;
      // 操作按钮必须位于左侧语言标签的右侧
      if (langRect && langRect.right > 0) {
        const br = b.getBoundingClientRect();
        if (br.left < langRect.right - 2) return false;
      }
      return true;
    });
  }

  function isLikelyOfficialCodeCard(card, headerRow) {
    if (!card || card.nodeType !== 1) return false;
    if (PROSE_CONTAINER_TAGS.has(card.tagName)) return false;
    if (card.tagName !== 'DIV' && card.tagName !== 'FIGURE') return false;
    // 代码块卡片通常只有 2~4 个直接子元素（顶栏 + 代码正文，偶尔含折叠/状态条），且顶栏必须是第一个子元素
    if (card.children.length < 2 || card.children.length > 4) return false;
    if (card.children[0] !== headerRow) return false;
    // 代码正文子区绝不应包含列表项、标题或正文链接（彻底排除对话正文与列表容器误判）
    for (const child of card.children) {
      if (child === headerRow) continue;
      if (child.querySelector('ul, ol, li, h1, h2, h3, h4, blockquote, a[href]')) return false;
    }
    return true;
  }

  function attachRunButtonToCardHeader(card, headerRow, rawLang, headerBtns, dark, fallbackCode) {
    const runner = RUNNABLE_LANGS.get(rawLang);
    if (!runner) return false;
    const firstActionBtn = headerBtns[0];
    const btnGroup = firstActionBtn.parentElement || headerRow;
    const runBtn = createInlineHeaderRunButton(dark, () => ({
      runner,
      code: extractCodeBodyFromCard(card, headerRow) || fallbackCode,
    }));
    if (btnGroup === headerRow) runBtn.style.marginLeft = 'auto';
    btnGroup.insertBefore(runBtn, firstActionBtn);
    card.setAttribute(CARD_MARK_ATTR, '1');
    return true;
  }

  function decorateCodeBlocks() {
    if (!flags.codeBlockRunner) {
      for (const btn of document.querySelectorAll(`[${RUN_BTN_ATTR}]`)) btn.remove();
      for (const c of document.querySelectorAll(`[${CARD_MARK_ATTR}]`)) c.removeAttribute(CARD_MARK_ATTR);
      return;
    }

    const dark = detectDarkTheme();

    // 通道 1a（主力精准匹配）：官方 Markdown 代码块卡片 .md-code-surface（外层会被 <pre> 包裹）
    for (const card of document.querySelectorAll('.md-code-surface')) {
      if (isInsideHakimiUi(card)) continue;
      if (card.hasAttribute(CARD_MARK_ATTR) || card.querySelector(`[${RUN_BTN_ATTR}]`)) continue;
      if (!isVisible(card)) continue;

      const headerRow = card.children[0];
      if (!isLikelyOfficialCodeCard(card, headerRow)) continue;

      const langEl = headerRow.children[0];
      if (!langEl || langEl.children.length > 0) continue;
      const rawLang = String(langEl.textContent || '').trim().toLowerCase();
      if (!rawLang || rawLang.length > 16) continue;

      if (!RUNNABLE_LANGS.has(rawLang)) {
        // 明确标注为非可执行语言（如 bash/json/yaml）的官方卡片：标记后不再进入兜底通道
        card.setAttribute(CARD_MARK_ATTR, '1');
        continue;
      }

      const lr = langEl.getBoundingClientRect();
      const headerBtns = findCodeHeaderButtons(headerRow, lr);
      if (headerBtns.length < 1) continue;

      const codeText = extractCodeBodyFromCard(card, headerRow);
      if (!codeText || codeText.length > 20000) continue;

      attachRunButtonToCardHeader(card, headerRow, rawLang, headerBtns, dark, codeText);
    }

    // 通道 1b（通用顶栏匹配）：兼容未来改名或其它非 .md-code-surface 顶部语言栏卡片
    // 注意：官方卡片外层会被 <pre> 包裹，不能把祖先 <pre> 当成排除条件，改为排除代码正文节点（code/.code-block/.line-content/.cm-content）
    const leafCandidates = document.querySelectorAll('span, div, label');
    for (const el of leafCandidates) {
      if (el.children.length > 0) continue;
      if (isInsideHakimiUi(el)) continue;
      if (el.closest(`[${CARD_MARK_ATTR}]`)) continue;
      if (el.closest('button, a, [role="button"], code, .code-block, .line-content, .cm-content')) continue;
      const rawLang = String(el.textContent || '').trim().toLowerCase();
      if (!rawLang || rawLang.length > 16 || !RUNNABLE_LANGS.has(rawLang)) continue;
      if (!isVisible(el)) continue;
      const lr = el.getBoundingClientRect();
      if (lr.height > 36 || lr.width > 160) continue;

      let headerRow = el.parentElement;
      for (let d = 0; headerRow && d < 3; d++, headerRow = headerRow.parentElement) {
        if (headerRow === document.body) { headerRow = null; break; }
        if (headerRow.tagName !== 'DIV' && headerRow.tagName !== 'HEADER') continue;
        if (headerRow.querySelector('ul, ol, li, p, a[href], pre')) { headerRow = null; break; }
        const hr = headerRow.getBoundingClientRect();
        if (hr.height < 16 || hr.height > 52) { headerRow = null; break; }

        // 顶栏除按钮外的文字只能是简短语言标识，排除正文段落
        const nonBtnTxt = getHeaderNonButtonText(headerRow).toLowerCase();
        if (!nonBtnTxt || nonBtnTxt.length > 24 || !nonBtnTxt.includes(rawLang)) continue;

        const headerBtns = findCodeHeaderButtons(headerRow, lr);
        if (headerBtns.length < 1) continue;

        const card = headerRow.parentElement;
        if (!isLikelyOfficialCodeCard(card, headerRow)) continue;
        if (card.querySelector(`[${RUN_BTN_ATTR}]`)) break;

        const codeText = extractCodeBodyFromCard(card, headerRow);
        if (!codeText || codeText.length > 20000) break;

        attachRunButtonToCardHeader(card, headerRow, rawLang, headerBtns, dark, codeText);
        break;
      }
    }

    // 通道 2（兜底）：无顶部语言栏的通用 <pre> 代码块
    const pres = document.querySelectorAll('pre');
    for (const pre of pres) {
      if (isInsideHakimiUi(pre)) continue;
      if (
        pre.closest(`[${CARD_MARK_ATTR}]`) ||
        pre.querySelector(`[${CARD_MARK_ATTR}], [${RUN_BTN_ATTR}], .md-code-surface`)
      ) {
        continue;
      }
      if (!isVisible(pre)) continue;

      const codeEl = pre.querySelector('code') || pre;
      const text = extractCleanTextExcludingInjected(codeEl);
      if (!text || text.length < 2 || text.length > 2000) continue;

      const preLang = detectLangFromClasses(pre);
      const codeLang = detectLangFromClasses(codeEl);
      let hasExplicitLang = preLang.explicit || codeLang.explicit;
      let runner = preLang.runner || codeLang.runner;
      // 若外层卡片头部栏已标明不支持的语言（如 bash/sh/zsh/yaml/json），同样禁止兜底误判为 PowerShell（P2-04）
      if (!runner && !hasExplicitLang && pre.parentElement) {
        const prevSib = pre.previousElementSibling;
        const hdrText = String(prevSib?.textContent || '').trim().toLowerCase().split(/\s+/)[0] || '';
        if (/^(?:bash|sh|zsh|fish|shell|json|yaml|yml|toml|xml|html|css|sql|markdown|md|go|rust|java|c|cpp|csharp|cs|ts|typescript|ruby|php|dockerfile|makefile)$/.test(hdrText)) {
          hasExplicitLang = true;
        }
      }
      // 明确标注为不支持语言时严禁启发式改判为 PowerShell（P2-04）
      if (!runner && !hasExplicitLang) {
        const firstLine = text.split(/\r?\n/)[0].trim();
        if (/^(?:npm|pnpm|yarn|npx|node|python|py|pip|git|powershell|pwsh|codex|Set-Location|Get-ChildItem)\b/i.test(firstLine)) {
          runner = 'powershell';
        }
      }
      if (!runner) continue;

      if (window.getComputedStyle(pre).position === 'static') pre.style.position = 'relative';
      const runBtn = createInlineHeaderRunButton(dark, () => ({
        runner,
        code: extractCleanTextExcludingInjected(pre.querySelector('code') || pre),
      }));
      runBtn.style.position = 'absolute';
      runBtn.style.top = '6px';
      runBtn.style.right = '44px';
      runBtn.style.zIndex = '5';
      pre.appendChild(runBtn);
      pre.setAttribute(CARD_MARK_ATTR, '1');
    }
  }

  let scanTimer = null;
  function start() {
    decorateCodeBlocks();
    const obs = new MutationObserver(() => {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        if (flags.codeBlockRunner) decorateCodeBlocks();
      }, 250);
    });
    if (document.body) obs.observe(document.body, { childList: true, subtree: true });
  }

  ipcRenderer.on('hakimi:config-changed', (_event, payload) => {
    if (payload && payload.isRemoteWindow) {
      flags = { explorerLocate: false, codeBlockRunner: false };
      if (shadow) {
        shadow.getElementById('locate-pop').hidden = true;
        shadow.getElementById('ctx-menu').hidden = true;
      }
      decorateCodeBlocks();
      return;
    }
    const mods = payload && payload.config && payload.config.modules;
    if (mods) {
      flags = {
        explorerLocate: mods.explorerLocate !== false,
        codeBlockRunner: mods.codeBlockRunner === true,
      };
      if (!flags.explorerLocate && shadow) {
        shadow.getElementById('locate-pop').hidden = true;
        shadow.getElementById('ctx-menu').hidden = true;
      }
      decorateCodeBlocks();
    }
    if (lastAppliedZh !== isZh()) applyHostCopy();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
