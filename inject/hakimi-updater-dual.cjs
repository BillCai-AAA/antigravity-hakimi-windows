'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { execFile } = require('node:child_process');

/**
 * 双源更新预检引擎（安全只读版）：
 * 1) 官方源：异步只读调用 hakimi.js check 预检官方目录锚点与账号校验补丁点，
 *    准确区分「副本落后但兼容（可直接沿用升级）」与「真正锚点失效」；
 * 2) GitHub 追新源（按安全评审 P0-01 收敛为只读检测）：
 *    严格锁定 https://api.github.com 与已配置仓库，仅查询最新 Release / Commit 与变更说明，
 *    提供安全校验后的 https://github.com/<repo>/... 链接由用户主动打开下载，不在应用内静默覆盖本地脚本。
 */

const ALLOWED_GH_HOSTS = new Set(['api.github.com', 'github.com']);

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * 异步只读预检本地官方安装目录与当前增强锚点兼容性（P1-01 / P2-01）
 */
function checkOfficialCompatibility({ cliDir, officialDir, currentVersion, originalHome }) {
  return new Promise((resolve) => {
    if (!cliDir || !fs.existsSync(path.join(cliDir, 'hakimi.js'))) {
      resolve({
        ok: false,
        status: 'no_cli',
        reason: '未定位到 hakimi-cli 工具目录，请先双击一次 update-hakimi.cmd 自动记录路径。',
      });
      return;
    }

    execFile(
      process.env.HAKIMI_NODE || 'node',
      [path.join(cliDir, 'hakimi.js'), 'check'],
      {
        cwd: cliDir,
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          USERPROFILE: originalHome || process.env.USERPROFILE,
          HOME: originalHome || process.env.HOME,
          HAKIMI_OFFICIAL_DIR: officialDir || process.env.HAKIMI_OFFICIAL_DIR || '',
        },
      },
      (err, stdout, stderr) => {
        if (err && err.killed) {
          resolve({
            ok: false,
            status: 'check_timeout',
            reason: '官方兼容性预检超时，请稍后重试。',
          });
          return;
        }
        const combined = `${stdout || ''}\n${stderr || ''}`;
        let officialVersion = '';
        let inAnchorsSection = false;
        const failedAnchors = [];
        let gateMissing = false;

        for (const rawLine of combined.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (/^===\s*2\.\s*anchors/i.test(line)) {
            inAnchorsSection = true;
            continue;
          }
          if (/^===\s*[013-9]\./i.test(line) || /^===\s*verdict/i.test(line)) {
            inAnchorsSection = false;
          }
          const vm = line.match(/official install version:\s*(\S+)/i);
          if (vm) officialVersion = vm[1];
          // 仅把锚点区段内的 [!!] 记为锚点失效，不把“副本落后官方版本”误判为 anchors_broken（P1-01）
          if (inAnchorsSection) {
            const fm = line.match(/\[!!\]\s*(.+?)(?:\s*<--|$)/);
            if (fm) failedAnchors.push(fm[1].trim());
          }
          if (/PLAN_GATE:\s*missing/i.test(line)) gateMissing = true;
        }

        const exitOk = !err;
        // 区分脚本执行故障与真正的锚点结构不兼容（P1-01）
        if (!exitOk && failedAnchors.length === 0) {
          resolve({
            ok: false,
            status: 'check_error',
            officialVersion,
            reason: '兼容性预检脚本执行失败（可能缺少官方安装或运行依赖），请先在终端运行 node hakimi.js check 查看。',
          });
          return;
        }

        const anchorsOk = exitOk && failedAnchors.length === 0;
        const hasNewOfficial = Boolean(officialVersion && compareSemver(officialVersion, currentVersion) > 0);

        let status = 'up_to_date';
        if (!anchorsOk) {
          status = 'anchors_broken';
        } else if (hasNewOfficial) {
          status = gateMissing ? 'gate_missing' : 'compatible_ready';
        }

        resolve({
          ok: true,
          status,
          currentVersion: currentVersion || '',
          officialVersion,
          hasNewOfficial,
          anchorsOk,
          gateFound: !gateMissing,
          failedAnchors,
        });
      }
    );
  });
}

/**
 * 严格限定 HTTPS + GitHub 白名单域名的零依赖 GET（支持无认证 HTTP 代理 CONNECT，不支持协议明确报错绝不静默直连）
 */
function httpsGetGithubJson(rawUrl, { proxyUrl = '', timeoutMs = 12000, maxRedirects = 3, accept = '' } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(rawUrl);
    } catch (e) {
      reject(new Error('无效的请求地址'));
      return;
    }

    if (target.protocol !== 'https:' || !ALLOWED_GH_HOSTS.has(target.hostname.toLowerCase())) {
      reject(new Error(`安全拦截：拒绝访问非 GitHub 白名单域名 (${target.hostname})`));
      return;
    }

    const reqHeaders = {
      'User-Agent': 'Antigravity-Hakimi-Windows',
      Accept: accept || 'application/vnd.github+json',
    };

    const handleResponse = (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && maxRedirects > 0) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, target);
        } catch {
          reject(new Error('重定向地址无效'));
          return;
        }
        if (nextUrl.protocol !== 'https:' || !ALLOWED_GH_HOSTS.has(nextUrl.hostname.toLowerCase())) {
          reject(new Error(`安全拦截：重定向目标不在 GitHub 白名单内 (${nextUrl.hostname})`));
          return;
        }
        httpsGetGithubJson(nextUrl.toString(), { proxyUrl, timeoutMs, maxRedirects: maxRedirects - 1, accept })
          .then(resolve, reject);
        return;
      }
      const chunks = [];
      let total = 0;
      const MAX_BYTES = 2 * 1024 * 1024;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_BYTES) {
          res.destroy();
          reject(new Error('响应体积超过限制'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ statusCode: code, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    };

    const effectiveProxy = String(proxyUrl || '').trim();
    if (effectiveProxy) {
      let pu;
      try {
        pu = new URL(effectiveProxy);
      } catch {
        reject(new Error('代理地址格式无效，未发起直连'));
        return;
      }
      if (pu.protocol !== 'http:') {
        reject(new Error(`GitHub 检查器当前仅支持无认证 HTTP 代理，不支持 ${pu.protocol}（未降级直连）`));
        return;
      }
      if (pu.username || pu.password) {
        reject(new Error('安全策略：不支持含明文账号密码的代理地址'));
        return;
      }

      const port = Number(target.port) || 443;
      const connectReq = http.request({
        host: pu.hostname,
        port: Number(pu.port) || 80,
        method: 'CONNECT',
        path: `${target.hostname}:${port}`,
        timeout: timeoutMs,
      });
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`));
          return;
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname });
        const req = https.request(
          {
            host: target.hostname,
            port,
            path: target.pathname + target.search,
            method: 'GET',
            headers: reqHeaders,
            createConnection: () => tlsSocket,
            timeout: timeoutMs,
          },
          handleResponse
        );
        req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
        req.on('error', reject);
        req.end();
      });
      connectReq.on('timeout', () => { connectReq.destroy(); reject(new Error('代理连接超时')); });
      connectReq.on('error', (e) => reject(new Error(`代理连接失败：${e.message || e}`)));
      connectReq.end();
      return;
    }

    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: 'GET',
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      handleResponse
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.on('error', reject);
    req.end();
  });
}

function validateSafeGithubPageUrl(rawUrl, expectedRepo) {
  const repo = String(expectedRepo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return '';
  const fallback = `https://github.com/${repo}/releases`;
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.search || u.hash) {
      return fallback;
    }
    const p = u.pathname;
    const pLower = p.toLowerCase();
    const repoPrefix = `/${repo.toLowerCase()}`;
    // 严格限定仅放行该仓库主页、Release 网页或 Commit 网页，显式拒绝 /releases/download/ 附件与 .patch/.diff（P1-E）
    const isRepoHome = pLower === repoPrefix || pLower === `${repoPrefix}/`;
    const isReleasesHome = pLower === `${repoPrefix}/releases`;
    const isReleaseTagPage =
      pLower.startsWith(`${repoPrefix}/releases/tag/`) &&
      !/[?#]/.test(p) &&
      !pLower.includes('/download/') &&
      !/\.(?:patch|diff)$/i.test(p);
    const isCommitPage = new RegExp(`^/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/commit/[0-9a-f]{7,40}$`, 'i').test(p);
    if (isRepoHome || isReleasesHome || isReleaseTagPage || isCommitPage) {
      return u.toString();
    }
  } catch {}
  return fallback;
}

function decodeXmlEntities(raw) {
  return String(raw || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d{1,6});/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function extractSimpleXmlTag(segment, tagName) {
  const src = String(segment || '');
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf(openToken, pos);
    if (start < 0) return '';
    const nextCh = src[start + openToken.length];
    if (nextCh !== '>' && nextCh !== ' ' && nextCh !== '\t' && nextCh !== '\r' && nextCh !== '\n') {
      pos = start + openToken.length;
      continue;
    }
    const gt = src.indexOf('>', start + openToken.length);
    if (gt < 0) return '';
    const end = src.indexOf(closeToken, gt + 1);
    if (end < 0) return '';
    return src.slice(gt + 1, end);
  }
  return '';
}

function extractFirstEntryBlock(xml) {
  const src = String(xml || '');
  const start = src.indexOf('<entry');
  if (start < 0) return { feedHead: src, entry: '' };
  const gt = src.indexOf('>', start + 6);
  const end = gt >= 0 ? src.indexOf('</entry>', gt + 1) : -1;
  if (gt < 0 || end < 0) return { feedHead: src.slice(0, start), entry: '' };
  return {
    feedHead: src.slice(0, start),
    entry: src.slice(gt + 1, end),
  };
}

function extractAlternateHref(segment) {
  const src = String(segment || '');
  let pos = 0;
  let fallbackHref = '';
  while (pos < src.length) {
    const start = src.indexOf('<link', pos);
    if (start < 0) break;
    const gt = src.indexOf('>', start + 5);
    if (gt < 0) break;
    const tag = src.slice(start, gt + 1);
    pos = gt + 1;
    const hm = tag.match(/\bhref="([^"]+)"/i) || tag.match(/\bhref='([^']+)'/i);
    if (!hm) continue;
    const href = decodeXmlEntities(hm[1].trim());
    if (/\brel=["']alternate["']/i.test(tag)) return href;
    if (!fallbackHref) fallbackHref = href;
  }
  return fallbackHref;
}

/**
 * 当 api.github.com 遭遇共享代理 IP 未认证限流（HTTP 403 / 429）时，
 * 自动回退至 github.com 原生 Atom 订阅源（无 60 次/小时 IP 限流，严格锁定白名单域名与网页 URL 校验）。
 */
async function checkGithubUpdatesViaAtom(repo, { proxyUrl = '', branchHint = '', skipReleases = false } = {}) {
  const atomAccept = 'application/atom+xml, application/xml, text/xml, */*';
  if (!skipReleases) {
    const relAtom = await httpsGetGithubJson(`https://github.com/${repo}/releases.atom`, {
      proxyUrl,
      accept: atomAccept,
    });
    if (relAtom.statusCode === 200) {
      const { entry } = extractFirstEntryBlock(relAtom.body);
      if (entry) {
        const href = extractAlternateHref(entry);
        const tagMatch = href.match(/\/releases\/tag\/([^/?#]+)/i);
        const decodedTag = tagMatch ? decodeURIComponent(tagMatch[1]).trim() : '';
        const title = decodeXmlEntities(extractSimpleXmlTag(entry, 'title')).replace(/\s+/g, ' ').trim().slice(0, 120);
        const remoteTag = decodedTag || title;
        if (remoteTag) {
          const pageUrl = validateSafeGithubPageUrl(href, repo);
          return {
            ok: true,
            configured: true,
            repo,
            kind: 'release',
            remoteTag,
            title: title || remoteTag,
            notes: '',
            publishedAt: extractSimpleXmlTag(entry, 'updated').trim(),
            htmlUrl: pageUrl,
            releaseUrl: pageUrl,
          };
        }
      }
    }
  }

  const commitsUrl = branchHint
    ? `https://github.com/${repo}/commits/${encodeURIComponent(branchHint)}.atom`
    : `https://github.com/${repo}/commits.atom`;
  const comAtom = await httpsGetGithubJson(commitsUrl, { proxyUrl, accept: atomAccept });
  if (comAtom.statusCode !== 200) {
    return {
      ok: false,
      configured: true,
      repo,
      reason: `GitHub API 限流且网页订阅源返回 HTTP ${comAtom.statusCode}`,
    };
  }
  const { feedHead, entry } = extractFirstEntryBlock(comAtom.body);
  if (!entry) {
    return { ok: false, configured: true, repo, reason: '仓库尚无公开提交记录' };
  }

  let branch = branchHint;
  if (!branch) {
    const feedId = decodeXmlEntities(extractSimpleXmlTag(feedHead, 'id')).trim();
    const idBranch = feedId.match(/\/commits\/([^/?#<]+)/i);
    if (idBranch) {
      branch = decodeURIComponent(idBranch[1]).trim();
    } else {
      const feedTitle = decodeXmlEntities(extractSimpleXmlTag(feedHead, 'title')).trim();
      const idx = feedTitle.lastIndexOf(':');
      if (idx >= 0 && idx + 1 < feedTitle.length) {
        branch = feedTitle.slice(idx + 1).trim();
      }
    }
  }
  if (!branch) branch = 'main';

  const href = extractAlternateHref(entry);
  const entryId = extractSimpleXmlTag(entry, 'id').trim();
  const shaMatch = href.match(/\/commit\/([0-9a-f]{7,40})(?:$|[/?#])/i) || entryId.match(/Commit\/([0-9a-f]{7,40})/i);
  const sha = shaMatch ? shaMatch[1].slice(0, 12) : '';
  const title = decodeXmlEntities(extractSimpleXmlTag(entry, 'title')).replace(/\s+/g, ' ').trim().slice(0, 120);
  const pageUrl = validateSafeGithubPageUrl(href, repo);

  return {
    ok: true,
    configured: true,
    repo,
    kind: 'commit',
    branch,
    sha,
    remoteTag: sha ? `${branch}@${sha}` : branch,
    title: title || `${branch} 最新提交`,
    notes: '',
    publishedAt: extractSimpleXmlTag(entry, 'updated').trim(),
    htmlUrl: pageUrl,
    releaseUrl: pageUrl,
  };
}

/**
 * 只读查询 GitHub 仓库最新 Release（无 Release 时自动查默认分支最新提交），返回安全网页链接
 */
async function checkGithubUpdates({ githubRepo, proxyUrl = '' }) {
  const repo = String(githubRepo || '').trim();
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { ok: false, configured: false, reason: '未配置有效的 GitHub 仓库（格式如 owner/antigravity-hakimi-windows）' };
  }

  try {
    const relRes = await httpsGetGithubJson(`https://api.github.com/repos/${repo}/releases/latest`, { proxyUrl });
    if (relRes.statusCode === 200) {
      const data = JSON.parse(relRes.body);
      const remoteTag = String(data.tag_name || '').trim();
      const pageUrl = validateSafeGithubPageUrl(data.html_url, repo);
      return {
        ok: true,
        configured: true,
        repo,
        kind: 'release',
        remoteTag,
        title: String(data.name || remoteTag).slice(0, 120),
        notes: String(data.body || '').slice(0, 400),
        publishedAt: String(data.published_at || ''),
        htmlUrl: pageUrl,
        releaseUrl: pageUrl,
      };
    }
    if (relRes.statusCode === 403 || relRes.statusCode === 429) {
      return await checkGithubUpdatesViaAtom(repo, { proxyUrl, skipReleases: false });
    }

    const repoRes = await httpsGetGithubJson(`https://api.github.com/repos/${repo}`, { proxyUrl });
    if (repoRes.statusCode === 403 || repoRes.statusCode === 429) {
      return await checkGithubUpdatesViaAtom(repo, { proxyUrl, skipReleases: relRes.statusCode === 404 });
    }
    if (repoRes.statusCode !== 200) {
      return { ok: false, configured: true, repo, reason: `GitHub API 返回 HTTP ${repoRes.statusCode}` };
    }
    const repoInfo = JSON.parse(repoRes.body);
    const branch = String(repoInfo.default_branch || 'main');
    const commitRes = await httpsGetGithubJson(
      `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
      { proxyUrl }
    );
    if (commitRes.statusCode === 403 || commitRes.statusCode === 429) {
      return await checkGithubUpdatesViaAtom(repo, {
        proxyUrl,
        branchHint: branch,
        skipReleases: relRes.statusCode === 404,
      });
    }
    if (commitRes.statusCode !== 200) {
      return { ok: false, configured: true, repo, reason: `读取分支提交失败 (HTTP ${commitRes.statusCode})` };
    }
    const cData = JSON.parse(commitRes.body);
    const sha = String(cData.sha || '').slice(0, 12);
    const title = String(cData.commit?.message || '').split(/\r?\n/)[0].slice(0, 120);
    const pageUrl = validateSafeGithubPageUrl(cData.html_url, repo);
    return {
      ok: true,
      configured: true,
      repo,
      kind: 'commit',
      branch,
      sha,
      remoteTag: `${branch}@${sha}`,
      title: title || `${branch} 最新提交`,
      notes: '',
      publishedAt: String(cData.commit?.committer?.date || ''),
      htmlUrl: pageUrl,
      releaseUrl: pageUrl,
    };
  } catch (e) {
    return { ok: false, configured: true, repo, reason: `连接 GitHub 失败：${(e && e.message) || e}` };
  }
}

module.exports = {
  compareSemver,
  checkOfficialCompatibility,
  checkGithubUpdates,
  validateSafeGithubPageUrl,
};
