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

async function resolveRealDesktopDir(originalHome) {
  try {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$p = (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -Name Desktop -ErrorAction SilentlyContinue).Desktop",
      'Write-Output $p',
    ].join('; ');
    const res = await execPowerShellAsync(ps, 5000);
    const out = res.stdout.trim().split(/\r?\n/).pop();
    if (out && fs.existsSync(out) && !out.toLowerCase().includes('antigravity hakimi')) {
      return out;
    }
  } catch {}
  return originalHome ? path.join(originalHome, 'Desktop') : '';
}

/**
 * 异步更新桌面快捷方式「Antigravity 哈基米.lnk」图标（不阻塞主进程，P2-01）
 */
async function updateDesktopShortcutIcon({ iconPath, copyExePath, originalHome }) {
  try {
    const desktop = await resolveRealDesktopDir(originalHome);
    if (!desktop) return { updated: false, reason: 'desktop-not-found' };
    const lnk = path.join(desktop, 'Antigravity 哈基米.lnk');
    if (!fs.existsSync(lnk)) return { updated: false, reason: 'shortcut-not-found' };
    const targetIcon = iconPath && fs.existsSync(iconPath)
      ? `${iconPath},0`
      : copyExePath
        ? `${copyExePath},0`
        : '';
    if (!targetIcon) return { updated: false, reason: 'no-icon-target' };

    const esc = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const ps = [
      '$ws = New-Object -ComObject WScript.Shell',
      `$s = $ws.CreateShortcut(${esc(lnk)})`,
      `$s.IconLocation = ${esc(targetIcon)}`,
      '$s.Save()',
    ].join('; ');
    const res = await execPowerShellAsync(ps, 8000);
    return { updated: res.ok, shortcut: lnk };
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
  updateDesktopShortcutIcon,
  applyIconToAllWindows,
};
