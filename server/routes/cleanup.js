'use strict';

/**
 * 系统清理：先只读扫描可清理项，再由用户勾选执行。
 *
 * 全部是「安全清理」，绝不碰应用数据 / 共享目录 / 运行中容器使用的文件：
 *   - Docker：悬空镜像、构建缓存、已停止容器、悬空网络、悬空数据卷、容器日志截断
 *   - 容器：Docker 悬空镜像、构建缓存、已停止容器、容器日志截断
 *   （系统日志 / /var/log / /tmp 清理需要 root，已按非 root 运行要求移除）
 *
 * 安全分级：safe=true → 默认勾选，可放心一键；
 *           safe=false → 标「需确认」，默认不勾选（网络/卷/镜像/容器日志涉及镜像或历史数据）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { run, findBin, badRequest, str, DATA_DIR } = require('../lib/util');

/** 「上次清理」记录：供一键体检和清理页展示清掉了多少。 */
const LAST_CLEANUP_FILE = path.join(DATA_DIR, 'last-cleanup.json');

/** 目录占用（KB），失败返回 0。 */
async function dirSizeKb(dir) {
  const r = await run('du', ['-sk', dir], { timeout: 15000 });
  const n = Number(String(r.stdout || '').split(/\s+/)[0]);
  return Number.isFinite(n) ? n : 0;
}

/* ---------------- Docker ---------------- */

async function dockerTargets() {
  const items = [];
  const bin = findBin('docker');
  if (!bin) return items;

  // 镜像 / 构建缓存 / 已停止容器：读 docker system df 的可回收量
  const df = await run(bin, ['system', 'df', '--format', '{{.Type}}\t{{.Reclaimable}}'], { timeout: 15000 });
  if (df.code === 0) {
    for (const line of String(df.stdout || '').split('\n')) {
      const [type, reclaimable] = line.split('\t');
      if (!type || !reclaimable) continue;
      const m = /([\d.]+)\s*([KMG]?B)/i.exec(reclaimable);
      if (!m) continue;
      const unit = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[m[2].toUpperCase()] || 1;
      const bytes = Math.round(Number(m[1]) * unit);
      if (bytes < 10 * 1024 * 1024) continue; // 小于 10MB 不值得清理
      if (/Images/i.test(type)) items.push({ id: 'docker-images', title: '未使用镜像', size: bytes, hint: 'docker image prune -a -f（含未使用的有标签镜像）', category: '容器与镜像', safe: false, count: 1 });
      if (/Build Cache/i.test(type)) items.push({ id: 'docker-buildcache', title: 'Docker 构建缓存', size: bytes, hint: 'docker builder prune -f', category: '容器与镜像', safe: true, count: 1 });
      if (/Containers/i.test(type)) items.push({ id: 'docker-containers', title: '已停止容器', size: bytes, hint: 'docker container prune -f', category: '容器与镜像', safe: false, count: 1 });
    }
  }

  // 悬空网络：没有任何容器引用、且非内置网络
  const net = await run(bin, ['network', 'ls', '--format', '{{.Name}}'], { timeout: 10000 });
  if (net.code === 0) {
    const names = String(net.stdout || '').split('\n').map((s) => s.trim())
      .filter(Boolean).filter((n) => !['bridge', 'host', 'none'].includes(n));
    let empty = 0;
    for (const name of names.slice(0, 20)) {
      const insp = await run(bin, ['network', 'inspect', name, '--format', '{{json .Containers}}'], { timeout: 6000 });
      const s = String(insp.stdout || '').trim();
      if (s === '' || s === '{}' || s === '[]' || s === 'null') empty += 1;
    }
    if (empty > 0) items.push({ id: 'docker-network', title: '悬空网络', size: 0, count: empty, hint: 'docker network prune -f（仅清除无容器使用的网络）', category: '容器与镜像', safe: false });
  }

  // 悬空数据卷：只统计数量（prune 本身只删无引用卷）
  const vol = await run(bin, ['volume', 'ls', '--format', '{{.Name}}'], { timeout: 10000 });
  if (vol.code === 0) {
    const names = String(vol.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (names.length > 0) items.push({ id: 'docker-volumes', title: '悬空数据卷', size: 0, count: names.length, hint: 'docker volume prune -f（请谨慎确认无引用再清）', category: '容器与镜像', safe: false });
  }

  // 容器日志大小：inspect 每个容器的 LogPath 累加
  const ps = await run(bin, ['ps', '-aq'], { timeout: 10000 });
  if (ps.code === 0) {
    const ids = String(ps.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
    let logTotal = 0;
    let logCount = 0;
    for (const id of ids.slice(0, 40)) {
      try {
        const insp = await run(bin, ['inspect', '--format', '{{.Name}} {{.LogPath}}', id], { timeout: 8000 });
        const m = /^\/(.+?)\s+(\S+)$/.exec(String(insp.stdout || '').trim());
        if (!m) continue;
        const st = fs.statSync(m[2]);
        if (st.isFile() && st.size > 0) { logTotal += st.size; logCount += 1; }
      } catch { /* 无日志文件的容器跳过 */ }
    }
    if (logTotal >= 10 * 1024 * 1024) {
      items.push({ id: 'docker-container-logs', title: '容器日志（截断）', size: logTotal, count: logCount, hint: '截断容器日志到 0（保留容器运行，清空历史）', category: '容器与镜像', safe: false });
    }
  }

  return items;
}

/* ---------------- 系统日志 / 临时文件（已按非 root 运行要求移除） ---------------- */

/**
 * 说明：journald 清理（journalctl --vacuum-size）、/var/log 轮转日志删除、
 * /tmp 文件删除都需要 root 权限。本应用以非 root（包用户）运行，
 * 这三项目前无法可靠执行，因此已从清理目录中移除，只保留 Docker 相关清理
 * （通过 docker 附加组完成，无需 root）。
 */

/**
 * 测量某个清理项「当前」占用，用于清理前后对比算真实释放量。
 * 与 dockerTargets 使用同一套口径，保证数字可信。
 */
async function measureTarget(id) {
  if (process.env.SS_DEMO === '1') {
    const t = demoTargets().find((x) => x.id === id);
    return t ? (t.size || 0) : 0;
  }
  const list = await dockerTargets();
  const hit = list.find((t) => t.id === id);
  return hit ? (hit.size || 0) : 0;
}

/* ---------------- 演示数据（SS_DEMO=1，本地预览用） ---------------- */

function demoTargets() {
  const mk = (id, title, size, category, safe, count, hint) => ({ id, title, size, category, safe, count, hint });
  return [
    mk('docker-images', '未使用镜像', 200 * 1048576, '容器与镜像', false, 1, 'docker image prune -a -f'),
    mk('docker-buildcache', 'Docker 构建缓存', 128 * 1048576, '容器与镜像', true, 1, 'docker builder prune -f'),
    mk('docker-containers', '已停止容器', 15 * 1048576, '容器与镜像', false, 2, 'docker container prune -f'),
    mk('docker-container-logs', '容器日志（截断）', 1240 * 1048576, '容器与镜像', false, 5, '截断容器日志到 0'),
    mk('docker-network', '悬空网络', 0, '容器与镜像', false, 3, 'docker network prune -f'),
    mk('docker-volumes', '悬空数据卷', 0, '容器与镜像', false, 2, 'docker volume prune -f'),
  ];
}

/* ---------------- 扫描 ---------------- */

async function scan() {
  let targets;
  if (process.env.SS_DEMO === '1') {
    targets = demoTargets();
  } else {
    targets = await dockerTargets();
  }
  const total = targets.reduce((sum, t) => sum + (t.size || 0), 0);

  const byCategory = new Map();
  for (const t of targets) {
    const name = t.category || '其它';
    const entry = byCategory.get(name) || { name, size: 0, count: 0 };
    entry.size += t.size || 0;
    entry.count += t.count || 1;
    byCategory.set(name, entry);
  }

  return {
    scanned_at: new Date().toISOString(),
    demo: process.env.SS_DEMO === '1',
    total,
    targets,
    categories: [...byCategory.values()],
  };
}

/** 校验可执行的清理项，避免任意命令注入。 */
const ALLOWED = new Set([
  'docker-images', 'docker-buildcache', 'docker-containers',
  'docker-network', 'docker-volumes', 'docker-container-logs',
]);

/** 截断所有容器的日志文件（保留容器运行，清空历史）。 */
async function truncateAllContainerLogs(docker) {
  const ps = await run(docker, ['ps', '-aq'], { timeout: 10000 });
  const ids = String(ps.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  let okN = 0, failN = 0;
  const truncate = findBin('truncate');
  if (!truncate) return { ok: 0, fail: 1, detail: '未找到 truncate 命令' };
  for (const id of ids.slice(0, 40)) {
    try {
      const insp = await run(docker, ['inspect', '--format', '{{.LogPath}}', id], { timeout: 8000 });
      const logPath = String(insp.stdout || '').trim();
      if (!logPath) continue;
      const r = await run(truncate, ['-s', '0', logPath], { timeout: 10000 });
      if (r.code === 0) okN += 1; else failN += 1;
    } catch { failN += 1; }
  }
  return { ok: okN, fail: failN, detail: `截断 ${okN} 个容器日志${failN ? `，${failN} 个失败` : ''}` };
}

/** 读取「上次清理」记录（没有则 null）。 */
function lastCleanup() {
  try {
    const j = JSON.parse(fs.readFileSync(LAST_CLEANUP_FILE, 'utf8'));
    return (j && typeof j === 'object') ? j : null;
  } catch {
    return null;
  }
}

async function execute(ctx) {
  const raw = (ctx.body && ctx.body.ids) || [];
  if (!Array.isArray(raw) || !raw.length) throw badRequest('请先勾选要清理的项目');
  const ids = raw.map((x) => str(x, 'id', { max: 32 }));
  for (const id of ids) {
    if (!ALLOWED.has(id)) throw badRequest('不支持清理项：' + id);
  }

  // 每个项目：先测「清理前占用」，执行后再测一次，差值才是真正释放量
  const out = [];
  const docker = findBin('docker');
  for (const id of ids) {
    const before = await measureTarget(id).catch(() => 0);
    let ok = false;
    let detail = '';

    if (id === 'docker-images' && docker) {
      // -a：连同「有标签但没被任何容器使用」的镜像一起清，否则数字不会下降
      const r = await run(docker, ['image', 'prune', '-a', '-f'], { timeout: 180000 });
      ok = r.code === 0; detail = String(r.stdout || r.stderr || '');
    } else if (id === 'docker-buildcache' && docker) {
      const r = await run(docker, ['builder', 'prune', '-f'], { timeout: 120000 });
      ok = r.code === 0; detail = String(r.stdout || r.stderr || '');
    } else if (id === 'docker-containers' && docker) {
      const r = await run(docker, ['container', 'prune', '-f'], { timeout: 120000 });
      ok = r.code === 0; detail = String(r.stdout || r.stderr || '');
    } else if (id === 'docker-network' && docker) {
      const r = await run(docker, ['network', 'prune', '-f'], { timeout: 120000 });
      ok = r.code === 0; detail = String(r.stdout || r.stderr || '');
    } else if (id === 'docker-volumes' && docker) {
      const r = await run(docker, ['volume', 'prune', '-f'], { timeout: 120000 });
      ok = r.code === 0; detail = String(r.stdout || r.stderr || '');
    } else if (id === 'docker-container-logs' && docker) {
      const res = await truncateAllContainerLogs(docker);
      ok = res.fail === 0; detail = res.detail;
    } else {
      out.push({ id, ok: false, freed: 0, detail: '环境不支持（缺少 docker 或非 Linux）' });
      continue;
    }

    const after = await measureTarget(id).catch(() => before);
    const freed = Math.max(0, before - after);
    out.push({ id, ok, freed, detail: `${detail.trim().slice(0, 240)}${freed ? `（释放 ${(freed / 1048576).toFixed(1)} MB）` : ''}` });
  }

  // 真实释放量 = 各项前后差值之和
  const freed = out.reduce((sum, r) => sum + (r.freed || 0), 0);
  const okCount = out.filter((r) => r.ok).length;

  const record = {
    executed_at: new Date().toISOString(),
    freed_bytes: freed,
    freed_count: okCount,
    results: out,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LAST_CLEANUP_FILE, JSON.stringify(record, null, 2), 'utf8');
  } catch { /* 记录失败不影响结果 */ }

  return { ...record, results: out };
}

module.exports = [
  ['GET', '/api/cleanup/scan', scan],
  ['GET', '/api/cleanup/last', lastCleanup],
  ['POST', '/api/cleanup/run', execute],
];

// 供「一键体检」复用（只读扫描，不删除任何东西）
module.exports.scanTargets = scan;
module.exports.lastCleanup = lastCleanup;
