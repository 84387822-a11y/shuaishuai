'use strict';

/**
 * 运行状态：从 /proc 与 /sys 采集 CPU、内存、网络、磁盘 IO 与磁盘信息。
 *
 * 设计要点：
 * - 两次请求之间做差分算速率，前端每 3 秒轮询一次即可；
 * - 只读采集，不需要 root，也不依赖 smartctl（磁盘温度读不到时显示空）；
 * - 非 Linux 平台返回降级数据，方便本地开发与排错。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findBin, run, DATA_DIR, str, HttpError } = require('../lib/util');

const SYS_BLOCK = '/sys/block';
const SKIP_PREFIX = ['loop', 'ram', 'dm-', 'md', 'sr', 'zram', 'nbd'];

let previous = null;

function readFile(file, max = 65536) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.length > max ? text.slice(0, max) : text;
  } catch {
    return '';
  }
}

function now() {
  return Date.now();
}

/* ------------------------------------------------------------------ */
/* 采集                                                                */
/* ------------------------------------------------------------------ */

function cpuSnapshot() {
  const stat = readFile('/proc/stat', 4096);
  if (stat) {
    const line = stat.split('\n').find((l) => l.startsWith('cpu '));
    if (line) {
      const parts = line.trim().split(/\s+/).slice(1).map(Number);
      const idle = (parts[3] || 0) + (parts[4] || 0);
      const total = parts.reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
      return { idle, total };
    }
  }

  // 非 Linux：用 os.cpus() 的累计时间做同样的差分
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function memSnapshot() {
  const meminfo = readFile('/proc/meminfo', 8192);
  if (meminfo) {
    const map = {};
    for (const line of meminfo.split('\n')) {
      const m = /^(\w+):\s+(\d+)\s*kB/.exec(line);
      if (m) map[m[1]] = Number(m[2]) * 1024;
    }
    const total = map.MemTotal || 0;
    const available = map.MemAvailable !== undefined ? map.MemAvailable : map.MemFree || 0;
    return {
      total,
      available,
      used: Math.max(0, total - available),
      percent: total > 0 ? Math.round(((total - available) / total) * 100) : 0,
      swapTotal: map.SwapTotal || 0,
      swapUsed: Math.max(0, (map.SwapTotal || 0) - (map.SwapFree || 0)),
    };
  }

  const total = os.totalmem();
  const free = os.freemem();
  return {
    total,
    available: free,
    used: total - free,
    percent: total > 0 ? Math.round(((total - free) / total) * 100) : 0,
    swapTotal: 0,
    swapUsed: 0,
  };
}

function netSnapshot() {
  const dev = readFile('/proc/net/dev', 16384);
  const result = {};
  if (!dev) return result;

  for (const line of dev.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const name = line.slice(0, idx).trim();
    const fields = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (fields.length < 16) continue;
    result[name] = { rx: fields[0] || 0, tx: fields[8] || 0 };
  }
  return result;
}

function diskSnapshot() {
  const stats = readFile('/proc/diskstats', 32768);
  const result = {};
  if (!stats) return result;

  for (const line of stats.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 14) continue;
    const name = fields[2];
    if (!/^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|hd[a-z]+)$/.test(name)) continue;
    result[name] = {
      readBytes: (Number(fields[5]) || 0) * 512,
      writeBytes: (Number(fields[9]) || 0) * 512,
      ioMs: Number(fields[12]) || 0,
    };
  }
  return result;
}

function blockDevices() {
  let names = [];
  try {
    names = fs.readdirSync(SYS_BLOCK);
  } catch {
    return [];
  }
  return names.filter((name) => !SKIP_PREFIX.some((p) => name.startsWith(p)));
}

function readText(file) {
  return readFile(file, 512).trim();
}

/** 磁盘温度：只走 sysfs，读不到就返回 null（不调用 smartctl，避免拖慢轮询）。 */
function diskTemperature(name) {
  const bases = [
    path.join(SYS_BLOCK, name, 'device', 'hwmon'),
    path.join(SYS_BLOCK, name, 'device', 'device', 'hwmon'),
  ];
  for (const base of bases) {
    let entries;
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const milli = Number(readText(path.join(base, entry, 'temp1_input')));
      if (Number.isFinite(milli) && milli > 0) return Math.round(milli / 1000);
    }
  }
  return null;
}

/** CPU 温度：coretemp / k10temp / zenpower / thermal_zone 都试一遍。 */
function cpuTemperature() {
  let candidates = [];
  try {
    candidates = fs.readdirSync('/sys/class/hwmon');
  } catch {
    /* ignore */
  }
  for (const hw of candidates) {
    const name = readText(`/sys/class/hwmon/${hw}/name`).toLowerCase();
    if (!/coretemp|k10temp|zenpower|cpu|soc|package/.test(name)) continue;
    const milli = Number(readText(`/sys/class/hwmon/${hw}/temp1_input`));
    if (Number.isFinite(milli) && milli > 0 && milli < 150000) return Math.round(milli / 1000);
  }

  let zones = [];
  try {
    zones = fs.readdirSync('/sys/class/thermal');
  } catch {
    /* ignore */
  }
  for (const zone of zones) {
    if (!/^thermal_zone/.test(zone)) continue;
    const type = readText(`/sys/class/thermal/${zone}/type`).toLowerCase();
    if (!/x86_pkg_temp|cpu|soc/.test(type)) continue;
    const milli = Number(readText(`/sys/class/thermal/${zone}/temp`));
    if (Number.isFinite(milli) && milli > 0 && milli < 150000) return Math.round(milli / 1000);
  }
  return null;
}

/** CPU 型号：/proc/cpuinfo 的 model name。 */
function cpuModel() {
  const info = readFile('/proc/cpuinfo', 65536);
  const hit = /model name\s*:\s*(.+)/.exec(info);
  return hit ? hit[1].trim() : '';
}

/** 风扇转速：/sys/class/hwmon 下各 hwmon 的 fanN_input。 */
function fans() {
  const out = [];
  let hwmons = [];
  try {
    hwmons = fs.readdirSync('/sys/class/hwmon');
  } catch {
    return out;
  }
  for (const hw of hwmons) {
    const base = `/sys/class/hwmon/${hw}`;
    let entries = [];
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    const chip = readText(`${base}/name`) || hw;
    for (const name of entries) {
      if (!/^fan\d+_input$/.test(name)) continue;
      const rpm = Number(readText(`${base}/${name}`));
      if (!Number.isFinite(rpm) || rpm <= 0) continue;
      const label = readText(`${base}/${name.replace('_input', '_label')}`) || `${chip} 风扇`;
      out.push({ label, rpm });
    }
  }
  return out;
}

/** 存储池：按挂载点汇总容量（排除系统目录）。 */
function storagePools(mountList) {
  const seen = new Set();
  const out = [];
  for (const m of mountList) {
    if (/^\/(boot|var|tmp|run|sys|proc|dev|etc|snap)/.test(m.mountpoint)) continue;
    if (seen.has(m.device)) continue;
    let stat;
    try {
      stat = fs.statfsSync(m.mountpoint);
    } catch {
      continue;
    }
    const total = stat.blocks * stat.bsize;
    if (!Number.isFinite(total) || total <= 0) continue;
    const free = stat.bavail * stat.bsize;
    const used = Math.max(0, total - free);
    seen.add(m.device);
    out.push({
      device: m.device,
      mountpoint: m.mountpoint,
      fstype: m.fstype,
      size: total,
      used,
      free,
      percent: Math.min(100, Math.round((used / total) * 100)),
    });
  }
  return out;
}

/** Docker 容器状态（单独接口，避免拖慢 2 秒轮询）。 */
async function dockerContainers() {
  const bin = findBin('docker');
  if (!bin) return { available: false, total: 0, running: 0, items: [], error: '未找到 docker 命令' };

  const result = await run(bin, ['ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}'], { timeout: 5000 });
  if (result.code !== 0) {
    return {
      available: false,
      total: 0,
      running: 0,
      items: [],
      error: (result.stderr || result.stdout || '无法连接 Docker').trim().split('\n')[0],
    };
  }

  const items = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = '', image = '', status = ''] = line.split('\t');
      return { name, image, status, running: /up/i.test(status) };
    });

  return { available: true, total: items.length, running: items.filter((i) => i.running).length, items };
}

function mounts() {
  const text = readFile('/proc/mounts', 65536);
  const out = [];
  if (!text) return out;
  for (const line of text.split('\n')) {
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;
    if (!fields[0].startsWith('/dev/')) continue;
    out.push({ device: fields[0], mountpoint: fields[1], fstype: fields[2] });
  }
  return out;
}

/** 判断 mount 设备是否归属整块盘 device：避免 nvme0n1 前缀误匹配到另一块盘 nvme0n10。
 *  以数字结尾（nvme0n1）→ 分区形态为 device + p + 数字；以字母结尾（sda）→ device + 数字。 */
function partitionOf(m, device) {
  if (m === device) return true;
  const rest = m.slice(device.length);
  return /[0-9]$/.test(device) ? /^p\d+$/.test(rest) : /^\d+$/.test(rest);
}

function usageFor(device, mountList) {
  const hit =
    mountList.find((m) => m.device === device) ||
    mountList.find((m) => typeof m.device === 'string' && partitionOf(m.device, device));
  if (!hit) return null;
  try {
    const st = fs.statfsSync(hit.mountpoint);
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    if (total <= 0) return null;
    const used = Math.max(0, total - free);
    return {
      mountpoint: hit.mountpoint,
      fstype: hit.fstype,
      size: total,
      used,
      percent: Math.min(100, Math.round((used / total) * 100)),
    };
  } catch {
    return null;
  }
}

function diskList(mountList) {
  return blockDevices().map((name) => {
    const dir = path.join(SYS_BLOCK, name);
    const sectors = Number(readText(path.join(dir, 'size')));
    const rotational = readText(path.join(dir, 'queue', 'rotational'));
    const usage = usageFor(`/dev/${name}`, mountList);
    return {
      device: `/dev/${name}`,
      model: readText(path.join(dir, 'device', 'model')) || readText(path.join(dir, 'device', 'vendor')),
      size: Number.isFinite(sectors) ? sectors * 512 : 0,
      rotational: rotational === '' ? null : rotational === '1',
      temperature: diskTemperature(name),
      usage,
    };
  });
}

/* ------------------------------------------------------------------ */
/* 能耗估算（无功率传感器，按负载与磁盘数量估算，并累计日/月用电）     */
/* ------------------------------------------------------------------ */

const POWER_FILE = path.join(DATA_DIR, 'power.json');
const POWER_PRICE = Number(process.env.SS_ELECTRICITY_PRICE) || 0.6; // 元/度
const POWER_BASE_W = 12;      // 主板 + 网卡 + 内存等基础功耗
const POWER_CPU_CORE_W = 6;   // 单核满载约 6W
const POWER_HDD_W = 5.5;      // 机械盘待机功耗
const POWER_SSD_W = 2;        // 固态盘功耗

let powerState = null;
let powerSavedAt = 0;

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function loadPowerState() {
  if (powerState) return powerState;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(POWER_FILE, 'utf8')); } catch { /* 首次运行 */ }
  const d = new Date();
  powerState = {
    date: raw && raw.date ? raw.date : dayKey(d),
    month: raw && raw.month ? raw.month : monthKey(d),
    todayKwh: Number(raw && raw.todayKwh) || 0,
    monthKwh: Number(raw && raw.monthKwh) || 0,
    lastTs: Number(raw && raw.lastTs) || 0,
    lastWatts: Number(raw && raw.lastWatts) || 0,
  };
  return powerState;
}

function savePowerState(force) {
  const s = loadPowerState();
  const t = Date.now();
  if (!force && t - powerSavedAt < 30000) return; // 最多 30 秒写一次盘
  powerSavedAt = t;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(POWER_FILE, JSON.stringify(s, null, 2), 'utf8');
  } catch { /* 写失败不影响展示 */ }
}

/** 估算当前功耗（W）：基础 + CPU 负载 + 磁盘数量。 */
function estimateWatts(cpuPct, disks) {
  const cores = os.cpus().length || 1;
  const cpuW = ((cpuPct === null || cpuPct === undefined ? 30 : cpuPct) / 100) * cores * POWER_CPU_CORE_W;
  let diskW = 0;
  for (const d of disks || []) diskW += d.rotational === false ? POWER_SSD_W : POWER_HDD_W;
  return Math.max(5, Math.round(POWER_BASE_W + cpuW + diskW));
}

function powerStats(cpuPct, disks) {
  const s = loadPowerState();
  const d = new Date();
  const ts = Date.now();
  const watts = estimateWatts(cpuPct, disks);

  if (s.date !== dayKey(d)) { s.date = dayKey(d); s.todayKwh = 0; }
  if (s.month !== monthKey(d)) { s.month = monthKey(d); s.monthKwh = 0; }

  if (s.lastTs > 0) {
    // 最多补记 10 分钟，避免长时间未访问/关机后一次跳太多
    const dtSec = Math.max(0, Math.min(600, (ts - s.lastTs) / 1000));
    const avgW = ((s.lastWatts || watts) + watts) / 2;
    const kwh = (avgW * dtSec) / 3600 / 1000;
    s.todayKwh += kwh;
    s.monthKwh += kwh;
  }
  s.lastTs = ts;
  s.lastWatts = watts;
  savePowerState(false);

  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const monthCost = s.monthKwh * POWER_PRICE;
  return {
    watts,
    estimated: true, // 无功率传感器，按负载估算
    price: POWER_PRICE,
    todayKwh: s.todayKwh,
    monthKwh: s.monthKwh,
    todayCost: s.todayKwh * POWER_PRICE,
    monthCost,
    monthEstimate: monthCost > 0 ? (monthCost / d.getDate()) * daysInMonth : 0,
  };
}

/* ------------------------------------------------------------------ */
/* 轻量补充指标：网络延迟 / 连接数 / 累计流量 / 主板温度 / 快照数       */
/* （重命令用 60 秒缓存，避免每次 2 秒轮询都跑）                        */
/* ------------------------------------------------------------------ */

const latencyCache = { ts: 0, data: { gateway: null, dns: null, wan: null } };
const snapshotCache = { ts: 0, count: null };

function parsePingMs(text) {
  const m = /time[=<]\s*([\d.]+)\s*ms/i.exec(text || '');
  return m ? Math.round(Number(m[1])) : null;
}

async function refreshLatency() {
  if (Date.now() - latencyCache.ts < 60000) return;
  latencyCache.ts = Date.now();
  const data = { gateway: null, dns: null, wan: null };
  try {
    const route = await run('ip', ['route'], { timeout: 4000 });
    const gw = (/default via (\S+)/.exec(String(route.stdout || '')) || [])[1];
    if (gw) {
      const r = await run('ping', ['-c', '1', '-W', '1', gw], { timeout: 4000 });
      data.gateway = parsePingMs(`${r.stdout || ''}`);
    }
    const start = Date.now();
    const d = await run('getent', ['hosts', 'www.baidu.com'], { timeout: 4000 });
    data.dns = d.code === 0 ? Math.min(999, Date.now() - start) : null;
    const w = await run('ping', ['-c', '1', '-W', '2', '223.5.5.5'], { timeout: 5000 });
    data.wan = parsePingMs(`${w.stdout || ''}`);
    latencyCache.data = data;
  } catch { /* 离线保持旧值 */ }
}

async function refreshSnapshots() {
  if (Date.now() - snapshotCache.ts < 60000) return;
  snapshotCache.ts = Date.now();
  const bin = findBin('btrfs');
  if (!bin) { snapshotCache.count = null; return; }
  try {
    const r = await run(bin, ['subvolume', 'list', '-a', '/'], { timeout: 8000 });
    if (r.code !== 0) { snapshotCache.count = null; return; }
    const lines = String(r.stdout || '').split('\n').filter(Boolean);
    snapshotCache.count = lines.filter((l) => /snapshot|快照/i.test(l)).length;
  } catch { snapshotCache.count = null; }
}

/** 已建立连接数（读 /proc/net/tcp*，不依赖 ss）。 */
function connectionCount() {
  let n = 0;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = readFile(file, 262144);
    if (!text) continue;
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length > 3 && parts[3] === '01') n += 1; // 01 = ESTABLISHED
    }
  }
  return n;
}

/** 主板/机箱温度：优先 acpitz/pch 类 thermal zone。 */
function boardTemperature() {
  if (process.platform !== 'linux') return null;
  try {
    const base = '/sys/class/thermal';
    const zones = fs.readdirSync(base).filter((n) => n.startsWith('thermal_zone'));
    let best = null;
    for (const z of zones) {
      const type = readText(path.join(base, z, 'type')).toLowerCase();
      const raw = Number(readText(path.join(base, z, 'temp')).trim());
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const c = Math.round(raw / 1000);
      if (/acpi|pch|board|soc/.test(type)) return c;
      if (best === null || c > best) best = c;
    }
    return best;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 差分与接口                                                          */
/* ------------------------------------------------------------------ */

function diffRate(current, prior, key, dt) {
  if (!prior || current[key] === undefined || prior[key] === undefined) return null;
  const delta = current[key] - prior[key];
  if (!Number.isFinite(delta) || delta < 0) return null;
  return Math.round(delta / dt);
}

/** 仪表盘健康分：根据内存/磁盘/温度/负载快速打分（不等同于体检，仅作一眼概览）。 */
function healthSummary(mem, disks, cpuTemp, loadAvg, cores) {
  let score = 100;
  const issues = [];

  if (mem.percent >= 95) { score -= 15; issues.push('内存接近用满'); }
  else if (mem.percent >= 85) { score -= 8; issues.push('内存偏高'); }

  const maxDisk = disks.reduce((m, d) => Math.max(m, (d.usage && d.usage.percent) || 0), 0);
  if (maxDisk >= 95) { score -= 20; issues.push('磁盘空间不足'); }
  else if (maxDisk >= 85) { score -= 10; issues.push('磁盘空间偏紧'); }

  if (Number.isFinite(cpuTemp)) {
    if (cpuTemp >= 85) { score -= 15; issues.push('CPU 温度过高'); }
    else if (cpuTemp >= 75) { score -= 8; issues.push('CPU 温度偏高'); }
  }

  const l1 = Array.isArray(loadAvg) ? loadAvg[0] : 0;
  const ratio = cores > 0 ? l1 / cores : 0;
  if (ratio >= 1.5) { score -= 10; issues.push('系统负载高'); }
  else if (ratio >= 0.9) { score -= 5; issues.push('负载偏高'); }

  const final = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score: final,
    issues,
    text: final >= 90 ? '大体健康' : final >= 75 ? '基本正常' : '需要关注',
  };
}

async function status() {
  const ts = now();
  const cpu = cpuSnapshot();
  const mem = memSnapshot();
  const net = netSnapshot();
  const disk = diskSnapshot();
  const mountList = mounts();
  const disks = diskList(mountList);

  // 延迟与快照数用 60 秒缓存，后台刷新，不阻塞本次响应
  refreshLatency().catch(() => {});
  refreshSnapshots().catch(() => {});

  const cpuTempValue = process.platform === 'linux' ? cpuTemperature() : null;
  const loadAvg = os.loadavg();
  const cores = os.cpus().length || 1;

  const dt = previous ? Math.max(0.2, (ts - previous.ts) / 1000) : 0;
  const rates = {
    sampleMs: previous ? ts - previous.ts : 0,
    cpu: null,
    net: null,
    netInterfaces: [],
    diskIo: null,
    diskDevices: [],
  };

  if (previous && dt > 0) {
    const totalDelta = cpu.total - previous.cpu.total;
    const idleDelta = cpu.idle - previous.cpu.idle;
    if (totalDelta > 0) {
      rates.cpu = Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
    }

    let rx = 0;
    let tx = 0;
    for (const [name, value] of Object.entries(net)) {
      const prior = previous.net[name];
      if (!prior) continue;
      const r = diffRate(value, prior, 'rx', dt);
      const t = diffRate(value, prior, 'tx', dt);
      if (r !== null) rx += r;
      if (t !== null) tx += t;
      if (name !== 'lo' && (r !== null || t !== null)) {
        rates.netInterfaces.push({ name, rx: r || 0, tx: t || 0 });
      }
    }
    rates.net = { rx, tx };
    rates.netInterfaces.sort((a, b) => b.rx - a.rx);

    let readRate = 0;
    let writeRate = 0;
    for (const [name, value] of Object.entries(disk)) {
      const prior = previous.disk[name];
      if (!prior) continue;
      const r = diffRate(value, prior, 'readBytes', dt);
      const w = diffRate(value, prior, 'writeBytes', dt);
      const busy = prior.ioMs !== undefined
        ? Math.max(0, Math.min(100, Math.round(((value.ioMs - prior.ioMs) / (dt * 1000)) * 100)))
        : null;
      if (r !== null) readRate += r;
      if (w !== null) writeRate += w;
      rates.diskDevices.push({ name: `/dev/${name}`, read: r || 0, write: w || 0, busy });
    }
    rates.diskIo = { read: readRate, write: writeRate };
  }

  previous = { ts, cpu, net, disk };

  // 主 IP：第一个非内网回环的 IPv4
  let primaryIp = '';
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item.family === 'IPv4' && !item.internal) {
          primaryIp = item.address;
          break;
        }
      }
      if (primaryIp) break;
    }
  } catch {
    /* ignore */
  }

  return {
    supported: process.platform === 'linux',
    platform: process.platform,
    hostname: os.hostname(),
    uptime: os.uptime(),
    load: loadAvg,
    cores,
    cpuMhz: (os.cpus()[0] && os.cpus()[0].speed) || 0,
    cpuModel: cpuModel(),
    primaryIp,
    memory: mem,
    cpuTemp: cpuTempValue,
    boardTemp: boardTemperature(),
    snapshots: snapshotCache.count,
    latency: latencyCache.data,
    connections: process.platform === 'linux' ? connectionCount() : null,
    netTotal: Object.entries(net).reduce((acc, [name, v]) => {
      if (name !== 'lo') { acc.rx += v.rx || 0; acc.tx += v.tx || 0; }
      return acc;
    }, { rx: 0, tx: 0 }),
    health: healthSummary(mem, disks, cpuTempValue, loadAvg, cores),
    fans: process.platform === 'linux' ? fans() : [],
    pools: storagePools(mountList),
    cpu: rates.cpu,
    // 能耗按负载估算（无功率传感器），全平台可用，便于预览与真机一致
    power: powerStats(rates.cpu, disks),
    net: rates.net,
    netInterfaces: rates.netInterfaces,
    diskIo: rates.diskIo,
    diskDevices: rates.diskDevices,
    disks,
    sampleMs: rates.sampleMs,
    ts,
    hint:
      process.platform === 'linux'
        ? ''
        : '当前不是 Linux，网络与磁盘速率不可用；请以 fnOS 上的实际数据为准。',
  };
}

async function docker() {
  return dockerContainers();
}

/* ------------------------------------------------------------------ */
/* 天气（Open-Meteo，免费无 key）                                       */
/* ------------------------------------------------------------------ */

const WEATHER_CONFIG = path.join(DATA_DIR, 'weather.json');
const WEATHER_TTL = 10 * 60 * 1000; // 缓存 10 分钟，避免高频调外部接口
const WEATHER_TIMEOUT = 20000; // 外网接口连接较慢时也能容忍
const GEO_URL = 'https://geocoding-api.open-meteo.com/v1/search';
// 可用 SS_WEATHER_URL / SS_WTTR_URL 指向自建或镜像地址（内网环境排查/加速用）
const FORECAST_URL = process.env.SS_WEATHER_URL || 'https://api.open-meteo.com/v1/forecast';
const WTTR_BASE = process.env.SS_WTTR_URL || 'https://wttr.in';
let weatherCache = { ts: 0, data: null };

/** WMO 天气码 → 中文天气描述。 */
function wmoText(code) {
  const n = Number(code);
  if (!Number.isFinite(n)) return '未知';
  if (n === 0 || n === 1) return '晴';
  if (n === 2) return '多云';
  if (n === 3) return '阴';
  if (n === 45 || n === 48) return '雾';
  if (n === 51 || n === 53 || n === 55) return '毛毛雨';
  if (n === 56 || n === 57) return '冻毛毛雨';
  if (n === 61) return '小雨';
  if (n === 63) return '中雨';
  if (n === 65) return '大雨';
  if (n === 66 || n === 67) return '冻雨';
  if (n === 71) return '小雪';
  if (n === 73) return '中雪';
  if (n === 75) return '大雪';
  if (n === 77) return '雪粒';
  if (n >= 80 && n <= 82) return '阵雨';
  if (n === 85 || n === 86) return '阵雪';
  if (n === 95) return '雷暴';
  if (n === 96 || n === 99) return '雷暴伴冰雹';
  return '其他';
}

function loadWeatherConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(WEATHER_CONFIG, 'utf8'));
    if (!cfg || typeof cfg !== 'object') return null;
    // 只要有城市名即可（坐标/城市代码可能缺失，天气阶段会按名解析）
    if (cfg.city) return cfg;
    return null;
  } catch {
    return null;
  }
}

function saveWeatherConfig(cfg) {
  try {
    fs.writeFileSync(WEATHER_CONFIG, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {
    /* 写失败只影响持久化，本次运行仍可用 */
  }
}

/* 上次成功拉到的天气，用于外网不可达时兜底展示（避免整块变成错误提示） */
const WEATHER_LAST = path.join(DATA_DIR, 'weather-last.json');

function saveLastWeather(out) {
  try {
    fs.writeFileSync(
      WEATHER_LAST,
      JSON.stringify({ ...out, fetchedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  } catch {
    /* ignore */
  }
}

function readLastWeather() {
  try {
    const j = JSON.parse(fs.readFileSync(WEATHER_LAST, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'ShuaiShuaiNAS-Monitor/1.0' },
    });
    if (!res.ok) throw new Error(`天气服务返回 HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? '请求超时' : (err && err.message ? err.message : '网络错误');
    throw new Error(`天气服务请求失败（${reason}）`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * wttr.in（WorldWeatherOnline 码）→ 我们前端使用的 WMO 码 + 中文描述。
 * 国内网络常无法访问 api.open-meteo.com，但 wttr.in 通常可用，作为备用源。
 */
const WWO_WMO = {
  113: [0, '晴'], 116: [2, '多云'], 119: [3, '阴'], 122: [3, '阴'], 143: [45, '薄雾'],
  149: [45, '烟霾'], 176: [51, '可能有阵雨'], 179: [71, '可能有阵雪'], 182: [66, '可能有雨夹雪'],
  185: [56, '可能有冻毛毛雨'], 200: [95, '可能有雷暴'], 227: [71, '扬雪'], 230: [75, '暴风雪'],
  248: [45, '雾'], 260: [48, '冻雾'], 263: [51, '零星小雨'], 266: [53, '小雨'], 281: [56, '冻毛毛雨'],
  284: [57, '强冻毛毛雨'], 293: [61, '零星小雨'], 296: [61, '小雨'], 299: [63, '间歇中雨'],
  302: [63, '中雨'], 305: [65, '间歇大雨'], 308: [65, '大雨'], 311: [66, '小冻雨'], 314: [67, '冻雨'],
  317: [66, '小雨夹雪'], 320: [67, '雨夹雪'], 323: [71, '零星小雪'], 326: [71, '小雪'],
  329: [73, '零星中雪'], 332: [73, '中雪'], 335: [75, '零星大雪'], 338: [75, '大雪'],
  350: [77, '冰粒'], 353: [80, '小阵雨'], 356: [81, '中到大阵雨'], 359: [82, '暴雨'],
  362: [85, '小阵雨夹雪'], 365: [86, '中到大雨夹雪'], 368: [85, '小阵雪'], 371: [86, '中到大阵雪'],
  374: [77, '小冰粒'], 377: [77, '中到大冰粒'], 386: [95, '雷阵雨'], 389: [95, '强雷阵雨'],
  392: [95, '雷阵雪'], 395: [95, '强雷阵雪'],
};

function wwoInfo(code) {
  const hit = WWO_WMO[Number(code)];
  return hit ? { wmo: hit[0], text: hit[1] } : { wmo: 3, text: '阴' };
}

/** 备用源：wttr.in（按经纬度取，避免城市名歧义）。 */
async function fetchWttr(config) {
  const url = `${WTTR_BASE}/${config.latitude},${config.longitude}?format=j1`;
  const j = await fetchJson(url, WEATHER_TIMEOUT);
  const c = (j.current_condition && j.current_condition[0]) || {};
  const cur = wwoInfo(c.weatherCode);

  const days = (Array.isArray(j.weather) ? j.weather : []).slice(0, 3).map((d) => {
    const hourly = Array.isArray(d.hourly) ? d.hourly : [];
    const pick = hourly[4] || hourly[0] || {};
    const info = wwoInfo(pick.weatherCode);
    return {
      date: d.date || '',
      condition: info.text,
      code: info.wmo,
      tempMax: Number.isFinite(Number(d.maxtempC)) ? Math.round(Number(d.maxtempC)) : null,
      tempMin: Number.isFinite(Number(d.mintempC)) ? Math.round(Number(d.mintempC)) : null,
    };
  });

  return {
    city: config.city,
    condition: cur.text,
    code: cur.wmo,
    temperature: Number.isFinite(Number(c.temp_C)) ? Number(c.temp_C) : null,
    feelsLike: Number.isFinite(Number(c.FeelsLikeC)) ? Number(c.FeelsLikeC) : null,
    humidity: Number.isFinite(Number(c.humidity)) ? Number(c.humidity) : null,
    windSpeed: Number.isFinite(Number(c.windspeedKmph)) ? Number(c.windspeedKmph) : null,
    unit: '°C',
    days,
    updatedAt: new Date().toISOString(),
  };
}

/** 只取当前天气 + 未来 3 天预报，字段精简。 */
function toWeatherOut(forecast, city) {
  const c = (forecast && forecast.current) || {};
  const code = c.weather_code;
  const temperature = Number.isFinite(Number(c.temperature_2m)) ? Number(c.temperature_2m) : null;
  const feelsLike = Number.isFinite(Number(c.apparent_temperature)) ? Number(c.apparent_temperature) : null;

  // 3 天预报：今天 / 明天 / 后天
  const d = (forecast && forecast.daily) || {};
  const dates = Array.isArray(d.time) ? d.time : [];
  const maxT = Array.isArray(d.temperature_2m_max) ? d.temperature_2m_max : [];
  const minT = Array.isArray(d.temperature_2m_min) ? d.temperature_2m_min : [];
  const wcodes = Array.isArray(d.weather_code) ? d.weather_code : [];
  const days = [];
  for (let i = 0; i < Math.min(3, dates.length); i += 1) {
    days.push({
      date: dates[i] || '',
      condition: wmoText(wcodes[i]),
      code: Number(wcodes[i]),
      tempMax: Number.isFinite(Number(maxT[i])) ? Math.round(Number(maxT[i])) : null,
      tempMin: Number.isFinite(Number(minT[i])) ? Math.round(Number(minT[i])) : null,
    });
  }

  return {
    city,
    condition: wmoText(code),
    code: Number(code),
    temperature,
    feelsLike,
    humidity: Number.isFinite(Number(c.relative_humidity_2m)) ? Number(c.relative_humidity_2m) : null,
    windSpeed: Number.isFinite(Number(c.wind_speed_10m)) ? Number(c.wind_speed_10m) : null,
    unit: (forecast && forecast.current_units && forecast.current_units.temperature_2m) || '°C',
    days,
    updatedAt: new Date().toISOString(),
  };
}

/* ---------------- 第三备用源：中国天气网（国内域名，通常可达） ---------------- */

const WCN_SEARCH = 'http://toy1.weather.com.cn/search';
const WCN_SK = 'http://d1.weather.com.cn/sk_2d';
const WCN_DZ = 'http://d1.weather.com.cn/dingzhi';

/** 中文天气描述 → WMO 码（供前端图标使用）。 */
function wmoFromText(t) {
  const s = String(t || '');
  if (/雷/.test(s)) return 95;
  if (/雪/.test(s)) return 71;
  if (/雨/.test(s)) return 61;
  if (/雾|霾|沙|尘/.test(s)) return 45;
  if (/阴/.test(s)) return 3;
  if (/多云/.test(s)) return 2;
  if (/晴/.test(s)) return 0;
  return 3;
}

async function fetchText(url, timeoutMs, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Accept: '*/*', 'User-Agent': 'Mozilla/5.0 (compatible; ShuaiShuaiNAS/1.0)' };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { signal: controller.signal, headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function numOrNull(v) {
  const n = Number(String(v == null ? '' : v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * 中国天气网按城市名解析城市代码（覆盖全国县级以上，含县城）。
 * Open-Meteo 地理编码查不到的小城市，用它兜底：拿到 wcnCode 后天气直接走中国天气网。
 * 返回 { city, wcnCode } 或 null（接口限流/未找到）。
 */
async function resolveWcnCity(city) {
  const st = await fetchText(
    `${WCN_SEARCH}?cityname=${encodeURIComponent(city)}`,
    WEATHER_TIMEOUT,
    'http://www.weather.com.cn/'
  );
  const a = st.indexOf('[');
  const b = st.lastIndexOf(']');
  if (a < 0 || b < 0) return null;
  let list = [];
  try { list = JSON.parse(st.slice(a, b + 1)); } catch { list = []; }
  if (!list.length) return null;
  const ref = String(list[0].ref || '');
  const code = ref.split('~')[0];
  if (!code) return null;
  // name 可能带后缀（如“北京”），去掉城市名里的括号/序号等杂质
  const raw = String(list[0].name || '').trim();
  const name = raw.replace(/[（(].*[)）]/g, '').trim();
  return { city: name || city, wcnCode: code };
}

async function fetchWcn(config) {
  const city = String(config.city || '').replace(/\s+/g, '');
  if (!city) throw new Error('缺少城市名');

  // 1) 城市代码：优先用已缓存的，避免每次都打搜索接口（该接口易被限流）
  let code = String(config.wcnCode || '').trim();
  if (!code) {
    const st = await fetchText(`${WCN_SEARCH}?cityname=${encodeURIComponent(city)}`, WEATHER_TIMEOUT, 'http://www.weather.com.cn/');
    const a = st.indexOf('[');
    const b = st.lastIndexOf(']');
    if (a < 0 || b < 0) throw new Error('城市代码查询失败（接口返回异常或限流）');
    let list = [];
    try { list = JSON.parse(st.slice(a, b + 1)); } catch { list = []; }
    if (!list.length) throw new Error('城市代码查询失败（未找到该城市，或接口限流，可稍后重试）');
    code = String(list[0].ref || '').split('~')[0];
    if (!code) throw new Error('未匹配到城市代码');
    // 记住代码，后续直接复用
    try { saveWeatherConfig({ ...config, wcnCode: code }); } catch { /* ignore */ }
  }

  // 2) 实况
  const skText = await fetchText(`${WCN_SK}/${code}.html?_=${Date.now()}`, WEATHER_TIMEOUT, 'http://www.weather.com.cn/');
  const s1 = skText.indexOf('{');
  const s2 = skText.lastIndexOf('}');
  if (s1 < 0 || s2 < 0) throw new Error('实况数据解析失败');
  const sk = JSON.parse(skText.slice(s1, s2 + 1));

  // 3) 今天的高低温（可选）
  let days = [];
  try {
    const dzText = await fetchText(`${WCN_DZ}/${code}.html?_=${Date.now()}`, WEATHER_TIMEOUT, 'http://www.weather.com.cn/');
    const m = /\{"weatherinfo":\s*(\{[^{}]*\})\}/.exec(dzText);
    if (m) {
      const dz = JSON.parse(m[1]);
      days = [{
        date: '',
        condition: wmoText(wmoFromText(dz.weather)),
        code: wmoFromText(dz.weather),
        tempMax: numOrNull(dz.temp),
        tempMin: numOrNull(dz.tempn),
      }];
    }
  } catch {
    /* 拿不到今天预报也能只看实况 */
  }

  const cond = String(sk.weather || '').trim();
  return {
    city: config.city,
    condition: cond || '未知',
    code: wmoFromText(cond),
    temperature: numOrNull(sk.temp) === null ? null : Math.round(numOrNull(sk.temp)),
    feelsLike: null,
    humidity: numOrNull(String(sk.SD || '').replace('%', '')),
    windSpeed: null,
    unit: '°C',
    days,
    extra: {
      aqi: sk.aqi || '',
      wind: `${sk.WD || ''} ${sk.WS || ''}`.trim(),
    },
  };
}

/** 天气源自检：逐个探测可达性，便于在 NAS 上定位网络问题。 */
async function weatherDiag() {
  const cfg = loadWeatherConfig() || { city: '上海', latitude: 31.2304, longitude: 121.4737 };
  const results = [];
  async function probe(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - t0 });
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - t0, error: (err && err.message) || String(err) });
    }
  }
  await probe('open-meteo', () => fetchJson(
    `${FORECAST_URL}?latitude=${cfg.latitude}&longitude=${cfg.longitude}&current=temperature_2m`,
    12000
  ));
  await probe('wttr.in', () => fetchJson(`${WTTR_BASE}/${cfg.latitude},${cfg.longitude}?format=j1`, 12000));
  await probe('weather.com.cn', () => fetchWcn(cfg));
  return { city: cfg.city, results };
}

/** 常见城市坐标（内置，避免国内地理编码不可达时「找不到城市」）。[纬度, 经度] */
const CITY_COORDS = {
  北京: [39.9042, 116.4074], 上海: [31.2304, 121.4737], 天津: [39.3434, 117.3616], 重庆: [29.5630, 106.5516],
  广州: [23.1291, 113.2644], 深圳: [22.5431, 114.0579], 杭州: [30.2741, 120.1551], 南京: [32.0603, 118.7969],
  武汉: [30.5928, 114.3055], 成都: [30.5728, 104.0668], 西安: [34.3416, 108.9398], 苏州: [31.2989, 120.5853],
  宁波: [29.8683, 121.5440], 温州: [27.9938, 120.6994], 嘉兴: [30.7522, 120.7500], 绍兴: [30.0024, 120.5811],
  金华: [29.0786, 119.6470], 台州: [28.6562, 121.4208], 湖州: [30.8703, 120.0933], 衢州: [28.9359, 118.8742],
  丽水: [28.4517, 119.9217], 舟山: [29.9853, 122.2072], 无锡: [31.4909, 120.3119], 常州: [31.8107, 119.9741],
  南通: [31.9802, 120.8943], 徐州: [34.2058, 117.2841], 扬州: [32.3942, 119.4129], 镇江: [32.1878, 119.4250],
  泰州: [32.4558, 119.9230], 盐城: [33.3477, 120.1616], 淮安: [33.5975, 119.0153], 连云港: [34.5967, 119.2216],
  宿迁: [33.9631, 118.2752], 福州: [26.0745, 119.2965], 厦门: [24.4798, 118.0894], 泉州: [24.8741, 118.6757],
  漳州: [24.5130, 117.6471], 莆田: [25.4310, 119.0078], 宁德: [26.6656, 119.5479], 南昌: [28.6820, 115.8579],
  九江: [29.7051, 116.0019], 赣州: [25.8309, 114.9350], 合肥: [31.8206, 117.2272], 济南: [36.6512, 117.1201],
  青岛: [36.0671, 120.3826], 烟台: [37.4638, 121.4479], 潍坊: [36.7069, 119.1618], 临沂: [35.1047, 118.3564],
  淄博: [36.8131, 118.0548], 郑州: [34.7466, 113.6254], 洛阳: [34.6197, 112.4540], 开封: [34.7971, 114.3075],
  长沙: [28.2282, 112.9388], 株洲: [27.8274, 113.1340], 湘潭: [27.8297, 112.9441], 衡阳: [26.8932, 112.5719],
  岳阳: [29.3571, 113.1289], 石家庄: [38.0428, 114.5149], 唐山: [39.6305, 118.1802], 保定: [38.8740, 115.4646],
  廊坊: [39.5383, 116.6838], 邯郸: [36.6256, 114.5391], 太原: [37.8706, 112.5489], 大同: [40.0768, 113.3001],
  呼和浩特: [40.8424, 111.7490], 包头: [40.6574, 109.8403], 沈阳: [41.8057, 123.4315], 大连: [38.9140, 121.6147],
  鞍山: [41.1086, 122.9946], 长春: [43.8171, 125.3235], 吉林: [43.8378, 126.5490], 哈尔滨: [45.8038, 126.5340],
  大庆: [46.5891, 125.1040], 昆明: [25.0389, 102.7183], 大理: [25.6065, 100.2676], 丽江: [26.8721, 100.2299],
  贵阳: [26.6470, 106.6302], 南宁: [22.8170, 108.3665], 桂林: [25.2736, 110.2900], 海口: [20.0440, 110.1999],
  三亚: [18.2528, 109.5119], 兰州: [36.0611, 103.8343], 西宁: [36.6171, 101.7782], 银川: [38.4872, 106.2309],
  乌鲁木齐: [43.8256, 87.6168], 拉萨: [29.6520, 91.1721], 香港: [22.3193, 114.1694], 澳门: [22.1987, 113.5439],
  台北: [25.0330, 121.5654], 高雄: [22.6273, 120.3014], 东莞: [23.0207, 113.7518], 佛山: [23.0215, 113.1214],
  珠海: [22.2707, 113.5767], 中山: [22.5176, 113.3928], 惠州: [23.1115, 114.4152], 汕头: [23.3541, 116.6819],
  湛江: [21.2707, 110.3594], 江门: [22.5789, 113.0819], 肇庆: [23.0469, 112.4653], 柳州: [24.3146, 109.4280],
  北海: [21.4733, 109.1193], 绵阳: [31.4675, 104.6796], 宜昌: [30.6919, 111.2865], 襄阳: [32.0090, 112.1224],
};

function normCity(s) {
  return String(s || '').replace(/\s+/g, '').replace(/(特别行政区|自治区|自治州|地区|省|市|县|区)$/g, '');
}

function cityCoords(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  for (const key of [raw, normCity(raw)]) {
    const hit = CITY_COORDS[key];
    if (hit) return { name: key, lat: hit[0], lon: hit[1] };
  }
  return null;
}

async function weatherStatus(ctx, saveCity) {
  // 保存城市：先地理编码得到经纬度，再立即拉一次天气
  if (saveCity !== undefined && saveCity !== null && saveCity !== '') {
    const city = str(saveCity, '城市', { max: 64 });
    let cfg = null;
    // 0) 内置常见城市坐标：最稳，不走境外地理编码（温州等主要城市都能取到）
    const local = cityCoords(city);
    if (local) cfg = { city: local.name, country: 'CN', latitude: local.lat, longitude: local.lon };
    // 1) Open-Meteo 地理编码（内置表没有的城市再试）
    if (!cfg) {
      try {
        const geo = await fetchJson(
          `${GEO_URL}?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`,
          WEATHER_TIMEOUT
        );
        const hit = geo && geo.results && geo.results[0];
        if (hit) {
          cfg = { city: hit.name, country: hit.country_code || '', latitude: hit.latitude, longitude: hit.longitude };
        }
      } catch { /* 境外地理编码常不可达，继续走中国天气网 */ }
    }
    // 2) 中国天气网按城市名解析（覆盖全国县级以上，含县城）
    if (!cfg) {
      try {
        const cn = await resolveWcnCity(city);
        if (cn) cfg = { city: cn.city, wcnCode: cn.wcnCode, country: 'CN', provider: 'cn' };
      } catch { /* 中国天气网不可用则继续 */ }
    }
    // 3) 仍解析不到：保存城市名即可，天气阶段再用中国天气网按名解析（不再直接报「找不到城市」）
    if (!cfg) cfg = { city, country: 'CN', provider: 'cn-name' };
    saveWeatherConfig(cfg);
    weatherCache = { ts: 0, data: null }; // 强制重新拉取
    return { enabled: true, set: true, message: `已设置为 ${cfg.city}`, ...(await loadWeather()) };
  }

  const cfg = loadWeatherConfig();
  if (!cfg) {
    return { enabled: false, error: '未配置天气城市', hint: '在监控页填城市名并保存即可', cached: 0 };
  }

  const now = Date.now();
  if (weatherCache.data && weatherCache.ts && now - weatherCache.ts < WEATHER_TTL) {
    return { enabled: true, ...weatherCache.data, source: 'cache' };
  }

  return { enabled: true, ...(await loadWeather(cfg)) };
}

async function loadWeather(cfg) {
  const config = cfg || loadWeatherConfig();
  if (!config) return { error: '未配置天气城市', cached: 0 };

  // 已解析出中国天气网城市代码时，国内优先走中国天气网（覆盖全国县级以上、国内域名稳定）
  if (String(config.wcnCode || '').trim()) {
    try {
      const out = await fetchWcn(config);
      weatherCache = { ts: Date.now(), data: out };
      saveLastWeather(out);
      return { ...out, source: 'wcn' };
    } catch (err) {
      // 中国天气网不可用则继续走下面的海外源兜底
    }
  }

  // 允许强制指定数据源：SS_WEATHER_PROVIDER=wttr 时跳过 Open-Meteo
  if (String(process.env.SS_WEATHER_PROVIDER || '').toLowerCase() === 'wttr') {
    try {
      const out = await fetchWttr(config);
      weatherCache = { ts: Date.now(), data: out };
      saveLastWeather(out);
      return { ...out, source: 'wttr' };
    } catch (err) {
      const last = readLastWeather();
      if (last) {
        return { ...last, enabled: true, stale: true, staleAt: last.fetchedAt || '', error: '', source: 'stale' };
      }
      return { error: `天气获取失败（wttr.in 不可达：${err.message}）`, cached: Date.now() - weatherCache.ts };
    }
  }

  // 主源：Open-Meteo（海外/可访问环境）
  try {
    const url =
      `${FORECAST_URL}?latitude=${config.latitude}&longitude=${config.longitude}` +
      `&current=temperature_2m,weather_code,relative_humidity_2m,wind_speed_10m,apparent_temperature` +
      `&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=3`;
    const forecast = await fetchJson(url, WEATHER_TIMEOUT);
    const out = toWeatherOut(forecast, config.city);
    weatherCache = { ts: Date.now(), data: out };
    saveLastWeather(out);
    return { ...out, source: 'fresh' };
  } catch (err) {
    // 备用源：wttr.in（国内网络通常可访问）
    try {
      const out = await fetchWttr(config);
      weatherCache = { ts: Date.now(), data: out };
      saveLastWeather(out);
      return { ...out, source: 'wttr' };
    } catch (err2) {
      // 第三备用源：中国天气网（国内域名，通常可达）
      let err3;
      try {
        const out = await fetchWcn(config);
        weatherCache = { ts: Date.now(), data: out };
        saveLastWeather(out);
        return { ...out, source: 'wcn' };
      } catch (e3) {
        err3 = e3;
      }
      // 三个源都不可达：退回上次成功数据，避免整块变成错误提示
      const last = readLastWeather();
      if (last) {
        return {
          ...last,
          enabled: true,
          stale: true,
          staleAt: last.fetchedAt || '',
          error: '',
          source: 'stale',
        };
      }
      return {
        error: `天气获取失败（三个源均不可达：${err.message} / ${err2.message} / ${err3.message}）`,
        cached: Date.now() - weatherCache.ts,
      };
    }
  }
}

/* ---------------- 自动识别本机城市 ---------------- */

// 时区 → 代表城市（离线兜底；IP 定位失败时才用，精度有限）
const TZ_CITY = {
  'Asia/Shanghai': { city: '上海', latitude: 31.2304, longitude: 121.4737 },
  'Asia/Chongqing': { city: '重庆', latitude: 29.5630, longitude: 106.5516 },
  'Asia/Harbin': { city: '哈尔滨', latitude: 45.8038, longitude: 126.5340 },
  'Asia/Urumqi': { city: '乌鲁木齐', latitude: 43.8256, longitude: 87.6168 },
  'Asia/Hong_Kong': { city: '香港', latitude: 22.3193, longitude: 114.1694 },
  'Asia/Macau': { city: '澳门', latitude: 22.1987, longitude: 113.5439 },
  'Asia/Taipei': { city: '台北', latitude: 25.0330, longitude: 121.5654 },
  'Asia/Tokyo': { city: '东京', latitude: 35.6762, longitude: 139.6503 },
  'Asia/Seoul': { city: '首尔', latitude: 37.5665, longitude: 126.9780 },
  'Asia/Singapore': { city: '新加坡', latitude: 1.3521, longitude: 103.8198 },
  'Europe/London': { city: '伦敦', latitude: 51.5074, longitude: -0.1278 },
  'Europe/Berlin': { city: '柏林', latitude: 52.5200, longitude: 13.4050 },
  'Europe/Paris': { city: '巴黎', latitude: 48.8566, longitude: 2.3522 },
  'America/New_York': { city: '纽约', latitude: 40.7128, longitude: -74.0060 },
  'America/Los_Angeles': { city: '洛杉矶', latitude: 34.0522, longitude: -118.2437 },
  'Australia/Sydney': { city: '悉尼', latitude: -33.8688, longitude: 151.2093 },
};

function timezoneCityHint() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const hit = TZ_CITY[tz];
    return hit ? { ...hit, source: 'timezone', timezone: tz } : null;
  } catch {
    return null;
  }
}

/** 公网 IP 定位源（按顺序尝试，任一成功即返回；均超时/失败则退回时区推断）。 */
const GEO_IP_SOURCES = [
  async () => {
    const j = await fetchJson('https://ipapi.co/json/', 6000);
    if (!j || !j.city) return null;
    return {
      city: j.city,
      region: j.region || '',
      country: j.country_code || '',
      latitude: Number(j.latitude),
      longitude: Number(j.longitude),
    };
  },
  async () => {
    const j = await fetchJson(
      'http://ip-api.com/json/?lang=zh-CN&fields=status,countryCode,regionName,city,lat,lon',
      6000
    );
    if (!j || j.status !== 'success' || !j.city) return null;
    return {
      city: j.city,
      region: j.regionName || '',
      country: j.countryCode || '',
      latitude: Number(j.lat),
      longitude: Number(j.lon),
    };
  },
  async () => {
    const j = await fetchJson('https://ipinfo.io/json', 6000);
    if (!j || !j.city) return null;
    const loc = String(j.loc || '').split(',');
    return {
      city: j.city,
      region: j.region || '',
      country: j.country || '',
      latitude: Number(loc[0]),
      longitude: Number(loc[1]),
    };
  },
];

/**
 * 自动识别本机城市并保存。
 * ?offline=1 或 SS_GEO_DISABLE=1 时跳过公网 IP 定位，只用本机时区推断。
 */
async function locateWeather(ctx) {
  const offline = ctx && ctx.query && String(ctx.query.get('offline') || '') === '1';
  const disabled = String(process.env.SS_GEO_DISABLE || '') === '1';
  let found = null;

  if (!offline && !disabled) {
    for (const load of GEO_IP_SOURCES) {
      try {
        const hit = await load();
        if (hit && Number.isFinite(hit.latitude) && Number.isFinite(hit.longitude)) {
          found = { ...hit, source: 'ip' };
          break;
        }
      } catch {
        /* 换下一个源 */
      }
    }
  }

  if (!found) found = timezoneCityHint();
  if (!found) {
    throw new HttpError(502, '自动识别失败：公网 IP 定位与本机时区推断都不可用，请手动填写城市');
  }

  const cfg = {
    city: found.city,
    country: found.country || '',
    latitude: found.latitude,
    longitude: found.longitude,
    locatedFrom: found.source,
    locatedAt: new Date().toISOString(),
  };
  saveWeatherConfig(cfg);
  weatherCache = { ts: 0, data: null };
  return {
    located: true,
    enabled: true, // locate 成功即视为已启用天气，否则前端 applyWeather 会当作离线（weatherState.enabled 缺失）
    locatedSource: found.source,
    timezone: found.timezone || '',
    region: found.region || '',
    message:
      found.source === 'ip'
        ? `已通过公网 IP 识别为 ${cfg.city}`
        : `已按本机时区（${found.timezone || '本地'}）推断为 ${cfg.city}，可在输入框改成更近的城市`,
    ...(await loadWeather(cfg)),
  };
}

module.exports = [
  ['GET', '/api/monitor', status],
  ['POST', '/api/monitor/weather/locate', locateWeather],
  ['GET', '/api/monitor/weather/diag', weatherDiag],
  ['GET', '/api/monitor/docker', docker],
  ['GET', '/api/monitor/weather', weatherStatus],
  ['POST', '/api/monitor/weather', (ctx) => weatherStatus(ctx, ctx.body && ctx.body.city)],
];
