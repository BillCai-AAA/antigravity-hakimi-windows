'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

// 进程内异步互斥队列 + 冷切互斥标记，防止保存/改名/删除/切换并发覆写 index.json 或重复拉起冷切（P0-03/P0-05）
let accountOpChain = Promise.resolve();
let coldSwitchInProgress = false;

function withAccountLock(fn) {
  const run = accountOpChain.then(fn, fn);
  accountOpChain = run.then(() => undefined, () => undefined);
  return run;
}

function hashIdentity(raw) {
  const norm = String(raw || '').trim().toLowerCase();
  if (!norm) return '';
  return crypto.createHash('sha256').update('hakimi-id-v1:' + norm).digest('hex');
}

function readCurrentIdentityFromProfile(dataDir) {
  try {
    const p = path.join(getProfileDir(dataDir), 'app_storage.json');
    if (!fs.existsSync(p)) return '';
    const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return '';
    const v =
      obj['agy.onboarding.lastLoginUsername'] ||
      obj['agy.onboarding.lastLoginEmail'] ||
      '';
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Windows 多账号冷切换引擎（Windows 原生 Credential Manager + DPAPI 加密保险库）
 *
 * 安全与一致性设计：
 * 1. 凭据边界收敛：仅匹配确认归属的反重力/Jetski 凭据键；明确标出与官方共用系统凭据槽位的状态。
 * 2. 原子暂存保存：先写入独立 staging 文件并校验可解密性与凭据非空，再通过 File.Replace / 原子重命名替换；
 *    任何失败分支绝不删除已有账号目录，确保旧快照始终完好。
 * 3. 身份指纹防串号：记录不可逆 SHA-256 前缀指纹；若当前系统凭据与旧槽位不符（例如在官方 Account 页退出并换号），
 *    自动跳过回写旧槽位并拒绝错误覆盖。
 * 4. 严密冷切回滚：进程枚举失败直接中止（绝不误判为 0 进程）；目录匹配强制带尾部分隔符防误杀同前缀目录；
 *    先解密校验目标保险库完整性再改动现态；仅在已生成本轮独立回滚文件且已开始修改现态时执行回滚，
 *    并按真实回滚结果如实报告（绝不吞掉回滚错误）。
 * 5. 精确字段级引导同步：仅提取/合并 app_storage.json 的 agy.onboarding.* 字段（通过 .NET JavaScriptSerializer），
 *    不覆盖全局界面设置（Snow / Project Group 等），也不拆包单元素数组。
 */

const TARGET_FILTERS = [
  'jetski-standalone-oauth-token*',
  'gemini:antigravityhakimi',
  'gemini:antigravity',
];

const SMALL_LS_FILES = [
  'credential-user-scope',
  'oauth_creds.json',
  'google_accounts.json',
  'keyring_unavailable',
];

const SMALL_PROFILE_FILES = [];
const MAX_SMALL_FILE_BYTES = 2 * 1024 * 1024;

function getAccountsDir(dataDir) {
  return path.join(dataDir, 'accounts');
}

function getIndexPath(dataDir) {
  return path.join(getAccountsDir(dataDir), 'index.json');
}

function getActiveStatePath(dataDir) {
  return path.join(getAccountsDir(dataDir), 'active-state.json');
}

function getLsDataDir(dataDir) {
  const hakimiDir = path.join(dataDir, 'home', '.gemini', 'antigravityhakimi');
  if (fs.existsSync(hakimiDir)) return hakimiDir;
  const fallback = path.join(dataDir, 'home', '.gemini', 'antigravity');
  if (fs.existsSync(fallback)) return fallback;
  return hakimiDir;
}

function getProfileDir(dataDir) {
  return path.join(dataDir, 'profile');
}

function maskEmail(raw) {
  const s = String(raw || '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return '';
  const name = s.slice(0, at);
  const domain = s.slice(at);
  const head = name.slice(0, Math.min(2, name.length));
  return `${head}***${domain}`;
}

function sanitizeAccountName(raw) {
  const cleaned = String(raw || '').replace(/[\r\n\t<>:"/\\|?*]+/g, ' ').trim();
  return cleaned.slice(0, 40) || '未命名账号';
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function readIndex(dataDir) {
  const accountsDir = getAccountsDir(dataDir);
  const idxPath = getIndexPath(dataDir);
  const activeStatePath = getActiveStatePath(dataDir);
  let activeId = '';
  let accountsList = [];
  let needsRewrite = false;

  try {
    if (fs.existsSync(idxPath)) {
      const raw = fs.readFileSync(idxPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.activeId === 'string') activeId = parsed.activeId;
        if (Array.isArray(parsed.accounts)) {
          accountsList = parsed.accounts.filter((a) => a && typeof a === 'object' && a.id);
        } else if (parsed.accounts && typeof parsed.accounts === 'object' && parsed.accounts.id) {
          accountsList = [parsed.accounts];
          needsRewrite = true;
        }
      }
    }
  } catch {}

  // 自动找回磁盘上存在 vault.dpapi 但不在 index.json 中的孤儿快照
  try {
    if (fs.existsSync(accountsDir)) {
      const knownIds = new Set(accountsList.map((a) => a.id));
      for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('acc-')) continue;
        if (knownIds.has(entry.name)) continue;
        const vaultPath = path.join(accountsDir, entry.name, 'vault.dpapi');
        if (!fs.existsSync(vaultPath)) continue;
        const st = fs.statSync(vaultPath);
        const iso = st.mtime.toISOString();
        accountsList.push({
          id: entry.name,
          name: `已找回的账号 (${entry.name.slice(-4)})`,
          planName: '',
          maskedEmail: '',
          createdAt: iso,
          updatedAt: iso,
          lastUsedAt: iso,
          credentialCount: 1,
          fileCount: 0,
          matchedTargets: [],
          sharesOfficialSlot: true,
          fingerprint: '',
          vaultBytes: st.size,
          storageKind: 'windows-dpapi-vault',
        });
        knownIds.add(entry.name);
        needsRewrite = true;
      }
    }
  } catch {}

  // 合并冷切脚本写入的独立 active-state.json：先确保写入 index.json 成功，再删除 active-state.json（N-P1-05）
  let pendingActiveStateFile = false;
  try {
    if (fs.existsSync(activeStatePath)) {
      const raw = fs.readFileSync(activeStatePath, 'utf8').replace(/^\uFEFF/, '');
      const stObj = JSON.parse(raw);
      if (stObj && typeof stObj.activeId === 'string') {
        activeId = stObj.activeId;
        const ts = typeof stObj.switchedAt === 'string' && stObj.switchedAt ? stObj.switchedAt : new Date().toISOString();
        if (activeId) {
          const hit = accountsList.find((a) => a.id === activeId);
          if (hit) hit.lastUsedAt = ts;
        }
        if (typeof stObj.prevRefreshedId === 'string' && stObj.prevRefreshedId && typeof stObj.prevRefreshedFingerprint === 'string' && stObj.prevRefreshedFingerprint) {
          const prevHit = accountsList.find((a) => a.id === stObj.prevRefreshedId);
          if (prevHit) {
            prevHit.fingerprint = stObj.prevRefreshedFingerprint;
            prevHit.updatedAt = typeof stObj.prevRefreshedAt === 'string' && stObj.prevRefreshedAt ? stObj.prevRefreshedAt : ts;
          }
        }
        needsRewrite = true;
        pendingActiveStateFile = true;
      }
    }
  } catch {}

  const result = {
    schemaVersion: 2,
    activeId,
    accounts: accountsList,
  };
  if (needsRewrite && fs.existsSync(accountsDir)) {
    try {
      writeJsonAtomic(idxPath, result);
      if (pendingActiveStateFile) {
        try { fs.unlinkSync(activeStatePath); } catch {}
      }
    } catch {
      // 写入索引失败时绝不删除 active-state.json，保留现场以便下次重试合并
    }
  }
  return result;
}

function writeIndex(dataDir, indexObj) {
  writeJsonAtomic(getIndexPath(dataDir), indexObj);
  return indexObj;
}

function psSingleQuote(s) {
  return "'" + String(s || '').replace(/'/g, "''") + "'";
}

/**
 * 嵌入的 C# Win32 凭据管理器 + DPAPI + 精确 Onboarding 合并工具
 */
function buildWinCredCSharpBlock() {
  return `
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

public static class HakimiWinVault {
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("AntigravityHakimiVaultV2");

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr pCredentials);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void CredFree([In] IntPtr buffer);

    public class CredRecord {
        public string TargetName;
        public string UserName;
        public string Comment;
        public string TargetAlias;
        public uint Type;
        public uint Persist;
        public string BlobBase64;
    }

    public static List<CredRecord> ExportByFilters(string[] filters) {
        var result = new List<CredRecord>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (filters == null) return result;
        foreach (var f in filters) {
            if (string.IsNullOrWhiteSpace(f)) continue;
            uint count = 0;
            IntPtr pCreds = IntPtr.Zero;
            if (!CredEnumerate(f, 0, out count, out pCreds) || pCreds == IntPtr.Zero) {
                int err = Marshal.GetLastWin32Error();
                if (err == 1168) { // 仅 ERROR_NOT_FOUND 允许跳过（P0-05）
                    continue;
                }
                throw new Exception("CredEnumerateW failed for " + f + " (Win32=" + err + ")");
            }
            try {
                for (int i = 0; i < (int)count; i++) {
                    IntPtr ptr = Marshal.ReadIntPtr(pCreds, i * IntPtr.Size);
                    if (ptr == IntPtr.Zero) continue;
                    var c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
                    if (c.Type != 1 || string.IsNullOrEmpty(c.TargetName)) continue;
                    if (!seen.Add(c.TargetName)) continue;
                    byte[] blob = new byte[c.CredentialBlobSize];
                    if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
                        Marshal.Copy(c.CredentialBlob, blob, 0, (int)c.CredentialBlobSize);
                    }
                    result.Add(new CredRecord {
                        TargetName = c.TargetName,
                        UserName = c.UserName ?? "",
                        Comment = c.Comment ?? "",
                        TargetAlias = c.TargetAlias ?? "",
                        Type = c.Type,
                        Persist = c.Persist == 0 ? 2u : c.Persist,
                        BlobBase64 = Convert.ToBase64String(blob)
                    });
                }
            } finally {
                CredFree(pCreds);
            }
        }
        return result;
    }

    public static void WriteRecord(CredRecord rec) {
        if (rec == null || string.IsNullOrEmpty(rec.TargetName)) return;
        byte[] blob = string.IsNullOrEmpty(rec.BlobBase64) ? new byte[0] : Convert.FromBase64String(rec.BlobBase64);
        IntPtr blobPtr = IntPtr.Zero;
        try {
            if (blob.Length > 0) {
                blobPtr = Marshal.AllocCoTaskMem(blob.Length);
                Marshal.Copy(blob, 0, blobPtr, blob.Length);
            }
            var cred = new CREDENTIAL {
                Flags = 0,
                Type = rec.Type == 0 ? 1u : rec.Type,
                TargetName = rec.TargetName,
                Comment = string.IsNullOrEmpty(rec.Comment) ? null : rec.Comment,
                CredentialBlobSize = (uint)blob.Length,
                CredentialBlob = blobPtr,
                Persist = rec.Persist == 0 ? 2u : rec.Persist,
                AttributeCount = 0,
                Attributes = IntPtr.Zero,
                TargetAlias = string.IsNullOrEmpty(rec.TargetAlias) ? null : rec.TargetAlias,
                UserName = string.IsNullOrEmpty(rec.UserName) ? null : rec.UserName
            };
            if (!CredWrite(ref cred, 0)) {
                int err = Marshal.GetLastWin32Error();
                throw new Exception("CredWriteW failed for " + rec.TargetName + " (Win32=" + err + ")");
            }
        } finally {
            if (blobPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(blobPtr);
        }
    }

    public static void DeleteByFilters(string[] filters) {
        DeleteExceptTargets(filters, null);
    }

    public static void DeleteExceptTargets(string[] filters, string[] keepTargets) {
        var keep = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (keepTargets != null) {
            foreach (var k in keepTargets) {
                if (!string.IsNullOrEmpty(k)) keep.Add(k);
            }
        }
        var existing = ExportByFilters(filters);
        foreach (var rec in existing) {
            if (keep.Contains(rec.TargetName)) continue;
            if (!CredDelete(rec.TargetName, rec.Type == 0 ? 1u : rec.Type, 0)) {
                int err = Marshal.GetLastWin32Error();
                if (err != 1168) { // ERROR_NOT_FOUND 允许跳过
                    throw new Exception("CredDeleteW failed for " + rec.TargetName + " (Win32=" + err + ")");
                }
            }
        }
    }

    public static void WriteEncryptedUtf8Atomic(string filePath, string plainUtf8) {
        byte[] plain = Encoding.UTF8.GetBytes(plainUtf8);
        byte[] cipher = ProtectedData.Protect(plain, Entropy, DataProtectionScope.CurrentUser);
        // 写入前原地解密自检，确保密文完整可用
        byte[] roundTrip = ProtectedData.Unprotect(cipher, Entropy, DataProtectionScope.CurrentUser);
        if (roundTrip.Length != plain.Length) {
            throw new Exception("DPAPI round-trip verification failed");
        }
        string dir = Path.GetDirectoryName(filePath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string tmp = filePath + ".tmp-" + Guid.NewGuid().ToString("N");
        File.WriteAllBytes(tmp, cipher);
        try {
            if (File.Exists(filePath)) {
                File.Replace(tmp, filePath, null, true);
            } else {
                File.Move(tmp, filePath);
            }
        } catch {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch {}
            throw;
        }
    }

    public static string ReadDecryptedUtf8(string filePath) {
        byte[] cipher = File.ReadAllBytes(filePath);
        byte[] plain = ProtectedData.Unprotect(cipher, Entropy, DataProtectionScope.CurrentUser);
        return Encoding.UTF8.GetString(plain);
    }

    public static string ComputeFingerprint(List<CredRecord> creds) {
        using (var sha = SHA256.Create()) {
            var sb = new StringBuilder();
            creds.Sort((a, b) => string.Compare(a.TargetName, b.TargetName, StringComparison.OrdinalIgnoreCase));
            foreach (var c in creds) {
                sb.Append(c.TargetName).Append('|').Append(c.BlobBase64).Append('\\n');
            }
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(sb.ToString()));
            var hex = new StringBuilder(16);
            for (int i = 0; i < 8 && i < hash.Length; i++) hex.Append(hash[i].ToString("x2"));
            return hex.ToString();
        }
    }

    public static string ComputeIdentityHash(string appStoragePath) {
        if (string.IsNullOrEmpty(appStoragePath) || !File.Exists(appStoragePath)) return "";
        try {
            var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
            ser.MaxJsonLength = 32 * 1024 * 1024;
            var raw = File.ReadAllText(appStoragePath, Encoding.UTF8);
            if (string.IsNullOrWhiteSpace(raw)) return "";
            var cur = ser.Deserialize<Dictionary<string, object>>(raw);
            if (cur == null) return "";
            object val = null;
            if (!cur.TryGetValue("agy.onboarding.lastLoginUsername", out val) || val == null || string.IsNullOrWhiteSpace(val.ToString())) {
                if (!cur.TryGetValue("agy.onboarding.lastLoginEmail", out val) || val == null) val = null;
            }
            if (val == null) return "";
            string norm = val.ToString().Trim().ToLowerInvariant();
            if (string.IsNullOrEmpty(norm)) return "";
            using (var sha = SHA256.Create()) {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes("hakimi-id-v1:" + norm));
                var hex = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) hex.Append(hash[i].ToString("x2"));
                return hex.ToString();
            }
        } catch {
            return "";
        }
    }

    public static string ComputeEmailHash(string rawEmail) {
        string norm = (rawEmail ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(norm)) return "";
        using (var sha = SHA256.Create()) {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes("hakimi-id-v1:" + norm));
            var hex = new StringBuilder(hash.Length * 2);
            for (int i = 0; i < hash.Length; i++) hex.Append(hash[i].ToString("x2"));
            return hex.ToString();
        }
    }

    public static bool IsOnboardingKey(string key) {
        if (string.IsNullOrEmpty(key)) return false;
        string low = key.ToLowerInvariant();
        return low.StartsWith("agy.onboarding.") ||
               low == "lastloginusername" ||
               low == "lastloginisgcptos";
    }

    public static bool IsOnboardingIdentityKey(string key) {
        if (string.IsNullOrEmpty(key)) return false;
        string low = key.ToLowerInvariant();
        return low == "agy.onboarding.lastloginusername" ||
               low == "agy.onboarding.lastloginemail" ||
               low == "lastloginusername";
    }

    public static string SanitizeOnboardingJson(string onboardingJson, string verifiedEmail, bool stripIdentity) {
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        ser.MaxJsonLength = 32 * 1024 * 1024;
        var cur = ser.Deserialize<Dictionary<string, object>>(string.IsNullOrWhiteSpace(onboardingJson) ? "{}" : onboardingJson);
        if (cur == null) cur = new Dictionary<string, object>();
        string trimmedEmail = (verifiedEmail ?? "").Trim();
        if (stripIdentity || !string.IsNullOrEmpty(trimmedEmail)) {
            var idKeys = new List<string>();
            foreach (var kv in cur) {
                if (IsOnboardingIdentityKey(kv.Key)) idKeys.Add(kv.Key);
            }
            foreach (var k in idKeys) cur.Remove(k);
            if (!stripIdentity && !string.IsNullOrEmpty(trimmedEmail)) {
                cur["agy.onboarding.lastLoginEmail"] = trimmedEmail;
            }
        }
        return ser.Serialize(cur);
    }

    public static void RewriteVaultOnboardingIdentity(string vaultPath, string verifiedEmail, bool stripIdentity) {
        string plain = ReadDecryptedUtf8(vaultPath);
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        ser.MaxJsonLength = 32 * 1024 * 1024;
        var root = ser.Deserialize<Dictionary<string, object>>(plain);
        if (root == null) throw new Exception("加密保险库解析结果为空");
        string prevOnboarding = root.ContainsKey("onboardingJson") && root["onboardingJson"] != null
            ? root["onboardingJson"].ToString()
            : "{}";
        root["onboardingJson"] = SanitizeOnboardingJson(prevOnboarding, verifiedEmail, stripIdentity);
        WriteEncryptedUtf8Atomic(vaultPath, ser.Serialize(root));
    }

    public static string ExtractOnboardingJson(string appStoragePath) {
        if (string.IsNullOrEmpty(appStoragePath) || !File.Exists(appStoragePath)) return "{}";
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        ser.MaxJsonLength = 32 * 1024 * 1024;
        var raw = File.ReadAllText(appStoragePath, Encoding.UTF8);
        if (string.IsNullOrWhiteSpace(raw)) {
            throw new Exception("app_storage.json 为空或被截断，无法安全提取引导状态");
        }
        var cur = ser.Deserialize<Dictionary<string, object>>(raw);
        if (cur == null) {
            throw new Exception("app_storage.json 解析结果为空，无法安全提取引导状态");
        }
        var picked = new Dictionary<string, object>();
        foreach (var kv in cur) {
            if (IsOnboardingKey(kv.Key)) picked[kv.Key] = kv.Value;
        }
        return ser.Serialize(picked);
    }

    public static bool MergeOnboardingJson(string appStoragePath, string onboardingJson) {
        if (string.IsNullOrEmpty(appStoragePath) || onboardingJson == null) return false;
        var ser = new System.Web.Script.Serialization.JavaScriptSerializer();
        ser.MaxJsonLength = 32 * 1024 * 1024;
        var incoming = ser.Deserialize<Dictionary<string, object>>(string.IsNullOrWhiteSpace(onboardingJson) ? "{}" : onboardingJson);
        if (incoming == null) return false;

        Dictionary<string, object> cur = null;
        bool fileExists = File.Exists(appStoragePath);
        if (fileExists) {
            cur = ser.Deserialize<Dictionary<string, object>>(File.ReadAllText(appStoragePath, Encoding.UTF8));
        }
        if (cur == null) cur = new Dictionary<string, object>();

        // 先移除现态中所有旧 onboarding 键，再写入快照中的精确集合（支持合法空状态回滚并清除目标残留，P0-05）
        var keysToRemove = new List<string>();
        foreach (var kv in cur) {
            if (IsOnboardingKey(kv.Key)) keysToRemove.Add(kv.Key);
        }
        bool changed = false;
        foreach (var k in keysToRemove) {
            cur.Remove(k);
            changed = true;
        }
        foreach (var kv in incoming) {
            if (IsOnboardingKey(kv.Key)) {
                cur[kv.Key] = kv.Value;
                changed = true;
            }
        }
        if (!changed && !fileExists) return true;
        if (!changed) return true;

        string dir = Path.GetDirectoryName(appStoragePath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string tmp = appStoragePath + ".tmp-" + Guid.NewGuid().ToString("N");
        File.WriteAllText(tmp, ser.Serialize(cur) + "\\n", new UTF8Encoding(false));
        try {
            if (File.Exists(appStoragePath)) {
                File.Replace(tmp, appStoragePath, null, true);
            } else {
                File.Move(tmp, appStoragePath);
            }
        } catch {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch {}
            throw;
        }
        return true;
    }
}
`;
}

function runPowerShellFileAsync(psContent, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const tmpPath = path.join(os.tmpdir(), `hakimi-vault-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.ps1`);
    try {
      fs.writeFileSync(tmpPath, '\uFEFF' + psContent, 'utf8');
    } catch (e) {
      reject(e);
      return;
    }

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpPath],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        try { fs.unlinkSync(tmpPath); } catch {}
        if (err) {
          reject(new Error((stderr || err.message || 'PowerShell 执行失败').trim().slice(0, 300)));
          return;
        }
        resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
      }
    );
  });
}

/**
 * 异步只读探测当前 Windows 凭据管理器中活跃凭据的不可逆指纹（用于防串号，不输出任何明文）
 */
async function probeCurrentCredentialFingerprint(targetFilters = TARGET_FILTERS) {
  const filtersPs = targetFilters.map(psSingleQuote).join(', ');
  const ps = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Web.Extensions
Add-Type -ReferencedAssemblies @('System.Security', 'System.Web.Extensions') -TypeDefinition @'
${buildWinCredCSharpBlock()}
'@
$Filters = [string[]]@(${filtersPs})
$creds = [HakimiWinVault]::ExportByFilters($Filters)
$fp = if ($creds.Count -gt 0) { [HakimiWinVault]::ComputeFingerprint($creds) } else { '' }
$targets = @()
foreach ($c in $creds) { $targets += $c.TargetName }
Write-Output (([ordered]@{ ok = $true; credentialCount = $creds.Count; fingerprint = $fp; matchedTargets = $targets }) | ConvertTo-Json -Compress)
`;
  const { stdout } = await runPowerShellFileAsync(ps, 12000);
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop();
  if (!lastLine) return { ok: false, credentialCount: 0, fingerprint: '', matchedTargets: [] };
  const parsed = JSON.parse(lastLine);
  return {
    ok: Boolean(parsed.ok),
    credentialCount: Number(parsed.credentialCount) || 0,
    fingerprint: String(parsed.fingerprint || ''),
    matchedTargets: Array.isArray(parsed.matchedTargets)
      ? parsed.matchedTargets
      : parsed.matchedTargets
        ? [String(parsed.matchedTargets)]
        : [],
  };
}

/**
 * 异步采集当前凭据与极小身份状态，用 DPAPI 加密写入指定目标文件（仅在通过有效性检查时写入）。
 */
async function captureVaultEncrypted({
  dataDir,
  vaultFilePath,
  targetFilters = TARGET_FILTERS,
  requireCredentials = true,
  verifiedEmail = '',
  staleOwnerFingerprint = '',
}) {
  const lsDir = getLsDataDir(dataDir);
  const profileDir = getProfileDir(dataDir);
  const filtersPs = targetFilters.map(psSingleQuote).join(', ');
  const lsFilesPs = SMALL_LS_FILES.map(psSingleQuote).join(', ');

  const ps = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Web.Extensions
Add-Type -ReferencedAssemblies @('System.Security', 'System.Web.Extensions') -TypeDefinition @'
${buildWinCredCSharpBlock()}
'@

$Filters = [string[]]@(${filtersPs})
$LsDir = ${psSingleQuote(lsDir)}
$ProfileDir = ${psSingleQuote(profileDir)}
$VaultFile = ${psSingleQuote(vaultFilePath)}
$MaxBytes = ${MAX_SMALL_FILE_BYTES}
$RequireCreds = $${requireCredentials ? 'true' : 'false'}
$VerifiedEmail = ${psSingleQuote(String(verifiedEmail || '').trim())}
$StaleOwnerFp = ${psSingleQuote(String(staleOwnerFingerprint || '').trim())}

$creds = [HakimiWinVault]::ExportByFilters($Filters)
$fp = if ($creds.Count -gt 0) { [HakimiWinVault]::ComputeFingerprint($creds) } else { '' }

$credDtos = @()
$targetNames = @()
foreach ($c in $creds) {
    $targetNames += $c.TargetName
    $credDtos += [ordered]@{
        targetName = $c.TargetName
        userName = $c.UserName
        comment = $c.Comment
        targetAlias = $c.TargetAlias
        type = $c.Type
        persist = $c.Persist
        blobBase64 = $c.BlobBase64
    }
}

$smallFiles = @()
foreach ($name in @(${lsFilesPs})) {
    $p = Join-Path $LsDir $name
    if (Test-Path -LiteralPath $p -PathType Leaf) {
        $len = (Get-Item -LiteralPath $p).Length
        if ($len -le $MaxBytes) {
            $b64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($p))
            $smallFiles += [ordered]@{ scope = 'ls'; name = $name; contentBase64 = $b64 }
        }
    }
}

if ($RequireCreds -and $credDtos.Count -eq 0) {
    $emptyMeta = [ordered]@{ ok = $false; reason = 'no_credentials'; credentialCount = 0; matchedTargets = @(); fileCount = $smallFiles.Count; fingerprint = ''; vaultBytes = 0 }
    Write-Output ($emptyMeta | ConvertTo-Json -Depth 4 -Compress)
    exit 0
}
if (-not $RequireCreds -and $credDtos.Count -eq 0 -and $smallFiles.Count -eq 0) {
    $emptyMeta = [ordered]@{ ok = $false; reason = 'empty_snapshot'; credentialCount = 0; matchedTargets = @(); fileCount = 0; fingerprint = ''; vaultBytes = 0 }
    Write-Output ($emptyMeta | ConvertTo-Json -Depth 4 -Compress)
    exit 0
}

if (-not $fp -and $smallFiles.Count -gt 0) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $sb = New-Object System.Text.StringBuilder
        foreach ($sf in ($smallFiles | Sort-Object { $_.name })) {
            [void]$sb.Append('file:')
            [void]$sb.Append($sf.name)
            [void]$sb.Append('=')
            [void]$sb.AppendLine($sf.contentBase64)
        }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($sb.ToString())
        $fp = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

$appStoragePath = Join-Path $ProfileDir 'app_storage.json'
$onboardingJson = [HakimiWinVault]::ExtractOnboardingJson($appStoragePath)
$profileIdHash = [HakimiWinVault]::ComputeIdentityHash($appStoragePath)
if ($VerifiedEmail) {
    $verifiedIdHash = [HakimiWinVault]::ComputeEmailHash($VerifiedEmail)
    if ($verifiedIdHash -and $profileIdHash -ne $verifiedIdHash) {
        $onboardingJson = [HakimiWinVault]::SanitizeOnboardingJson($onboardingJson, $VerifiedEmail, $false)
    }
} elseif ($StaleOwnerFp -and $fp -and $fp -ne $StaleOwnerFp) {
    $onboardingJson = [HakimiWinVault]::SanitizeOnboardingJson($onboardingJson, '', $true)
}

$payload = [ordered]@{
    schemaVersion = 2
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    credentials = $credDtos
    smallFiles = $smallFiles
    onboardingJson = $onboardingJson
}
$plainJson = $payload | ConvertTo-Json -Depth 6 -Compress
[HakimiWinVault]::WriteEncryptedUtf8Atomic($VaultFile, $plainJson)

$vaultSize = (Get-Item -LiteralPath $VaultFile).Length
$meta = [ordered]@{
    ok = $true
    credentialCount = $credDtos.Count
    matchedTargets = $targetNames
    fileCount = $smallFiles.Count
    fingerprint = $fp
    vaultBytes = $vaultSize
}
Write-Output ($meta | ConvertTo-Json -Depth 4 -Compress)
`;

  const { stdout } = await runPowerShellFileAsync(ps, 15000);
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop();
  if (!lastLine) throw new Error('DPAPI 加密保险库未返回状态');
  return JSON.parse(lastLine);
}

/**
 * 异步恢复指定加密保险库（先解密验证，再替换现态，供离线验证与单元测试使用）
 */
async function restoreVaultEncrypted({ dataDir, vaultFilePath, targetFilters = TARGET_FILTERS }) {
  const lsDir = getLsDataDir(dataDir);
  const profileDir = getProfileDir(dataDir);
  const filtersPs = targetFilters.map(psSingleQuote).join(', ');
  const lsFilesPs = SMALL_LS_FILES.map(psSingleQuote).join(', ');

  const ps = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Web.Extensions
Add-Type -ReferencedAssemblies @('System.Security', 'System.Web.Extensions') -TypeDefinition @'
${buildWinCredCSharpBlock()}
'@

$Filters = [string[]]@(${filtersPs})
$LsDir = ${psSingleQuote(lsDir)}
$ProfileDir = ${psSingleQuote(profileDir)}
$VaultFile = ${psSingleQuote(vaultFilePath || '')}

$obj = $null
if ($VaultFile) {
    if (-not (Test-Path -LiteralPath $VaultFile -PathType Leaf)) {
        throw "找不到目标账号加密保险库"
    }
    $plainJson = [HakimiWinVault]::ReadDecryptedUtf8($VaultFile)
    $obj = $plainJson | ConvertFrom-Json
    if (-not $obj) { throw "目标账号加密保险库内容损坏" }
}

$restoredCreds = 0
$restoredFiles = 0
$keepTargets = @()
if ($obj -and $obj.credentials) {
    foreach ($c in @($obj.credentials)) {
        $rec = New-Object HakimiWinVault+CredRecord
        $rec.TargetName = [string]$c.targetName
        $rec.UserName = [string]$c.userName
        $rec.Comment = [string]$c.comment
        $rec.TargetAlias = [string]$c.targetAlias
        $rec.Type = [uint32]$c.type
        $rec.Persist = [uint32]$c.persist
        $rec.BlobBase64 = [string]$c.blobBase64
        [HakimiWinVault]::WriteRecord($rec)
        if ($rec.TargetName) { $keepTargets += $rec.TargetName }
        $restoredCreds++
    }
}
[HakimiWinVault]::DeleteExceptTargets($Filters, [string[]]$keepTargets)
foreach ($name in @(${lsFilesPs})) {
    $p = Join-Path $LsDir $name
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
}
if ($obj) {
    if ($obj.smallFiles) {
        New-Item -ItemType Directory -Force -Path $LsDir | Out-Null
        $allowedLs = @(${lsFilesPs})
        foreach ($f in @($obj.smallFiles)) {
            if ($f.scope -eq 'profile') { continue }
            $fname = [string]$f.name
            if ($allowedLs -notcontains $fname) { continue }
            $dst = Join-Path $LsDir $fname
            $bytes = [Convert]::FromBase64String([string]$f.contentBase64)
            [System.IO.File]::WriteAllBytes($dst, $bytes)
            $restoredFiles++
        }
    }
    if ($null -ne $obj.onboardingJson) {
        $mergedOk = [HakimiWinVault]::MergeOnboardingJson((Join-Path $ProfileDir 'app_storage.json'), [string]$obj.onboardingJson)
        if (-not $mergedOk) {
            throw "同步 app_storage.json 登录引导字段失败"
        }
    }
}
$verifyRestored = [HakimiWinVault]::ExportByFilters($Filters)
if ($restoredCreds -eq 0 -and $verifyRestored.Count -ne 0) {
    throw "零凭据恢复后仍检测到残留系统凭据"
}
Write-Output (([ordered]@{ ok = $true; restoredCreds = $restoredCreds; restoredFiles = $restoredFiles }) | ConvertTo-Json -Compress)
`;

  const { stdout } = await runPowerShellFileAsync(ps, 15000);
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop();
  return lastLine ? JSON.parse(lastLine) : { ok: true, restoredCreds: 0, restoredFiles: 0 };
}

function listAccounts(dataDir) {
  const idx = readIndex(dataDir);
  const accountsDir = getAccountsDir(dataDir);
  const lastErrPath = path.join(accountsDir, 'last-switch-error.txt');
  let lastError = '';
  try {
    if (fs.existsSync(lastErrPath)) {
      lastError = fs.readFileSync(lastErrPath, 'utf8').replace(/^\uFEFF/, '').trim();
    }
  } catch {}

  const valid = idx.accounts.filter((a) => {
    if (!a || !a.id) return false;
    return fs.existsSync(path.join(accountsDir, a.id, 'vault.dpapi'));
  });
  return {
    activeId: idx.activeId,
    accounts: valid,
    lastError,
  };
}

/**
 * 原子保存或刷新当前账号（P0-03 + P0-04 全面加固）：
 * - 进程内串行互斥，异步采集后重读最新索引防止并发丢改名；
 * - 先在独立 staging 文件采集并完成 DPAPI 加解密自检；
 * - 覆盖模式强制核验稳定身份标识/凭据指纹，未知身份或跨号变更一律拦截；
 * - 旧保险库备份保留至 index.json 提交成功，任何失败自动恢复原快照。
 */
async function saveCurrentAccount(
  dataDir,
  {
    name,
    planName = '',
    email = '',
    identityVerifiedLive = false,
    overwriteId = '',
    targetFilters = TARGET_FILTERS,
    requireCredentials = true,
  } = {}
) {
  return withAccountLock(async () => {
    if (coldSwitchInProgress) {
      throw new Error('正在执行账号冷切换，暂不支持保存或刷新快照。');
    }
    const accountsDir = getAccountsDir(dataDir);
    fs.mkdirSync(accountsDir, { recursive: true });

    const preIdx = readIndex(dataDir);
    const preTarget = overwriteId ? preIdx.accounts.find((a) => a.id === overwriteId) : null;
    if (overwriteId && !preTarget) {
      throw new Error('未找到要刷新的目标账号槽位，原列表未改动。');
    }

    const isOverwrite = Boolean(preTarget);
    const id = isOverwrite
      ? preTarget.id
      : 'acc-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');

    const accountDir = path.join(accountsDir, id);
    const finalVaultPath = path.join(accountDir, 'vault.dpapi');
    const stagingPath = path.join(accountsDir, `_staging-${id}-${process.pid}-${Date.now()}.dpapi`);
    const dirExistedBefore = fs.existsSync(accountDir);
    let backupOld = '';
    let replacedVault = false;

    const verifiedLiveEmail = identityVerifiedLive ? String(email || '').trim() : '';
    const preProfileHash = hashIdentity(readCurrentIdentityFromProfile(dataDir));
    const preStaleOwner =
      !isOverwrite && !verifiedLiveEmail && preProfileHash
        ? preIdx.accounts.find((a) => a.identityHash && a.identityHash === preProfileHash && a.fingerprint)
        : null;

    try {
      const meta = await captureVaultEncrypted({
        dataDir,
        vaultFilePath: stagingPath,
        targetFilters,
        requireCredentials,
        verifiedEmail: verifiedLiveEmail,
        staleOwnerFingerprint: preStaleOwner ? preStaleOwner.fingerprint : '',
      });

      if (!meta || !meta.ok) {
        throw new Error(
          '未在 Windows 凭据管理器中检测到反重力登录凭据，请先确认已登录账号再试（原有快照未被改动）。'
        );
      }

      // 采集结束后重读最新索引，避免保存期间并发修改备注被旧快照覆盖（P0-03）
      const idx = readIndex(dataDir);
      const existingTarget = isOverwrite ? idx.accounts.find((a) => a.id === id) : null;
      if (isOverwrite && !existingTarget) {
        throw new Error('目标账号槽位在保存期间已被移除，已中止覆盖。');
      }

      const isLiveVerified = Boolean(identityVerifiedLive && String(email || '').trim());
      let rawIdentity = String(email || '').trim() || readCurrentIdentityFromProfile(dataDir);
      let identityHash = hashIdentity(rawIdentity);

      const matchedTargets = Array.isArray(meta.matchedTargets)
        ? meta.matchedTargets
        : meta.matchedTargets
          ? [String(meta.matchedTargets)]
          : [];
      const newFp = String(meta.fingerprint || '');

      // 若邮箱仅来自隔离目录中可能过期的 app_storage.json，且其身份哈希归属另一槽位而实时凭据指纹已变化，
      // 说明官方客户端可能已切换至新号，新建槽位时绝不沿用旧账号的过期邮箱
      if (!isOverwrite && !isLiveVerified && identityHash) {
        const staleOwner = idx.accounts.find((a) => a.identityHash && a.identityHash === identityHash);
        if (staleOwner && staleOwner.fingerprint && newFp && staleOwner.fingerprint !== newFp) {
          rawIdentity = '';
          identityHash = '';
        }
      }
      const masked = maskEmail(rawIdentity);

      // 防串号核验（P0-04）：
      // 1) 实时凭据指纹或身份哈希属于其他已存槽位 -> 拦截
      if (isOverwrite && newFp) {
        const otherOwner = idx.accounts.find((a) => a.id !== id && a.fingerprint && a.fingerprint === newFp);
        if (otherOwner) {
          throw new Error(
            `身份校验未通过：当前系统登录凭据属于已保存账号「${otherOwner.name}」，已拦截覆盖「${existingTarget.name}」以防串号。`
          );
        }
      }
      if (isOverwrite && identityHash) {
        const otherById = idx.accounts.find((a) => a.id !== id && a.identityHash && a.identityHash === identityHash);
        if (otherById) {
          throw new Error(
            `身份校验未通过：当前登录账号归属于「${otherById.name}」，已拦截覆盖「${existingTarget.name}」。`
          );
        }
        if (existingTarget.identityHash && existingTarget.identityHash !== identityHash) {
          throw new Error(
            `身份校验未通过：当前登录账号与槽位「${existingTarget.name}」记录的身份不一致，已拦截覆盖。`
          );
        }
      }
      if (isOverwrite && existingTarget.maskedEmail && masked && existingTarget.maskedEmail !== masked) {
        throw new Error(
          `身份校验未通过：当前登录邮箱（${masked}）与槽位「${existingTarget.name}」记录的邮箱（${existingTarget.maskedEmail}）不一致，已拦截覆盖。`
        );
      }
      // 2) 区分「同一账号 OAuth 令牌自动续期」与「跨账号串号」：
      // 仅当经实时 language_server 验证的在线身份哈希与目标槽位已记录的 identityHash 严格一致（且不命中其他已存槽位）时，
      // 才允许在凭据指纹变化的情况下刷新同一槽位；绝不单凭隔离目录里可能过期的 app_storage.json 放行指纹变化覆盖。
      const sameVerifiedIdentity = Boolean(
        isOverwrite &&
        isLiveVerified &&
        identityHash &&
        existingTarget.identityHash &&
        existingTarget.identityHash === identityHash &&
        !idx.accounts.some((a) => a.id !== id && a.identityHash && a.identityHash === identityHash)
      );
      if (isOverwrite && existingTarget.fingerprint && newFp && newFp !== existingTarget.fingerprint && !sameVerifiedIdentity) {
        throw new Error(
          `身份校验未通过：当前系统凭据与槽位「${existingTarget.name}」不一致且无法通过稳定身份哈希确认为同一账号，已拦截覆盖以防串号。若已换号，请使用「保存当前账号」新建槽位。`
        );
      }
      // 3) 若旧槽位缺少历史指纹（例如孤儿找回槽位）-> 禁止盲目覆盖
      if (isOverwrite && !existingTarget.fingerprint) {
        throw new Error(
          `槽位「${existingTarget.name}」缺少历史凭据指纹，无法安全覆盖，请新建槽位保存当前账号。`
        );
      }

      // 只有包含明确独立标识 antigravityhakimi 且不含共享键时才视为独立槽位；否则透明标注共用系统凭据槽位
      const sharesOfficialSlot =
        matchedTargets.length > 0 &&
        matchedTargets.some((t) => !String(t).toLowerCase().includes('antigravityhakimi'));

      const now = new Date().toISOString();
      // 校验通过后再落位最终目录并原子替换 vault.dpapi；旧备份保留至 writeIndex 成功后才删除（P0-03）
      fs.mkdirSync(accountDir, { recursive: true });
      if (fs.existsSync(finalVaultPath)) {
        backupOld = finalVaultPath + '.prev-' + process.pid + '-' + Date.now();
        fs.copyFileSync(finalVaultPath, backupOld);
      }
      fs.renameSync(stagingPath, finalVaultPath);
      replacedVault = true;

      let target = existingTarget;
      if (!isOverwrite) {
        target = {
          id,
          name: sanitizeAccountName(name || (masked ? `${planName || '账号'} (${masked})` : `账号 ${idx.accounts.length + 1}`)),
          planName: String(planName || '').trim(),
          maskedEmail: masked,
          identityHash,
          createdAt: now,
          updatedAt: now,
          lastUsedAt: now,
          credentialCount: meta.credentialCount || 0,
          fileCount: meta.fileCount || 0,
          matchedTargets,
          sharesOfficialSlot,
          fingerprint: newFp,
          vaultBytes: meta.vaultBytes || 0,
          storageKind: 'windows-dpapi-vault',
        };
        idx.accounts.push(target);
      } else {
        if (name) target.name = sanitizeAccountName(name);
        if (planName) target.planName = String(planName).trim();
        if (masked) target.maskedEmail = masked;
        if (identityHash && !target.identityHash) target.identityHash = identityHash;
        target.updatedAt = now;
        target.lastUsedAt = now;
        target.credentialCount = meta.credentialCount || 0;
        target.fileCount = meta.fileCount || 0;
        target.matchedTargets = matchedTargets;
        target.sharesOfficialSlot = sharesOfficialSlot;
        target.fingerprint = newFp;
        target.vaultBytes = meta.vaultBytes || 0;
        target.storageKind = 'windows-dpapi-vault';
      }

      idx.activeId = target.id;
      writeIndex(dataDir, idx);

      // 只有索引真正提交成功后，才清理旧保险库备份
      if (backupOld) {
        try { fs.unlinkSync(backupOld); } catch {}
        backupOld = '';
      }
      return { account: target, state: listAccounts(dataDir) };
    } catch (err) {
      // 若已替换正式 vault 但后续索引提交失败，立刻恢复旧备份或清理未提交的新建槽位；恢复失败绝不静默吞错（P0-03）
      let rollbackErr = null;
      if (replacedVault) {
        try {
          if (backupOld && fs.existsSync(backupOld)) {
            fs.copyFileSync(backupOld, finalVaultPath);
            try { fs.unlinkSync(backupOld); } catch {}
          } else if (!isOverwrite) {
            if (fs.existsSync(finalVaultPath)) fs.unlinkSync(finalVaultPath);
            if (!dirExistedBefore && fs.existsSync(accountDir)) {
              fs.rmSync(accountDir, { recursive: true, force: true });
            }
          }
        } catch (rbE) {
          rollbackErr = rbE;
        }
      } else if (backupOld) {
        try { fs.unlinkSync(backupOld); } catch {}
      }
      if (rollbackErr) {
        throw new Error(
          `保存账号失败（${err.message}），且恢复旧保险库备份异常（${rollbackErr.message}），请保留 ${backupOld || accountDir}`
        );
      }
      throw err;
    } finally {
      // 无论成功或失败仅清理本次 staging 临时文件，绝不删除已有账号目录
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {}
    }
  });
}

function renameAccount(dataDir, accountId, newName) {
  return withAccountLock(() => {
    if (coldSwitchInProgress) throw new Error('正在执行账号冷切换，暂不支持修改备注。');
    const idx = readIndex(dataDir);
    const target = idx.accounts.find((a) => a.id === accountId);
    if (!target) throw new Error('未找到指定的账号快照');
    target.name = sanitizeAccountName(newName);
    target.updatedAt = new Date().toISOString();
    writeIndex(dataDir, idx);
    return listAccounts(dataDir);
  });
}

function deleteAccount(dataDir, accountId) {
  return withAccountLock(() => {
    if (coldSwitchInProgress) throw new Error('正在执行账号冷切换，暂不支持删除快照。');
    const idx = readIndex(dataDir);
    const pos = idx.accounts.findIndex((a) => a.id === accountId);
    if (pos < 0) throw new Error('未找到指定的账号快照');
    const dirToRemove = path.join(getAccountsDir(dataDir), accountId);
    if (fs.existsSync(dirToRemove)) {
      // 删除失败必须向上抛错，防止索引删除后又被孤儿找回逻辑误复活（P0-03）
      fs.rmSync(dirToRemove, { recursive: true, force: true });
      if (fs.existsSync(dirToRemove)) {
        throw new Error('账号快照目录被占用，删除失败，请稍后重试。');
      }
    }
    idx.accounts.splice(pos, 1);
    if (idx.activeId === accountId) idx.activeId = '';
    writeIndex(dataDir, idx);
    return listAccounts(dataDir);
  });
}

function clearActiveAccount(dataDir) {
  return withAccountLock(() => {
    if (coldSwitchInProgress) return listAccounts(dataDir);
    const idx = readIndex(dataDir);
    if (idx.activeId) {
      idx.activeId = '';
      writeIndex(dataDir, idx);
    }
    return listAccounts(dataDir);
  });
}

/**
 * 核验当前实时登录身份是否仍与 activeId 匹配；全程纳入互斥并在提交前二次比对 activeId，防止过期探测清空新保存的账号（P0-04 + P1-A）
 */
async function syncActiveAccountStatus(dataDir, { targetFilters = TARGET_FILTERS, liveEmail = '' } = {}) {
  return withAccountLock(async () => {
    if (coldSwitchInProgress) return listAccounts(dataDir);
    const idx = readIndex(dataDir);
    if (!idx.activeId) return listAccounts(dataDir);
    const probedActiveId = idx.activeId;
    const activeAcc = idx.accounts.find((a) => a.id === probedActiveId);
    if (!activeAcc) {
      idx.activeId = '';
      writeIndex(dataDir, idx);
      return listAccounts(dataDir);
    }
    try {
      const live = await probeCurrentCredentialFingerprint(targetFilters);
      const liveVerifiedIdHash = hashIdentity(liveEmail);
      const profileIdHash = hashIdentity(readCurrentIdentityFromProfile(dataDir));
      const loggedOut = live.ok && live.credentialCount === 0;
      const fpMatchesActive = Boolean(activeAcc.fingerprint && live.fingerprint && live.fingerprint === activeAcc.fingerprint);
      const fpChanged = Boolean(activeAcc.fingerprint && live.fingerprint && live.fingerprint !== activeAcc.fingerprint);
      const switchedToOtherFp = Boolean(
        live.fingerprint && idx.accounts.some((a) => a.id !== activeAcc.id && a.fingerprint === live.fingerprint)
      );
      // 优先以实时 language_server 在线邮箱为准；仅当无在线邮箱且当前槽位缺少凭据指纹匹配时，才回退参考可能滞后的隔离 app_storage.json
      const effectiveIdHash = liveVerifiedIdHash || (!fpMatchesActive ? profileIdHash : '');
      const identityChanged = Boolean(
        effectiveIdHash && activeAcc.identityHash && effectiveIdHash !== activeAcc.identityHash
      );
      const switchedToOtherId = Boolean(
        effectiveIdHash && idx.accounts.some((a) => a.id !== activeAcc.id && a.identityHash === effectiveIdHash)
      );
      // 仅当实时 language_server 返回的在线身份与当前槽位一致时才容忍 OAuth 续期引起的指纹变动；
      // 绝不凭隔离目录的过期 app_storage.json 忽略凭据指纹变化
      const sameVerifiedIdentity = Boolean(
        liveVerifiedIdHash &&
        activeAcc.identityHash &&
        liveVerifiedIdHash === activeAcc.identityHash &&
        !idx.accounts.some((a) => a.id !== activeAcc.id && a.identityHash === liveVerifiedIdHash)
      );
      if (loggedOut || identityChanged || switchedToOtherFp || switchedToOtherId || (fpChanged && !sameVerifiedIdentity)) {
        const latestIdx = readIndex(dataDir);
        if (latestIdx.activeId === probedActiveId) {
          latestIdx.activeId = '';
          writeIndex(dataDir, latestIdx);
        }
      }
    } catch {}
    return listAccounts(dataDir);
  });
}

/**
 * 检测本机官方 Antigravity 安装目录下的 Antigravity.exe / language_server.exe 是否正在运行。
 * 匹配路径强制带尾部分隔符，绝不误命中 antigravity-hakimi 副本目录。
 */
async function checkOfficialClientRunning(officialDir) {
  if (!officialDir) return { ok: true, running: false, processes: [] };
  const norm = path.resolve(officialDir).replace(/[\\/]+$/, '') + '\\';
  const ps = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$normLower = ${psSingleQuote(norm.toLowerCase())}
$all = Get-CimInstance Win32_Process -ErrorAction Stop
$hits = @($all | Where-Object {
    if (-not $_.ExecutablePath) { return $false }
    $ep = $_.ExecutablePath.ToLowerInvariant()
    if (-not $ep.StartsWith($normLower)) { return $false }
    $leaf = [System.IO.Path]::GetFileName($ep)
    return ($leaf -eq 'antigravity.exe' -or $leaf -eq 'language_server.exe')
} | ForEach-Object { [System.IO.Path]::GetFileName($_.ExecutablePath) })
Write-Output (([ordered]@{ ok = $true; running = ($hits.Count -gt 0); processes = @($hits | Select-Object -Unique) }) | ConvertTo-Json -Compress)
`;
  try {
    const { stdout } = await runPowerShellFileAsync(ps, 10000);
    const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop();
    if (!lastLine) return { ok: false, running: false, processes: [], error: '无法解析官方客户端进程检测结果' };
    const parsed = JSON.parse(lastLine);
    const procs = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes
        ? [String(parsed.processes)]
        : [];
    return {
      ok: Boolean(parsed.ok),
      running: Boolean(parsed.running),
      processes: procs,
    };
  } catch (e) {
    return {
      ok: false,
      running: false,
      processes: [],
      error: String((e && e.message) || e),
    };
  }
}

/**
 * 生成独立的 Windows 原子冷切换脚本（P0-04 + P0-05 + N-P1-01 全面加固）
 */
function buildColdSwitchScript({
  dataDir,
  copyDir,
  officialDir = '',
  targetId,
  prevActiveId,
  prevExpectedFingerprint = '',
  prevExpectedIdentityHash = '',
  preShutdownVerifiedFingerprint = '',
  preShutdownVerifiedEmail = '',
  otherFingerprints = [],
  otherIdentityHashes = [],
  readyFile = '',
  runId = '',
}) {
  const accountsDir = getAccountsDir(dataDir);
  const lsDir = getLsDataDir(dataDir);
  const profileDir = getProfileDir(dataDir);
  const activePath = getActiveStatePath(dataDir);
  const exePath = path.join(copyDir, 'Antigravity.exe');
  const filtersPs = TARGET_FILTERS.map(psSingleQuote).join(', ');
  const lsFilesPs = SMALL_LS_FILES.map(psSingleQuote).join(', ');
  const otherFpsPs = (Array.isArray(otherFingerprints) ? otherFingerprints : []).filter(Boolean).map(psSingleQuote).join(', ');
  const otherIdsPs = (Array.isArray(otherIdentityHashes) ? otherIdentityHashes : []).filter(Boolean).map(psSingleQuote).join(', ');
  const effRunId = runId || `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  return `# Antigravity Hakimi Native Windows Credential + DPAPI Atomic Cold Switcher
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ReadyFile = ${psSingleQuote(readyFile)}

Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Web.Extensions
Add-Type -ReferencedAssemblies @('System.Security', 'System.Web.Extensions') -TypeDefinition @'
${buildWinCredCSharpBlock()}
'@

$AccountsDir     = ${psSingleQuote(accountsDir)}
$LsDir           = ${psSingleQuote(lsDir)}
$ProfileDir      = ${psSingleQuote(profileDir)}
$ActivePath      = ${psSingleQuote(activePath)}
$CopyDir         = ${psSingleQuote(copyDir)}
$OfficialDir     = ${psSingleQuote(officialDir)}
$ExePath         = ${psSingleQuote(exePath)}
$TargetId        = ${psSingleQuote(targetId)}
$PrevActiveId    = ${psSingleQuote(prevActiveId)}
$PrevExpectedFp  = ${psSingleQuote(prevExpectedFingerprint)}
$PrevExpectedId  = ${psSingleQuote(prevExpectedIdentityHash)}
$PreShutdownVerifiedFp = ${psSingleQuote(preShutdownVerifiedFingerprint)}
$PreShutdownVerifiedEmail = ${psSingleQuote(preShutdownVerifiedEmail)}
$OtherFps        = [string[]]@(${otherFpsPs})
$OtherIds        = [string[]]@(${otherIdsPs})
$RunId           = ${psSingleQuote(effRunId)}
$RollbackFile    = Join-Path $AccountsDir ("_rollback-" + $RunId + ".dpapi")
$ErrFile         = Join-Path $AccountsDir 'last-switch-error.txt'
$LogFile         = Join-Path $AccountsDir 'last-switch.log'
$Filters         = [string[]]@(${filtersPs})
$LsFiles         = @(${lsFilesPs})
$MaxBytes        = ${MAX_SMALL_FILE_BYTES}

if (Test-Path -LiteralPath $ErrFile) { Remove-Item -LiteralPath $ErrFile -Force -ErrorAction SilentlyContinue }

function Write-SwitchLog([string]$msg) {
    try {
        $line = "[$(Get-Date -Format 'HH:mm:ss')] $msg\`r\`n"
        [System.IO.File]::AppendAllText($LogFile, $line, $Utf8NoBom)
    } catch {}
}

function Get-CopyProcesses() {
    # 强制带尾部路径分隔符，避免误命中同名前缀目录（如 antigravity-hakimi-bak）
    $norm = $CopyDir.TrimEnd('\\') + '\\'
    $normLower = $norm.ToLowerInvariant()
    # 进程枚举失败必须抛错中止，绝不返回空数组误判为 0 进程
    $all = Get-CimInstance Win32_Process -ErrorAction Stop
    return @($all | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normLower)
    })
}

function Relaunch-Hakimi() {
    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
        Write-SwitchLog "ERROR: ExePath not found."
        return
    }
    Write-SwitchLog "Relaunching application..."
    Start-Sleep -Milliseconds 600
    try {
        Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $ExePath + '"') | Out-Null
    } catch {
        Write-SwitchLog "explorer.exe launch failed."
    }
    Start-Sleep -Seconds 3
    try {
        if ((Get-CopyProcesses).Count -eq 0) {
            Write-SwitchLog "Fallback direct Start-Process launch..."
            Start-Process -FilePath $ExePath -WorkingDirectory $CopyDir | Out-Null
        }
    } catch {
        Write-SwitchLog "Fallback launch failed."
    }
}

function Capture-LiveToVault([string]$VaultPath) {
    $creds = [HakimiWinVault]::ExportByFilters($Filters)
    $fp = if ($creds.Count -gt 0) { [HakimiWinVault]::ComputeFingerprint($creds) } else { '' }
    $credDtos = @()
    foreach ($c in $creds) {
        $credDtos += [ordered]@{
            targetName = $c.TargetName
            userName = $c.UserName
            comment = $c.Comment
            targetAlias = $c.TargetAlias
            type = $c.Type
            persist = $c.Persist
            blobBase64 = $c.BlobBase64
        }
    }
    $smallFiles = @()
    foreach ($name in $LsFiles) {
        $p = Join-Path $LsDir $name
        if (Test-Path -LiteralPath $p -PathType Leaf) {
            if ((Get-Item -LiteralPath $p).Length -gt $MaxBytes) {
                throw "状态文件过大无法完整备份：$name"
            }
            $smallFiles += [ordered]@{ scope = 'ls'; name = $name; contentBase64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($p)) }
        }
    }
    if (Test-Path -LiteralPath $LsDir) {
        foreach ($mk in (Get-ChildItem -LiteralPath $LsDir -Filter 'keyring-marker-*' -File -Force -ErrorAction SilentlyContinue)) {
            if ($mk.Length -gt $MaxBytes) { throw "标记文件过大无法完整备份：$($mk.Name)" }
            $smallFiles += [ordered]@{ scope = 'ls-marker'; name = $mk.Name; contentBase64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($mk.FullName)) }
        }
    }
    if (-not $fp -and $smallFiles.Count -gt 0) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $sb = New-Object System.Text.StringBuilder
            foreach ($sf in ($smallFiles | Sort-Object { $_.name })) {
                [void]$sb.Append('file:')
                [void]$sb.Append($sf.name)
                [void]$sb.Append('=')
                [void]$sb.AppendLine($sf.contentBase64)
            }
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($sb.ToString())
            $fp = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
        } finally {
            $sha.Dispose()
        }
    }

    $appStoragePath = Join-Path $ProfileDir 'app_storage.json'
$onboardingJson = [HakimiWinVault]::ExtractOnboardingJson($appStoragePath)
$profileIdHash = [HakimiWinVault]::ComputeIdentityHash($appStoragePath)
if ($VerifiedEmail) {
    $verifiedIdHash = [HakimiWinVault]::ComputeEmailHash($VerifiedEmail)
    if ($verifiedIdHash -and $profileIdHash -ne $verifiedIdHash) {
        $onboardingJson = [HakimiWinVault]::SanitizeOnboardingJson($onboardingJson, $VerifiedEmail, $false)
    }
} elseif ($StaleOwnerFp -and $fp -and $fp -ne $StaleOwnerFp) {
    $onboardingJson = [HakimiWinVault]::SanitizeOnboardingJson($onboardingJson, '', $true)
}
    $payload = [ordered]@{ schemaVersion = 2; createdAt = (Get-Date).ToUniversalTime().ToString('o'); credentials = $credDtos; smallFiles = $smallFiles; onboardingJson = $onboardingJson }
    [HakimiWinVault]::WriteEncryptedUtf8Atomic($VaultPath, ($payload | ConvertTo-Json -Depth 6 -Compress))
    return [ordered]@{ credentialCount = $credDtos.Count; fileCount = $smallFiles.Count; fingerprint = $fp }
}

function Load-AndVerifyVault([string]$VaultPath, [bool]$AllowEmpty = $false) {
    if (-not $VaultPath -or -not (Test-Path -LiteralPath $VaultPath -PathType Leaf)) {
        throw "加密保险库不存在"
    }
    $plain = [HakimiWinVault]::ReadDecryptedUtf8($VaultPath)
    $obj = $plain | ConvertFrom-Json
    if (-not $obj) {
        throw "加密保险库已损坏"
    }
    $credCount = if ($obj.credentials) { @($obj.credentials).Count } else { 0 }
    if (-not $AllowEmpty -and $credCount -eq 0) {
        throw "目标账号加密保险库缺少凭据"
    }
    return $obj
}

function Remove-FileWithRetry([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath)) { return }
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
            Remove-Item -LiteralPath $FilePath -Force -ErrorAction Stop
            return
        } catch {
            if ($attempt -ge 4) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}

function Write-BytesWithRetry([string]$FilePath, [byte[]]$Bytes) {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
            [System.IO.File]::WriteAllBytes($FilePath, $Bytes)
            return
        } catch {
            if ($attempt -ge 4) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}

function Apply-VerifiedObjToLive($obj, [switch]$IsRollback) {
    # 1) 优先覆盖写入目标 Windows 系统凭据，再仅删除不在目标集合内的多余旧凭据，避免先清空凭据后因辅助文件被锁导致凭据归零
    $expectedCreds = @()
    $keepTargets = @()
    if ($obj -and $obj.credentials) {
        foreach ($c in @($obj.credentials)) {
            $rec = New-Object HakimiWinVault+CredRecord
            $rec.TargetName = [string]$c.targetName
            $rec.UserName = [string]$c.userName
            $rec.Comment = [string]$c.comment
            $rec.TargetAlias = [string]$c.targetAlias
            $rec.Type = [uint32]$c.type
            $rec.Persist = [uint32]$c.persist
            $rec.BlobBase64 = [string]$c.blobBase64
            [HakimiWinVault]::WriteRecord($rec)
            $expectedCreds += $rec
            if ($rec.TargetName) { $keepTargets += $rec.TargetName }
        }
    }
    [HakimiWinVault]::DeleteExceptTargets($Filters, [string[]]$keepTargets)

    # 2) 回读验证写入后的系统凭据（含 0 凭据未登录态回滚校验），确保核心凭据真正落盘一致（P0-05）
    $verifyList = [HakimiWinVault]::ExportByFilters($Filters)
    if ($expectedCreds.Count -gt 0) {
        if ($verifyList.Count -lt $expectedCreds.Count) {
            throw "凭据写入后回读校验失败（条数不足）"
        }
        $expList = New-Object 'System.Collections.Generic.List[HakimiWinVault+CredRecord]'
        foreach ($r in $expectedCreds) { $expList.Add($r) }
        $expFp = [HakimiWinVault]::ComputeFingerprint($expList)
        $gotFp = [HakimiWinVault]::ComputeFingerprint($verifyList)
        if ($expFp -ne $gotFp) {
            throw "凭据写入后回读指纹校验不一致"
        }
    } else {
        if ($verifyList.Count -ne 0) {
            throw "零凭据状态恢复后仍检测到残留系统凭据"
        }
    }

    # 3) 清理并恢复辅助小文件与 app_storage.json 引导字段（带重试；回滚模式下隔离辅助文件占用异常，绝不阻断凭据恢复）
    $auxWarnings = New-Object 'System.Collections.Generic.List[string]'
    foreach ($name in $LsFiles) {
        $p = Join-Path $LsDir $name
        try {
            Remove-FileWithRetry $p
        } catch {
            if ($IsRollback) { $auxWarnings.Add("remove " + $name + ": " + $_.Exception.GetType().Name) } else { throw }
        }
    }
    if (Test-Path -LiteralPath $LsDir) {
        $markers = @(Get-ChildItem -LiteralPath $LsDir -Filter 'keyring-marker-*' -File -Force -ErrorAction SilentlyContinue)
        foreach ($mk in $markers) {
            try {
                Remove-FileWithRetry $mk.FullName
            } catch {
                if ($IsRollback) { $auxWarnings.Add("remove " + $mk.Name + ": " + $_.Exception.GetType().Name) } else { throw }
            }
        }
    }
    if ($obj -and $obj.smallFiles) {
        try {
            New-Item -ItemType Directory -Force -Path $LsDir | Out-Null
            foreach ($f in @($obj.smallFiles)) {
                if ($f.scope -eq 'profile') { continue }
                $fname = [string]$f.name
                if ($f.scope -eq 'ls-marker') {
                    if ($fname -notmatch '^keyring-marker-[a-zA-Z0-9._-]+$') { continue }
                } elseif ($LsFiles -notcontains $fname) {
                    continue
                }
                try {
                    Write-BytesWithRetry (Join-Path $LsDir $fname) ([Convert]::FromBase64String([string]$f.contentBase64))
                } catch {
                    if ($IsRollback) { $auxWarnings.Add("write " + $fname + ": " + $_.Exception.GetType().Name) } else { throw }
                }
            }
        } catch {
            if ($IsRollback) { $auxWarnings.Add("prepare LsDir: " + $_.Exception.GetType().Name) } else { throw }
        }
    }
    if ($obj -and $null -ne $obj.onboardingJson) {
        try {
            $mergedOk = [HakimiWinVault]::MergeOnboardingJson((Join-Path $ProfileDir 'app_storage.json'), [string]$obj.onboardingJson)
            if (-not $mergedOk) {
                throw "同步 app_storage.json 登录引导字段失败"
            }
        } catch {
            if ($IsRollback) { $auxWarnings.Add("merge app_storage.json: " + $_.Exception.GetType().Name) } else { throw }
        }
    }
    if ($auxWarnings.Count -gt 0) {
        Write-SwitchLog ("WARN: Auxiliary file warnings during rollback: " + ($auxWarnings -join '; '))
    }
    return @($auxWarnings.ToArray())
}

try { [System.IO.File]::WriteAllText($LogFile, "", $Utf8NoBom) } catch {}
Write-SwitchLog "Cold switch started (run=$RunId)."

$HasBackedUpThisRun = $false
$HasModifiedLive = $false
$ShouldRelaunch = $false

try {
    # 0. 先完成 C# 加载与目标保险库解密校验，确认完全就绪后再通知主应用退出（P1-F）
    $targetVault = Join-Path (Join-Path $AccountsDir $TargetId) 'vault.dpapi'
    $targetObj = Load-AndVerifyVault $targetVault $false
    Write-SwitchLog "Target vault verified before shutdown."
    if ($ReadyFile) {
        [System.IO.File]::WriteAllText($ReadyFile, "ready", $Utf8NoBom)
    }
    $ShouldRelaunch = $true

    # 1. 等待副本目录内进程彻底退出（零残留）
    $waited = 0
    while ($waited -lt 24) {
        $procs = Get-CopyProcesses
        if ($procs.Count -eq 0) { break }
        if ($waited -ge 6) {
            Write-SwitchLog "Stopping $($procs.Count) remaining copy process(es)..."
            foreach ($p in $procs) {
                try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
            }
        }
        Start-Sleep -Milliseconds 500
        $waited++
    }
    if ((Get-CopyProcesses).Count -gt 0) {
        throw '等待哈基米进程退出超时，为防串号已中止切换（原状态未改动）。'
    }
    Write-SwitchLog "All copy processes exited cleanly."

    # 1.5 确认官方客户端未在运行，避免并发修改共用 Windows 凭据槽位导致状态错乱
    if ($OfficialDir) {
        $offNormLower = ($OfficialDir.TrimEnd('\\') + '\\').ToLowerInvariant()
        $offProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            if (-not $_.ExecutablePath) { return $false }
            $ep = $_.ExecutablePath.ToLowerInvariant()
            if (-not $ep.StartsWith($offNormLower)) { return $false }
            $leaf = [System.IO.Path]::GetFileName($ep)
            return ($leaf -eq 'antigravity.exe' -or $leaf -eq 'language_server.exe')
        })
        if ($offProcs.Count -gt 0) {
            throw '检测到官方 Antigravity 客户端正在运行，已中止冷切换以避免共用系统凭据冲突（原状态未改动）。'
        }
    }

    # 2. 先留存本轮专属 DPAPI 回滚槽位，并判定旧槽位是否满足严格回写条件（真正落盘推迟到 Step 3 切换成功之后）：
    #    仅当凭据指纹本身与旧槽位一致，或与关机前经实时 language_server 邮箱验证过的指纹严格一致时才允许回写，
    #    绝不单凭隔离目录中可能过期的 app_storage.json 覆写指纹已变化的旧槽位（防串号），且排除自切
    $liveMeta = Capture-LiveToVault $RollbackFile
    $HasBackedUpThisRun = $true
    $ShouldRefreshPrevVault = $false
    $PrevVaultToRefresh = ''
    $liveProfileIdHash = ''
    if ($PrevActiveId -and ($PrevActiveId -ne $TargetId) -and ($PrevExpectedFp -or $PreShutdownVerifiedFp) -and $liveMeta.credentialCount -gt 0) {
        $prevVault = Join-Path (Join-Path $AccountsDir $PrevActiveId) 'vault.dpapi'
        if (Test-Path -LiteralPath $prevVault -PathType Leaf) {
            $liveProfileIdHash = [HakimiWinVault]::ComputeIdentityHash((Join-Path $ProfileDir 'app_storage.json'))
            $fpMatchesPrev = ($PrevExpectedFp -and $liveMeta.fingerprint -eq $PrevExpectedFp)
            $fpMatchesPreShutdown = ($PreShutdownVerifiedFp -and $liveMeta.fingerprint -eq $PreShutdownVerifiedFp)
            $fpHitsOther = ($liveMeta.fingerprint -and ($OtherFps -contains $liveMeta.fingerprint))
            $idGuardOk = if ($fpMatchesPreShutdown) {
                $true
            } else {
                $idHitsOther = ($liveProfileIdHash -and ($OtherIds -contains $liveProfileIdHash))
                $idMismatchPrev = ($PrevExpectedId -and $liveProfileIdHash -and ($liveProfileIdHash -ne $PrevExpectedId))
                ((-not $idHitsOther) -and (-not $idMismatchPrev))
            }
            if ((-not $fpHitsOther) -and $idGuardOk -and ($fpMatchesPrev -or $fpMatchesPreShutdown)) {
                $ShouldRefreshPrevVault = $true
                $PrevVaultToRefresh = $prevVault
            } else {
                Write-SwitchLog "Skipped refreshing previous slot due to identity/fingerprint guard."
            }
        }
    }

    # 3. 写入目标身份并回读校验（进入写入临界区）
    $HasModifiedLive = $true
    $null = Apply-VerifiedObjToLive $targetObj
    Write-SwitchLog "Applied and verified target credentials."

    # 3.5 目标切换完全成功后，再将本轮已核验的回滚快照原子同步到旧槽位（避免 Step 3 失败导致磁盘保险库与 index.json 指纹失步）
    $PrevRefreshedId = ''
    $PrevRefreshedFp = ''
    if ($ShouldRefreshPrevVault -and $PrevVaultToRefresh -and (Test-Path -LiteralPath $RollbackFile -PathType Leaf)) {
        try {
            $prevTmp = $PrevVaultToRefresh + '.tmp-' + $RunId
            [System.IO.File]::Copy($RollbackFile, $prevTmp, $true)
            try {
                if ($PreShutdownVerifiedEmail -and $PrevExpectedId -and ($liveProfileIdHash -ne $PrevExpectedId)) {
                    [HakimiWinVault]::RewriteVaultOnboardingIdentity($prevTmp, $PreShutdownVerifiedEmail, $false)
                }
                [System.IO.File]::Replace($prevTmp, $PrevVaultToRefresh, [System.Management.Automation.Language.NullString]::Value, $true)
            } catch {
                try { Remove-Item -LiteralPath $prevTmp -Force -ErrorAction SilentlyContinue } catch {}
                throw
            }
            $PrevRefreshedId = $PrevActiveId
            $PrevRefreshedFp = [string]$liveMeta.fingerprint
            Write-SwitchLog "Refreshed previous active slot from verified rollback snapshot."
        } catch {
            Write-SwitchLog "WARN: Failed to refresh previous slot after switch: $($_.Exception.GetType().Name)"
        }
    }

    # 4. 仅写极简无 BOM active-state.json，由主进程 Node.js 统一合并到 index.json（含旧槽位续期指纹同步）
    $nowIso = (Get-Date).ToUniversalTime().ToString('o')
    $activeStateObj = [ordered]@{ activeId = $TargetId; switchedAt = $nowIso }
    if ($PrevRefreshedId -and $PrevRefreshedFp) {
        $activeStateObj.prevRefreshedId = $PrevRefreshedId
        $activeStateObj.prevRefreshedFingerprint = $PrevRefreshedFp
        $activeStateObj.prevRefreshedAt = $nowIso
    }
    $activeJson = ($activeStateObj | ConvertTo-Json -Compress)
    [System.IO.File]::WriteAllText($ActivePath, $activeJson + "\`n", $Utf8NoBom)

    # 切换彻底成功并通过回读校验后，才清理本轮回滚文件
    try { Remove-Item -LiteralPath $RollbackFile -Force -ErrorAction SilentlyContinue } catch {}
    Write-SwitchLog "Cold switch completed successfully."
} catch {
    Write-SwitchLog "ERROR during switch: $($_.Exception.GetType().Name)"
    if ($HasModifiedLive -and $HasBackedUpThisRun -and (Test-Path -LiteralPath $RollbackFile -PathType Leaf)) {
        try {
            # 回滚允许恢复合法的 0 凭据未登录状态（AllowEmpty = $true，P0-05），且启用 -IsRollback 确保辅助文件锁不阻断系统凭据恢复
            $rbObj = Load-AndVerifyVault $RollbackFile $true
            $rbWarnings = @(Apply-VerifiedObjToLive $rbObj -IsRollback)
            if ($rbWarnings.Count -gt 0) {
                Write-SwitchLog "Rolled back credentials cleanly with auxiliary file warning(s)."
                [System.IO.File]::WriteAllText($ErrFile, "冷切换未完成，已恢复原账号登录凭据，但部分辅助状态文件被占用未能同步（详见 last-switch.log）。", $Utf8NoBom)
            } else {
                Write-SwitchLog "Rolled back cleanly from current run backup."
                [System.IO.File]::WriteAllText($ErrFile, "冷切换未完成，已从本轮加密备份自动恢复原账号状态。", $Utf8NoBom)
            }
        } catch {
            Write-SwitchLog "CRITICAL: Rollback failed: $($_.Exception.GetType().Name)"
            [System.IO.File]::WriteAllText($ErrFile, "冷切换失败且自动回滚异常，请保留 accounts 目录下的 _rollback-$RunId.dpapi 文件并检查登录状态。", $Utf8NoBom)
        }
    } else {
        [System.IO.File]::WriteAllText($ErrFile, "冷切换在写入前已中止，当前账号与数据未被改动。", $Utf8NoBom)
    }
} finally {
    if ($ReadyFile) { try { Remove-Item -LiteralPath $ReadyFile -Force -ErrorAction SilentlyContinue } catch {} }
    if ($ShouldRelaunch) { Relaunch-Hakimi }
    try { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue } catch {}
}
`;
}

async function spawnColdSwitch({ dataDir, copyDir, officialDir = '', targetId, originalHome, liveEmail = '' }) {
  if (coldSwitchInProgress) {
    throw new Error('已有账号切换任务正在执行，请勿重复点击。');
  }
  if (!targetId || targetId === '__NEW_ACCOUNT__') {
    throw new Error('请选择有效的已保存账号槽位。');
  }

  return withAccountLock(async () => {
    if (coldSwitchInProgress) {
      throw new Error('已有账号切换任务正在执行，请勿重复点击。');
    }
    const idx = readIndex(dataDir);
    const found = idx.accounts.find((a) => a.id === targetId);
    if (!found) throw new Error('目标账号不存在，请刷新列表后重试。');
    const vaultPath = path.join(getAccountsDir(dataDir), targetId, 'vault.dpapi');
    if (!fs.existsSync(vaultPath)) throw new Error('目标账号加密保险库已丢失。');

    const prevAcc = idx.activeId ? idx.accounts.find((a) => a.id === idx.activeId) : null;
    const accountsDir = getAccountsDir(dataDir);
    fs.mkdirSync(accountsDir, { recursive: true });
    const runId = `${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const scriptPath = path.join(accountsDir, `_cold-switch-${runId}.ps1`);
    const readyFile = path.join(accountsDir, `_cold-switch-${runId}.ready`);

    const otherFingerprints = idx.accounts
      .filter((a) => a.id !== (idx.activeId || '') && a.fingerprint)
      .map((a) => a.fingerprint);
    const otherIdentityHashes = idx.accounts
      .filter((a) => a.id !== (idx.activeId || '') && a.identityHash)
      .map((a) => a.identityHash);

    // 仅当实时 language_server 已确认在线邮箱归属 prevAcc 时，在关机前采集当前实时凭据指纹作为 OAuth 自动续期回写凭证
    let preShutdownVerifiedFingerprint = '';
    let preShutdownVerifiedEmail = '';
    const trimmedLiveEmail = String(liveEmail || '').trim();
    if (prevAcc && prevAcc.id !== targetId && trimmedLiveEmail && prevAcc.identityHash) {
      const liveIdHash = hashIdentity(trimmedLiveEmail);
      if (liveIdHash && liveIdHash === prevAcc.identityHash && !otherIdentityHashes.includes(liveIdHash)) {
        try {
          const liveProbe = await probeCurrentCredentialFingerprint();
          if (liveProbe && liveProbe.ok && liveProbe.fingerprint && !otherFingerprints.includes(liveProbe.fingerprint)) {
            preShutdownVerifiedFingerprint = liveProbe.fingerprint;
            preShutdownVerifiedEmail = trimmedLiveEmail;
          }
        } catch {}
      }
    }

    const scriptContent = buildColdSwitchScript({
      dataDir,
      copyDir,
      officialDir,
      targetId,
      prevActiveId: idx.activeId || '',
      prevExpectedFingerprint: prevAcc && prevAcc.fingerprint ? prevAcc.fingerprint : '',
      prevExpectedIdentityHash: prevAcc && prevAcc.identityHash ? prevAcc.identityHash : '',
      preShutdownVerifiedFingerprint,
      preShutdownVerifiedEmail,
      otherFingerprints,
      otherIdentityHashes,
      readyFile,
      runId,
    });
    fs.writeFileSync(scriptPath, '\uFEFF' + scriptContent, 'utf8');

    coldSwitchInProgress = true;
    try {
      // 经由独立 node 进程（detached:true）以参数数组桥接拉起 powershell.exe，规避 Windows 11 直接 detached 拉起 powershell 提前退出码 0 缺陷，且原生安全处理含空格路径（N-P1-01）
      const psArgs = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
      const bridgeCode =
        "const {spawnSync}=require('node:child_process');" +
        "const r=spawnSync('powershell.exe',JSON.parse(process.argv[1]),{cwd:process.argv[2],stdio:'ignore',windowsHide:true});" +
        "process.exit(r.status===null?1:r.status);";
      const child = spawn(
        process.env.HAKIMI_NODE || 'node',
        ['-e', bridgeCode, JSON.stringify(psArgs), accountsDir],
        {
          cwd: accountsDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            USERPROFILE: originalHome || process.env.USERPROFILE,
            HOME: originalHome || process.env.HOME,
          },
        }
      );

      let spawnErr = null;
      let earlyExitCode = null;
      child.on('error', (e) => { spawnErr = e; });
      child.on('exit', (code) => { earlyExitCode = code; });

      // 等待独立切换进程完成 C# 加载与目标保险库校验并写入 ready 标记后，才允许主应用退出（P1-F）
      const deadline = Date.now() + 12000;
      let ready = false;
      while (Date.now() < deadline) {
        if (spawnErr) throw new Error(`拉起冷切换进程失败：${spawnErr.message}`);
        if (fs.existsSync(readyFile)) {
          ready = true;
          break;
        }
        if (earlyExitCode !== null) {
          throw new Error(`冷切换脚本启动后异常退出（退出码 ${earlyExitCode}），当前应用未退出。`);
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!ready) {
        try { child.kill(); } catch {}
        throw new Error('等待冷切换进程就绪超时，已中止退出以保护当前会话。');
      }

      child.unref();
      return { spawned: true, scriptPath, runId };
    } catch (e) {
      coldSwitchInProgress = false;
      try { if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath); } catch {}
      try { if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile); } catch {}
      throw e;
    }
  });
}

module.exports = {
  TARGET_FILTERS,
  SMALL_LS_FILES,
  SMALL_PROFILE_FILES,
  maskEmail,
  hashIdentity,
  readCurrentIdentityFromProfile,
  sanitizeAccountName,
  listAccounts,
  saveCurrentAccount,
  renameAccount,
  deleteAccount,
  clearActiveAccount,
  syncActiveAccountStatus,
  checkOfficialClientRunning,
  probeCurrentCredentialFingerprint,
  captureVaultEncrypted,
  restoreVaultEncrypted,
  buildColdSwitchScript,
  spawnColdSwitch,
};
