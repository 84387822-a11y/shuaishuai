'use strict';

/**
 * 版本检测：对比 GitHub Releases 上的最新版本与当前版本。
 * 只读取公开信息，不上传任何数据；网络不可用或限流时返回失败原因。
 */

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { HttpError, findBin, DATA_DIR } = require('../lib/util');

const OWNER = '84387822-a11y';
const REPO = 'shuaishuai-nas';
// fnOS 应用名（appcenter-cli 用它 stop/start 应用）
const APPNAME = 'shuaishuai';
const RELEASES_URL = `https://github.com/${OWNER}/${REPO}/releases`;
const API_URLS = [
  `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`,
  `https://api.github.com/repos/${OWNER}/${REPO}/releases?per_page=1`,
];

let cache = { ts: 0, data: null };
const TTL = 10 * 60 * 1000;

function currentVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    return String(pkg.version || '');
  } catch {
    return '';
  }
}

/** 去掉前缀 v/V，只比较数字段。 */
function normalize(v) {
  return String(v || '').trim().replace(/^[vV]/, '');
}

function isNewer(latest, current) {
  const a = normalize(latest).split('.').map((n) => Number(n) || 0);
  const b = normalize(current).split('.').map((n) => Number(n) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/** 兜底 1：跟随 /releases/latest 的跳转拿 tag。 */
async function fetchViaRedirect() {
  const url = `${RELEASES_URL}/latest`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ShuaiShuaiNAS-Updater/1.0' },
    redirect: 'manual',
  });
  const location = res.headers.get('location') || '';
  const m = /\/releases\/tag\/([^/?#]+)/.exec(location) || /\/tag\/([^/?#]+)/.exec(location);
  if (!m) return null;
  const tag = decodeURIComponent(m[1]);
  return { tag, name: tag, url: `${RELEASES_URL}/tag/${m[1]}`, published_at: '', notes: '' };
}

/** 兜底 2：解析 Releases 页面里的第一个 tag 链接。 */
async function fetchViaHtml() {
  const res = await fetch(RELEASES_URL, { headers: { 'User-Agent': 'ShuaiShuaiNAS-Updater/1.0' } });
  if (!res.ok) return null;
  const html = await res.text();
  const m = /\/releases\/tag\/([^"'?#<>\s]+)/.exec(html);
  if (!m) return null;
  const tag = decodeURIComponent(m[1]);
  return { tag, name: tag, url: `${RELEASES_URL}/tag/${m[1]}`, published_at: '', notes: '' };
}

async function fetchLatest() {
  let lastErr = '';
  for (const url of API_URLS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'ShuaiShuaiNAS-Updater/1.0', Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      const json = await res.json();
      const rel = Array.isArray(json) ? json[0] : json;
      if (!rel || !rel.tag_name) {
        lastErr = '返回数据缺少 tag_name';
        continue;
      }
      return {
        tag: rel.tag_name,
        name: rel.name || rel.tag_name,
        url: rel.html_url || RELEASES_URL,
        published_at: rel.published_at || '',
        notes: String(rel.body || '').slice(0, 800),
      };
    } catch (err) {
      lastErr = err && err.name === 'AbortError' ? '请求超时' : (err.message || '网络错误');
    } finally {
      clearTimeout(timer);
    }
  }
  // API 不可用（常见是限流 403）时，改用页面兜底
  for (const fallback of [fetchViaRedirect, fetchViaHtml]) {
    try {
      const rel = await fallback();
      if (rel) return rel;
    } catch { /* 继续下一个兜底 */ }
  }

  throw new HttpError(502, '无法获取最新版本：' + (lastErr || '未知错误'));
}

async function check(ctx) {
  const force = ctx && ctx.query && String(ctx.query.get('refresh') || '') === '1';
  const current = currentVersion();

  if (!force && cache.data && Date.now() - cache.ts < TTL) {
    return { ...cache.data, cached: true };
  }

  try {
    const latest = await fetchLatest();
    const data = {
      current,
      latest: normalize(latest.tag),
      hasUpdate: isNewer(latest.tag, current),
      release: latest,
      releases_url: RELEASES_URL,
      checked_at: new Date().toISOString(),
    };
    cache = { ts: Date.now(), data };
    return { ...data, cached: false };
  } catch (err) {
    // 网络失败也返回当前版本与链接，前端仍可跳转 Releases 页
    return {
      current,
      latest: '',
      hasUpdate: false,
      error: err.message || '无法获取最新版本',
      releases_url: RELEASES_URL,
      checked_at: new Date().toISOString(),
      cached: false,
    };
  }
}

/* ------------------------------------------------------------------ */
/* 自动更新：下载最新 fpk → 后台 install-fpk → 查询安装状态            */
/* ------------------------------------------------------------------ */

const UPDATE_DIR = path.join(DATA_DIR, 'update');
const UPDATE_LOG = path.join(UPDATE_DIR, 'install.log');
const UPDATE_STATE = path.join(UPDATE_DIR, 'state.json');

const MIRRORS = [
  (url) => url,
  (url) => 'https://ghproxy.net/' + url,
  (url) => 'https://ghfast.top/' + url,
];

function platformTag() {
  return process.arch === 'arm64' ? 'arm' : 'x86';
}

function assetUrl(version) {
  const v = normalize(version);
  return `https://github.com/${OWNER}/${REPO}/releases/download/v${v}/shuaishuai_${v}_${platformTag()}.fpk`;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(UPDATE_STATE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function logTail(max = 2000) {
  try {
    const text = fs.readFileSync(UPDATE_LOG, 'utf8');
    return text.slice(-max);
  } catch {
    return '';
  }
}

/** 读取官方发布里的 SHA256SUMS.txt（优先直连 GitHub，不通时走镜像作为传输备份）。 */
async function fetchChecksum(version) {
  const v = normalize(version);
  const direct = 'https://github.com/' + OWNER + '/' + REPO + '/releases/download/v' + v + '/SHA256SUMS.txt';
  const sources = [direct, 'https://ghproxy.net/' + direct, 'https://ghfast.top/' + direct];
  let lastErr = '';
  for (const target of sources) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(target, {
        signal: controller.signal,
        headers: { 'User-Agent': 'ShuaiShuaiNAS-Updater/1.0' },
        redirect: 'follow',
      });
      if (!res.ok) {
        lastErr = 'HTTP ' + res.status;
        continue;
      }
      return await res.text();
    } catch (err) {
      lastErr = err && err.name === 'AbortError' ? '请求超时' : (err.message || '网络错误');
    } finally {
      clearTimeout(timer);
    }
  }
  throw new HttpError(502, '无法获取官方校验和（SHA256SUMS.txt）：' + (lastErr || '未知错误'));
}

/** 从 SHA256SUMS.txt 文本里查某个文件的 sha256；找不到返回 null。 */
function expectedSha256(text, fileName) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?([^\n]+)$/.exec(line.trim());
    if (m && m[2].trim() === fileName) return m[1].toLowerCase();
  }
  return null;
}

async function downloadFpk(version) {
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const file = path.join(UPDATE_DIR, `shuaishuai_${normalize(version)}_${platformTag()}.fpk`);
  const url = assetUrl(version);
  let lastErr = '';

  for (const rewrite of MIRRORS) {
    const target = rewrite(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);
    try {
      const res = await fetch(target, {
        signal: controller.signal,
        headers: { 'User-Agent': 'ShuaiShuaiNAS-Updater/1.0' },
        redirect: 'follow',
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      // 基本校验：太小或 HTML 页面说明没下到真包
      if (buf.length < 100 * 1024) {
        lastErr = `文件过小（${buf.length} 字节）`;
        continue;
      }
      if (buf.subarray(0, 15).toString('utf8').includes('<!DOCTYPE') || buf.subarray(0, 5).toString() === '<html') {
        lastErr = '下载到的是网页而不是安装包';
        continue;
      }
      // 完整性校验：用官方发布里的 SHA256SUMS 校验包 SHA-256，
      // 防止镜像投毒或传输损坏；校验不过则中止自动更新（宁可手动装）。
      const expectHash = expectedSha256(await fetchChecksum(version), path.basename(file));
      if (!expectHash) {
        throw new HttpError(502, '发布里缺少 ' + path.basename(file) + ' 的校验记录，为避免安装被篡改的包，已中止自动更新，请到 Releases 手动安装。');
      }
      const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualHash !== expectHash) {
        throw new HttpError(502, '包校验失败（SHA256 不匹配）。已中止自动更新，请到 Releases 手动安装。');
      }
      fs.writeFileSync(file, buf);
      return { file, url: target, size: buf.length, sha256: actualHash };
    } catch (err) {
      lastErr = err && err.name === 'AbortError' ? '下载超时' : (err.message || '网络错误');
    } finally {
      clearTimeout(timer);
    }
  }

  throw new HttpError(502, '下载安装包失败：' + (lastErr || '未知错误'));
}

/** 后台执行安装：升级会重启本应用，所以必须脱离当前进程。 */
function spawnInstall(file) {
  const bin = findBin('appcenter-cli');
  if (!bin) {
    throw new HttpError(501, '本机没有 appcenter-cli，无法自动安装。安装包已下载到 ' + file + '，可在 fnOS 应用中心手动安装。');
  }
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  fs.writeFileSync(UPDATE_LOG, '', 'utf8');

  fs.writeFileSync(UPDATE_STATE, JSON.stringify({
    started_at: new Date().toISOString(),
    file,
    from_version: currentVersion(),
    log: UPDATE_LOG,
  }, null, 2), 'utf8');

  // 关键：安装「本应用」时，应用中心会先停止本应用，而停应用很可能按 cgroup/进程组
  // 杀掉全部子进程。detached 只能脱离终端与父进程信号，脱离不了 cgroup，
  // 于是安装进程会被自己触发的「停止应用」杀掉，表现为永远卡在「正在安装」。
  //
  // 因此优先用 systemd-run 在独立的 transient unit 里执行安装，彻底脱离应用 cgroup。
  const systemdRun = findBin('systemd-run');
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (systemdRun && isRoot) {
    const script = path.join(UPDATE_DIR, 'install.sh');
    const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    try {
      // 安装成功后必须重启应用：appcenter-cli install-fpk 只替换磁盘上的文件，
      // 正在运行的服务还是旧版本，不重启就会一直显示旧版本号（看起来像卡住）。
      fs.writeFileSync(script, [
        '#!/bin/sh',
        `"${bin}" install-fpk ${q(file)} >> ${q(UPDATE_LOG)} 2>&1`,
        'code=$?',
        'if [ "$code" -eq 0 ]; then',
        '  sleep 1',
        `  echo "--- 安装成功，正在重启应用 ---" >> ${q(UPDATE_LOG)}`,
        `  "${bin}" stop ${APPNAME} >> ${q(UPDATE_LOG)} 2>&1`,
        '  sleep 1',
        `  "${bin}" start ${APPNAME} >> ${q(UPDATE_LOG)} 2>&1`,
        'fi',
        `echo "EXIT:$code" >> ${q(UPDATE_LOG)}`,
      ].join('\n') + '\n', { mode: 0o755 });
      const child = spawn(systemdRun, [
        `--unit=shuaishuai-selfupdate-${Date.now()}`,
        '--collect',
        '--no-block',
        '/bin/sh', script,
      ], { detached: true, stdio: 'ignore' });
      child.on('error', () => { /* 交给下面的兜底逻辑不可行，直接提示手动安装 */ });
      child.unref();
      return;
    } catch {
      /* 退回 detached spawn */
    }
  }

  // 兜底：直接 detached 执行（在部分环境仍可能被 cgroup 连带杀掉）
  // 直接以数组参数执行 appcenter-cli（不经过 shell，去掉命令注入面），
  // 并把 stdout/stderr 重定向到日志；退出码由 exit 事件补写 EXIT:code。
  const fd = fs.openSync(UPDATE_LOG, 'a');
  const timer = setTimeout(() => {
    let child;
    try {
      child = spawn(bin, ['install-fpk', file], { detached: true, stdio: ['ignore', fd, fd] });
    } catch (err) {
      try { fs.appendFileSync(UPDATE_LOG, 'EXIT:-1\n', 'utf8'); } catch (e) {}
      return;
    }
    child.unref();
    child.on('error', () => {
      try { fs.appendFileSync(UPDATE_LOG, 'EXIT:-1\n', 'utf8'); } catch (e) {}
    });
    child.on('exit', (code) => {
      try { fs.appendFileSync(UPDATE_LOG, 'EXIT:' + (code == null ? '?' : code) + '\n', 'utf8'); } catch (e) {}
      // 兜底路径同样要在安装成功后重启应用，否则文件换了但进程还是旧版本
      if (code === 0) {
        try { fs.appendFileSync(UPDATE_LOG, '--- 安装成功，正在重启应用 ---\n', 'utf8'); } catch (e) {}
        setTimeout(() => {
          try {
            const r1 = spawn(bin, ['stop', APPNAME], { detached: true, stdio: 'ignore' });
            r1.on('error', () => {});
            r1.unref();
            setTimeout(() => {
              try {
                const r2 = spawn(bin, ['start', APPNAME], { detached: true, stdio: 'ignore' });
                r2.on('error', () => {});
                r2.unref();
              } catch (e) {}
            }, 1500);
          } catch (e) {}
        }, 1500);
      }
    });
  }, 2000);
  timer.unref();
}

async function install(ctx) {
  // 本应用以非 root（包用户）运行：appcenter-cli install-fpk 需要 root，
  // 因此不再在应用内自动安装。这里只做版本检查，并引导到 Releases 手动下载。
  const latest = await fetchLatest();
  const current = currentVersion();
  if (!isNewer(latest.tag, current)) {
    return { started: false, current, latest: normalize(latest.tag), message: '当前已是最新版本' };
  }

  return {
    started: false,
    current,
    target: normalize(latest.tag),
    releases: RELEASES_URL,
    message: `发现新版本 v${normalize(latest.tag)}。本工具以非 root 运行，不支持自动安装，请到 GitHub Releases 下载 .fpk 后到应用中心手动安装。`,
  };
}

/** 查询安装进度：对比版本号 + 读取安装日志。 */
function status() {
  const state = readState();
  const current = currentVersion();
  const from = state.from_version || '';
  const done = Boolean(from) && current !== from;
  const log = logTail();
  const exitMatch = /EXIT:(\d+)/.exec(log);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  // 日志显示 appcenter-cli 已成功安装（EXIT:0 + is installed），但应用还没重启，
  // 此时版本号不会变，需要明确告知「已安装，待重启生效」而不是「未完成」。
  const installed = !done && exitCode === 0 && /is installed/i.test(log);
  const restarting = installed && /正在重启应用/.test(log);

  return {
    running: Boolean(state.started_at) && !done && exitCode === null,
    done,
    installed,
    restarting,
    current,
    from,
    exit_code: exitCode,
    log,
    file: state.file || '',
    started_at: state.started_at || '',
  };
}

module.exports = [
  ['GET', '/api/update/check', check],
  ['POST', '/api/update/install', install],
  ['GET', '/api/update/status', status],
];
