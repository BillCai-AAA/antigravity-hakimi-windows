#!/usr/bin/env node
'use strict';
/**
 * Antigravity 哈基米（Windows 版）构建与维护工具
 *
 *   node hakimi.js check     检查：官方版本、注入锚点、补丁点、副本状态（只读）
 *   node hakimi.js build     构建：从官方安装生成带增强的 app.asar（永不改动官方目录）
 *   node hakimi.js install   装配：把构建产物装进独立副本目录（自动备份旧副本）
 *   node hakimi.js status    状态：副本、产物、补丁与配置状态总览
 *   node hakimi.js uninstall 卸载：安全移除受管独立副本与桌面快捷方式（保留数据目录与官方安装）
 *   node hakimi.js gate      检查账号校验补丁点并输出 JSON（供应用内调用）
 *
 * 原则：永不修改官方安装目录；不写死任何本机用户名、绝对路径或代理端口。
 * 注意：部分 Windows 环境下 robocopy / fs.cpSync 批量复制可能静默丢文件，统一逐文件复制。
 */
const asar = require('@electron/asar');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const HERE = __dirname;
const INJECT = path.join(HERE, 'inject');
const WORK = path.join(HERE, 'work');
const OUT = path.join(HERE, 'out');

const { readAppVersionFromAsar, readFileFromAsar } = require(path.join(INJECT, 'hakimi-asar-reader.cjs'));
const {
  DEFAULT_REPO_NAME,
  HAKIMI_SHORTCUT_NAME,
  resolveDataDir,
  getConfigPath,
  readConfig,
  saveConfig,
  saveRuntimeInfo,
  parseLegacyProxyFromCmd,
} = require(path.join(INJECT, 'hakimi-config.cjs'));

const MAIN_HELPERS = [
  'hakimi-asar-reader.cjs',
  'hakimi-config.cjs',
  'hakimi-win-main.cjs',
  'hakimi-win-usage.cjs',
  'hakimi-quota.cjs',
  'hakimi-accounts.cjs',
  'hakimi-icon.cjs',
  'hakimi-updater-dual.cjs',
];
const PRELOAD_MODULES = [
  'hakimi-brand-title.js',
  'hakimi-settings-ui.js',
  'hakimi-context-meter.js',
  'hakimi-quota-ui.js',
  'hakimi-win-tools.js',
];

// 2.40.0 起账号校验拆成独立函数 authclient.checkFreeTierEligibility，
// 由 ValidateAndOnboardAccount 调用；返回非 nil 即提前拒绝账号。
const PLAN_GATE_SYMBOL = 'authclient.checkFreeTierEligibility';
const PLAN_GATE_PATCHED = Buffer.from([0x31, 0xc0, 0xc3]); // xor eax,eax ; ret
const ALLOW_MISSING_GATE = process.argv.includes('--allow-missing-gate');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readText = (p) => fs.readFileSync(p, 'utf8');
const ok = (m) => console.log('  [OK] ' + m);
const warn = (m) => console.log('  [~~] ' + m);
const bad = (m) => console.log('  [!!] ' + m);
const info = (m) => console.log('       ' + m);

/* ---------------- 自动路径探测（零硬编码） ---------------- */

function getLocalAppData() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function isValidAntigravityDir(dir) {
  return Boolean(dir && fs.existsSync(path.join(dir, 'resources', 'app.asar')));
}

function detectOfficialDirFromRegistry() {
  const ps = [
    "$roots = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    "foreach ($r in $roots) {",
    "  Get-ItemProperty $r -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Antigravity' -and $_.DisplayName -notmatch 'Hakimi|哈基米' } | ForEach-Object {",
    "    if ($_.InstallLocation) { Write-Output $_.InstallLocation }",
    "    elseif ($_.DisplayIcon) { Write-Output (Split-Path -Parent ($_.DisplayIcon -replace ',.*$','' -replace '\"','')) }",
    "  }",
    "}",
  ].join('; ');
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const lines = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const candidate of lines) {
    if (isValidAntigravityDir(candidate)) return candidate;
  }
  return '';
}

function resolveOfficialDir() {
  if (process.env.HAKIMI_OFFICIAL_DIR) return path.resolve(process.env.HAKIMI_OFFICIAL_DIR);
  const standard = path.join(getLocalAppData(), 'Programs', 'antigravity');
  if (isValidAntigravityDir(standard)) return standard;
  const fromReg = detectOfficialDirFromRegistry();
  if (fromReg) return path.resolve(fromReg);
  return standard;
}

function resolveCopyDir() {
  if (process.env.HAKIMI_COPY_DIR) return path.resolve(process.env.HAKIMI_COPY_DIR);
  return path.join(getLocalAppData(), 'Programs', 'antigravity-hakimi');
}

function resolveRealHome() {
  if (process.env.HOMEDRIVE && process.env.HOMEPATH) {
    const candidate = path.join(process.env.HOMEDRIVE + path.sep, process.env.HOMEPATH);
    if (fs.existsSync(candidate)) return candidate;
  }
  return os.homedir();
}

function resolveDesktopDir() {
  if (process.env.HAKIMI_DESKTOP_DIR) return path.resolve(process.env.HAKIMI_DESKTOP_DIR);
  // 优先读取注册表 Shell Folders\Desktop（不受哈基米虚拟 USERPROFILE 影响，且原生兼容 D 盘 / OneDrive 桌面）
  const ps = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$p = (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -Name Desktop -ErrorAction SilentlyContinue).Desktop",
    "if (-not $p) { $p = [Environment]::GetFolderPath('Desktop') }",
    'Write-Output $p',
  ].join('; ');
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const detected = String(res.stdout || '').trim().split(/\r?\n/).pop();
  if (detected && fs.existsSync(detected) && !detected.toLowerCase().includes('antigravity hakimi')) {
    return detected;
  }
  return path.join(resolveRealHome(), 'Desktop');
}

function resolveStartMenuProgramsDir() {
  if (process.env.HAKIMI_START_MENU_DIR) return path.resolve(process.env.HAKIMI_START_MENU_DIR);
  const ps = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$p = (Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders' -Name Programs -ErrorAction SilentlyContinue).Programs",
    "if (-not $p) { $p = [Environment]::GetFolderPath('Programs') }",
    'Write-Output $p',
  ].join('; ');
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const detected = String(res.stdout || '').trim().split(/\r?\n/).pop();
  if (detected && fs.existsSync(detected) && !detected.toLowerCase().includes('antigravity hakimi')) {
    return detected;
  }
  const appData = process.env.APPDATA || path.join(resolveRealHome(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
}

const OFFICIAL = resolveOfficialDir();
const COPY = resolveCopyDir();
const DATA_DIR = resolveDataDir();
const DESKTOP_LNK = path.join(resolveDesktopDir(), HAKIMI_SHORTCUT_NAME);
const START_MENU_LNK = path.join(resolveStartMenuProgramsDir(), HAKIMI_SHORTCUT_NAME);

const HAKIMI_MARKER = '.hakimi-managed';

function assertNotOfficialTarget(targetDir) {
  const a = path.resolve(targetDir).toLowerCase().replace(/[\\/]+$/, '');
  const b = path.resolve(OFFICIAL).toLowerCase().replace(/[\\/]+$/, '');
  if (!a || !b || a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)) {
    throw new Error('安全守卫触发：目标目录与官方 Antigravity 目录相同或互相包含，拒绝写入：' + OFFICIAL);
  }
}

function isSafeManagedCleanTarget(targetDir) {
  try {
    assertNotOfficialTarget(targetDir);
    const parentOfTarget = path.dirname(path.resolve(targetDir)).toLowerCase();
    const parentOfCopy = path.dirname(path.resolve(COPY)).toLowerCase();
    if (parentOfTarget !== parentOfCopy) return false;
    return fs.existsSync(path.join(targetDir, HAKIMI_MARKER));
  } catch {
    return false;
  }
}

function isVerifiedExistingHakimiCopy(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  if (fs.existsSync(path.join(dir, HAKIMI_MARKER))) return true;
  try {
    const asarPath = path.join(dir, 'resources', 'app.asar');
    if (!fs.existsSync(asarPath)) return false;
    const helper = readFileFromAsar(asarPath, 'dist/hakimi-win-main.cjs');
    return Boolean(helper && helper.length > 0);
  } catch {
    return false;
  }
}

function replaceMustMatch(src, target, replacement, label) {
  if (!src.includes(target)) {
    throw new Error('构建锚点替换未命中：' + label);
  }
  return src.replace(target, replacement);
}

/** 逐文件递归复制，返回 {copied, failed[]} */
function copyTree(src, dst) {
  const failed = [];
  let copied = 0;
  (function walk(s, d) {
    fs.mkdirSync(d, { recursive: true });
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      const sp = path.join(s, e.name), dp = path.join(d, e.name);
      if (e.isDirectory()) walk(sp, dp);
      else {
        try { fs.copyFileSync(sp, dp); copied++; }
        catch (err) { failed.push(sp + ' :: ' + err.code); }
      }
    }
  })(src, dst);
  return { copied, failed };
}

function officialVersion() {
  const asarPath = path.join(OFFICIAL, 'resources', 'app.asar');
  const ver = readAppVersionFromAsar(asarPath);
  if (!ver) {
    throw new Error('无法读取官方 Antigravity 版本，请确认已安装官方客户端：' + OFFICIAL);
  }
  return ver;
}

function fileFromAsar(p, name) {
  return readFileFromAsar(p, name).toString('utf8');
}

/* ---------------- free-tier 补丁点定位（2.30–2.39） ---------------- */

function inspectFreeTierPatch(buf) {
  const imm = Buffer.from('667265652d746965', 'hex'); // "free-tie"
  const isRex = (b) => b === 0x48 || b === 0x49 || b === 0x4c || b === 0x4d;
  const sites = [];
  let idx = -1;
  while ((idx = buf.indexOf(imm, idx + 1)) !== -1) {
    const movOff = idx - 2;
    if (movOff < 0 || !isRex(buf[movOff])) continue;
    const movOp = buf[movOff + 1];
    if (movOp < 0xb8 || movOp > 0xbf) continue;
    let site = null;
    for (const back of [8, 12]) {
      const cmpOff = idx - back;
      if (cmpOff < 0 || !isRex(buf[cmpOff]) || buf[cmpOff + 1] !== 0x83) continue;
      if (buf[cmpOff + 2] < 0xf8 || buf[cmpOff + 3] !== 0x09) continue;
      if ((buf[cmpOff + 2] & 7) !== (movOp & 7)) continue;
      const jccOff = cmpOff + 4;
      if (back === 8 && buf[jccOff] >= 0x70 && buf[jccOff] <= 0x7f) {
        const rel = buf.readInt8(jccOff + 1);
        site = {
          kind: 'inline', cmpOff, jccOff, tgt: jccOff + 2 + rel, alreadyPatched: false,
          origBytes: Buffer.from(buf.subarray(jccOff, jccOff + 2)),
          patchBytes: Buffer.from(buf.subarray(jccOff, jccOff + 2)),
        };
      } else if (back === 12 && buf[jccOff] === 0x0f && buf[jccOff + 1] >= 0x80 && buf[jccOff + 1] <= 0x8f) {
        const rel = buf.readInt32LE(jccOff + 2);
        const tgt = jccOff + 6 + rel;
        const patch = Buffer.alloc(6);
        patch[0] = 0xe9;
        patch.writeInt32LE(tgt - (jccOff + 5), 1);
        patch[5] = 0x90;
        site = {
          kind: 'gate', cmpOff, jccOff, tgt, alreadyPatched: false,
          origBytes: Buffer.from(buf.subarray(jccOff, jccOff + 6)), patchBytes: patch,
        };
      } else if (back === 12 && buf[jccOff] === 0xe9 && buf[jccOff + 5] === 0x90) {
        const rel = buf.readInt32LE(jccOff + 1);
        site = {
          kind: 'gate', cmpOff, jccOff, tgt: jccOff + 5 + rel, alreadyPatched: true,
          origBytes: Buffer.from(buf.subarray(jccOff, jccOff + 6)),
          patchBytes: Buffer.from(buf.subarray(jccOff, jccOff + 6)),
        };
      }
      if (site) break;
    }
    if (site) sites.push(site);
  }
  return sites;
}

function gatesOf(sites) {
  return sites.filter((s) => s.kind === 'gate');
}

/* ---------------- Go 符号定位（2.40.0+） ---------------- */

function peTextRawPtr(buf) {
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return -1;
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') return -1;
  const nsec = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const secTab = pe + 24 + optSize;
  for (let i = 0; i < nsec; i++) {
    const o = secTab + i * 40;
    const name = buf.toString('latin1', o, o + 8).replace(/\0+$/, '');
    if (name === '.text') return buf.readUInt32LE(o + 20);
  }
  return -1;
}

const pclnCache = new WeakMap();

function goFuncTable(buf) {
  if (pclnCache.has(buf)) return pclnCache.get(buf);
  let tableInfo = null;
  for (const magic of ['f1ffffff00000108', 'f0ffffff00000108']) {
    const pcln = buf.indexOf(Buffer.from(magic, 'hex'));
    if (pcln < 0) continue;
    const textPtr = peTextRawPtr(buf);
    if (textPtr < 0) break;
    const nfunc = Number(buf.readBigUInt64LE(pcln + 8));
    const nameOff = Number(buf.readBigUInt64LE(pcln + 32));
    const pclnOff = Number(buf.readBigUInt64LE(pcln + 64));
    if (!(nfunc > 1000 && nfunc < 2000000)) continue;
    tableInfo = { pcln, nfunc, textPtr, nameBase: pcln + nameOff, funcTab: pcln + pclnOff };
    break;
  }
  pclnCache.set(buf, tableInfo);
  return tableInfo;
}

function readCString(buf, off, limit = 512) {
  const end = buf.indexOf(0, off);
  if (end < 0 || end - off > limit) return '';
  return buf.toString('utf8', off, end);
}

function goFuncOffset(buf, suffix) {
  const t = goFuncTable(buf);
  if (!t) return -1;
  for (let i = 0; i < t.nfunc; i++) {
    const e = t.funcTab + i * 8;
    if (e + 8 > buf.length) break;
    const entryoff = buf.readUInt32LE(e);
    const funcoff = buf.readUInt32LE(e + 4);
    const fo = t.funcTab + funcoff;
    if (fo + 8 > buf.length) continue;
    const nameOff = buf.readInt32LE(fo + 4);
    const name = readCString(buf, t.nameBase + nameOff);
    if (name.endsWith(suffix)) return entryoff + t.textPtr;
  }
  return -1;
}

function inspectPlanGate(buf) {
  const off = goFuncOffset(buf, PLAN_GATE_SYMBOL);
  if (off > 0 && off + 3 <= buf.length) {
    const already = buf.subarray(off, off + 3).equals(PLAN_GATE_PATCHED);
    const head = buf[off];
    const looksLikeFunc = [0x4c, 0x49, 0x48, 0x55, 0x41].includes(head);
    if (already || looksLikeFunc) {
      const orig = Buffer.from(buf.subarray(off, off + 6));
      return {
        mode: 'symbol',
        off,
        origBytes: orig,
        patchBytes: Buffer.concat([PLAN_GATE_PATCHED, Buffer.from([0x90, 0x90, 0x90])]),
        alreadyPatched: already,
      };
    }
  }
  const gates = gatesOf(inspectFreeTierPatch(buf));
  if (gates.length === 1) {
    return {
      mode: 'gate',
      off: gates[0].jccOff,
      origBytes: gates[0].origBytes,
      patchBytes: gates[0].patchBytes,
      alreadyPatched: gates[0].alreadyPatched,
    };
  }
  return null;
}

function applyPlanGate(buf, gate) {
  if (!gate || gate.alreadyPatched) return false;
  gate.patchBytes.copy(buf, gate.off);
  return true;
}

/* ---------------- 锚点校验 ---------------- */

function checkAnchors() {
  const asarPath = path.join(OFFICIAL, 'resources', 'app.asar');
  const lsPath = path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe');
  const main = fileFromAsar(asarPath, 'dist/main.js');
  const utils = fileFromAsar(asarPath, 'dist/utils.js');
  const updater = fileFromAsar(asarPath, 'dist/updater.js');
  const preload = fileFromAsar(asarPath, 'dist/preload.js');
  const lsBuf = fs.existsSync(lsPath) ? fs.readFileSync(lsPath) : null;
  const planGate = lsBuf ? inspectPlanGate(lsBuf) : null;
  const r = [];
  r.push({ name: 'main.js starts with "use strict" (injection point)', pass: main.startsWith('"use strict";') });
  r.push({ name: 'main.js has initAutoUpdater(...) call', pass: /\(0, updater_1\.initAutoUpdater\)\(HEADLESS, settingsService\);/.test(main) });
  const UPDATER_ERROR_ANCHOR = "    electron_updater_1.autoUpdater.on('error', (err) => {\n        console.error('[AutoUpdater] Error:', err.message);\n        broadcastState({ type: types_1.UpdateState.Idle });\n        updateMenuState(MenuUpdateStep.CheckForUpdates);\n        isManualCheck = false;\n    });";
  const UPDATER_CHECK_ANCHOR = "function checkForUpdates(isManual = false) {\n    isManualCheck = isManual;\n    electron_updater_1.autoUpdater.checkForUpdates().catch((err) => {\n        console.error('[AutoUpdater] Failed to check for updates:', err.message);\n    });\n}";
  r.push({
    name: 'updater.js has initAutoUpdater / autoDownload / checkForUpdates / quitAndInstall',
    pass:
      updater.includes('function initAutoUpdater(isHeadless, settingsService) {') &&
      updater.includes('electron_updater_1.autoUpdater.autoDownload = true;') &&
      updater.includes(UPDATER_ERROR_ANCHOR) &&
      updater.includes(UPDATER_CHECK_ANCHOR) &&
      updater.includes('async function quitAndInstall(isSilent = false) {'),
  });
  r.push({ name: 'utils.js has registerPreviewViewer(hubContents)', pass: utils.includes('(0, previewViewers_1.registerPreviewViewer)(hubContents);') });
  r.push({ name: 'preload.js is still clean (no Hakimi injection)', pass: !preload.includes('__HAKIMI_SETTINGS_UI_LOADED__') && !preload.includes('__AGY_I18N_DATA__') });
  r.push({
    name: 'language_server.exe account-gate patch point (symbol or free-tier branch)',
    pass: true,
    warn: !planGate,
    detail: !planGate
      ? '未找到可打补丁的位置：该版本可能改写了账号校验逻辑（需用户确认才能照常安装）'
      : planGate.alreadyPatched
        ? '官方文件里已经是补丁状态（官方目录可能被手工改过）'
        : `定位方式 ${planGate.mode}，文件偏移 0x${planGate.off.toString(16)}`,
  });
  for (const f of [...MAIN_HELPERS, ...PRELOAD_MODULES]) {
    r.push({ name: 'template present: inject/' + f, pass: fs.existsSync(path.join(INJECT, f)) });
  }
  return r;
}

function cmdCheck() {
  console.log('\n=== 0. paths (auto-detected) ===');
  ok('official dir : ' + OFFICIAL);
  ok('copy dir     : ' + COPY);
  ok('data dir     : ' + DATA_DIR);
  ok('desktop link : ' + DESKTOP_LNK);
  ok('start menu   : ' + START_MENU_LNK);

  console.log('\n=== 1. versions ===');
  const ver = officialVersion();
  ok('official install version: ' + ver);
  const copyAsar = path.join(COPY, 'resources', 'app.asar');
  if (fs.existsSync(copyAsar)) {
    const cv = readAppVersionFromAsar(copyAsar);
    if (cv === ver) ok('copy version: ' + cv + ' (in sync)');
    else if (cv) warn('copy version: ' + cv + ' (behind official ' + ver + ') -> rebuild needed');
    else warn('copy app.asar unreadable');
  } else {
    warn('copy not installed yet at ' + COPY);
  }

  console.log('\n=== 2. anchors in the official build (all must pass) ===');
  const results = checkAnchors();
  let allPass = true;
  for (const r of results) {
    if (r.pass && !r.warn) ok(r.name);
    else if (r.pass) warn(r.name + (r.detail ? '   ' + r.detail : ''));
    else { bad(r.name + '   <-- structure changed, re-locate the injection point'); allPass = false; }
  }

  console.log('\n=== 3. binary patches ===');
  const lsOffBuf = fs.readFileSync(path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe'));
  const lsOff = sha256(lsOffBuf);
  const planGate = inspectPlanGate(lsOffBuf);
  info('official language_server.exe sha256: ' + lsOff.slice(0, 16) + '...');
  if (planGate) {
    ok(
      'account gate located by ' + planGate.mode + ' at 0x' + planGate.off.toString(16) +
      ' (' + planGate.origBytes.toString('hex') + ' -> ' + planGate.patchBytes.toString('hex') + ')' +
      (planGate.alreadyPatched ? '  [already patched]' : '')
    );
    console.log('PLAN_GATE: found');
  } else {
    warn('account gate NOT found -> 新版结构变了：照常安装将失去账号校验补丁');
    console.log('PLAN_GATE: missing');
  }

  console.log('\n=== verdict ===');
  if (allPass) ok('anchors OK -> run: node hakimi.js build');
  else { bad('anchor missing -> update injection rules first'); process.exitCode = 1; }
}

function cmdBuild() {
  const ver = officialVersion();
  const failed = checkAnchors().filter((r) => !r.pass);
  if (failed.length) {
    console.error('anchor check failed:');
    failed.forEach((f) => console.error('  - ' + f.name));
    process.exit(1);
  }
  const gate = inspectPlanGate(fs.readFileSync(path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe')));
  if (!gate && !ALLOW_MISSING_GATE) {
    console.error('\n找不到账号校验补丁位置（新版程序结构变了）。');
    console.error('照常安装将失去账号校验补丁（打开后会停在「选择计划」页）。');
    console.error('确认要照常安装时，请附加参数：--allow-missing-gate');
    process.exit(3);
  }

  console.log('\nbuilding ' + ver + ' ...');
  // 所有删除动作之前必须先通过官方目录重叠守卫（P0-06）
  assertNotOfficialTarget(WORK);
  assertNotOfficialTarget(OUT);
  fs.rmSync(WORK, { recursive: true, force: true });
  asar.extractAll(path.join(OFFICIAL, 'resources', 'app.asar'), WORK);

  let main = readText(path.join(WORK, 'dist', 'main.js'));
  if (!main.includes('require("./hakimi-win-main.cjs")')) {
    main = replaceMustMatch(
      main,
      '"use strict";',
      '"use strict";\nrequire("./hakimi-win-main.cjs");',
      'main.js "use strict"'
    );
  }
  fs.writeFileSync(path.join(WORK, 'dist', 'main.js'), main, 'utf8');
  ok('main.js: hook added, auto-update enabled with Hakimi bridge');

  let updater = readText(path.join(WORK, 'dist', 'updater.js'));
  if (!updater.includes('__hakimiUpdaterBridge')) {
    updater = replaceMustMatch(
      updater,
      'function initAutoUpdater(isHeadless, settingsService) {',
      [
        'let __hakimiUpdaterBridge;',
        'function initAutoUpdater(isHeadless, settingsService) {',
        '    __hakimiUpdaterBridge = require("./hakimi-win-main.cjs").setupHakimiUpdater({',
        '        autoUpdater: electron_updater_1.autoUpdater,',
        '        UpdateState: types_1.UpdateState,',
        '        MenuUpdateStep,',
        '        broadcastState,',
        '        updateMenuState,',
        '        getLastState,',
        '        utilsMod: utils_1,',
        '        getKillLanguageServer: () => async () => {',
        '            const { killLanguageServer } = await Promise.resolve().then(() => __importStar(require("./languageServer")));',
        '            await killLanguageServer();',
        '        },',
        '    });',
      ].join('\n'),
      'updater.js initAutoUpdater'
    );
    updater = replaceMustMatch(
      updater,
      'electron_updater_1.autoUpdater.autoDownload = true;',
      'electron_updater_1.autoUpdater.autoDownload = Boolean(__hakimiUpdaterBridge?.shouldAutoDownload?.());',
      'updater.js bind autoDownload to Hakimi config'
    );
    updater = replaceMustMatch(
      updater,
      "    electron_updater_1.autoUpdater.on('error', (err) => {\n        console.error('[AutoUpdater] Error:', err.message);\n        broadcastState({ type: types_1.UpdateState.Idle });\n        updateMenuState(MenuUpdateStep.CheckForUpdates);\n        isManualCheck = false;\n    });",
      [
        "    electron_updater_1.autoUpdater.on('error', (err) => {",
        "        console.error('[AutoUpdater] Error:', err.message);",
        "        if (!__hakimiUpdaterBridge?.syncPendingStateToUi?.()) {",
        "            broadcastState({ type: types_1.UpdateState.Idle });",
        "            updateMenuState(MenuUpdateStep.CheckForUpdates);",
        "        }",
        "        isManualCheck = false;",
        "    });",
      ].join('\n'),
      'updater.js autoUpdater error listener'
    );
    updater = replaceMustMatch(
      updater,
      "function checkForUpdates(isManual = false) {\n    isManualCheck = isManual;\n    electron_updater_1.autoUpdater.checkForUpdates().catch((err) => {\n        console.error('[AutoUpdater] Failed to check for updates:', err.message);\n    });\n}",
      [
        "function checkForUpdates(isManual = false) {",
        "    isManualCheck = isManual;",
        "    const doOriginalCheck = () => electron_updater_1.autoUpdater.checkForUpdates().catch((err) => {",
        "        console.error('[AutoUpdater] Failed to check for updates:', err.message);",
        "        throw err;",
        "    });",
        "    if (__hakimiUpdaterBridge) {",
        "        void __hakimiUpdaterBridge.handleManualOrAutoCheck(isManual, doOriginalCheck);",
        "        return;",
        "    }",
        "    doOriginalCheck().catch(() => {});",
        "}",
      ].join('\n'),
      'updater.js checkForUpdates'
    );
    updater = replaceMustMatch(
      updater,
      'async function quitAndInstall(isSilent = false) {',
      [
        'async function quitAndInstall(isSilent = false) {',
        '    if (__hakimiUpdaterBridge) {',
        '        await __hakimiUpdaterBridge.handleQuitAndInstall();',
        '        return;',
        '    }',
      ].join('\n'),
      'updater.js quitAndInstall'
    );
  }
  fs.writeFileSync(path.join(WORK, 'dist', 'updater.js'), updater, 'utf8');
  ok('updater.js: hooked checkForUpdates & quitAndInstall to Hakimi update pipeline');

  let utils = readText(path.join(WORK, 'dist', 'utils.js'));
  const anchor = '(0, previewViewers_1.registerPreviewViewer)(hubContents);';
  if (!utils.includes('hakimi-win-main')) {
    utils = replaceMustMatch(
      utils,
      anchor,
      [
        anchor,
        "    require('./hakimi-win-main.cjs').registerWindow(hubContents, url, { isRemoteHint: Boolean(options?.partition || options?.additionalArguments?.length) });",
      ].join('\n'),
      'utils.js registerPreviewViewer'
    );
  }
  fs.writeFileSync(path.join(WORK, 'dist', 'utils.js'), utils, 'utf8');
  ok('utils.js: window hook installed');

  let preload = readText(path.join(WORK, 'dist', 'preload.js')).trimEnd();
  let injectedBytes = 0;
  for (const modFile of PRELOAD_MODULES) {
    const block = readText(path.join(INJECT, modFile)).trimEnd();
    preload += '\n\n' + block;
    injectedBytes += block.length;
  }
  preload += '\n';
  fs.writeFileSync(path.join(WORK, 'dist', 'preload.js'), preload, 'utf8');
  ok('preload.js: injected ' + PRELOAD_MODULES.join(' + ') + ' (' + injectedBytes + ' bytes)');

  for (const f of MAIN_HELPERS) {
    fs.copyFileSync(path.join(INJECT, f), path.join(WORK, 'dist', f));
  }
  ok('main-process helpers copied: ' + MAIN_HELPERS.join(', '));

  const outDir = path.join(OUT, ver);
  fs.mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, 'app.asar');
  if (fs.existsSync(target)) fs.rmSync(target);
  if (fs.existsSync(target + '.unpacked')) fs.rmSync(target + '.unpacked', { recursive: true });

  asar.createPackageWithOptions(WORK, target, { unpack: '**/node_modules/chrome-devtools-mcp/**' })
    .then(() => {
      ok('artifact: ' + target);
      info('size ' + fs.statSync(target).size + ' bytes, sha256 ' + sha256(fs.readFileSync(target)).slice(0, 16) + '...');
      info('unpacked dir: ' + (fs.existsSync(target + '.unpacked') ? 'created' : 'NOT created'));
      info('next: node hakimi.js install');
    })
    .catch((e) => { console.error('pack failed: ' + e.message); process.exit(1); });
}

function isAppRunning() {
  const norm = path.resolve(COPY).replace(/[\\/]+$/, '') + '\\';
  const esc = "'" + norm.toLowerCase().replace(/'/g, "''") + "'";
  const ps = `$ErrorActionPreference='Stop'; try { $p = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith(${esc}) }); Write-Output $p.Count } catch { exit 1 }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  if (r.status !== 0) return true; // 保守起见，进程状态无法确认时拒绝覆盖
  const count = parseInt(String(r.stdout || '').trim(), 10);
  return Number.isNaN(count) ? true : count > 0;
}

function migrateLegacyProxyIfNeeded() {
  const cfgPath = getConfigPath(DATA_DIR);
  if (fs.existsSync(cfgPath)) return;
  const legacyCmd = path.join(COPY, 'run-with-proxy.cmd');
  const legacyProxy = parseLegacyProxyFromCmd(legacyCmd);
  if (!legacyProxy) return;
  const cfg = readConfig(DATA_DIR);
  cfg.proxy.enabled = true;
  cfg.proxy.url = legacyProxy;
  saveConfig(cfg, DATA_DIR);
  ok('migrated legacy proxy to user config');
}

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_SAB, 0, 0, ms);
}

/**
 * Windows 下刚写入/修补完大型可执行文件（Antigravity.exe / language_server.exe）后，
 * Windows Defender 或索引服务可能短暂占用目录句柄导致 renameSync 报 EPERM / EBUSY / EACCES。
 * 带退避重试等待锁释放（最长约 15 秒），避免误触发装配失败。
 */
function renameDirWithRetry(src, dst, label = 'rename') {
  const delays = [200, 300, 500, 500, 800, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1500, 1500, 1500];
  let notified = false;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      const code = err && err.code;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || attempt >= delays.length) {
        throw err;
      }
      if (!notified) {
        info(`${label}: waiting for Windows file scan lock to release (${code}) ...`);
        notified = true;
      }
      sleepSync(delays[attempt]);
    }
  }
}

function cmdInstall() {
  assertNotOfficialTarget(COPY);
  assertNotOfficialTarget(DATA_DIR);
  const ver = officialVersion();
  const builtAsar = path.join(OUT, ver, 'app.asar');
  if (!fs.existsSync(builtAsar)) {
    console.error('no artifact for ' + ver + '; run: node hakimi.js build');
    process.exit(1);
  }
  const officialLsBuf = fs.readFileSync(path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe'));
  const officialGate = inspectPlanGate(officialLsBuf);
  if (!officialGate && !ALLOW_MISSING_GATE) {
    console.error('找不到账号校验补丁位置；确认要照常安装时请附加 --allow-missing-gate');
    process.exit(3);
  }
  if (isAppRunning()) {
    console.error('哈基米副本正在运行（或进程状态未确认），请先完全退出哈基米副本后重试。');
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const staging = COPY + '.staging-' + stamp + '-' + process.pid;
  const bak = COPY + '.bak-' + stamp + '-' + process.pid;
  assertNotOfficialTarget(staging);
  assertNotOfficialTarget(bak);

  // 若目标 COPY 目录已存在，必须证明它确实是哈基米副本（带受管标记或含哈基米主模块），严禁接管或标记无关目录（P0-06）
  if (fs.existsSync(COPY) && !isVerifiedExistingHakimiCopy(COPY)) {
    console.error('安全守卫触发：目标目录已存在但无法确认为哈基米副本，拒绝覆盖或接管：' + COPY);
    process.exit(1);
  }

  let movedOldToBak = false;
  let movedStagingToCopy = false;

  try {
    migrateLegacyProxyIfNeeded();

    const copyParent = path.dirname(COPY);
    fs.mkdirSync(copyParent, { recursive: true });
    if (fs.existsSync(staging)) {
      if (!isSafeManagedCleanTarget(staging)) {
        throw new Error('暂存目录已存在且缺少受管标记，拒绝清理：' + staging);
      }
      fs.rmSync(staging, { recursive: true, force: true });
    }

    console.log('staging official files (read-only source) ...');
    const r = copyTree(OFFICIAL, staging);
    if (r.failed.length) throw new Error('copy failed: ' + r.failed.slice(0, 3).join(' | '));
    ok('official files staged: ' + r.copied + ' files');

    const stagedLsPath = path.join(staging, 'resources', 'bin', 'language_server.exe');
    const lsBuf = fs.readFileSync(stagedLsPath);
    const gate = inspectPlanGate(lsBuf);
    if (!gate) {
      if (!ALLOW_MISSING_GATE) throw new Error('account gate not found; refusing to install without --allow-missing-gate');
      warn('language_server.exe: account gate not found -> copy stays identical to official (no patch)');
    } else if (applyPlanGate(lsBuf, gate)) {
      fs.writeFileSync(stagedLsPath, lsBuf);
      const check = inspectPlanGate(fs.readFileSync(stagedLsPath));
      if (!check || !check.alreadyPatched) throw new Error('account gate patch verification failed');
      ok(
        'language_server.exe: account gate patched by ' + gate.mode + ' at 0x' + gate.off.toString(16) +
        ' (' + gate.origBytes.toString('hex') + ' -> ' + gate.patchBytes.toString('hex') + ')'
      );
    } else {
      ok('language_server.exe: account gate already patched at 0x' + gate.off.toString(16));
    }

    fs.copyFileSync(builtAsar, path.join(staging, 'resources', 'app.asar'));
    ok('app.asar staged');

    const unpackedSrc = builtAsar + '.unpacked';
    const unpackedDst = path.join(staging, 'resources', 'app.asar.unpacked');
    if (fs.existsSync(unpackedSrc)) {
      fs.rmSync(unpackedDst, { recursive: true, force: true });
      const u = copyTree(unpackedSrc, unpackedDst);
      if (u.failed.length) throw new Error('unpacked copy failed: ' + u.failed.slice(0, 3).join(' | '));
      ok('app.asar.unpacked staged: ' + u.copied + ' files');
    } else {
      info('no unpacked dir in artifact; keeping official one');
    }

    // 写入归属标记并深度验收暂存目录（ASAR 版本、主入口、全部 8 个主模块、禁用官方自动下载与前端注入均完整可用后再切换，P0-06）
    fs.writeFileSync(path.join(staging, HAKIMI_MARKER), `version=${ver}\nstamp=${stamp}\n`, 'utf8');
    const stagedExe = path.join(staging, 'Antigravity.exe');
    const stagedAsar = path.join(staging, 'resources', 'app.asar');
    if (!fs.existsSync(stagedExe) || !fs.existsSync(stagedAsar)) {
      throw new Error('staging verification failed: missing Antigravity.exe or app.asar');
    }
    const stagedVer = readAppVersionFromAsar(stagedAsar);
    if (stagedVer !== ver) {
      throw new Error(`staging verification failed: app.asar version mismatch (${stagedVer} !== ${ver})`);
    }
    const stagedMain = readFileFromAsar(stagedAsar, 'dist/main.js').toString('utf8');
    const stagedUpdater = readFileFromAsar(stagedAsar, 'dist/updater.js').toString('utf8');
    const stagedPreload = readFileFromAsar(stagedAsar, 'dist/preload.js').toString('utf8');
    if (!stagedMain.includes('require("./hakimi-win-main.cjs")')) {
      throw new Error('staging verification failed: main.js missing hakimi-win-main require');
    }
    if (!stagedUpdater.includes('__hakimiUpdaterBridge')) {
      throw new Error('staging verification failed: updater.js missing Hakimi updater bridge');
    }
    for (const helperName of MAIN_HELPERS) {
      const buf = readFileFromAsar(stagedAsar, 'dist/' + helperName);
      if (!buf || !buf.length) {
        throw new Error('staging verification failed: missing helper ' + helperName);
      }
    }
    if (!stagedPreload.includes('__HAKIMI_SETTINGS_UI_LOADED__')) {
      throw new Error('staging verification failed: hakimi injection missing inside preload.js');
    }
    ok('staging ASAR verified (v' + stagedVer + ', main, updater, all 8 helpers & preload hooks intact)');

    if (fs.existsSync(COPY)) {
      // 仅对已经通过 isVerifiedExistingHakimiCopy 验证的旧哈基米副本补齐受管标记再迁为 bak
      if (!fs.existsSync(path.join(COPY, HAKIMI_MARKER))) {
        try { fs.writeFileSync(path.join(COPY, HAKIMI_MARKER), `migrated=${stamp}\n`, 'utf8'); } catch {}
      }
      renameDirWithRetry(COPY, bak, 'backup previous copy');
      movedOldToBak = true;
      ok('previous copy backed up to ' + bak);
    }

    renameDirWithRetry(staging, COPY, 'activate staged copy');
    movedStagingToCopy = true;
    ok('atomic swap completed: ' + COPY);

    // 提交运行元数据；若失败进入 catch 会把副本原子回退（P0-06）
    saveRuntimeInfo({
      cliDir: HERE,
      officialDir: OFFICIAL,
      copyDir: COPY,
      builtVersion: ver,
      repoName: DEFAULT_REPO_NAME,
    }, DATA_DIR);
    ok('runtime metadata saved to ' + DATA_DIR);

    // 历史备份清理放在元数据提交后且包裹独立非致命 try/catch，避免清理异常触发副本与元数据脱节（P0-06）
    try {
      const baseCopyName = path.basename(COPY);
      for (const d of fs.readdirSync(copyParent)) {
        const fullCand = path.join(copyParent, d);
        if (fullCand === bak || fullCand === COPY) continue;
        if (d.startsWith(baseCopyName + '.bak-') || d.startsWith(baseCopyName + '.staging-')) {
          if (isSafeManagedCleanTarget(fullCand)) {
            try { fs.rmSync(fullCand, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
          }
        }
      }
    } catch (cleanErr) {
      warn('history backup cleanup skipped: ' + cleanErr.message);
    }

    const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const exePath = path.join(COPY, 'Antigravity.exe');
    const customIcon = readConfig(DATA_DIR)?.appearance?.customIconPath || '';
    const iconLoc = customIcon && fs.existsSync(customIcon) ? `${customIcon},0` : `${exePath},0`;
    try { fs.mkdirSync(path.dirname(START_MENU_LNK), { recursive: true }); } catch {}
    const buildShortcutCmd = (lnkPath) => [
      `$s = $sh.CreateShortcut(${psQuote(lnkPath)})`,
      `$s.TargetPath = ${psQuote(exePath)}`,
      `$s.WorkingDirectory = ${psQuote(COPY)}`,
      `$s.Description = 'Antigravity 哈基米'`,
      `$s.IconLocation = ${psQuote(iconLoc)}`,
      '$s.Save()',
    ].join('; ');
    const ps = [
      '$sh = New-Object -ComObject WScript.Shell',
      buildShortcutCmd(DESKTOP_LNK),
      buildShortcutCmd(START_MENU_LNK),
    ].join('; ');
    const lnkRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (lnkRes.status === 0) {
      ok('desktop & start-menu shortcuts updated (direct launch, notification routing ready): ' + DESKTOP_LNK);
    } else {
      warn('shortcut update failed (copy itself is ready): ' + String(lnkRes.stderr || '').trim().slice(0, 120));
    }
  } catch (e) {
    // 若交换阶段或交换后关键步骤失败，自动将新副本移回 staging 并把旧副本还原回原位（P0-06）
    if (movedStagingToCopy && movedOldToBak && fs.existsSync(bak)) {
      try {
        if (fs.existsSync(COPY)) renameDirWithRetry(COPY, staging, 'rollback new copy');
        renameDirWithRetry(bak, COPY, 'restore previous copy');
        warn('rolled back swap and restored previous copy from backup: ' + bak);
      } catch (rbErr) {
        bad('failed to auto-rollback swapped copy: ' + rbErr.message);
      }
    } else if (movedOldToBak && !movedStagingToCopy && !fs.existsSync(COPY) && fs.existsSync(bak)) {
      try {
        renameDirWithRetry(bak, COPY, 'restore previous copy');
        warn('restored previous copy from backup: ' + bak);
      } catch (rbErr) {
        bad('failed to auto-restore backup: ' + rbErr.message);
      }
    }
    try {
      if (fs.existsSync(staging) && isSafeManagedCleanTarget(staging)) {
        fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      }
    } catch {}
    console.error('\ninstall failed: ' + e.message);
    process.exit(1);
  }

  console.log('\ndone. launch with the desktop icon "Antigravity 哈基米".');
  console.log('rollback: delete ' + COPY + ' (a .bak- copy is kept next to it).');
}

function cmdStatus() {
  const ver = officialVersion();
  console.log('\nofficial dir    : ' + OFFICIAL);
  console.log('official version: ' + ver);
  const ls = sha256(fs.readFileSync(path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe')));
  console.log('official LS     : ' + ls.slice(0, 16) + '...');

  const cfg = readConfig(DATA_DIR);
  console.log('user config     : ' + getConfigPath(DATA_DIR));
  console.log('proxy setting   : ' + (cfg.proxy.enabled ? 'enabled (custom HTTP proxy)' : 'disabled (system/direct)'));
  console.log('brand title     : ' + (cfg.appearance?.brandTitle || 'hakimi'));

  const copyAsar = path.join(COPY, 'resources', 'app.asar');
  if (!fs.existsSync(copyAsar)) { console.log('copy: not installed'); return; }
  const cv = readAppVersionFromAsar(copyAsar) || 'unreadable';
  const ch = sha256(fs.readFileSync(copyAsar));
  console.log('copy dir        : ' + COPY);
  console.log('copy version    : ' + cv);
  console.log('copy asar       : ' + ch.slice(0, 16) + '...');
  const built = path.join(OUT, ver, 'app.asar');
  if (fs.existsSync(built)) {
    console.log(sha256(fs.readFileSync(built)) === ch ? 'copy vs latest artifact: identical [OK]' : 'copy vs latest artifact: differs (run install)');
  } else {
    console.log('latest artifact : not built yet');
  }
  const lsCopyPath = path.join(COPY, 'resources', 'bin', 'language_server.exe');
  const lsCopyBuf = fs.readFileSync(lsCopyPath);
  const lsCopy = sha256(lsCopyBuf);
  const copyGate = inspectPlanGate(lsCopyBuf);
  console.log('copy LS         : ' + lsCopy.slice(0, 16) + '...');
  const ftState = !copyGate
    ? 'no account gate in this build -> nothing to patch [!!]'
    : copyGate.alreadyPatched
      ? 'PATCHED (' + copyGate.mode + ') at 0x' + copyGate.off.toString(16) + ' [OK]'
      : 'NOT PATCHED (run install) [!!]';
  console.log('free-tier patch : ' + ftState);
  console.log('desktop icon    : ' + (fs.existsSync(DESKTOP_LNK) ? 'present (' + DESKTOP_LNK + ')' : 'MISSING'));
  console.log('start menu icon : ' + (fs.existsSync(START_MENU_LNK) ? 'present (' + START_MENU_LNK + ')' : 'MISSING'));
}

function cmdUninstall() {
  console.log('\n=== Antigravity 哈基米 · 安全卸载 ===');
  assertNotOfficialTarget(COPY);

  if (fs.existsSync(COPY)) {
    const markerPath = path.join(COPY, HAKIMI_MARKER);
    if (!fs.existsSync(markerPath)) {
      bad('安全守卫触发：目标目录缺少受管标记 ' + HAKIMI_MARKER + '，拒绝删除：' + COPY);
      process.exit(1);
    }
    if (isAppRunning()) {
      bad('哈基米副本正在运行（或进程状态未确认），请先完全退出哈基米副本后重试。');
      process.exit(1);
    }
    try {
      fs.rmSync(COPY, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      if (fs.existsSync(COPY)) {
        throw new Error('目录仍有文件被占用，未能完全移除');
      }
      ok('已安全移除独立副本目录：' + COPY);
    } catch (e) {
      bad('移除独立副本目录失败：' + e.message);
      process.exit(1);
    }

    // 顺带清理同目录下带受管标记的 .bak-* / .staging-* 历史副本
    try {
      const copyParent = path.dirname(COPY);
      const baseCopyName = path.basename(COPY);
      if (fs.existsSync(copyParent)) {
        for (const d of fs.readdirSync(copyParent)) {
          if (!d.startsWith(baseCopyName + '.bak-') && !d.startsWith(baseCopyName + '.staging-')) continue;
          const fullCand = path.join(copyParent, d);
          if (isSafeManagedCleanTarget(fullCand)) {
            try {
              fs.rmSync(fullCand, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
              ok('已清理历史受管备份：' + fullCand);
            } catch (cleanErr) {
              warn('未能清理历史备份（可手动删除）：' + fullCand + ' (' + cleanErr.message + ')');
            }
          }
        }
      }
    } catch {}
  } else {
    info('未检测到独立副本目录（已移除或尚未安装）：' + COPY);
  }

  if (fs.existsSync(DESKTOP_LNK)) {
    try {
      fs.unlinkSync(DESKTOP_LNK);
      ok('已移除桌面快捷方式：' + DESKTOP_LNK);
    } catch (e) {
      warn('移除桌面快捷方式失败（可手动删除）：' + DESKTOP_LNK + ' (' + e.message + ')');
    }
  } else {
    info('桌面快捷方式不存在，无需移除：' + DESKTOP_LNK);
  }

  if (fs.existsSync(START_MENU_LNK)) {
    try {
      fs.unlinkSync(START_MENU_LNK);
      ok('已移除开始菜单快捷方式：' + START_MENU_LNK);
    } catch (e) {
      warn('移除开始菜单快捷方式失败（可手动删除）：' + START_MENU_LNK + ' (' + e.message + ')');
    }
  } else {
    info('开始菜单快捷方式不存在，无需移除：' + START_MENU_LNK);
  }

  console.log('\n卸载完成：');
  ok('官方 Antigravity 安装目录保持完好未改动：' + OFFICIAL);
  info('独立数据目录默认保留（包含您的配置、对话历史与多账号加密保险库）：');
  info('  ' + DATA_DIR);
  info('如需彻底清空所有数据，确认不再需要后可手动删除上述目录。');
}

function cmdGate() {
  const lsPath = path.join(OFFICIAL, 'resources', 'bin', 'language_server.exe');
  let payload = { found: false, mode: null, offset: null, alreadyPatched: false, version: null };
  try {
    payload.version = officialVersion();
    const gate = inspectPlanGate(fs.readFileSync(lsPath));
    if (gate) {
      payload = {
        found: true,
        mode: gate.mode,
        offset: '0x' + gate.off.toString(16),
        alreadyPatched: gate.alreadyPatched,
        version: payload.version,
      };
    }
  } catch (e) {
    payload.error = e.message;
  }
  console.log(JSON.stringify(payload));
  process.exit(payload.found ? 0 : 1);
}

const cmd = (process.argv[2] || 'check').toLowerCase();
const table = { check: cmdCheck, build: cmdBuild, install: cmdInstall, status: cmdStatus, uninstall: cmdUninstall, gate: cmdGate };
if (!table[cmd]) {
  console.error('usage: node hakimi.js [check|build|install|status|uninstall|gate]');
  process.exit(2);
}
table[cmd]();
