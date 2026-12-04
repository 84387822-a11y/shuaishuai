#!/usr/bin/env node
'use strict';

/**
 * NAS助手 —— 单文件 HTTP 服务入口（零第三方依赖）。
 *
 * 设计目标：
 * - 一个 node 进程即可跑，天然适配 fnOS 的 nodejs_v22 运行时与 Docker。
 * - 所有能力都是「本地只读扫描 + 模板生成」，不内置任何资源、音源或索引。
 * - 默认仅对局域网开放；设置 SS_PASSWORD 后所有接口需要登录。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { HttpError, allowedRoots, DATA_DIR, ROOTS, int } = require('./lib/util');
const auth = require('./lib/auth');
const logger = require('./lib/logger');
const access = require('./lib/access-log');
const routes = require('./routes');

const PKG = require('../package.json');
const PORT = Number(process.env.SS_PORT || 8620);
const HOST = process.env.SS_HOST || '0.0.0.0';
// 桌面网关模式（fnOS `type:iframe` + `gatewaySocket`）：
// SS_SOCKETS 是多个 unix socket 路径（冒号分隔）——fnOS 网关到底在哪找 socket 不定，
// 所以在候选位置都建一个，兜底保证命中。SS_SOCKET 是单个的兼容写法。
// SS_BASE 是网关前缀，请求会带此前缀进来，先剥掉再路由。
const SOCKET = process.env.SS_SOCKET || '';
const SOCKET_LIST = String(process.env.SS_SOCKETS || SOCKET).split(':').map((s) => s.trim()).filter(Boolean);
const BASE_PREFIX = String(process.env.SS_BASE || '').replace(/[\/]+$/g, '').trim();
// 桌面网关前缀：fnOS 按应用的 appname 路由（如 /app/shuaishuai.nas）。
// 兼容 SS_BASE 与 /app/<appname> 及旧写法的 /app/shuaishuai，命中哪个就剥哪个。
const GATEWAY_PREFIXES = [...new Set(['/app/shuaishuai.nas', '/app/shuaishuai', BASE_PREFIX].filter(Boolean))];
const WEB_DIR = path.join(__dirname, '..', 'web');
const MAX_BODY = 4 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/* ------------------------------------------------------------------ */
/* 响应工具                                                            */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

/** 网关基址的 HTML 注入：让前端能用相对路径，也能在 JS 里读到 app-base。 */
function htmlWithBase(html) {
  // BASE 为空（TCP/Docker 直连）用 '/'；有前缀则用它（带结尾斜杠，保证相对解析正确）
  const base = BASE_PREFIX ? `${BASE_PREFIX}/` : '/';
  if (/<base /i.test(html) || /name=["']app-base/.test(html)) return html;
  const tag = `\n  <base href="${base}">\n  <meta name="app-base" content="${base}">`;
  return html.replace(/<head>/i, (m) => m + tag);
}

function sendDownload(res, { filename, content, mime = 'text/plain; charset=utf-8' }) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const asciiName = String(filename || 'download.txt').replace(/[^\x20-\x7e]/g, '_');
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': body.length,
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, '请求体过大（上限 4MB）'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      const type = String(req.headers['content-type'] || '');
      try {
        if (type.includes('application/x-www-form-urlencoded')) {
          const out = {};
          for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
          return resolve(out);
        }
        const parsed = JSON.parse(raw);
        return resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        return reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* 静态资源                                                            */
/* ------------------------------------------------------------------ */

function serveStatic(req, res, pathname) {
  let rel;
  if (pathname === '/') rel = 'index.html';
  else if (pathname === '/login') rel = 'login.html';
  else rel = pathname.replace(/^\/+/, '');
  const full = path.resolve(WEB_DIR, rel);

  if (!full.startsWith(path.resolve(WEB_DIR) + path.sep)) {
    return sendText(res, 403, '403 Forbidden');
  }
  if (pathname === '/' && !auth.isAuthed(req)) {
    res.writeHead(302, { Location: `${BASE_PREFIX}/login` });
    return res.end();
  }
  if (pathname === '/login' && auth.isAuthed(req)) {
    res.writeHead(302, { Location: `${BASE_PREFIX}/` });
    return res.end();
  }

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) {
      if (pathname !== '/' && !path.extname(pathname)) {
        // 前端使用 hash 路由，未匹配到的无扩展名路径退回首页
        return serveStatic(req, res, '/');
      }
      return sendText(res, 404, '404 Not Found');
    }
    const ext = path.extname(full).toLowerCase();

    // HTML 注入网关基址：让前端相对路径在网关前缀下也能正确解析
    if (ext === '.html') {
      const body = Buffer.from(htmlWithBase(fs.readFileSync(full, 'utf8')), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:;",
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    }

    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': rel === 'index.html' ? 'no-store' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  });
}

/* ------------------------------------------------------------------ */
/* API 分发                                                            */
/* ------------------------------------------------------------------ */

function matchRoute(method, pathname) {
  const m = method === 'HEAD' ? 'GET' : method;
  return routes.find((r) => r.method === m && r.path === pathname) || null;
}

async function handleApi(req, res, pathname, query) {
  // CSRF 防护：/api/* 写操作优先校验自定义头 X-SS-CSRF（跨站请求无法静默携带自定义头，
  // 且不受反向代理/桌面网关下 Origin 与 Host 不一致的影响）。
  // 无该头时回退到 Origin/Host 同源校验，拦截传统表单跨站提交。
  // CSRF 防护（多层，按可信度排序）：
  //  1) 自定义头 X-SS-CSRF:1 —— 跨站请求无法静默携带自定义头，最可靠；
  //  2) 浏览器 Sec-Fetch-Site：same-origin / same-site / none 放行，cross-site 拦截；
  //     反代、域名、外网访问下都比 Origin/Host 对比可靠；
  //  3) 桌面网关（fnOS 内嵌）放行——请求只经 fnOS 桌面会话可达；
  //  4) 以上都没有时，才用 Origin 与 Host 对比兜底。
  const gatewayMode = Boolean(BASE_PREFIX) || SOCKET_LIST.length > 0;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const csrfHeader = String(req.headers['x-ss-csrf'] || '') === '1';
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const sameSiteOk = site === 'same-origin' || site === 'same-site' || site === 'none';
    const crossSite = site === 'cross-site';
    if (!csrfHeader && !sameSiteOk && !gatewayMode) {
      if (crossSite) {
        return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
      }
      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin && host) {
        let parsed = null;
        try {
          parsed = new URL(origin);
        } catch {
          parsed = null;
        }
        if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host !== host) {
          return sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
        }
      }
    }
  }
  // 登录相关接口不要求已登录
  if (pathname === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    const result = auth.login(req, res, String(body.password || ''));
    if (!result.ok) {
      // 统一 400ms 延迟，降低暴力破解速度
      await new Promise((r) => setTimeout(r, 400));
    }
    return sendJson(res, result.status, { ok: result.ok, error: result.ok ? undefined : result.message });
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    auth.logout(res);
    return sendJson(res, 200, { ok: true });
  }
  // 健康检查给容器探针使用，不泄露任何业务信息
  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, uptime: Math.floor(process.uptime()), version: PKG.version });
  }

  if (!auth.isAuthed(req)) {
    return sendJson(res, 401, { ok: false, error: '需要登录', needLogin: true });
  }

  if (pathname === '/api/session' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      data: { authEnabled: auth.enabled(), version: PKG.version },
    });
  }

  const route = matchRoute(req.method, pathname);
  if (!route) return sendJson(res, 404, { ok: false, error: '接口不存在' });

  let body = {};
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    body = await readBody(req);
  }

  const ctx = {
    body,
    query,
    req,
    res,
    ip: clientIp(req),
    userAgent: req.headers['user-agent'] || '',
  };

  const data = await route.handler(ctx);

  // 处理器直接写了响应（音频流、下载等）
  if (res.writableEnded || res.headersSent) return;

  if (data && typeof data === 'object' && data.__download) {
    return sendDownload(res, data.__download);
  }
  return sendJson(res, 200, { ok: true, data });
}

/* ------------------------------------------------------------------ */
/* 服务启动                                                            */
/* ------------------------------------------------------------------ */

function handleRequest(req, res) {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendText(res, 400, '400 Bad Request');
  }

  res.on('finish', () => {
    const ms = Date.now() - started;
    if (process.env.SS_LOG !== '0') {
      console.log(`${req.method} ${url.pathname} ${res.statusCode} ${ms}ms`);
    }
    logger.write(`${req.method} ${url.pathname} ${res.statusCode} ${ms}ms`);
    // P1 访问日志：先剥掉网关前缀（/app/shuaishuai...），否则自我轮询会被当成普通访问刷屏
    let p = url.pathname;
    for (const pre of GATEWAY_PREFIXES) {
      if (p === pre) { p = '/'; break; }
      if (p.startsWith(`${pre}/`)) { p = p.slice(pre.length); break; }
    }
    // 记录页面与 API 访问；跳过静态资源与自身的 /api/access/*，避免刷屏/自我记录
    const staticRe = /\.(js|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot)(\?.*)?$/i;
    const isStatic = staticRe.test(p) && !p.startsWith('/api/');
    if (!isStatic && !p.startsWith('/api/access')) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      const ip = (fwd[0] || req.socket.remoteAddress || '').slice(0, 64);
      access.record({
        t: started,
        method: req.method,
        path: p,
        status: res.statusCode,
        ms,
        ip,
        ua: String(req.headers['user-agent'] || '').slice(0, 160),
      });
    }
  });

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, '400 Bad Request');
  }

  // 桌面网关：请求带网关前缀（如 /app/shuaishuai.nas/...），先剥掉，后续按无前缀路由
  for (const pre of GATEWAY_PREFIXES) {
    if (pathname === pre) { pathname = '/'; break; }
    if (pathname.startsWith(`${pre}/`)) { pathname = pathname.slice(pre.length); break; }
  }

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname, url.searchParams).catch((err) => {
      if (res.writableEnded) return;
      if (err instanceof HttpError) {
        logger.write(`WARN ${req.method} ${pathname} ${err.status} ${err.message}`);
        return sendJson(res, err.status, { ok: false, error: err.message, detail: err.detail });
      }
      console.error('[api error]', err);
      logger.write(`ERROR ${req.method} ${pathname} 500 ${err.message}`);
      return sendJson(res, 500, { ok: false, error: '服务器内部错误', detail: err.message });
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(res, 405, '405 Method Not Allowed');
  }
  serveStatic(req, res, pathname);
}

const server = http.createServer(handleRequest);
let tcpServer = null; // 桌面网关模式下 127.0.0.1:PORT 的兜底监听

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[启动失败] 端口 ${PORT} 已被占用，请用 SS_PORT 指定其他端口。`);
    process.exit(1);
  }
  console.error('[启动失败]', err);
  process.exit(1);
});

function onListen() {
  const roots = allowedRoots();
  const listeners = SOCKET_LIST.length
    ? `unix sockets: ${SOCKET_LIST.join(', ')}（桌面网关）`
    : `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  const lines = [
    '',
    '  NAS助手  v' + PKG.version,
    '  ------------------------------------------',
    `  监听 : ${listeners}${BASE_PREFIX ? `  网关前缀 ${BASE_PREFIX}` : ''}`,
    `  授权目录 : ${roots.join('  ') || '（无）'}`,
    `  数据目录 : ${DATA_DIR}`,
    `  访问密码 : ${auth.enabled() ? '已开启' : '未设置（仅建议在内网使用）'}`,
    `  运行平台 : ${process.platform} / node ${process.version}`,
    '',
  ];
  console.log(lines.join('\n'));
  logger.write(`启动 v${PKG.version} · platform=${process.platform} · port=${SOCKET_LIST.length ? SOCKET_LIST.join('|') : PORT} · roots=${ROOTS.length}`);
  if (ROOTS.length === 0) console.warn('[警告] 没有可用的授权目录，文件类功能会全部被拒绝。');
}

const socketServers = [];

// 流量计费：计时器由 billing 模块自管（require 时按配置自动启停，关闭时真正停止以省资源）
require('./routes/billing');

if (SOCKET_LIST.length) {
  // 桌面网关模式：在多个候选位置各建一个 unix socket（fnOS 网关到底在哪找不定，全建兜底），
  // 再监听 127.0.0.1:PORT 作 TCP 兜底（fnOS 网关应用的通行做法）。
  for (const p of SOCKET_LIST) {
    try { fs.unlinkSync(p); } catch { /* 不存在则忽略 */ }
    try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch { /* 已存在则忽略 */ }
    const s = http.createServer(handleRequest);
    s.on('error', (err) => {
      console.error('[socket ' + p + '] 监听失败（未命中，其它 socket / TCP 仍可用）：' + err.message);
    });
    try {
      s.listen(p, onListen);
      socketServers.push(s);
    } catch (err) {
      console.error('[socket ' + p + '] 监听异常：' + err.message);
    }
  }

  tcpServer = http.createServer(handleRequest);
  tcpServer.on('error', (err) => {
    console.error('[tcp fallback] 127.0.0.1:' + PORT + ' 监听失败（仅兜底）：' + err.message);
  });
  try {
    tcpServer.listen(PORT, '127.0.0.1');
  } catch (err) {
    console.error('[tcp fallback] 监听异常：' + err.message);
  }
} else {
  server.listen(PORT, HOST, onListen);
}

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在停止服务...`);
  server.close(() => process.exit(0));
  for (const s of socketServers) { try { s.close(); } catch { /* ignore */ } }
  if (tcpServer) { try { tcpServer.close(); } catch { /* ignore */ } }
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
