'use strict';

/**
 * 轻量访问日志 + 内存聚合（P1）。
 *
 * 目标：给「访问日志 / 大屏」提供数据，零依赖、低开销。
 * - JSONL 按天落盘：<DATA_DIR>/access/YYYY-MM-DD.ndjson
 * - 内存聚合：滑动窗口（默认最近 2 小时），页面读取不重扫日志文件
 * - 按天轮转：只保留最近 N 天（默认 7）的访问文件，避免长期写满盘
 * - 每次 finish 记录；只记 API 与页面访问，静态资源不刷屏
 * 注：本模块只记录本应用（NAS助手）收到的请求；fnOS 网关/反代的全局访问
 *     日志不在范围内（属 P2，需单独适配）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { DATA_DIR } = require('./util');

const ACCESS_DIR = path.join(DATA_DIR, 'access');
const KEEP_DAYS = 7;             // 访问文件保留天数
const WINDOW_MS = 2 * 3600 * 1000;  // 聚合窗口 2 小时
const MAX_ENTRIES = 20000;          // 聚合内存上限，防止长时间运行膨胀
const MAX_BODY = 4096;              // 每行日志上限长度

/* ---------------- 内部状态 ---------------- */

const entries = [];          // { t, method, path, status, ms, ip, ua }
const byMinute = new Map();  // 'yyyy-MM-ddTHH:mm' -> count
const hits = new Map();      // 'M|path' -> count    （按 方法+路径）
let countTotal = 0;
let countBytes = 0;          // JSONL 已写字节，仅用于信息
let ipSet = new Set();
let statusCount = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
let methodCount = {};
let uaCount = new Map();
let lastPrune = Date.now();

function prune(now) {
  // 只保留窗口内的
  const cutoff = now - WINDOW_MS;
  while (entries.length && entries[0].t < cutoff) {
    const e = entries.shift();
    dec1(e);
  }
}

function dec1(e) {
  countTotal -= 1;
  ipSet = new Set(entries.map((x) => x.ip).filter(Boolean));
  const k = e.method + '|' + e.path;
  hits.set(k, (hits.get(k) || 1) - 1);
  if (!hits.get(k)) hits.delete(k);
  const s = e.status >= 200 && e.status < 300 ? '2xx'
    : e.status >= 300 && e.status < 400 ? '3xx'
      : e.status >= 400 && e.status < 500 ? '4xx'
        : e.status >= 500 ? '5xx' : 'other';
  statusCount[s] = (statusCount[s] || 1) - 1;
  if (statusCount[s] <= 0) statusCount[s] = 0;
  if (e.method) methodCount[e.method] = (methodCount[e.method] || 1) - 1;
  if (e.ua) {
    uaCount.set(e.ua, (uaCount.get(e.ua) || 1) - 1);
    if (uaCount.get(e.ua) <= 0) uaCount.delete(e.ua);
  }
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function minuteKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fileName(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}.ndjson`;
}

/** 每日落盘并清理过期文件。 */
function persistDay(dayKey, lines) {
  try {
    fs.mkdirSync(ACCESS_DIR, { recursive: true });
    const file = path.join(ACCESS_DIR, fileName(new Date(dayKey)));
    fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
    countBytes += Buffer.byteLength(lines.join('\n') + '\n');
    // 清理过期文件
    const keep = new Set();
    const now = new Date();
    for (let i = 0; i < KEEP_DAYS; i += 1) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      keep.add(fileName(d));
    }
    let dir;
    try { dir = fs.readdirSync(ACCESS_DIR); } catch { dir = []; }
    for (const f of dir) {
      if (f.endsWith('.ndjson') && !keep.has(f)) {
        try { fs.unlinkSync(path.join(ACCESS_DIR, f)); } catch { /* ignore */ }
      }
    }
  } catch {
    /* 落盘失败不影响主流程 */
  }
}

/* ---------------- 对外 ---------------- */

/** 记录一次访问；在 res 'finish' 事件里调用。 */
function record(entry) {
  const now = Date.now();
  const e = {
    t: entry.t || now,
    method: String(entry.method || ''),
    path: String(entry.path || '').slice(0, 512),
    status: Number.isInteger(entry.status) ? entry.status : 0,
    ms: Number.isInteger(entry.ms) ? entry.ms : 0,
    ip: String(entry.ip || '').slice(0, 64),
    ua: String(entry.ua || '').slice(0, 160),
  };

  prune(now);
  entries.push(e);
  countTotal += 1;

  const k = e.method + '|' + e.path;
  hits.set(k, (hits.get(k) || 0) + 1);

  const s = e.status >= 200 && e.status < 300 ? '2xx'
    : e.status >= 300 && e.status < 400 ? '3xx'
      : e.status >= 400 && e.status < 500 ? '4xx'
        : e.status >= 500 ? '5xx' : 'other';
  statusCount[s] = (statusCount[s] || 0) + 1;
  methodCount[e.method] = (methodCount[e.method] || 0) + 1;
  if (e.ip) ipSet.add(e.ip);
  if (e.ua) uaCount.set(e.ua, (uaCount.get(e.ua) || 0) + 1);

  const mk = minuteKey(new Date(e.t));
  byMinute.set(mk, (byMinute.get(mk) || 0) + 1);

  // 内存上限保护
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
    ipSet = new Set(entries.map((x) => x.ip).filter(Boolean));
  }

  // 落盘（缓冲后批量写，减少磁盘 IO）
  savePending(e);
}

let pending = [];
let lastFlush = Date.now();
function savePending(e) {
  pending.push(e);
  if (pending.length >= 8 || Date.now() - lastFlush > 30000) {
    const lines = pending.map((x) => {
      let s = JSON.stringify(x);
      if (s.length > MAX_BODY) s = s.slice(0, MAX_BODY);
      return s;
    });
    const d = new Date((pending[0] && pending[0].t) || Date.now());
    persistDay(fileName(d), lines);
    pending = [];
    lastFlush = Date.now();
  }
}

/** 定期清理（由 server 的定时器调用）。 */
function tick(now) {
  prune(now || Date.now());
  if (pending.length) savePending(pending[pending.length - 1]);
}

function top(map, n) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => ({ key: k, count: v }));
}

/** 当前窗口聚合快照。 */
function stats(opts = {}) {
  prune(Date.now());
  const limit = opts.limit || 30;
  const tsNow = Date.now();
  // 时间线（最近 60 分钟，分钟粒度）
  const start = new Date(tsNow - 60 * 60000);
  const timeline = [];
  for (let i = 0; i < 60; i += 1) {
    const d = new Date(start.getTime() + i * 60000);
    timeline.push({ t: d.toISOString(), label: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`, count: byMinute.get(minuteKey(d)) || 0 });
  }
  return {
    windowMs: WINDOW_MS,
    total: countTotal,
    uniqueIps: ipSet.size,
    entries: entries.slice(-limit).reverse(),
    hits: top(hits, limit),
    status: { ...statusCount },
    methods: methodCount,
    ua: top(uaCount, limit),
    timeline,
  };
}

function clear() {
  entries.length = 0;
  byMinute.clear();
  hits.clear();
  ipSet = new Set();
  statusCount = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
  methodCount = {};
  uaCount.clear();
  countTotal = 0;
  pending = [];
  lastFlush = Date.now();
  try {
    fs.rmSync(ACCESS_DIR, { recursive: true, force: true });
  } catch { /* ignore */ }
  return { cleared: true };
}

module.exports = { record, stats, clear, tick, ACCESS_DIR };
