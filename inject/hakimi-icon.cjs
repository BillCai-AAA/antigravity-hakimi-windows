'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 零依赖将 PNG Buffer 封装为标准 Windows ICO（PNG-in-ICO，Windows Vista+ 原生支持）
 */
function wrapPngAsIco(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24 || !pngBuf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('所选文件不是有效的 PNG 图片');
  }
  const width = pngBuf.readUInt32BE(16);
  const height = pngBuf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || pngBuf.length > 10 * 1024 * 1024) {
    throw new Error('PNG 尺寸或体积超出合理图标范围（最大 4096x4096 / 10MB）');
  }
  const header = Buffer.alloc(22);
  // ICONDIR (6 bytes): reserved=0, type=1(ICO), count=1
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  // ICONDIRENTRY (16 bytes)
  header[6] = width >= 256 ? 0 : width;
  header[7] = height >= 256 ? 0 : height;
  header[8] = 0; // colorCount
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // planes
  header.writeUInt16LE(32, 12); // bitCount
  header.writeUInt32LE(pngBuf.length, 14); // bytesInRes
  header.writeUInt32LE(22, 18); // imageOffset
  return Buffer.concat([header, pngBuf]);
}

function isValidIcoBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 22 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1 && buf.readUInt16LE(4) >= 1;
}

function buildValidatedIcoBuffer(sourcePath) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error('找不到所选图标文件');
  }
  const st = fs.statSync(sourcePath);
  if (!st.isFile() || st.size <= 0 || st.size > 10 * 1024 * 1024) {
    throw new Error('图标文件体积无效（需小于 10MB）');
  }
  const buf = fs.readFileSync(sourcePath);
  const ext = path.extname(sourcePath).toLowerCase();
  if (ext === '.ico' && isValidIcoBuffer(buf)) {
    return buf;
  }
  if (ext === '.png' || buf.subarray(0, 8).equals(PNG_SIG)) {
    return wrapPngAsIco(buf);
  }
  throw new Error('仅支持 .ico 或 .png 图标文件');
}

/**
 * 将候选图标先写入暂存文件（不覆盖现有正式图标），供主进程先用 nativeImage 解码校验（N-P1-04）
 */
function stageCustomIconFile(sourcePath, dataDir) {
  const icoBuf = buildValidatedIcoBuffer(sourcePath);
  fs.mkdirSync(dataDir, { recursive: true });
  const stagedPath = path.join(dataDir, `custom-icon.staging-${process.pid}-${Date.now()}.ico`);
  fs.writeFileSync(stagedPath, icoBuf);
  return stagedPath;
}

function commitStagedIconFile(stagedPath, dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const targetPath = path.join(dataDir, 'custom-icon.ico');
  fs.renameSync(stagedPath, targetPath);
  return targetPath;
}

/**
 * 将用户选择的 .ico 或 .png 安装到独立数据目录的 custom-icon.ico
 */
function installCustomIconFile(sourcePath, dataDir) {
  const staged = stageCustomIconFile(sourcePath, dataDir);
  return commitStagedIconFile(staged, dataDir);
}

function removeCustomIconFile(dataDir) {
  const targetPath = path.join(dataDir, 'custom-icon.ico');
  try {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  } catch {}
}

function execPowerShellAsync(script, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout },
      (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '') });
      }
    );
  });
}

const { HAKIMI_APP_USER_MODEL_ID, HAKIMI_SHORTCUT_NAME } = require('./hakimi-config.cjs');

let cachedShellFolders = null;

async function resolveRealShellFolders(originalHome) {
  if (cachedShellFolders) return cachedShellFolders;
  let desktop = originalHome ? path.join(originalHome, 'Desktop') : '';
  const appData = process.env.APPDATA || (originalHome ? path.join(originalHome, 'AppData', 'Roaming') : '');
  let programs = appData ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '';
  try {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$k = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -ErrorAction SilentlyContinue",
      "Write-Output ('DESKTOP=' + $k.Desktop)",
      "Write-Output ('PROGRAMS=' + $k.Programs)",
    ].join('; ');
    const res = await execPowerShellAsync(ps, 5000);
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('DESKTOP=')) {
        const v = line.slice('DESKTOP='.length).trim();
        if (v && fs.existsSync(v) && !v.toLowerCase().includes('antigravity hakimi')) desktop = v;
      } else if (line.startsWith('PROGRAMS=')) {
        const v = line.slice('PROGRAMS='.length).trim();
        if (v && fs.existsSync(v) && !v.toLowerCase().includes('antigravity hakimi')) programs = v;
      }
    }
  } catch {}
  cachedShellFolders = { desktop, programs };
  return cachedShellFolders;
}

async function resolveRealDesktopDir(originalHome) {
  const folders = await resolveRealShellFolders(originalHome);
  return folders.desktop;
}

function upsertElectronShortcut(electronShell, lnkPath, { target, cwd, icon, appUserModelId, createIfMissing }) {
  if (!electronShell || typeof electronShell.writeShortcutLink !== 'function' || !lnkPath) return false;
  const exists = fs.existsSync(lnkPath);
  if (!exists && !createIfMissing) return false;
  try {
    if (exists && typeof electronShell.readShortcutLink === 'function') {
      try {
        const cur = electronShell.readShortcutLink(lnkPath);
        if (
          cur &&
          String(cur.target || '').toLowerCase() === String(target || '').toLowerCase() &&
          String(cur.cwd || '').toLowerCase() === String(cwd || '').toLowerCase() &&
          String(cur.icon || '').toLowerCase() === String(icon || '').toLowerCase() &&
          cur.appUserModelId === appUserModelId
        ) {
          return true;
        }
      } catch {}
    }
    fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
    const opts = {
      target,
      cwd,
      description: 'Antigravity 哈基米',
      icon,
      iconIndex: 0,
      appUserModelId,
    };
    const ok = electronShell.writeShortcutLink(lnkPath, exists ? 'update' : 'create', opts);
    if (!ok) {
      return Boolean(electronShell.writeShortcutLink(lnkPath, 'create', opts));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 同步维护开始菜单与桌面快捷方式图标及独立 AppUserModelID（使 Windows 系统通知归属并点击唤起哈基米）。
 * - 开始菜单快捷方式：若不存在则自动创建（Windows Toast 通知点击路由必需）；
 * - 桌面快捷方式：默认仅在已存在时更新（不强行重建用户主动删掉的桌面图标）。
 */
async function updateDesktopShortcutIcon({
  iconPath,
  copyExePath,
  originalHome,
  electronShell = null,
  appUserModelId = HAKIMI_APP_USER_MODEL_ID,
  ensureStartMenu = true,
  createDesktopIfMissing = false,
}) {
  try {
    if (process.platform !== 'win32' || !copyExePath || !fs.existsSync(copyExePath)) {
      return { updated: false, reason: 'exe-not-found' };
    }
    const { desktop, programs } = await resolveRealShellFolders(originalHome);
    const effectiveIcon = iconPath && fs.existsSync(iconPath) ? iconPath : copyExePath;
    const cwd = path.dirname(copyExePath);
    const desktopLnk = desktop ? path.join(desktop, HAKIMI_SHORTCUT_NAME) : '';
    const startMenuLnk = ensureStartMenu && programs ? path.join(programs, HAKIMI_SHORTCUT_NAME) : '';

    if (electronShell && typeof electronShell.writeShortcutLink === 'function') {
      const startOk = startMenuLnk
        ? upsertElectronShortcut(electronShell, startMenuLnk, {
            target: copyExePath,
            cwd,
            icon: effectiveIcon,
            appUserModelId,
            createIfMissing: true,
          })
        : false;
      const deskExists = Boolean(desktopLnk && fs.existsSync(desktopLnk));
      const deskOk = desktopLnk
        ? upsertElectronShortcut(electronShell, desktopLnk, {
            target: copyExePath,
            cwd,
            icon: effectiveIcon,
            appUserModelId,
            createIfMissing: createDesktopIfMissing,
          })
        : false;
      return {
        updated: Boolean((deskExists ? deskOk : true) && (startMenuLnk ? startOk : true)),
        shortcut: desktopLnk,
        startMenuShortcut: startMenuLnk,
      };
    }

    const targets = [];
    if (startMenuLnk) targets.push({ lnk: startMenuLnk, create: true });
    if (desktopLnk && (createDesktopIfMissing || fs.existsSync(desktopLnk))) {
      targets.push({ lnk: desktopLnk, create: true });
    }
    if (!targets.length) return { updated: false, reason: 'shortcut-not-found' };

    const esc = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const iconLoc = `${effectiveIcon},0`;
    const cmds = ['$ws = New-Object -ComObject WScript.Shell'];
    for (const item of targets) {
      cmds.push(
        `$d = Split-Path -Parent ${esc(item.lnk)}; if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }`,
        `$s = $ws.CreateShortcut(${esc(item.lnk)})`,
        `$s.TargetPath = ${esc(copyExePath)}`,
        `$s.WorkingDirectory = ${esc(cwd)}`,
        `$s.IconLocation = ${esc(iconLoc)}`,
        '$s.Save()'
      );
    }
    const res = await execPowerShellAsync(cmds.join('; '), 8000);
    return { updated: res.ok, shortcut: desktopLnk, startMenuShortcut: startMenuLnk };
  } catch (e) {
    return { updated: false, reason: String((e && e.message) || e) };
  }
}

function applyIconToAllWindows(BrowserWindow, nativeImage, iconPath, fallbackIconPath) {
  try {
    const chosen = iconPath && fs.existsSync(iconPath) ? iconPath : fallbackIconPath;
    if (!chosen || !fs.existsSync(chosen)) return false;
    const img = nativeImage.createFromPath(chosen);
    if (!img || img.isEmpty()) return false;
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (!win.isDestroyed() && typeof win.setIcon === 'function') {
          win.setIcon(img);
        }
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  wrapPngAsIco,
  pngBufferToIcoBuffer: wrapPngAsIco,
  isValidIcoBuffer,
  stageCustomIconFile,
  commitStagedIconFile,
  installCustomIconFile,
  removeCustomIconFile,
  resolveRealShellFolders,
  updateDesktopShortcutIcon,
  applyIconToAllWindows,
};
