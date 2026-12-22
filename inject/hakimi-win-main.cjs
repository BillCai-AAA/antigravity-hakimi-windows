'use strict';

const { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, session, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { readUsage, readLiveSession } = require('./hakimi-win-usage.cjs');
const { callLocalLsRpc, normalizeQuotaPayload, fetchQuotaSnapshot } = require('./hakimi-quota.cjs');
const { readAppVersionFromAsar } = require('./hakimi-asar-reader.cjs');
const {
  listAccounts,
  syncActiveAccountStatus,
  readCurrentIdentityFromProfile,
  saveCurrentAccount,
  renameAccount,
  deleteAccount,
  checkOfficialClientRunning,
  spawnColdSwitch,
} = require('./hakimi-accounts.cjs');
const {
  stageCustomIconFile,
  commitStagedIconFile,
  removeCustomIconFile,
  updateDesktopShortcutIcon,
  applyIconToAllWindows,
} = require('./hakimi-icon.cjs');
const {
  checkOfficialCompatibility,
  checkGithubUpdates,
  validateSafeGithubPageUrl,
} = require('./hakimi-updater-dual.cjs');
const {
  DEFAULT_NO_PROXY,
  HAKIMI_APP_USER_MODEL_ID,
  resolveDataDir,
  getConfigPath,
  normalizeProxyUrl,
  normalizeGithubRepo,
  readConfig,
  saveConfig,
  validateConfigBeforeSave,
  readRuntimeInfo,
  applyProxyEnv,
} = require('./hakimi-config.cjs');

// 必须在 app 任何路径解析与 language_server 启动之前完成独立隔离与代理环境注入
const originalHome = (() => {
  if (process.env.HOMEDRIVE && process.env.HOMEPATH) {
    const candidate = path.join(process.env.HOMEDRIVE + path.sep, process.env.HOMEPATH);
    if (fs.existsSync(candidate)) return candidate;
  }
  return os.homedir();
})();
const dataDir = resolveDataDir(
  process.env.HAKIMI_WIN_DATA || path.join(app.getPath('appData'), 'Antigravity Hakimi')
);
const profile = path.join(dataDir, 'profile');
const home = path.join(dataDir, 'home');
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(home, { recursive: true });

app.setName('Antigravity Hakimi');
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId(HAKIMI_APP_USER_MODEL_ID);
}
app.setPath('userData', profile);
process.env.USERPROFILE = home;
process.env.HOME = home;

// Windows 系统通知保活与唤起增强：防止实例被提前垃圾回收丢失点击回调，并支持从托盘或后台可靠唤起哈基米窗口
const activeNotifications = new Set();
if (
  process.platform === 'win32' &&
  Notification &&
  Notification.prototype &&
  typeof Notification.prototype.show === 'function'
) {
  const origNotificationShow = Notification.prototype.show;
  Notification.prototype.show = function hakimiNotificationShow(...args) {
    activeNotifications.add(this);
    const release = () => {
      clearTimeout(safetyTimer);
      activeNotifications.delete(this);
    };
    const safetyTimer = setTimeout(release, 15 * 60 * 1000);
    if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
    this.once('close', release);
    this.once('failed', release);
    this.on('click', () => {
      release();
      setImmediate(() => {
        try {
          const utils = require('./utils');
          const hubWins = typeof utils.getHubWindows === 'function' ? utils.getHubWindows() : [];
          const hasVisibleWin = hubWins.some((w) => w && !w.isDestroyed() && w.isVisible() && !w.isMinimized());
          if (!hasVisibleWin) {
            const localWins = typeof utils.getLocalHubWindows === 'function' ? utils.getLocalHubWindows() : [];
            if (localWins.length > 0 && localWins[0] && !localWins[0].isDestroyed()) {
              if (localWins[0].isMinimized()) localWins[0].restore();
              localWins[0].show();
              localWins[0].focus();
            } else if (typeof utils.showOrCreateWindow === 'function') {
              const lsMod = getLanguageServerModuleSafe();
              const port = lsMod?.getLsPort?.() || 0;
              if (port > 0) utils.showOrCreateWindow(port);
            }
          }
          app.focus({ steal: true });
        } catch {}
      });
    });
    return origNotificationShow.apply(this, args);
  };
}

// 启动时加载用户配置并按设置注入语言服务代理环境变量（无批处理黑框）
let currentConfig = readConfig(dataDir);
const bootProxyState = applyProxyEnv(currentConfig, process.env);

// 启动时清理超过 15 分钟的遗留代码块临时脚本（P0-02）
try {
  const staleRunDir = path.join(os.tmpdir(), 'hakimi-code-runs');
  if (fs.existsSync(staleRunDir)) {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const f of fs.readdirSync(staleRunDir)) {
      const fp = path.join(staleRunDir, f);
      try {
        const st = fs.statSync(fp);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch {}
    }
  }
} catch {}

const STATUS_FILE = path.join(dataDir, 'update-status.json');

function getRuntimeInfo() {
  return readRuntimeInfo(dataDir);
}

function getCopyDir() {
  const rt = getRuntimeInfo();
  if (process.env.HAKIMI_COPY_DIR) return path.resolve(process.env.HAKIMI_COPY_DIR);
  if (rt.copyDir && fs.existsSync(path.join(rt.copyDir, 'Antigravity.exe'))) return rt.copyDir;
  const exeDir = path.dirname(process.execPath);
  if (fs.existsSync(path.join(exeDir, 'Antigravity.exe'))) return exeDir;
  return path.join(
    process.env.LOCALAPPDATA || path.join(originalHome, 'AppData', 'Local'),
    'Programs',
    'antigravity-hakimi'
  );
}

function getOfficialDir() {
  const rt = getRuntimeInfo();
  return (
    process.env.HAKIMI_OFFICIAL_DIR ||
    rt.officialDir ||
    path.join(
      process.env.LOCALAPPDATA || path.join(originalHome, 'AppData', 'Local'),
      'Programs',
      'antigravity'
    )
  );
}

function getHakimiCliDir() {
  const rt = getRuntimeInfo();
  const candidates = [process.env.HAKIMI_CLI_DIR, rt.cliDir].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'hakimi.js'))) {
      return dir;
    }
  }
  return candidates[0] || '';
}

function getUpdateScriptPath() {
  const cliDir = getHakimiCliDir();
  return cliDir ? path.join(cliDir, 'update-hakimi.ps1') : '';
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** 零外部依赖读取本地官方版版本号（带 60 秒内存缓存，避免打开设置频繁读 8MB asar） */
let cachedOfficialVer = { val: null, at: 0 };
function readLocalOfficialVersion(force = false) {
  const now = Date.now();
  if (!force && cachedOfficialVer.at > 0 && now - cachedOfficialVer.at < 60000) {
    return cachedOfficialVer.val;
  }
  const val = readAppVersionFromAsar(path.join(getOfficialDir(), 'resources', 'app.asar'));
  cachedOfficialVer = { val, at: now };
  return val;
}

function readBlockedStatus() {
  try {
    if (!fs.existsSync(STATUS_FILE)) return null;
    const raw = fs.readFileSync(STATUS_FILE, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (!data || (data.status !== 'blocked' && data.status !== 'needs-confirm') || !data.targetVersion) {
      return null;
    }
    // targetVersion 为 unknown 时保留失败原因，绝不自动删除（P1-02）
    const isRealSemver = /^\d+\.\d+/.test(String(data.targetVersion));
    if (isRealSemver && compareSemver(data.targetVersion, app.getVersion()) <= 0) {
      try { fs.unlinkSync(STATUS_FILE); } catch {}
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function clearBlockedStatus() {
  try {
    if (fs.existsSync(STATUS_FILE)) fs.unlinkSync(STATUS_FILE);
  } catch {}
}

let downloadedOfficialUpdate = { version: '', installerPath: '' };

function validateOfficialInstallerPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  try {
    const resolved = path.resolve(rawPath.trim());
    if (!/\.exe$/i.test(resolved)) return '';
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return '';
    const lower = resolved.toLowerCase();
    // 禁止指向官方安装目录或哈基米副本目录自身的可执行文件
    const offNorm = path.resolve(getOfficialDir()).toLowerCase().replace(/[\\/]+$/, '') + '\\';
    const copyNorm = path.resolve(getCopyDir()).toLowerCase().replace(/[\\/]+$/, '') + '\\';
    if (lower.startsWith(offNorm) || lower.startsWith(copyNorm)) return '';
    // 必须位于本地 AppData / Temp / 数据目录更新缓存下
    const allowedRoots = [
      process.env.LOCALAPPDATA,
      path.join(originalHome, 'AppData', 'Local'),
      app.getPath('userData'),
      dataDir,
      os.tmpdir(),
    ]
      .filter(Boolean)
      .map((p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '') + '\\');
    if (!allowedRoots.some((root) => lower.startsWith(root))) return '';
    return resolved;
  } catch {
    return '';
  }
}

function quoteWinArg(arg) {
  const s = String(arg ?? '');
  if (!s) return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/**
 * 拉起独立存活于主进程之外的 PowerShell 进程：
 * - windowsHide === false（同步升级 / 代码块运行）：经隐藏 PowerShell 调用 Start-Process 启动原生可见控制台，
 *   确保 [Console]::IsOutputRedirected = False，全部彩色进度与交互输出实时显示在终端窗口（绝不黑屏空白），
 *   参数经环境变量与 Win32 引号规则安全传递（原生兼容空格与中文路径）。
 * - windowsHide === true：经独立 detached node 进程同步桥接拉起隐藏 powershell.exe，规避 Windows 11 提前退出码 0 缺陷。
 */
const DETACHED_PS_HIDDEN_BRIDGE_CODE =
  "const {spawnSync}=require('node:child_process');" +
  "const r=spawnSync('powershell.exe',JSON.parse(process.argv[1]),{cwd:process.argv[2],stdio:'ignore',windowsHide:true});" +
  "process.exit(r.status===null?1:r.status);";

function spawnDetachedPowerShell(psArgs, { cwd, env, windowsHide = false }) {
  if (!windowsHide) {
    const argLine = psArgs.map(quoteWinArg).join(' ');
    return spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Start-Process -FilePath 'powershell.exe' -WorkingDirectory $env:HAKIMI_BRIDGE_CWD -ArgumentList $env:HAKIMI_BRIDGE_ARGS",
      ],
      {
        cwd,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...env,
          HAKIMI_BRIDGE_CWD: cwd,
          HAKIMI_BRIDGE_ARGS: argLine,
        },
      }
    );
  }
  const nodeBin = process.env.HAKIMI_NODE || 'node';
  return spawn(
    nodeBin,
    ['-e', DETACHED_PS_HIDDEN_BRIDGE_CODE, JSON.stringify(psArgs), cwd],
    {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    }
  );
}

function getPendingLocalUpdateVersion() {
  const current = app.getVersion();
  const blocked = readBlockedStatus();
  if (blocked && compareSemver(blocked.targetVersion, current) > 0) {
    return blocked.targetVersion;
  }
  const officialVer = readLocalOfficialVersion();
  if (officialVer && compareSemver(officialVer, current) > 0) {
    return officialVer;
  }
  if (
    downloadedOfficialUpdate.version &&
    compareSemver(downloadedOfficialUpdate.version, current) > 0 &&
    validateOfficialInstallerPath(downloadedOfficialUpdate.installerPath)
  ) {
    return downloadedOfficialUpdate.version;
  }
  return null;
}

function showDialogOnHub(utilsMod, options) {
  const win = utilsMod?.getFocusedHubWindow?.() ?? utilsMod?.getHubWindows?.()?.[0];
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

/** 异步询问 hakimi.js：官方新版里还能不能找到账号校验补丁位置（不阻塞主进程，P2-01）。 */
function readPlanGate() {
  return new Promise((resolve) => {
    const cliDir = getHakimiCliDir();
    if (!cliDir || !fs.existsSync(path.join(cliDir, 'hakimi.js'))) {
      resolve({ known: false, error: '未定位到 hakimi-cli 工具目录' });
      return;
    }
    execFile(
      process.env.HAKIMI_NODE || 'node',
      [path.join(cliDir, 'hakimi.js'), 'gate'],
      {
        cwd: cliDir,
        encoding: 'utf8',
        timeout: 45000,
        windowsHide: true,
        env: {
          ...process.env,
          USERPROFILE: originalHome,
          HOME: originalHome,
          HAKIMI_OFFICIAL_DIR: getOfficialDir(),
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ known: false, error: String((stderr || err.message || err)).slice(0, 200) });
          return;
        }
        try {
          const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
          if (!line) {
            resolve({ known: false, error: String(stderr || '').slice(0, 200) });
            return;
          }
          resolve({ known: true, ...JSON.parse(line) });
        } catch (e) {
          resolve({ known: false, error: String((e && e.message) || e) });
        }
      }
    );
  });
}

async function confirmPlanGate(utilsMod) {
  const gate = await readPlanGate();
  if (gate.known && gate.found) return { ok: true, allowMissingGate: false };
  if (!gate.known) return { ok: true, allowMissingGate: false };
  const res = await showDialogOnHub(utilsMod, {
    type: 'warning',
    title: '新版账号校验结构变了',
    message: `官方 v${gate.version || '?'} 里找不到原来的账号校验补丁位置`,
    detail:
      '如果照常安装，新版打开后会停在「选择计划」页，账号限制不会被绕过。\n' +
      '你可以先停止安装，等补丁适配这个版本后再更新；当前版本会继续可用。\n\n' +
      '请选择：',
    buttons: ['照常安装（不绕过限制）', '停止安装'],
    defaultId: 1,
    cancelId: 1,
  });
  if (res.response !== 0) return { ok: false, allowMissingGate: false };
  return { ok: true, allowMissingGate: true };
}

async function promptBlockedOrLaunch(targetVersion, installerPath, updaterContext) {
  const { utilsMod, killLanguageServer } = updaterContext;
  const blocked = readBlockedStatus();
  if (
    blocked &&
    (!targetVersion ||
      blocked.targetVersion === targetVersion ||
      compareSemver(blocked.targetVersion, app.getVersion()) > 0)
  ) {
    if (blocked.status === 'needs-confirm') {
      const res = await showDialogOnHub(utilsMod, {
        type: 'warning',
        title: '新版账号校验结构变了',
        message: `官方 v${blocked.targetVersion} 里找不到原来的账号校验补丁位置`,
        detail:
          `${blocked.reason || ''}\n\n` +
          '照常安装会保留新版本，但账号限制不会被绕过（打开后会停在「选择计划」页）。\n' +
          '停止安装则不改动任何文件，当前版本继续可用。',
        buttons: ['照常安装（不绕过限制）', '停止安装'],
        defaultId: 1,
        cancelId: 1,
      });
      if (res.response !== 0) {
        clearBlockedStatus();
        return false;
      }
      clearBlockedStatus();
      const localOff = readLocalOfficialVersion();
      const useInstaller =
        localOff && compareSemver(localOff, blocked.targetVersion) >= 0 ? '' : installerPath || '';
      await launchUpdateScriptAndQuit(useInstaller, killLanguageServer, utilsMod, true);
      return true;
    }

    const failedList =
      Array.isArray(blocked.failedAnchors) && blocked.failedAnchors.length
        ? blocked.failedAnchors.map((x) => `• ${x}`).join('\n')
        : '• 注入锚点结构发生变化';
    const res = await showDialogOnHub(utilsMod, {
      type: 'warning',
      title: '哈基米无法自动更新',
      message: `官方新版本 v${blocked.targetVersion} 与当前注入规则不兼容`,
      detail:
        `上次试装检测未通过，原因：\n${failedList}\n\n` +
        '当前旧版哈基米未被改动，可继续正常使用。你可以等待仓库发布适配更新，或修复后点击「重试同步」。',
      buttons: ['知道了（继续使用当前版本）', '我已更新规则，重试同步'],
      defaultId: 0,
      cancelId: 0,
    });
    if (res.response !== 1) return false;
    clearBlockedStatus();
    const localOff = readLocalOfficialVersion();
    const useInstaller =
      localOff && compareSemver(localOff, blocked.targetVersion) >= 0 ? '' : installerPath || '';
    const gate = await confirmPlanGate(utilsMod);
    if (!gate.ok) return false;
    await launchUpdateScriptAndQuit(useInstaller, killLanguageServer, utilsMod, gate.allowMissingGate);
    return true;
  }

  const localOff = readLocalOfficialVersion(true);
  const validInstaller =
    localOff && targetVersion && compareSemver(localOff, targetVersion) >= 0
      ? ''
      : validateOfficialInstallerPath(installerPath || downloadedOfficialUpdate.installerPath);

  if (validInstaller) {
    const preOfficialCheck = await checkOfficialClientRunning(getOfficialDir());
    if (!preOfficialCheck.ok) {
      await showDialogOnHub(utilsMod, {
        type: 'warning',
        title: '无法确认官方客户端状态',
        message: '请先确认本机官方 Antigravity 客户端已完全退出后再执行同步升级。',
        buttons: ['确定'],
      });
      return false;
    }
    if (preOfficialCheck.running) {
      const procLabel = preOfficialCheck.processes.length ? `（${preOfficialCheck.processes.join(', ')}）` : '';
      await showDialogOnHub(utilsMod, {
        type: 'warning',
        title: '请先退出官方 Antigravity 客户端',
        message: `检测到本机官方 Antigravity 正在运行${procLabel}`,
        detail: '同步升级需要先更新本机官方客户端，请先完全退出官方客户端后再点击「同步升级」。',
        buttons: ['知道了'],
      });
      return false;
    }

    const verLabel = targetVersion || downloadedOfficialUpdate.version || '最新版本';
    const confirm = await showDialogOnHub(utilsMod, {
      type: 'question',
      title: `确认同步升级至 v${verLabel}`,
      message: `官方新版本 v${verLabel} 已下载就绪，即将联动升级并同步哈基米`,
      detail:
        '执行步骤：\n' +
        `1. 运行已下载的官方安装包将本机官方客户端升级至 v${verLabel}；\n` +
        '2. 自动检测新版注入锚点与账号校验补丁位置：\n' +
        '   • 无变化：直接同步升级并自动重启哈基米（旧副本自动备份）；\n' +
        '   • 补丁位置变化：暂停并弹窗由你决定停止（保留旧版）或照常安装；\n' +
        '   • 核心结构不兼容：自动中止，当前旧版哈基米完好保留。',
      buttons: ['取消', '确认升级'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirm.response !== 1) return false;

    const postOfficialCheck = await checkOfficialClientRunning(getOfficialDir());
    if (!postOfficialCheck.ok || postOfficialCheck.running) {
      await showDialogOnHub(utilsMod, {
        type: 'warning',
        title: '已中止同步升级',
        message: '检测到本机官方客户端正在运行或状态异常，请先退出官方客户端后重试。',
        buttons: ['确定'],
      });
      return false;
    }

    await launchUpdateScriptAndQuit(validInstaller, killLanguageServer, utilsMod, false);
    return true;
  }

  const gate = await confirmPlanGate(utilsMod);
  if (!gate.ok) return false;
  await launchUpdateScriptAndQuit('', killLanguageServer, utilsMod, gate.allowMissingGate);
  return true;
}

async function launchUpdateScriptAndQuit(installerPath, killLanguageServer, utilsMod, allowMissingGate) {
  const cliDir = getHakimiCliDir();
  const updatePs1 = getUpdateScriptPath();
  if (!cliDir || !updatePs1 || !fs.existsSync(updatePs1)) {
    await showDialogOnHub(utilsMod, {
      type: 'error',
      title: '找不到哈基米同步工具目录',
      message: '未找到 update-hakimi.ps1，无法自动执行构建和装配',
      detail:
        `记录的工具路径：${cliDir || '（未记录）'}\n` +
        '如果你移动了工具文件夹，请进入新位置双击一次 update-hakimi.cmd 即可自动刷新路径。',
      buttons: ['确定'],
    });
    return false;
  }

  const safeInstaller = installerPath ? validateOfficialInstallerPath(installerPath) : '';
  if (installerPath && !safeInstaller) {
    await showDialogOnHub(utilsMod, {
      type: 'error',
      title: '官方安装包校验未通过',
      message: '已下载的官方安装包不存在或路径无效，已中止升级。',
      buttons: ['确定'],
    });
    return false;
  }

  // 直接通过 Node spawn 传递参数数组，原生安全处理含空格路径且确认脚本已就绪后才退出（N-P1-01）
  const readyFile = path.join(os.tmpdir(), `hakimi-upd-ready-${process.pid}-${Date.now()}.tmp`);
  const psArgs = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    updatePs1,
    '-AutoRelaunch',
    '-ReadyFile',
    readyFile,
  ];
  if (safeInstaller) psArgs.push('-OfficialInstaller', safeInstaller);
  if (allowMissingGate) psArgs.push('-AllowMissingGate');

  try {
    const child = spawnDetachedPowerShell(psArgs, {
      cwd: cliDir,
      windowsHide: false,
      env: {
        ...process.env,
        USERPROFILE: originalHome,
        HOME: originalHome,
        HAKIMI_OFFICIAL_DIR: getOfficialDir(),
        HAKIMI_WIN_DATA: dataDir,
      },
    });
    let spawnErr = null;
    let launcherExitCode = null;
    child.on('error', (e) => { spawnErr = e; });
    child.on('exit', (code) => { launcherExitCode = code; });

    const deadline = Date.now() + 12000;
    let started = false;
    while (Date.now() < deadline) {
      if (spawnErr) throw spawnErr;
      if (fs.existsSync(readyFile)) {
        started = true;
        break;
      }
      // Start-Process 启动器正常返回 0 后独立控制台窗口已拉起，继续等待脚本写入 readyFile；仅非 0 视为启动失败
      if (launcherExitCode !== null && launcherExitCode !== 0) {
        throw new Error(`同步脚本启动器异常退出（退出码 ${launcherExitCode}）`);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    try { if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile); } catch {}
    if (!started) {
      try { child.kill(); } catch {}
      throw new Error('等待同步脚本就绪超时，未退出当前应用');
    }
    try { child.unref(); } catch {}
  } catch (e) {
    try { if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile); } catch {}
    await showDialogOnHub(utilsMod, {
      type: 'error',
      title: '无法启动同步脚本',
      message: '启动 update-hakimi.ps1 失败，当前应用未退出',
      detail: String((e && e.message) || e),
      buttons: ['确定'],
    });
    return false;
  }
  // 确认同步脚本已稳定接管后，主动停止语言服务并彻底退出应用（含托盘驻留），让同步脚本立即开始更新并自动重启
  try {
    if (typeof killLanguageServer === 'function') {
      Promise.resolve(killLanguageServer()).catch(() => {});
    } else {
      getLanguageServerModuleSafe()?.killLanguageServer?.();
    }
  } catch {}
  app.quit();
  setTimeout(() => app.exit(0), 1200);
  return true;
}

let activeUpdaterContext = null;

function setupHakimiUpdater(deps) {
  const {
    autoUpdater,
    UpdateState,
    MenuUpdateStep,
    broadcastState,
    updateMenuState,
    getLastState,
    utilsMod,
    getKillLanguageServer,
  } = deps;

  // 方案 A：由用户设置控制是否自动后台下载官方安装包；始终禁止退出时官方静默覆盖（由哈基米确认后统一联动）
  autoUpdater.autoDownload = Boolean(currentConfig.updater.enabled);
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-downloaded', (info) => {
    const ver = String((info && info.version) || '').trim();
    const rawFile = String(
      (info && info.downloadedFile) ||
      autoUpdater.installerPath ||
      (autoUpdater.downloadedUpdateHelper && autoUpdater.downloadedUpdateHelper.file) ||
      ''
    ).trim();
    const validFile = validateOfficialInstallerPath(rawFile);
    if (ver && validFile) {
      downloadedOfficialUpdate = { version: ver, installerPath: validFile };
    }
  });

  const syncPendingStateToUi = () => {
    const pendingVer = getPendingLocalUpdateVersion();
    if (!pendingVer) return false;
    const cur = getLastState?.();
    if (cur?.type === UpdateState.Ready && cur?.update?.version === pendingVer) {
      return true;
    }
    broadcastState({
      type: UpdateState.Ready,
      update: { version: pendingVer },
    });
    updateMenuState(MenuUpdateStep.RestartToUpdate);
    return true;
  };

  setTimeout(() => {
    const blocked = readBlockedStatus();
    if (blocked && blocked.status === 'needs-confirm') {
      syncPendingStateToUi();
      void promptBlockedOrLaunch(blocked.targetVersion, '', {
        utilsMod,
        killLanguageServer: getKillLanguageServer(),
      });
      return;
    }
    if (currentConfig.updater.enabled) {
      syncPendingStateToUi();
    }
  }, 4000);

  const bridge = {
    shouldAutoDownload: () => Boolean(currentConfig.updater.enabled),
    syncPendingStateToUi,
    async handleManualOrAutoCheck(isManual, doOriginalCheck) {
      if (!currentConfig.updater.enabled && !isManual) {
        return;
      }
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = false;

      const blocked = readBlockedStatus();
      if (blocked) {
        syncPendingStateToUi();
        if (isManual) {
          await promptBlockedOrLaunch(blocked.targetVersion, '', {
            utilsMod,
            killLanguageServer: getKillLanguageServer(),
          });
        }
        return;
      }
      const localOff = readLocalOfficialVersion(true);
      if (localOff && compareSemver(localOff, app.getVersion()) > 0) {
        syncPendingStateToUi();
        if (isManual) {
          const res = await showDialogOnHub(utilsMod, {
            type: 'question',
            title: '发现新版本',
            message: `检测到本地官方版已更新至 v${localOff}（当前哈基米为 v${app.getVersion()}）`,
            detail:
              '将使用本地现有增强规则先做兼容性与补丁位点检测；若通过可直接沿用现有增强升至新版，无需等待仓库更新。',
            buttons: ['立即校验并同步', '稍后'],
            defaultId: 0,
            cancelId: 1,
          });
          if (res.response === 0) {
            await promptBlockedOrLaunch(localOff, '', {
              utilsMod,
              killLanguageServer: getKillLanguageServer(),
            });
          }
        }
        return;
      }
      if (
        downloadedOfficialUpdate.version &&
        compareSemver(downloadedOfficialUpdate.version, app.getVersion()) > 0 &&
        validateOfficialInstallerPath(downloadedOfficialUpdate.installerPath)
      ) {
        syncPendingStateToUi();
        if (isManual) {
          await promptBlockedOrLaunch(downloadedOfficialUpdate.version, downloadedOfficialUpdate.installerPath, {
            utilsMod,
            killLanguageServer: getKillLanguageServer(),
          });
        }
        return;
      }
      // 联网检查官方服务器：有新版时由官方更新器后台下载并在完成后自动点亮「重启以更新」提示
      if (typeof doOriginalCheck === 'function') {
        try {
          await doOriginalCheck();
        } catch {}
      }
    },
    async handleQuitAndInstall() {
      const state = getLastState?.();
      const targetVersion = state?.update?.version || getPendingLocalUpdateVersion();
      const localOff = readLocalOfficialVersion(true);
      const installerPath =
        localOff && targetVersion && compareSemver(localOff, targetVersion) >= 0
          ? ''
          : validateOfficialInstallerPath(
              downloadedOfficialUpdate.installerPath ||
              autoUpdater.installerPath ||
              (autoUpdater.downloadedUpdateHelper && autoUpdater.downloadedUpdateHelper.file) ||
              ''
            );
      return await promptBlockedOrLaunch(targetVersion, installerPath, {
        utilsMod,
        killLanguageServer: getKillLanguageServer(),
      });
    },
  };

  activeUpdaterContext = {
    utilsMod,
    getKillLanguageServer,
    autoUpdater,
    getLastState,
    UpdateState,
    syncPendingStateToUi,
  };

  return bridge;
}

// ---------------- 窗口校验与 IPC 注册 ----------------

const owners = new WeakMap();
const remoteHints = new WeakMap();
const registeredContents = new Set();
function registerWindow(contents, url, opts = {}) {
  try {
    const address = new URL(url);
    if (address.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(address.hostname)) {
      owners.set(contents, address.origin);
      remoteHints.set(contents, Boolean(opts && opts.isRemoteHint));
      registeredContents.add(contents);
      contents.once('destroyed', () => {
        registeredContents.delete(contents);
      });
    }
  } catch {}
}

function broadcastConfigState() {
  for (const wc of [...registeredContents]) {
    try {
      if (wc.isDestroyed()) {
        registeredContents.delete(wc);
        continue;
      }
      const expectedOrigin = owners.get(wc);
      const topUrl = wc.mainFrame && wc.mainFrame.url;
      if (!expectedOrigin || !topUrl || new URL(topUrl).origin !== expectedOrigin) {
        registeredContents.delete(wc);
        continue;
      }
      // 按每个窗口自身身份下发专属状态，避免远端窗口误接收本机标识（P1-04 / P1-05）
      wc.send('hakimi:config-changed', buildStatePayload(wc));
    } catch {
      registeredContents.delete(wc);
    }
  }
}

function requireLocalHub(event) {
  const origin = owners.get(event.sender);
  const top = event.sender.mainFrame;
  if (!origin || !top || top !== event.senderFrame || new URL(top.url).origin !== origin) {
    throw new Error('当前窗口无法使用增强功能');
  }
}

function buildUsageSourceSpecs(cfg) {
  const sources = (cfg && cfg.usage && cfg.usage.sources) || {};
  const specs = [];
  if (sources.hakimi !== false) {
    specs.push({
      id: 'hakimi',
      label: '哈基米（本机独立）',
      roots: [
        path.join(home, '.gemini', 'antigravityhakimi', 'brain'),
        path.join(home, '.gemini', 'antigravity', 'brain'),
      ],
    });
  }
  if (sources.official) {
    specs.push({
      id: 'official',
      label: '官方 Antigravity',
      roots: [path.join(originalHome, '.gemini', 'antigravity', 'brain')],
    });
  }
  if (sources.remoteSsh !== false) {
    const remoteCandidates = [
      path.join(home, '.gemini', 'antigravityhakimi', 'remote', 'brain'),
      path.join(dataDir, 'remote-usage'),
    ].filter((p) => fs.existsSync(p));
    if (remoteCandidates.length > 0) {
      specs.push({
        id: 'remoteSsh',
        label: 'Remote SSH 远端',
        roots: remoteCandidates,
      });
    }
  }
  if (Array.isArray(sources.customDirs) && sources.customDirs.length > 0) {
    specs.push({
      id: 'custom',
      label: '自定义扩展目录',
      roots: sources.customDirs,
    });
  }
  return specs;
}

function getHakimiBrainRoots() {
  return [
    path.join(home, '.gemini', 'antigravityhakimi', 'brain'),
    path.join(home, '.gemini', 'antigravity', 'brain'),
  ];
}

function getLsLogFilePath() {
  try {
    return path.join(app.getPath('logs'), 'language_server.log');
  } catch {
    return path.join(profile, 'logs', 'language_server.log');
  }
}

function extractContextIndicatorFromJson(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const targets = [
    obj.userSettings,
    obj.user_settings,
    obj.userConfig && (obj.userConfig.userSettings || obj.userConfig.user_settings),
    obj.user_config && (obj.user_config.userSettings || obj.user_config.user_settings),
    obj.state && (obj.state.userSettings || obj.state.user_settings),
    obj,
  ];
  for (const t of targets) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.contextUsageIndicatorEnabled === 'boolean') return t.contextUsageIndicatorEnabled;
    if (typeof t.context_usage_indicator_enabled === 'boolean') return t.context_usage_indicator_enabled;
  }
  return null;
}

/**
 * 同步读取原生 Context and quota indicator（context_usage_indicator_enabled / contextUsageIndicatorEnabled）设置：
 * 优先读取 Antigravity 2.x 的 ~/.gemini/config/config.json（exa.config_pb.UserConfig），
 * 并依次兼容 user_config.json 与 antigravity_state.pbtxt。
 * 返回 true / false，均未显式写入时返回 null。
 */
function readOfficialContextIndicatorEnabled() {
  const jsonCandidates = [
    path.join(home, '.gemini', 'config', 'config.json'),
    path.join(home, '.gemini', 'config', 'user_config.json'),
    path.join(home, '.gemini', 'antigravityhakimi', 'config.json'),
    path.join(home, '.gemini', 'antigravityhakimi', 'user_config.json'),
    path.join(home, '.gemini', 'antigravity', 'config.json'),
    path.join(home, '.gemini', 'antigravity', 'user_config.json'),
  ];
  for (const p of jsonCandidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const val = extractContextIndicatorFromJson(parsed);
      if (typeof val === 'boolean') return val;
    } catch {}
  }

  const pbtxtCandidates = [
    path.join(home, '.gemini', 'antigravityhakimi', 'antigravity_state.pbtxt'),
    path.join(home, '.gemini', 'antigravity', 'antigravity_state.pbtxt'),
  ];
  for (const p of pbtxtCandidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const text = fs.readFileSync(p, 'utf8');
      const m = text.match(/context_usage_indicator_enabled\s*:\s*(true|false)/i);
      if (m) return m[1].toLowerCase() === 'true';
    } catch {}
  }
  return null;
}

/**
 * 异步读取原生 Context and quota indicator 实时状态：
 * 优先读本机 ~/.gemini/config/config.json 与 antigravity_state.pbtxt（JetboxWriteState 会同步落盘），
 * 未命中时再兜底查询 language_server。
 */
async function readOfficialContextIndicatorLive() {
  const fromDisk = readOfficialContextIndicatorEnabled();
  if (typeof fromDisk === 'boolean') return fromDisk;
  try {
    const lsMod = getLanguageServerModuleSafe();
    const baseUrl = lsMod?.getLsBaseUrl?.() || '';
    const csrfToken = lsMod?.getLsCsrfToken?.() || '';
    if (baseUrl) {
      const rpc = await callLocalLsRpc(
        baseUrl,
        csrfToken,
        '/exa.language_server_pb.LanguageServerService/GetUserSettings',
        {},
        1000
      );
      if (rpc && rpc.ok && rpc.data && typeof rpc.data === 'object') {
        const val = extractContextIndicatorFromJson(rpc.data);
        if (typeof val === 'boolean') return val;
      }
    }
  } catch {}
  return null;
}

function normalizeHexColor(v) {
  const s = String(v || '').trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
  return '';
}

function extractThemeSeedsBlock(block) {
  if (!block || typeof block !== 'object') return null;
  const background = normalizeHexColor(block.background);
  const primary = normalizeHexColor(block.primary);
  const foreground = normalizeHexColor(block.foregroundOverride || block.foreground_override);
  const primaryForeground = normalizeHexColor(block.primaryForegroundOverride || block.primary_foreground_override);
  if (!background && !primary && !foreground && !primaryForeground) return null;
  return { background, primary, foreground, primaryForeground };
}

/**
 * 读取原生 Light / Dark Theme 自定义配色种子（customThemeSeedsLight / customThemeSeedsDark），
 * 让哈基米设置的背景、文字与主色按钮自动对齐用户在 Appearance 中设置的主题色。
 */
function readOfficialThemeSeeds() {
  const jsonCandidates = [
    path.join(home, '.gemini', 'config', 'config.json'),
    path.join(home, '.gemini', 'config', 'user_config.json'),
    path.join(home, '.gemini', 'antigravityhakimi', 'config.json'),
    path.join(home, '.gemini', 'antigravity', 'config.json'),
  ];
  for (const p of jsonCandidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const us = parsed?.userSettings || parsed?.user_settings || parsed?.userConfig?.userSettings || parsed?.user_config?.user_settings || parsed;
      if (!us || typeof us !== 'object') continue;
      const light = extractThemeSeedsBlock(us.customThemeSeedsLight || us.custom_theme_seeds_light);
      const dark = extractThemeSeedsBlock(us.customThemeSeedsDark || us.custom_theme_seeds_dark);
      if (light || dark) return { light, dark };
    } catch {}
  }
  return { light: null, dark: null };
}

function getLanguageServerModuleSafe() {
  try {
    return require('./languageServer');
  } catch {
    return null;
  }
}

function getRemoteWindowInfo(webContents) {
  if (!webContents) return { isRemoteWindow: true, remoteHostId: 'missing-sender' }; // 身份不明保守按远端处理（P1-05）
  const isRemoteHint = Boolean(remoteHints.get(webContents));
  const isNonDefaultSession = Boolean(
    session?.defaultSession && webContents.session && webContents.session !== session.defaultSession
  );
  try {
    const wb = require('./remote/windowBackends');
    if (wb && typeof wb.remoteBackendOf === 'function') {
      const info = wb.remoteBackendOf(webContents);
      if (info) {
        return { isRemoteWindow: true, remoteHostId: String(info.hostId || 'remote-ssh') };
      }
      if (isNonDefaultSession) {
        return { isRemoteWindow: true, remoteHostId: 'remote-session' };
      }
      if (isRemoteHint) {
        return { isRemoteWindow: true, remoteHostId: 'remote-window' };
      }
      return { isRemoteWindow: false, remoteHostId: '' };
    }
    return { isRemoteWindow: true, remoteHostId: isNonDefaultSession ? 'remote-session' : (isRemoteHint ? 'remote-window' : 'missing-probe') };
  } catch {
    // 身份探测异常时 fail-closed，保守按远端拒绝本机高权限能力（P1-05）
    return { isRemoteWindow: true, remoteHostId: isNonDefaultSession ? 'remote-session' : (isRemoteHint ? 'remote-window' : 'probe-error') };
  }
}

function getDefaultAppIconPath() {
  try {
    const utils = require('./utils');
    if (utils && typeof utils.getAppIconPath === 'function') {
      return utils.getAppIconPath();
    }
  } catch {}
  return '';
}

function applyConfiguredIcon(targetWin) {
  const customPath = currentConfig?.appearance?.customIconPath;
  if (!customPath || !fs.existsSync(customPath)) return;
  try {
    const img = nativeImage.createFromPath(customPath);
    if (!img || img.isEmpty()) return;
    if (targetWin && !targetWin.isDestroyed() && typeof targetWin.setIcon === 'function') {
      targetWin.setIcon(img);
    } else {
      applyIconToAllWindows(BrowserWindow, nativeImage, customPath, getDefaultAppIconPath());
    }
  } catch {}
}

let officialI18nRedirectInstalled = false;
function setupOfficialI18nRedirect() {
  if (officialI18nRedirectInstalled) return;
  try {
    const defaultSes = session && session.defaultSession;
    if (!defaultSes || !defaultSes.webRequest || typeof defaultSes.webRequest.onBeforeRequest !== 'function') {
      return;
    }
    officialI18nRedirectInstalled = true;
    defaultSes.webRequest.onBeforeRequest(
      {
        urls: [
          'http://127.0.0.1:*/i18n/en.json*',
          'http://localhost:*/i18n/en.json*',
          'http://127.0.0.1:*/*/i18n/en.json*',
          'http://localhost:*/*/i18n/en.json*',
        ],
      },
      (details, callback) => {
        try {
          const i18nEnabled = !(currentConfig && currentConfig.i18n && currentConfig.i18n.enabled === false);
          if (i18nEnabled && details && typeof details.url === 'string') {
            const parsed = new URL(details.url);
            if (
              parsed.protocol === 'http:' &&
              (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
              parsed.pathname.endsWith('/i18n/en.json')
            ) {
              parsed.pathname = parsed.pathname.replace(/\/i18n\/en\.json$/, '/i18n/zh-CN.json');
              callback({ redirectURL: parsed.toString() });
              return;
            }
          }
        } catch {}
        callback({});
      }
    );
  } catch {}
}

async function ensureWindowsNotificationShortcuts() {
  if (process.platform !== 'win32') return;
  try {
    const copyDir = path.resolve(getCopyDir());
    const offDir = path.resolve(getOfficialDir());
    if (!copyDir || copyDir.toLowerCase() === offDir.toLowerCase()) return;
    const copyExePath = path.join(copyDir, 'Antigravity.exe');
    if (!fs.existsSync(copyExePath)) return;
    await updateDesktopShortcutIcon({
      iconPath: currentConfig?.appearance?.customIconPath || '',
      copyExePath,
      originalHome,
      electronShell: shell,
      appUserModelId: HAKIMI_APP_USER_MODEL_ID,
      ensureStartMenu: true,
      createDesktopIfMissing: false,
    });
  } catch {}
}

if (typeof app.whenReady === 'function') {
  void app.whenReady().then(() => {
    setupOfficialI18nRedirect();
    void ensureWindowsNotificationShortcuts();
  }).catch(() => {});
}

app.on('browser-window-created', (_event, win) => {
  setupOfficialI18nRedirect();
  applyConfiguredIcon(win);
  win.once('ready-to-show', () => applyConfiguredIcon(win));
});

function isProxyRestartPending(cfg, bootState) {
  const activeNow = Boolean(cfg?.proxy?.enabled && cfg?.proxy?.url);
  const activeBoot = Boolean(bootState?.applied && bootState?.url);
  if (activeNow !== activeBoot) return true;
  if (!activeNow) return false;
  const curNoProxy = String(cfg.proxy.noProxy || DEFAULT_NO_PROXY).trim() || DEFAULT_NO_PROXY;
  const bootNoProxy = String(bootState.noProxy || DEFAULT_NO_PROXY).trim() || DEFAULT_NO_PROXY;
  return cfg.proxy.url !== bootState.url || curNoProxy !== bootNoProxy;
}

function buildStatePayload(webContents) {
  const remote = webContents ? getRemoteWindowInfo(webContents) : { isRemoteWindow: false, remoteHostId: '' };
  return {
    config: currentConfig,
    appVersion: app.getVersion(),
    officialVersion: readLocalOfficialVersion(),
    dataDir,
    configPath: getConfigPath(dataDir),
    cliDir: getHakimiCliDir(),
    officialDir: getOfficialDir(),
    proxyApplied: bootProxyState,
    proxyRestartPending: isProxyRestartPending(currentConfig, bootProxyState),
    blockedStatus: readBlockedStatus(),
    officialTheme: readOfficialThemeSeeds(),
    isRemoteWindow: remote.isRemoteWindow,
    remoteHostId: remote.remoteHostId,
  };
}

// 同步读取初始配置，供 preload 阶段零闪烁决定汉化/品牌标题状态
ipcMain.on('hakimi:get-boot-config', (event) => {
  try {
    requireLocalHub(event);
    const remote = getRemoteWindowInfo(event.sender);
    event.returnValue = {
      config: currentConfig,
      appVersion: app.getVersion(),
      officialContextIndicator: remote.isRemoteWindow ? null : readOfficialContextIndicatorEnabled(),
      isRemoteWindow: remote.isRemoteWindow,
      remoteHostId: remote.remoteHostId,
    };
  } catch {
    event.returnValue = null;
  }
});

ipcMain.handle('hakimi:get-state', (event) => {
  requireLocalHub(event);
  return buildStatePayload(event.sender);
});

function mergeConfigPatch(baseCfg, patch) {
  const next = JSON.parse(JSON.stringify(baseCfg));
  if (!patch || typeof patch !== 'object') return next;

  if (patch.i18n && typeof patch.i18n === 'object') {
    next.i18n = { ...(next.i18n || {}), ...patch.i18n };
  }
  if (patch.proxy && typeof patch.proxy === 'object') {
    next.proxy = { ...(next.proxy || {}), ...patch.proxy };
  }
  if (patch.updater && typeof patch.updater === 'object') {
    next.updater = { ...(next.updater || {}), ...patch.updater };
  }
  if (patch.usage && typeof patch.usage === 'object' && patch.usage.sources && typeof patch.usage.sources === 'object') {
    next.usage = {
      ...(next.usage || {}),
      sources: {
        ...((next.usage && next.usage.sources) || {}),
        ...patch.usage.sources,
      },
    };
  }
  if (patch.modules && typeof patch.modules === 'object') {
    next.modules = { ...(next.modules || {}), ...patch.modules };
  }
  if (patch.quota && typeof patch.quota === 'object') {
    const prevSc = next.quota?.shortcuts || {};
    const patchSc = patch.quota.shortcuts || {};
    const mergedDirect = { ...(prevSc.directModels || {}) };
    if (patchSc.directModels && typeof patchSc.directModels === 'object') {
      for (const [slot, val] of Object.entries(patchSc.directModels)) {
        if (val) mergedDirect[slot] = val;
        else delete mergedDirect[slot];
      }
    }
    next.quota = {
      ...next.quota,
      ...patch.quota,
      shortcuts: {
        ...prevSc,
        ...patchSc,
        directModels: mergedDirect,
      },
    };
  }
  return next;
}

function commitConfigUpdate(event, nextConfig) {
  const check = validateConfigBeforeSave(nextConfig);
  if (!check.ok) {
    throw new Error(check.error);
  }
  const prevUpdaterEnabled = Boolean(currentConfig.updater.enabled);
  const prevI18nEnabled = currentConfig.i18n.enabled !== false;
  currentConfig = saveConfig(nextConfig, dataDir);
  const nextI18nEnabled = currentConfig.i18n.enabled !== false;
  if (prevI18nEnabled !== nextI18nEnabled) {
    try {
      void session?.defaultSession?.clearCache?.().catch(() => {});
    } catch {}
  }
  if (prevUpdaterEnabled !== Boolean(currentConfig.updater.enabled)) {
    try {
      if (activeUpdaterContext && activeUpdaterContext.autoUpdater) {
        activeUpdaterContext.autoUpdater.autoDownload = Boolean(currentConfig.updater.enabled);
      }
      if (currentConfig.updater.enabled && activeUpdaterContext && typeof activeUpdaterContext.syncPendingStateToUi === 'function') {
        activeUpdaterContext.syncPendingStateToUi();
      }
    } catch {}
  }
  const requiresRestart = isProxyRestartPending(currentConfig, bootProxyState);
  const state = buildStatePayload(event.sender);
  broadcastConfigState();
  return {
    state,
    requiresRestart,
  };
}

ipcMain.handle('hakimi:save-config', (event, nextConfig) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不允许修改本机全局配置');
  }
  return commitConfigUpdate(event, nextConfig);
});

ipcMain.handle('hakimi:patch-config', (event, patch) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不允许修改本机全局配置');
  }
  const next = mergeConfigPatch(currentConfig, patch);
  return commitConfigUpdate(event, next);
});

ipcMain.handle('hakimi:relaunch', (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持重启本机客户端');
  }
  app.relaunch();
  app.exit(0);
});

ipcMain.handle('hakimi:pick-folder', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持选择本机目录');
  }
  const res = await dialog.showOpenDialog({
    title: '选择扩展日志目录（包含对话或 JSONL 用量日志）',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return '';
  return res.filePaths[0];
});

ipcMain.handle('hakimi:open-data-dir', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持打开本机数据目录');
  }
  await shell.openPath(dataDir);
  return true;
});

let pendingUsage;
ipcMain.handle('hakimi-win:usage', (event) => {
  requireLocalHub(event);
  const specs = buildUsageSourceSpecs(currentConfig);
  pendingUsage ??= readUsage(specs).finally(() => {
    pendingUsage = undefined;
  });
  return pendingUsage;
});

ipcMain.handle('hakimi:live-session', async (event, conversationId) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return {
      found: false,
      conversationId: null,
      turnCount: 0,
      diagnostics: [],
      officialContextIndicator: null,
      isRemoteWindow: true,
    };
  }
  const officialContextIndicator = await readOfficialContextIndicatorLive();
  const safeId = typeof conversationId === 'string' && /^[0-9a-f-]{36}$/i.test(conversationId) ? conversationId : '';
  if (currentConfig?.modules?.contextMeter === false) {
    let hasConvFile = false;
    if (safeId && currentConfig?.modules?.compactButton !== false) {
      for (const root of getHakimiBrainRoots()) {
        if (fs.existsSync(path.join(root, safeId, '.system_generated', 'logs', 'transcript.jsonl'))) {
          hasConvFile = true;
          break;
        }
      }
    }
    return {
      found: hasConvFile,
      conversationId: safeId || null,
      turnCount: hasConvFile ? 1 : 0,
      diagnostics: [],
      officialContextIndicator,
    };
  }
  const res = await readLiveSession(getHakimiBrainRoots(), safeId, getLsLogFilePath());
  return {
    ...res,
    officialContextIndicator,
  };
});

ipcMain.handle('hakimi:quota-snapshot', (event) => {
  requireLocalHub(event);
  const lsMod = getLanguageServerModuleSafe();
  return fetchQuotaSnapshot({
    getLsBaseUrl: () => lsMod?.getLsBaseUrl?.() || '',
    getLsCsrfToken: () => lsMod?.getLsCsrfToken?.() || '',
  });
});

ipcMain.handle('hakimi:quota-patch-prefs', (event, patch) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持修改本机配置');
  }
  const next = JSON.parse(JSON.stringify(currentConfig));
  if (patch && typeof patch === 'object') {
    if (patch.quota && typeof patch.quota === 'object') {
      const prevSc = next.quota?.shortcuts || {};
      const patchSc = patch.quota.shortcuts || {};
      const mergedDirect = { ...(prevSc.directModels || {}) };
      if (patchSc.directModels && typeof patchSc.directModels === 'object') {
        for (const [slot, val] of Object.entries(patchSc.directModels)) {
          if (val) mergedDirect[slot] = val;
          else delete mergedDirect[slot];
        }
      }
      next.quota = {
        ...next.quota,
        ...patch.quota,
        shortcuts: {
          ...prevSc,
          ...patchSc,
          directModels: mergedDirect,
        },
      };
    }
    if (patch.modules && typeof patch.modules === 'object') {
      next.modules = { ...next.modules, ...patch.modules };
    }
  }
  currentConfig = saveConfig(next, dataDir);
  const state = buildStatePayload(event.sender);
  broadcastConfigState();
  return state;
});

ipcMain.handle('hakimi-win:compact-input', async (event) => {
  requireLocalHub(event);
  if (currentConfig?.modules?.compactButton === false) {
    throw new Error('一键压缩功能已在哈基米设置中关闭');
  }
  await event.sender.insertText('/compact');
});

// ---------------- 阶段 4：Windows 多账号冷切换 ----------------

async function probeLiveAccountInfo(timeoutMs = 1000) {
  const lsMod = getLanguageServerModuleSafe();
  const baseUrl = lsMod?.getLsBaseUrl?.() || '';
  if (!baseUrl) return { email: '', planName: '' };
  try {
    const csrfToken = lsMod?.getLsCsrfToken?.() || '';
    const userRes = await callLocalLsRpc(
      baseUrl,
      csrfToken,
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
      { metadata: { ideName: 'antigravity' } },
      timeoutMs
    );
    if (!userRes || !userRes.ok || !userRes.data) {
      return { email: '', planName: '' };
    }
    const normalized = normalizeQuotaPayload(userRes.data, null);
    return {
      email: String((normalized && normalized.email) || '').trim(),
      planName: String((normalized && normalized.planName) || '').trim(),
    };
  } catch {
    return { email: '', planName: '' };
  }
}

ipcMain.handle('hakimi:accounts-list', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { activeId: '', accounts: [], lastError: '' };
  }
  const liveInfo = await probeLiveAccountInfo(800);
  return await syncActiveAccountStatus(dataDir, { liveEmail: liveInfo.email });
});

ipcMain.handle('hakimi:accounts-save-current', async (event, payload) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持本机多账号操作');
  }
  if (currentConfig?.modules?.accountSwitcher === false) {
    throw new Error('多账号冷切换功能已在哈基米设置中关闭');
  }
  const profileEmail = readCurrentIdentityFromProfile(dataDir);
  const liveInfo = await probeLiveAccountInfo(1200);
  const liveEmail = liveInfo.email;
  // 优先采信实时 language_server 返回的已认证邮箱，避免与官方端共用凭据槽位时被隔离 app_storage.json 的过期邮箱误导
  const email = liveEmail || profileEmail;
  return await saveCurrentAccount(dataDir, {
    name: payload && payload.name,
    overwriteId: payload && payload.overwriteId,
    planName: (payload && payload.planName) || liveInfo.planName,
    // 身份信息仅从主进程本机状态采集，不采信渲染层传入的邮箱（P0-04）
    email,
    identityVerifiedLive: Boolean(liveEmail),
  });
});

ipcMain.handle('hakimi:accounts-rename', async (event, { accountId, newName }) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持修改本机账号');
  }
  if (currentConfig?.modules?.accountSwitcher === false) {
    throw new Error('多账号冷切换功能已在哈基米设置中关闭');
  }
  return await renameAccount(dataDir, accountId, newName);
});

ipcMain.handle('hakimi:accounts-delete', async (event, accountId) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持删除本机账号');
  }
  if (currentConfig?.modules?.accountSwitcher === false) {
    throw new Error('多账号冷切换功能已在哈基米设置中关闭');
  }
  return await deleteAccount(dataDir, accountId);
});

ipcMain.handle('hakimi:accounts-switch', async (event, targetId) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持切换本机账号');
  }
  if (currentConfig?.modules?.accountSwitcher === false) {
    throw new Error('多账号冷切换功能已在哈基米设置中关闭');
  }
  const safeTargetId = String(targetId || '').trim();
  const state = listAccounts(dataDir);
  const targetAcc = state.accounts.find((a) => a.id === safeTargetId);
  if (!targetAcc) {
    throw new Error('未找到目标账号快照，请刷新列表后重试。');
  }

  // 并行冲突保护：检测本机官方安装目录下的 Antigravity.exe / language_server.exe 是否正在运行
  const officialDir = getOfficialDir();
  const preOfficialCheck = await checkOfficialClientRunning(officialDir);
  if (!preOfficialCheck.ok) {
    throw new Error('无法确认本机官方 Antigravity 客户端运行状态，请先手动关闭官方客户端后重试。');
  }
  if (preOfficialCheck.running) {
    const procLabel = preOfficialCheck.processes.length ? `（${preOfficialCheck.processes.join(', ')}）` : '';
    throw new Error(
      `检测到本机官方 Antigravity 客户端正在运行${procLabel}。因 Windows 系统凭据槽位与官方共用，请先完全退出官方客户端再执行冷切换。`
    );
  }

  // 主进程系统原生确认：因 Windows 凭据清理覆盖整个匹配集合，所有 Windows 冷切换均显式提示共用凭据槽位风险（A5）
  const parentWin = BrowserWindow.fromWebContents(event.sender) || undefined;
  const confirm = await dialog.showMessageBox(parentWin, {
    type: 'warning',
    title: '确认冷切换账号',
    message: `即将安全关闭哈基米并切换到账号「${targetAcc.name}」`,
    detail:
      '切换过程会等待本机语言服务完全退出、自动留存加密回滚备份，并在写入回读验证通过后自动重启。\n\n' +
      '注意：Windows 下多账号冷切换会读写与本机官方 Antigravity 共用的 Windows 系统凭据槽位，切换后将同步变更本机官方客户端的登录账号（绝不修改官方安装文件与历史对话）。',
    buttons: ['取消', '确认切换'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (confirm.response !== 1) {
    return { switching: false, canceled: true };
  }

  // 确认弹窗后再次复核来源、模块开关、窗口状态与官方客户端运行状态
  requireLocalHub(event);
  if (currentConfig?.modules?.accountSwitcher === false || event.sender.isDestroyed() || getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('切换条件已变化，已中止操作。');
  }
  const postOfficialCheck = await checkOfficialClientRunning(officialDir);
  if (!postOfficialCheck.ok || postOfficialCheck.running) {
    throw new Error('检测到本机官方 Antigravity 客户端正在运行或进程状态异常，请先完全退出官方客户端再执行冷切换。');
  }

  const liveInfo = await probeLiveAccountInfo(1000);
  const copyDir = getCopyDir();
  await spawnColdSwitch({
    dataDir,
    copyDir,
    officialDir,
    targetId: safeTargetId,
    originalHome,
    liveEmail: liveInfo.email,
  });
  setTimeout(() => {
    try {
      const lsMod = getLanguageServerModuleSafe();
      lsMod?.killLanguageServer?.();
    } catch {}
    app.quit();
    setTimeout(() => app.exit(0), 600);
  }, 180);
  return { switching: true };
});

// ---------------- 阶段 4：资源管理器定位 / 代码块原生确认运行 / 自定义图标 ----------------

ipcMain.handle('hakimi:reveal-path', (event, rawPath) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { ok: false, error: '远端窗口路径不支持在本地资源管理器定位' };
  }
  if (currentConfig?.modules?.explorerLocate === false) {
    return { ok: false, error: '资源管理器一键定位已在哈基米设置中关闭' };
  }
  const p = String(rawPath || '').trim();
  if (!/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')) {
    return { ok: false, error: '仅支持 Windows 本机绝对路径' };
  }
  const resolved = path.resolve(p);
  if (fs.existsSync(resolved)) {
    shell.showItemInFolder(resolved);
    return { ok: true, resolved, fallbackParent: false };
  }
  // 若目标已移动或删除，仅允许逐级回退打开确认存在的本机目录（绝不把文件交给默认程序执行，P1-08）
  let cur = path.dirname(resolved);
  for (let i = 0; i < 4 && cur && cur !== path.dirname(cur); i++) {
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isDirectory()) {
        shell.openPath(cur);
        return { ok: true, resolved: cur, fallbackParent: true };
      }
    } catch {}
    cur = path.dirname(cur);
  }
  return { ok: false, error: `本机未找到该路径：${resolved}` };
});

const ALLOWED_RUNNERS = new Set(['powershell', 'cmd', 'node', 'python']);
// 保证原生确认弹窗能 100% 完整展示即将执行的全部代码（零截断所见即所跑，P0-02）
const MAX_CODE_BLOCK_CHARS = 2000;

ipcMain.handle('hakimi:run-code-block', async (event, { runner, code, cwd }) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { ok: false, error: '远端窗口不支持在本地终端执行代码块' };
  }
  if (currentConfig?.modules?.codeBlockRunner !== true) {
    return { ok: false, error: '代码块一键运行当前为关闭状态，请先在「哈基米设置」中手动开启。' };
  }
  const mode = String(runner || '').toLowerCase().trim();
  if (!ALLOWED_RUNNERS.has(mode)) {
    return { ok: false, error: `不支持的运行环境：${mode || '未知'}` };
  }
  const text = String(code || '').trim();
  if (!text) return { ok: false, error: '代码块内容为空' };
  if (text.length > MAX_CODE_BLOCK_CHARS) {
    return {
      ok: false,
      error: `代码超过一键运行完整确认上限（${MAX_CODE_BLOCK_CHARS} 字符），请手动复制到终端核对后运行。`,
    };
  }

  let safeCwd = originalHome;
  const rawCwd = String(cwd || '').trim();
  if (rawCwd) {
    if (!/^[a-zA-Z]:[\\/]/.test(rawCwd) || rawCwd.startsWith('\\\\')) {
      return { ok: false, error: '工作目录必须是有效的 Windows 本机绝对路径' };
    }
    const resolvedCwd = path.resolve(rawCwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      return { ok: false, error: `指定的工作目录不存在或不是文件夹：${resolvedCwd}` };
    }
    safeCwd = resolvedCwd;
  }

  // 主进程独立原生安全确认：100% 完整展示全部待执行代码，绝不截断隐藏尾部内容（P0-02）
  const parentWin = BrowserWindow.fromWebContents(event.sender) || undefined;
  const confirm = await dialog.showMessageBox(parentWin, {
    type: 'warning',
    title: '安全确认：在本地终端运行代码',
    message: `即将在新的本地终端窗口中执行以下完整 ${mode.toUpperCase()} 代码（共 ${text.length} 字符）`,
    detail: `工作目录：${safeCwd}\n\n${text}\n\n请核对上方完整内容可信后再运行；执行结束后临时脚本将由外层守护逻辑自动清理。`,
    buttons: ['取消', '确认运行'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (confirm.response !== 1) {
    return { ok: false, canceled: true, error: '已取消运行' };
  }

  // 确认等待期间再次复核发送方来源、模块开关与窗口身份，防止导航或状态切换竞态（P0-02）
  try {
    requireLocalHub(event);
  } catch {
    return { ok: false, error: '窗口来源已变化，已取消执行。' };
  }
  if (
    currentConfig?.modules?.codeBlockRunner !== true ||
    event.sender.isDestroyed() ||
    getRemoteWindowInfo(event.sender).isRemoteWindow
  ) {
    return { ok: false, error: '运行权限状态已变化，已取消执行。' };
  }

  const runDir = path.join(os.tmpdir(), 'hakimi-code-runs');
  const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const psSingle = (s) => "'" + String(s || '').replace(/'/g, "''") + "'";

  let scriptPath = '';
  let wrapperPath = '';

  try {
    fs.mkdirSync(runDir, { recursive: true });
    let execStatement = '';
    if (mode === 'cmd') {
      scriptPath = path.join(runDir, `run-${stamp}.cmd`);
      fs.writeFileSync(scriptPath, `@echo off\r\nchcp 65001 >nul\r\n${text}\r\n`, 'utf8');
      execStatement = `& cmd.exe /d /c ${psSingle(scriptPath)}`;
    } else if (mode === 'node') {
      scriptPath = path.join(runDir, `run-${stamp}.js`);
      fs.writeFileSync(scriptPath, text + '\n', 'utf8');
      execStatement = `& node ${psSingle(scriptPath)}`;
    } else if (mode === 'python') {
      scriptPath = path.join(runDir, `run-${stamp}.py`);
      fs.writeFileSync(scriptPath, text + '\n', 'utf8');
      execStatement = `& python ${psSingle(scriptPath)}`;
    } else {
      scriptPath = path.join(runDir, `run-${stamp}.ps1`);
      fs.writeFileSync(scriptPath, `\uFEFF[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n${text}\r\n`, 'utf8');
      execStatement = `& ${psSingle(scriptPath)}`;
    }

    // 由独立于用户脚本的外层 wrapper 负责 try/finally 清理，即使脚本提前 exit 或异常也能可靠清理（P0-02）
    wrapperPath = path.join(runDir, `wrap-${stamp}.ps1`);
    const wrapperCode = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'try {',
      `    ${execStatement}`,
      '} finally {',
      `    Remove-Item -LiteralPath ${psSingle(scriptPath)} -Force -ErrorAction SilentlyContinue`,
      '    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
      '}',
    ].join('\r\n');
    fs.writeFileSync(wrapperPath, '\uFEFF' + wrapperCode + '\r\n', 'utf8');

    const child = spawnDetachedPowerShell(
      ['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', wrapperPath],
      {
        cwd: safeCwd,
        windowsHide: false,
        env: {
          ...process.env,
          USERPROFILE: originalHome,
          HOME: originalHome,
        },
      }
    );
    let spawnErr = null;
    let launcherExitCode = null;
    child.on('error', (e) => { spawnErr = e; });
    child.on('exit', (code) => { launcherExitCode = code; });
    await new Promise((r) => setTimeout(r, 300));
    if (spawnErr) {
      throw spawnErr;
    }
    if (launcherExitCode !== null && launcherExitCode !== 0) {
      throw new Error(`终端启动器异常退出（退出码 ${launcherExitCode}）`);
    }
    try { child.unref(); } catch {}
    return { ok: true };
  } catch (e) {
    try { if (scriptPath && fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath); } catch {}
    try { if (wrapperPath && fs.existsSync(wrapperPath)) fs.unlinkSync(wrapperPath); } catch {}
    return { ok: false, error: '启动终端窗口失败：' + String((e && e.message) || e).slice(0, 140) };
  }
});

ipcMain.handle('hakimi:pick-custom-icon', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { ok: false, error: '远端窗口不支持修改本机图标' };
  }
  const res = await dialog.showOpenDialog({
    title: '选择自定义应用图标（支持 .ico 或 .png）',
    properties: ['openFile'],
    filters: [{ name: '图标文件', extensions: ['ico', 'png'] }],
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) {
    return { ok: false, canceled: true };
  }
  // 先写入暂存文件并校验解码，替换前备份旧图标；任何失败（含配置保存失败）自动还原旧图标（N-P1-04）
  let stagedPath = '';
  let iconBackupPath = '';
  const formalIconPath = path.join(dataDir, 'custom-icon.ico');
  let committedIcon = false;
  try {
    stagedPath = stageCustomIconFile(res.filePaths[0], dataDir);
    const testImg = nativeImage.createFromPath(stagedPath);
    if (!testImg || testImg.isEmpty()) {
      try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
      return { ok: false, error: '所选图标文件无法被系统解码，已保留原有图标。' };
    }
    if (fs.existsSync(formalIconPath)) {
      iconBackupPath = path.join(dataDir, `custom-icon.prev-${process.pid}-${Date.now()}.ico`);
      fs.copyFileSync(formalIconPath, iconBackupPath);
    }
    const installedPath = commitStagedIconFile(stagedPath, dataDir);
    stagedPath = '';
    committedIcon = true;

    const next = JSON.parse(JSON.stringify(currentConfig));
    next.appearance = { ...(next.appearance || {}), customIconPath: installedPath };
    currentConfig = saveConfig(next, dataDir);

    if (iconBackupPath) {
      try { fs.unlinkSync(iconBackupPath); } catch {}
      iconBackupPath = '';
    }
    applyIconToAllWindows(BrowserWindow, nativeImage, installedPath, getDefaultAppIconPath());
    const lnkRes = await updateDesktopShortcutIcon({
      iconPath: installedPath,
      copyExePath: path.join(getCopyDir(), 'Antigravity.exe'),
      originalHome,
      electronShell: shell,
      appUserModelId: HAKIMI_APP_USER_MODEL_ID,
    });
    const state = buildStatePayload(event.sender);
    broadcastConfigState();
    return { ok: true, iconPath: installedPath, shortcutUpdated: Boolean(lnkRes.updated), state };
  } catch (e) {
    if (committedIcon) {
      try {
        if (iconBackupPath && fs.existsSync(iconBackupPath)) {
          fs.copyFileSync(iconBackupPath, formalIconPath);
          try { fs.unlinkSync(iconBackupPath); } catch {}
        } else if (fs.existsSync(formalIconPath)) {
          fs.unlinkSync(formalIconPath);
        }
      } catch {}
    } else if (iconBackupPath) {
      try { fs.unlinkSync(iconBackupPath); } catch {}
    }
    try { if (stagedPath && fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
    return { ok: false, error: String((e && e.message) || '图标格式无效') };
  }
});

ipcMain.handle('hakimi:reset-custom-icon', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { ok: false, error: '远端窗口不支持修改本机图标' };
  }
  removeCustomIconFile(dataDir);
  const next = JSON.parse(JSON.stringify(currentConfig));
  next.appearance = { ...(next.appearance || {}), customIconPath: '' };
  currentConfig = saveConfig(next, dataDir);

  applyIconToAllWindows(BrowserWindow, nativeImage, '', getDefaultAppIconPath());
  const lnkRes = await updateDesktopShortcutIcon({
    iconPath: '',
    copyExePath: path.join(getCopyDir(), 'Antigravity.exe'),
    originalHome,
    electronShell: shell,
    appUserModelId: HAKIMI_APP_USER_MODEL_ID,
  });
  const state = buildStatePayload(event.sender);
  broadcastConfigState();
  return { ok: true, shortcutUpdated: Boolean(lnkRes.updated), state };
});

// ---------------- 阶段 4：双源更新检查（官方客户端联网+本地预检 + GitHub 增强脚本只读检查） ----------------

function readLocalGitInfo(cliDir) {
  const empty = { hasGitRepo: false, branch: '', sha: '', originRepo: '' };
  if (!cliDir) return empty;
  try {
    let gitDir = path.join(cliDir, '.git');
    if (!fs.existsSync(gitDir)) return empty;
    const st = fs.statSync(gitDir);
    if (st.isFile()) {
      const ptr = fs.readFileSync(gitDir, 'utf8').trim();
      const m = ptr.match(/^gitdir:\s*(.+)$/i);
      if (!m) return empty;
      gitDir = path.resolve(cliDir, m[1].trim());
    }
    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return { ...empty, hasGitRepo: true };
    const headRaw = fs.readFileSync(headPath, 'utf8').trim();
    let branch = '';
    let sha = '';
    if (headRaw.startsWith('ref:')) {
      const refRel = headRaw.slice(4).trim();
      if (refRel.startsWith('refs/heads/')) {
        branch = refRel.slice('refs/heads/'.length);
      }
      const refFile = path.join(gitDir, ...refRel.split('/'));
      if (fs.existsSync(refFile)) {
        sha = fs.readFileSync(refFile, 'utf8').trim().slice(0, 12);
      } else {
        const packedPath = path.join(gitDir, 'packed-refs');
        if (fs.existsSync(packedPath)) {
          for (const line of fs.readFileSync(packedPath, 'utf8').split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#') || t.startsWith('^')) continue;
            const [candSha, candRef] = t.split(/\s+/);
            if (candRef === refRel && candSha) {
              sha = candSha.slice(0, 12);
              break;
            }
          }
        }
      }
    } else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
      sha = headRaw.slice(0, 12);
    }

    let originRepo = '';
    const cfgPath = path.join(gitDir, 'config');
    if (fs.existsSync(cfgPath)) {
      const cfgText = fs.readFileSync(cfgPath, 'utf8');
      const secMatch = cfgText.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i);
      if (secMatch) {
        const urlMatch = secMatch[1].match(/^\s*url\s*=\s*(.+)$/m);
        if (urlMatch) {
          originRepo = normalizeGithubRepo(urlMatch[1].trim());
        }
      }
    }
    return { hasGitRepo: true, branch, sha, originRepo };
  } catch {
    return empty;
  }
}

function buildLocalRepoUpdateCommand(cliDir, targetRepo) {
  const validRepo = normalizeGithubRepo(targetRepo);
  const gitInfo = readLocalGitInfo(cliDir);
  if (cliDir && gitInfo.hasGitRepo) {
    const psDir = "'" + String(cliDir).replace(/'/g, "''") + "'";
    const useExplicitRepo = Boolean(
      validRepo && gitInfo.originRepo && gitInfo.originRepo.toLowerCase() !== validRepo.toLowerCase()
    );
    const pullCmd = useExplicitRepo ? `git pull https://github.com/${validRepo}.git` : 'git pull';
    return {
      hasGitRepo: true,
      mode: 'git',
      localBranch: gitInfo.branch,
      localSha: gitInfo.sha,
      updateCommand: `Set-Location -LiteralPath ${psDir}; ${pullCmd}; if ($LASTEXITCODE -eq 0) { .\\update-hakimi.cmd }`,
    };
  }
  if (cliDir && validRepo) {
    const psDir = "'" + String(cliDir).replace(/'/g, "''") + "'";
    const zipUrl = `https://github.com/${validRepo}/archive/HEAD.zip`;
    return {
      hasGitRepo: false,
      mode: 'zip',
      localBranch: '',
      localSha: '',
      updateCommand: [
        `Set-Location -LiteralPath ${psDir}`,
        "$z = Join-Path $env:TEMP 'hakimi-update.zip'",
        "$d = Join-Path $env:TEMP 'hakimi-update-src'",
        `Invoke-WebRequest -Uri '${zipUrl}' -OutFile $z`,
        'Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue',
        'Expand-Archive -LiteralPath $z -DestinationPath $d -Force',
        '$inner = Get-ChildItem -LiteralPath $d -Directory | Select-Object -First 1',
        "if ($inner) { Copy-Item -Path (Join-Path $inner.FullName '*') -Destination . -Recurse -Force }",
        '.\\update-hakimi.cmd',
      ].join('; '),
    };
  }
  if (validRepo) {
    const folder = validRepo.split('/')[1] || 'antigravity-hakimi-windows';
    return {
      hasGitRepo: false,
      mode: 'clone',
      localBranch: '',
      localSha: '',
      updateCommand: `git clone https://github.com/${validRepo}.git; if ($LASTEXITCODE -eq 0) { Set-Location -LiteralPath '.\\${folder}'; .\\update-hakimi.cmd }`,
    };
  }
  return { hasGitRepo: false, mode: '', localBranch: '', localSha: '', updateCommand: '' };
}

async function resolveSystemHttpProxyForGithub() {
  try {
    if (!session || !session.defaultSession || typeof session.defaultSession.resolveProxy !== 'function') {
      return '';
    }
    const raw = await session.defaultSession.resolveProxy('https://api.github.com');
    const first = String(raw || '').split(';')[0].trim();
    const m = first.match(/^PROXY\s+([^\s;]+)$/i);
    if (!m) return '';
    return normalizeProxyUrl(`http://${m[1]}`);
  } catch {
    return '';
  }
}

function triggerOnlineOfficialCheckBrief(timeoutMs = 3500) {
  return new Promise((resolve) => {
    const au = activeUpdaterContext && activeUpdaterContext.autoUpdater;
    if (!au || typeof au.checkForUpdates !== 'function') {
      resolve(null);
      return;
    }
    const curState = activeUpdaterContext.getLastState?.();
    const US = activeUpdaterContext.UpdateState || {};
    if (
      curState &&
      (curState.type === US.Downloading ||
        curState.type === US.AvailableForDownload ||
        curState.type === US.Ready)
    ) {
      resolve({ state: curState.type, version: curState.update?.version || '' });
      return;
    }

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        au.removeListener('update-available', onAvail);
        au.removeListener('update-not-available', onNotAvail);
        au.removeListener('update-downloaded', onDownloaded);
        au.removeListener('error', onErr);
      } catch {}
      resolve(val);
    };
    const onAvail = (info) => finish({ state: 'downloading', version: String(info?.version || '') });
    const onNotAvail = (info) => finish({ state: 'up_to_date', version: String(info?.version || '') });
    const onDownloaded = (info) => finish({ state: 'downloaded_ready', version: String(info?.version || '') });
    const onErr = (err) => finish({ state: 'error', error: String((err && err.message) || err).slice(0, 140) });
    const timer = setTimeout(() => finish(null), timeoutMs);

    try {
      au.autoDownload = true;
      au.autoInstallOnAppQuit = false;
      au.once('update-available', onAvail);
      au.once('update-not-available', onNotAvail);
      au.once('update-downloaded', onDownloaded);
      au.once('error', onErr);
      au.checkForUpdates().catch((err) => onErr(err));
    } catch (e) {
      onErr(e);
    }
  });
}

ipcMain.handle('hakimi:dual-update-check', async (event, draftInput) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持检查本机更新');
  }
  const cliDir = getHakimiCliDir();
  const officialDir = getOfficialDir();
  const currentVersion = app.getVersion();

  const hasDraftRepo = Boolean(draftInput && typeof draftInput === 'object' && typeof draftInput.githubRepo === 'string');
  const rawRepo = hasDraftRepo
    ? draftInput.githubRepo.trim()
    : String(currentConfig?.updater?.githubRepo || '').trim();
  const normalizedRepo = rawRepo ? normalizeGithubRepo(rawRepo) : '';

  const useCustomProxy = Boolean(
    draftInput && typeof draftInput === 'object' && typeof draftInput.proxyEnabled === 'boolean'
      ? draftInput.proxyEnabled
      : currentConfig?.proxy?.enabled
  );
  const rawCustomProxy = Boolean(draftInput && typeof draftInput === 'object' && typeof draftInput.proxyUrl === 'string')
    ? draftInput.proxyUrl
    : String(currentConfig?.proxy?.url || '');

  let effectiveProxyUrl = '';
  let customProxyError = '';
  if (useCustomProxy) {
    const cleanProxy = normalizeProxyUrl(rawCustomProxy);
    if (!cleanProxy) {
      customProxyError = '网络代理地址格式无效（仅支持无认证 HTTP 代理，如 http://127.0.0.1:7897）';
    } else {
      effectiveProxyUrl = cleanProxy;
    }
  } else {
    effectiveProxyUrl = await resolveSystemHttpProxyForGithub();
  }

  let githubTask;
  if (!rawRepo) {
    githubTask = Promise.resolve({ ok: false, configured: false, reason: '未填写 GitHub 仓库（留空则仅检查官方客户端）' });
  } else if (!normalizedRepo) {
    githubTask = Promise.resolve({
      ok: false,
      configured: true,
      invalidFormat: true,
      repo: rawRepo.slice(0, 120),
      reason: '仓库地址格式无效，请填写 owner/repo 或 https://github.com/owner/repo',
    });
  } else if (customProxyError) {
    githubTask = Promise.resolve({
      ok: false,
      configured: true,
      repo: normalizedRepo,
      reason: customProxyError,
    });
  } else {
    githubTask = checkGithubUpdates({ githubRepo: normalizedRepo, proxyUrl: effectiveProxyUrl });
  }

  const [officialLocal, onlineRes, githubRaw] = await Promise.all([
    checkOfficialCompatibility({
      cliDir,
      officialDir,
      currentVersion,
      originalHome,
    }),
    triggerOnlineOfficialCheckBrief(3500),
    githubTask,
  ]);

  let official = officialLocal;
  // 若本地官方尚未升级，但官方更新器已下载好新版或正在后台下载，优先展示在线下载进度/就绪态
  if (official && official.ok && official.status === 'up_to_date') {
    const validDl = validateOfficialInstallerPath(
      downloadedOfficialUpdate.installerPath ||
      activeUpdaterContext?.autoUpdater?.installerPath ||
      activeUpdaterContext?.autoUpdater?.downloadedUpdateHelper?.file ||
      ''
    );
    const dlVer = downloadedOfficialUpdate.version || (onlineRes && onlineRes.version) || '';
    const liveState = activeUpdaterContext?.getLastState?.();
    const US = activeUpdaterContext?.UpdateState || {};

    if (dlVer && compareSemver(dlVer, currentVersion) > 0 && validDl) {
      official = {
        ...official,
        status: 'downloaded_ready',
        officialVersion: dlVer,
        hasNewOfficial: true,
        hasDownloadedInstaller: true,
      };
    } else if (
      (onlineRes && onlineRes.state === 'downloading' && onlineRes.version && compareSemver(onlineRes.version, currentVersion) > 0) ||
      (liveState && (liveState.type === US.Downloading || liveState.type === US.AvailableForDownload))
    ) {
      official = {
        ...official,
        status: 'downloading',
        officialVersion: (onlineRes && onlineRes.version) || liveState?.update?.version || '',
        hasNewOfficial: true,
      };
    } else if (onlineRes && onlineRes.state === 'error' && onlineRes.error) {
      official = {
        ...official,
        onlineCheckError: onlineRes.error,
      };
    }
  }

  const repoCmdInfo = buildLocalRepoUpdateCommand(cliDir, normalizedRepo);
  const savedRepo = String(currentConfig?.updater?.githubRepo || '').trim();
  const github = {
    ...githubRaw,
    cliDir,
    hasGitRepo: repoCmdInfo.hasGitRepo,
    updateMode: repoCmdInfo.mode,
    localBranch: repoCmdInfo.localBranch,
    localSha: repoCmdInfo.localSha,
    updateCommand: repoCmdInfo.updateCommand,
    unsavedRepo: Boolean(normalizedRepo && normalizedRepo.toLowerCase() !== savedRepo.toLowerCase()),
  };

  return { official, github };
});

ipcMain.handle('hakimi:dual-update-apply-official', async (event) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    throw new Error('Remote SSH 远端窗口不支持更新本机客户端');
  }
  const localOff = readLocalOfficialVersion(true);
  const currentVersion = app.getVersion();
  const hasNewLocal = Boolean(localOff && compareSemver(localOff, currentVersion) > 0);
  const validDl = validateOfficialInstallerPath(
    downloadedOfficialUpdate.installerPath || activeUpdaterContext?.autoUpdater?.installerPath || ''
  );
  const targetVer = hasNewLocal
    ? localOff
    : (downloadedOfficialUpdate.version || getPendingLocalUpdateVersion() || localOff);
  const installerPath = hasNewLocal ? '' : validDl;
  const ctx = activeUpdaterContext || { utilsMod: null, getKillLanguageServer: () => null };
  return await promptBlockedOrLaunch(targetVer, installerPath, {
    utilsMod: ctx.utilsMod,
    killLanguageServer: ctx.getKillLanguageServer ? ctx.getKillLanguageServer() : null,
  });
});

ipcMain.handle('hakimi:open-github-release', async (event, payload) => {
  requireLocalHub(event);
  if (getRemoteWindowInfo(event.sender).isRemoteWindow) {
    return { ok: false, error: 'Remote SSH 远端窗口不支持打开本机外部链接' };
  }
  const rawUrl = typeof payload === 'string' ? payload : String(payload?.url || '');
  const candidateRepo = typeof payload === 'object' && payload && typeof payload.repo === 'string'
    ? normalizeGithubRepo(payload.repo)
    : '';
  const repo = candidateRepo || currentConfig?.updater?.githubRepo || '';
  if (!repo) return { ok: false, error: '未配置 GitHub 仓库' };
  // 严格按已校验的 GitHub 仓库名约束，仅允许打开该仓库主页 / releases / commit 页面（P0-01）
  const safeUrl = validateSafeGithubPageUrl(rawUrl, repo);
  if (!safeUrl) return { ok: false, error: 'GitHub 仓库配置无效' };
  await shell.openExternal(safeUrl);
  return { ok: true, url: safeUrl };
});

module.exports = { registerWindow, setupHakimiUpdater };
