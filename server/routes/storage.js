'use strict';

/**
 * 硬盘存储：磁盘清单（型号/容量/温度/健康）、分区占用、总容量汇总。
 * 全部只读；smartctl / lsblk 缺失时自动降级。
 */

const fs = require('node:fs');
const path = require('node:path');

const { run, findBin, ttlCacheMs, resolveUserPath, allowedRoots, badRequest } = require('../lib/util');

const SKIP_PREFIX = ['loop', 'ram', 'dm-', 'md', 'sr', 'zram', 'nbd'];

function readFile(file, max = 4096) {
  try {
    return fs.readFileSync(file, 'utf8').slice(0, max);
  } catch {
    return '';
  }
}

/** 从 /sys/block 读取磁盘基础信息（不依赖 lsblk）。 */
function sysDisks() {
  const base = '/sys/block';
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const disks = [];
  for (const name of names) {
    if (SKIP_PREFIX.some((p) => name.startsWith(p))) continue;
    const dir = path.join(base, name);
    const sectors = Number(readFile(path.join(dir, 'size'), 32).trim()) || 0;
    const size = sectors * 512;
    if (!size) continue;
    const rotational = readFile(path.join(dir, 'queue/rotational'), 8).trim();
    const model = readFile(path.join(dir, 'device/model'), 128).trim();
    const vendor = readFile(path.join(dir, 'device/vendor'), 64).trim();
    const serial = readFile(path.join(dir, 'device/serial'), 64).trim();
    let temp = null;
    for (const hw of ['hwmon0', 'hwmon1', 'hwmon2']) {
      const t = Number(readFile(path.join(dir, 'device', hw, 'temp1_input'), 32).trim());
      if (Number.isFinite(t) && t > 0) { temp = Math.round(t / 1000); break; }
    }
    disks.push({
      name,
      dev: '/dev/' + name,
      size,
      model: [vendor, model].filter(Boolean).join(' ').trim(),
      serial,
      type: rotational === '0' ? 'SSD' : 'HDD',
      temp,
      health: '',
    });
  }
  return disks;
}

/** smartctl 健康状态与温度。 */
async function enrichSmart(disks) {
  const bin = findBin('smartctl');
  if (!bin) return disks;
  // 所有盘并发补齐 SMART 信息（原 slice(0,8) 会让第 9 块之后的盘永远拿不到健康/温度）。
  // 并发执行，速度取决于最慢那块盘，而不是串行累加。
  await Promise.all(disks.map(async (disk) => {
    let r = await run(bin, ['-H', '-A', '-n', 'standby', disk.dev], { timeout: 12000 });
    let out = `${r.stdout || ''}\n${r.stderr || ''}`;
    // 有些 USB 硬盘盒 / 桥接芯片对 -n standby 不友好，读不到结论时再试一次
    if (!/overall-health|Health Status/i.test(out)) {
      r = await run(bin, ['-H', '-A', disk.dev], { timeout: 12000 });
      out = `${r.stdout || ''}\n${r.stderr || ''}`;
    }
    // 只认健康结论那一行，避免把 "open device failed" 之类误判成硬盘故障
    const healthLine = /SMART overall-health self-assessment test result:\s*(\S+)/i.exec(out)
      || /SMART Health Status:\s*(\S+)/i.exec(out);
    if (healthLine) {
      const verdict = healthLine[1].toUpperCase();
      disk.health = verdict.startsWith('PASS') ? 'PASSED' : verdict.startsWith('FAIL') ? 'FAILED' : '';
    }
    const t = /Temperature:\s*(\d+)/i.exec(out);
    if (t) disk.temp = Number(t[1]);
  }));
  return disks;
}

/** df 分区占用。 */
async function partitions() {
  if (process.platform !== 'linux') return [];
  const r = await run('df', ['-kP'], { timeout: 8000 });
  const items = [];
  for (const line of String(r.stdout || '').split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [dev, sizeK, usedK, availK, pct] = parts;
    // df 的挂载点可能是“最后一个字段且含空格”（如 "/data/My Files"），必须把第 6 个字段之后全部拼回
    const mount = parts.slice(5).join(' ');
    if (!/^\/dev\//.test(dev)) continue;
    const pctNum = Number(String(pct).replace('%', ''));
    if (!Number.isFinite(pctNum)) continue;
    items.push({
      dev,
      mount,
      size: Number(sizeK) * 1024,
      used: Number(usedK) * 1024,
      avail: Number(availK) * 1024,
      usedPct: pctNum,
    });
  }
  return items;
}

const storageOverviewCache = ttlCacheMs('storage-overview', 30_000);

async function loadOverview() {
  let disks = sysDisks();
  disks = await enrichSmart(disks);
  const parts = await partitions();

  const totalSize = disks.reduce((s, d) => s + d.size, 0);
  const totalUsed = parts.reduce((s, p) => s + p.used, 0);
  const totalAvail = parts.reduce((s, p) => s + p.avail, 0);

  return {
    disks,
    partitions: parts,
    summary: {
      diskCount: disks.length,
      totalSize,
      totalUsed,
      totalAvail,
      usedPct: totalSize ? Math.round((totalUsed / (totalUsed + totalAvail || 1)) * 100) : 0,
    },
  };
}

async function overview(ctx) {
  const refresh = ctx && ctx.query && String(ctx.query.get('refresh') || '') === '1';
  return storageOverviewCache.memo('overview', () => loadOverview(), { refresh });
}

/* ---------------- 目录类型占用统计（按扩展名分类） ---------------- */

const TYPE_MAP = [
  { key: 'video', label: '影音', exts: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'ts', 'm2ts', 'rmvb', 'webm', 'mpg', 'mpeg'] },
  { key: 'image', label: '图片', exts: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff', 'svg'] },
  { key: 'audio', label: '音乐', exts: ['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'ape', 'wma', 'dsf'] },
  { key: 'doc', label: '文档', exts: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv'] },
  { key: 'ebook', label: '电子书', exts: ['epub', 'mobi', 'azw3', 'djvu'] },
  { key: 'archive', label: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst'] },
  { key: 'program', label: '程序与镜像', exts: ['iso', 'img', 'exe', 'msi', 'apk', 'dmg', 'deb', 'rpm', 'appimage', 'bin'] },
];
const EXT_TO_TYPE = new Map();
for (const t of TYPE_MAP) for (const e of t.exts) EXT_TO_TYPE.set(e, t.key);
function occType(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  return EXT_TO_TYPE.get(ext) || 'other';
}

/** 可只读统计的根：授权目录 + 存储卷挂载点（只读统计，不写入、不删除）。 */
async function readableRoots() {
  const roots = new Set(allowedRoots());
  if (process.platform === 'linux') {
    try {
      const r = await run('df', ['-P'], { timeout: 8000 });
      for (const line of String(r.stdout || '').split('\n').slice(1)) {
        const parts = line.trim().split(/\s+/);
        const mount = parts[parts.length - 1];
        if (mount && /^\/(vol\d+|home|mnt|media)(\/|$)/.test(mount)) roots.add(mount);
      }
    } catch { /* df 不可用则只用授权目录 */ }
  }
  return [...roots].filter((p) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  });
}

/**
 * 只读统计的路径校验：授权目录 或 存储卷内均可（realpath + 根目录前缀，防符号链接逃逸）。
 * 其它位置仍按授权范围拒绝，保留原 403/404 提示。
 */
async function resolveReadableDir(raw) {
  try {
    return resolveUserPath(raw, { mustExist: true });
  } catch (authErr) {
    const target = path.resolve(String(raw));
    let real;
    try {
      real = fs.realpathSync(target);
    } catch (e) {
      if (e && e.code === 'ENOENT') throw badRequest('目录不存在：' + target);
      throw authErr;
    }
    let st;
    try { st = fs.statSync(real); } catch { throw authErr; }
    if (!st.isDirectory()) throw badRequest('该路径不是目录');
    const roots = await readableRoots();
    const ok = roots.some((root) => real === root || real.startsWith(root + path.sep));
    if (!ok) throw authErr;
    return real;
  }
}

/** 只读统计目录的文件类型占用：授权目录或存储卷内均可（存储卷免手动授权）。 */
async function occupancy(ctx) {
  const raw = ctx && ctx.query ? ctx.query.get('path') : null;
  if (!raw) throw badRequest('请填写要统计的目录路径');
  const target = await resolveReadableDir(raw);

  const MAX_FILES = 60000;
  const MAX_MS = 15000;
  const MAX_DEPTH = 6;
  const started = Date.now();

  const stats = new Map();
  for (const t of TYPE_MAP) stats.set(t.key, { key: t.key, label: t.label, size: 0, count: 0 });
  stats.set('other', { key: 'other', label: '其它', size: 0, count: 0 });

  const stack = [{ dir: target, depth: 0 }];
  let files = 0;
  let totalSize = 0;
  let truncated = false;

  while (stack.length) {
    if (files >= MAX_FILES || Date.now() - started > MAX_MS) { truncated = true; break; }
    const { dir, depth } = stack.pop();
    let dirents;
    try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of dirents) {
      if (files >= MAX_FILES || Date.now() - started > MAX_MS) { truncated = true; break; }
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (depth < MAX_DEPTH && !d.name.startsWith('.')) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!d.isFile()) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      files += 1;
      totalSize += st.size;
      const key = occType(d.name);
      const bucket = stats.get(key) || stats.get('other');
      bucket.size += st.size;
      bucket.count += 1;
    }
  }

  const categories = [...stats.values()].filter((c) => c.count > 0).sort((a, b) => b.size - a.size);

  return {
    path: target,
    files,
    totalSize,
    truncated,
    elapsedMs: Date.now() - started,
    categories,
  };
}

module.exports = [
  ['GET', '/api/storage/overview', overview],
  ['GET', '/api/storage/occupancy', occupancy],
];
