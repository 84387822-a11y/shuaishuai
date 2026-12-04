'use strict';

/**
 * 可选访问密码。
 * - 未设置 SS_PASSWORD 时完全放行（适合完全可信的家庭内网，界面上会明确提示）。
 * - 设置后：/api/* 需要签名 Cookie，登录接口有失败节流。
 * - SS_SECRET 用于给 Cookie 签名；容器内未设置则每次启动随机生成（重启后需重新登录）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const AUTH_FILE = process.env.SS_AUTH_FILE || '';
const SECRET = process.env.SS_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_NAME = 'ss_auth';
// 会话化：登录发放随机 token，内存会话表存储，默认 7 天过期。
// 改密或进程重启后旧会话全部失效（不再用固定 HMAC）。
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const sessions = new Map(); // token -> { ip, expiresAt }
let lastPassword = null; // 记录最近一次读到的密码，变化时清空全部会话

// 密码文件热加载：配置向导改密码后不需要重启应用
let cachedPassword = { mtime: -1, value: process.env.SS_PASSWORD || '' };

function currentPassword() {
  let raw;
  if (!AUTH_FILE) {
    raw = process.env.SS_PASSWORD || '';
  } else {
    try {
      const st = fs.statSync(AUTH_FILE);
      if (st.mtimeMs !== cachedPassword.mtime) {
        const text = fs.readFileSync(AUTH_FILE, 'utf8');
        const hit = /^SS_PASSWORD='([\s\S]*)'\s*$/m.exec(text);
        cachedPassword = {
          mtime: st.mtimeMs,
          value: hit ? hit[1].replace(/'\\''/g, "'") : '',
        };
      }
    } catch {
      cachedPassword = { mtime: -1, value: '' };
    }
    raw = cachedPassword.value;
  }
  if (raw !== lastPassword) {
    lastPassword = raw;
    sessions.clear(); // 改密后旧 Cookie 全部失效
  }
  return raw;
}

const attempts = new Map(); // ip -> { fails, until }
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;

function enabled() {
  return currentPassword().length > 0;
}

/** 校验会话 token：不存在或已过期则无效 */
function currentSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return s;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v; // 非法 % 编码时退回原始值，避免 URIError 造成 500
      }
    }
  }
  return out;
}

function isLocked(ip) {
  const rec = attempts.get(ip);
  if (!rec) return 0;
  const left = rec.until - Date.now();
  return left > 0 ? left : 0;
}

function noteFailure(ip) {
  const rec = attempts.get(ip) || { fails: 0, until: 0 };
  rec.fails += 1;
  if (rec.fails >= MAX_FAILS) {
    rec.until = Date.now() + LOCK_MS;
    rec.fails = 0;
  }
  attempts.set(ip, rec);
}

function isAuthed(req) {
  if (!enabled()) return true;
  const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return Boolean(cookie) && currentSession(cookie) !== null;
}

function checkPassword(password) {
  const current = currentPassword();
  return current.length > 0 && safeEqual(password, current);
}

function login(req, res, password) {
  const ip = req.socket.remoteAddress || 'unknown';
  const locked = isLocked(ip);
  if (locked > 0) {
    return { ok: false, status: 429, message: `尝试过于频繁，请 ${Math.ceil(locked / 1000)} 秒后再试` };
  }
  if (!checkPassword(password)) {
    noteFailure(ip);
    return { ok: false, status: 401, message: '密码不正确' };
  }
  attempts.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { ip, expiresAt: Date.now() + SESSION_TTL_MS });
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`
  );
  return { ok: true, status: 200, message: '登录成功' };
}

function logout(res) {
  const token = parseCookies(res.req.headers.cookie)[COOKIE_NAME];
  if (token) sessions.delete(token); // 服务端会话同步删除
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

/** 是否可写入密码文件（Docker 用 SS_PASSWORD 环境变量时不可写）。 */
function canSetPassword() {
  return Boolean(AUTH_FILE);
}

/**
 * 写入新密码到 auth.env（0600），下次读取即生效并清空所有旧会话。
 * 没有 AUTH_FILE（如 Docker 用环境变量）时抛错。
 */
function setPassword(password) {
  if (!AUTH_FILE) {
    throw new Error('未配置 SS_AUTH_FILE，无法写入密码文件；Docker 部署请通过 SS_PASSWORD 环境变量设置');
  }
  const escaped = String(password).replace(/'/g, "'\\''");
  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  fs.writeFileSync(AUTH_FILE, `SS_PASSWORD='${escaped}'\n`, { mode: 0o600 });
  try {
    fs.chmodSync(AUTH_FILE, 0o600);
  } catch {
    /* 某些文件系统不支持 chmod，忽略 */
  }
  // 强制下次读取文件；lastPassword 置 null 使 currentPassword() 检测到变化并清空 sessions
  cachedPassword = { mtime: -1, value: '' };
  lastPassword = null;
  return true;
}

module.exports = {
  enabled,
  isAuthed,
  login,
  logout,
  parseCookies,
  checkPassword,
  canSetPassword,
  setPassword,
};
