'use strict';

/**
 * 流量计费：按天累计各网卡实际流量，可设单价估算月费用。
 *
 * 原理：每 60s 读一次 /proc/net/dev 的累计字节，相邻两次做差分得到该时段实际流量，
 * 按天累加到 <DATA_DIR>/billing/YYYY-MM-DD.json。进程重启后读回每日已累计值，继续累加，
 * 因此只要服务在运行，统计就不会因为重启而丢失（重启期间停机的时段不计入）。
 *
 * 单位：字节。配置（单价等）单独存 <DATA_DIR>/billing-config.json，避免和 settings.json(密码等) 互相覆盖。
 */

const fs = require('node:fs');
const path = require('node:path');

const { str, int, DATA_DIR, badRequest } = require('../lib/util');

const BILL_DIR = path.join(DATA_DIR, 'billing');
const CFG_FILE = path.join(DATA_DIR, 'billing-config.json');
const INTERVAL_MS = 60 * 1000;
// 两个采样基准点都保存，防止某个瞬间 /proc 读取失败时误把一个大值算成流量
let prev = null; // { at: ms, data: { iface: {rx,tx} } }
// 采样运行状态：用于界面显示「是否真的采到数据」，避免用户看到 0 以为功能坏了
const sampling = { samples: 0, rounds: 0, lastAt: 0, lastDeltaBytes: 0, lastError: '' };
let config = loadConfig();
let timer = null; // 后台采样定时器；关闭时置 null，真正停止以省资源

/** 本月底（当月最后一天）的日期键。 */
function currentDayKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function monthKey(dayKey) {
  return String(dayKey || '').slice(0, 7);
}

function dayFile(dayKey) {
  return path.join(BILL_DIR, `${dayKey}.json`);
}

function loadDay(dayKey) {
  try {
    const raw = JSON.parse(fs.readFileSync(dayFile(dayKey), 'utf8'));
    // 结构归一化：历史文件可能缺 total / ifaces，直接累加会抛错（原本被静默吞掉 → 看起来「不统计」）
    return {
      day: dayKey,
      ifaces: (raw && raw.ifaces && typeof raw.ifaces === 'object') ? raw.ifaces : {},
      total: {
        rx: Number(raw && raw.total && raw.total.rx) || 0,
        tx: Number(raw && raw.total && raw.total.tx) || 0,
      },
    };
  } catch {
    return { day: dayKey, ifaces: {}, total: { rx: 0, tx: 0 } };
  }
}

function saveDay(dayKey, day) {
  try {
    fs.mkdirSync(BILL_DIR, { recursive: true });
    fs.writeFileSync(dayFile(dayKey), JSON.stringify(day, null, 2), 'utf8');
  } catch { /* 落盘失败不影响本次运行 */ }
}

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    const price = Number(c && c.pricePerGB);
    return {
      enabled: c && c.enabled === true ? true : false, // 总开关，默认关闭（省资源，需手动开启）
      pricePerGB: Number.isFinite(price) && price >= 0 ? price : 0, // 元 / GB；0 表示不计价
      quotaGB: Number.isFinite(Number(c && c.quotaGB)) && Number(c.quotaGB) > 0 ? Number(c.quotaGB) : 0, // 免费额度 GB；0=不限
    };
  } catch {
    return { enabled: false, pricePerGB: 0, quotaGB: 0 };
  }
}

function saveConfig() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CFG_FILE, JSON.stringify(config, null, 2), 'utf8');
  } catch { /* ignore */ }
}

function readNetDev() {
  try {
    const text = fs.readFileSync('/proc/net/dev', 'utf8');
    const out = {};
    for (const line of text.split('\n').slice(2)) {
      const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const name = m[1].trim();
      const nums = m[2].trim().split(/\s+/).map(Number);
      out[name] = { rx: nums[0] || 0, tx: nums[8] || 0 };
    }
    return out;
  } catch {
    return null;
  }
}

/** 后台采样：由 server 的定时器定期调用（默认 60s）。 */
function sample(nowMs) {
  const now = nowMs || Date.now();
  const snap = readNetDev();
  if (!snap) {
    sampling.lastError = '读不到 /proc/net/dev（非 Linux 或无权限）';
    return false; // 非 Linux 或 /proc 不可读
  }

  if (prev) {
    const dt = (now - prev.at) / 1000; // 秒
    if (dt >= 1) {
      const dayKey = currentDayKey(new Date(now));
      const day = loadDay(dayKey);
      let roundDelta = 0;
      for (const [name, cur] of Object.entries(snap)) {
        const before = prev.data[name];
        if (!before) continue;
        // 只累加合理的增量：接口重启或计数归零会导致 delta<0，忽略该接口本次
        const drx = cur.rx - before.rx;
        const dtx = cur.tx - before.tx;
        if (!(drx >= 0 && dtx >= 0)) continue;
        if (drx === 0 && dtx === 0) continue;
        day.ifaces[name] = day.ifaces[name] || { rx: 0, tx: 0 };
        day.ifaces[name].rx += drx;
        day.ifaces[name].tx += dtx;
        day.total.rx += drx;
        day.total.tx += dtx;
        roundDelta += drx + dtx;
      }
      sampling.rounds += 1;
      sampling.lastAt = now;
      sampling.lastDeltaBytes = roundDelta;
      if (roundDelta > 0) sampling.samples += 1;
      sampling.lastError = '';
      if (prev.dayKey !== dayKey) {
        // 跨天了：把已累加到新一天的这一采样间隔也落盘，再重置 prev，避免这段时间流失
        saveDay(dayKey, day);
        prev = { at: now, data: snap, dayKey };
        return true;
      }
      saveDay(dayKey, day);
      prev = { at: now, data: snap, dayKey };
      return true;
    }
  }

  prev = { at: now, data: snap, dayKey: currentDayKey(new Date(now)) };
  return true;
}

/* ---------------- 后台定时器（可开关，关闭真正停止以省资源） ---------------- */

function _startTimer() {
  if (timer) return; // 已在跑
  timer = setInterval(() => {
    try { sample(); } catch { /* 采样失败不影响服务 */ }
  }, INTERVAL_MS);
  timer.unref?.();
}

function _stopTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 开启 / 关闭计费总开关。关闭时停止后台采样定时器（真正省资源），保留已累计数据。 */
function setEnabled(ctx) {
  const body = ctx.body || {};
  const enable = body.enabled === true || body.enabled === 'true' || body.enabled === 1;
  config = { ...config, enabled: enable };
  saveConfig();
  if (enable) _startTimer(); else _stopTimer();
  return { ok: true, enabled: enable, running: Boolean(timer) };
}

// 模块加载/恢复：按配置自动启停定时器（关闭状态不要擅自开启采样，省资源）
if (config.enabled) _startTimer();

/** 覆盖指定天数（含当日）的每日与月度统计。 */
function summary(days) {
  const n = Math.min(60, Math.max(1, Number(days) || 14));
  const today = new Date();
  const list = [];
  // 避免时区差异，统一按本地日期键枚举
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = currentDayKey(d);
    const day = loadDay(key);
    list.push({
      day: key,
      rx: day.total.rx,
      tx: day.total.tx,
      total: day.total.rx + day.total.tx,
    });
  }

  // 本月与本月累计（自然月从 1 号起，不限制最近 N 天）
  const mk = monthKey(currentDayKey(today));
  let monthTotal = 0;
  let monthDays = 0;
  const start = new Date(today.getFullYear(), today.getMonth(), 1);
  const endDay = today.getDate();
  for (let d = 1; d <= endDay; d += 1) {
    const dd = new Date(today.getFullYear(), today.getMonth(), d);
    const key = currentDayKey(dd);
    const day = loadDay(key);
    const t = day.total.rx + day.total.tx;
    monthDays += 1;
    monthTotal += t;
  }

  const gb = monthTotal / 1024 ** 3;
  const price = config.pricePerGB;
  let cost = 0;
  let overGB = 0;
  let freeLimitActive = false;
  if (price > 0) {
    if (config.quotaGB > 0) {
      freeLimitActive = true;
      overGB = gb > config.quotaGB ? gb - config.quotaGB : 0;
      cost = overGB * price;
    } else {
      // 未设免费额度（quota 0 = 不限）→ 当前实现按全部用量计价；billableGB 随之保持一致，
      // 避免出现“计费 0GB 却扣了钱”的自相矛盾
      overGB = gb;
      cost = gb * price;
    }
  }

  return {
    config: { enabled: config.enabled, running: Boolean(timer), pricePerGB: price, quotaGB: config.quotaGB, freeLimitActive },
    period: { month: mk, from: `${mk}-01`, to: currentDayKey(today) },
    month: {
      bytes: monthTotal,
      gb: Number(gb.toFixed(2)),
      days: monthDays,
    },
    cost: {
      gb: Number(gb.toFixed(3)),
      pricePerGB: price,
      billableGB: Number(overGB.toFixed(3)),
      cost: Number(cost.toFixed(2)),
    },
    today: list[n - 1] || null,
    daily: list,
    lastSampleAt: prev ? prev.at : 0,
    sampling: {
      rounds: sampling.rounds,
      samplesWithTraffic: sampling.samples,
      lastAt: sampling.lastAt,
      lastDeltaBytes: sampling.lastDeltaBytes,
      lastError: sampling.lastError,
      intervalSec: Math.round(INTERVAL_MS / 1000),
    },
  };
}

function setConfig(ctx) {
  const body = ctx.body || {};
  const rawPrice = body.pricePerGB !== undefined ? Number(body.pricePerGB) : config.pricePerGB;
  const rawQuota = body.quotaGB !== undefined ? Number(body.quotaGB) : config.quotaGB;
  if (!(Number.isFinite(rawPrice) && rawPrice >= 0 && rawPrice <= 10000)) throw badRequest('单价需为 0~10000 的数字（元/GB）');
  if (!(Number.isFinite(rawQuota) && rawQuota >= 0 && rawQuota <= 100000)) throw badRequest('免费额度需为 0~100000 的数字（GB）');
  config = { ...config, pricePerGB: Number(rawPrice), quotaGB: Number(rawQuota) };
  saveConfig();
  return { ok: true, enabled: config.enabled, running: Boolean(timer), ...config };
}

const routes = [
  ['GET', '/api/billing', summary],
  ['POST', '/api/billing/config', setConfig],
  ['POST', '/api/billing/enable', setEnabled],
  ['POST', '/api/billing/sample', () => sample()],
];
// 让后台定时器能直接调用采样（index.js 用 billing.sample() 定时差分）。
// 挂在数组上 → Array.isArray 仍为 true，路由自动注册不受影响。
module.exports = routes;
module.exports.sample = sample;
module.exports.setEnabled = setEnabled;
module.exports.isEnabled = () => config.enabled;
