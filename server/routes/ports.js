'use strict';

/**
 * 端口占用：列出本机所有监听端口及其归属进程。
 * 只读；Linux 优先 `ss -lntup`，退化 `netstat`；Windows 用 `netstat -ano`。
 */

const { run, findBin } = require('../lib/util');

const HIGH_RISK_PORTS = {
  21: 'FTP（明文）',
  23: 'Telnet（明文）',
  111: 'rpcbind',
  139: 'SMB',
  445: 'SMB',
  2375: 'Docker 未加密 API',
  3306: 'MySQL',
  5432: 'PostgreSQL',
  6379: 'Redis',
  9200: 'Elasticsearch',
  27017: 'MongoDB',
};

/** 监听地址是否对所有网卡开放。 */
function isExposed(addr) {
  const a = String(addr || '').replace(/^\[|\]$/g, '');
  if (a === '0.0.0.0' || a === '::' || a === '*' || a === '' || a === 'any') return true;
  if (a === '127.0.0.1' || a === '::1' || a === 'localhost') return false;
  return true;
}

/** 从 ss 的 users:(("name",pid=1,fd=3)) 里取进程名与 pid。 */
function parseSsProcess(rest) {
  const m = /\(\("([^"]+)",pid=(\d+)/.exec(rest);
  if (!m) return { process: '', pid: null };
  return { process: m[1], pid: Number(m[2]) };
}

/** 拆分 addr:port（兼容 [::]:80 与 0.0.0.0:80）。 */
function splitHostPort(local) {
  const s = String(local || '').trim();
  const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (v6) return { addr: v6[1], port: Number(v6[2]) };
  const idx = s.lastIndexOf(':');
  if (idx <= 0) return { addr: s, port: NaN };
  return { addr: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
}

async function viaSs() {
  const bin = findBin('ss');
  if (!bin) return null;
  const r = await run(bin, ['-lntup'], { timeout: 12000 });
  if (r.code !== 0) return null;
  const items = [];
  for (const line of String(r.stdout || '').split('\n').slice(1)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const proto = parts[0];
    const state = parts[1];
    const { addr, port } = splitHostPort(parts[4]);
    if (!Number.isFinite(port)) continue;
    const { process: pname, pid } = parseSsProcess(parts.slice(6).join(' '));
    items.push({ proto, state, addr, port, process: pname, pid });
  }
  return { tool: 'ss', items };
}

async function viaNetstat() {
  const bin = findBin(process.platform === 'win32' ? 'netstat' : 'netstat');
  if (!bin) return null;
  const args = process.platform === 'win32' ? ['-ano'] : ['-lntup'];
  const r = await run(bin, args, { timeout: 12000 });
  if (r.code !== 0) return null;
  const out = String(r.stdout || '');
  const items = [];

  if (process.platform === 'win32') {
    for (const line of out.split('\n')) {
      const t = line.trim().split(/\s+/);
      if (!t.length || !/^(TCP|UDP)$/i.test(t[0])) continue;
      const proto = t[0].toLowerCase();
      const { addr, port } = splitHostPort(t[1]);
      if (!Number.isFinite(port)) continue;
      const isTcp = proto === 'tcp';
      const state = isTcp ? (t[3] || '') : '';
      const pid = Number(isTcp ? t[4] : t[3]) || null;
      items.push({ proto, state, addr, port, process: '', pid });
    }
    return { tool: 'netstat', items };
  }

  // 非 Windows 且没有 ss：按 netstat -lntup 近似解析
  for (const line of out.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t.length < 4 || !/^(tcp|udp)/i.test(t[0])) continue;
    const proto = t[0].toLowerCase();
    const local = t[3];
    const { addr, port } = splitHostPort(local);
    if (!Number.isFinite(port)) continue;
    const { process: pname, pid } = parseSsProcess(t.slice(6).join(' '));
    items.push({ proto, state: t[5] || '', addr, port, process: pname, pid });
  }
  return { tool: 'netstat', items };
}

/** 批量补充进程所属用户。 */
async function withUsers(items) {
  const pids = [...new Set(items.map((i) => i.pid).filter((p) => Number.isInteger(p) && p > 0))].slice(0, 200);
  if (!pids.length || !findBin('ps')) return items;
  const r = await run('ps', ['-o', 'pid=,user=,comm=', '-p', pids.join(',')], { timeout: 8000 });
  const map = new Map();
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m) map.set(Number(m[1]), { user: m[2], comm: m[3].trim() });
  }
  return items.map((it) => {
    const hit = it.pid ? map.get(it.pid) : null;
    return {
      ...it,
      user: hit ? hit.user : '',
      process: it.process || (hit ? hit.comm : ''),
    };
  });
}

/** Windows：用 tasklist 把 pid 映射成进程名。 */
async function withWindowsNames(items) {
  if (process.platform !== 'win32') return items;
  const bin = findBin('tasklist');
  if (!bin) return items;
  const r = await run(bin, ['/FO', 'CSV', '/NH'], { timeout: 10000 });
  const map = new Map();
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m) map.set(Number(m[2]), m[1]);
  }
  return items.map((it) => (it.pid && map.get(it.pid) ? { ...it, process: map.get(it.pid) } : it));
}

async function overview() {
  const scan = (await viaSs()) || (await viaNetstat());
  if (!scan) {
    return {
      available: false,
      tool: '',
      items: [],
      summary: { total: 0, tcp: 0, udp: 0, exposed: 0, risky: [] },
      note: '当前环境没有 ss / netstat，无法读取端口占用',
    };
  }

  let items = await withUsers(scan.items);
  items = await withWindowsNames(items);

  items = items.map((it) => {
    const label = HIGH_RISK_PORTS[it.port] || '';
    return {
      ...it,
      exposed: isExposed(it.addr),
      risky: Boolean(label),
      riskLabel: label,
    };
  });

  items.sort((a, b) => (a.port - b.port) || String(a.addr).localeCompare(String(b.addr)));

  const risky = items.filter((i) => i.risky).map((i) => ({ port: i.port, label: i.riskLabel, process: i.process }));

  return {
    available: true,
    tool: scan.tool,
    items,
    summary: {
      total: items.length,
      tcp: items.filter((i) => i.proto.startsWith('tcp')).length,
      udp: items.filter((i) => i.proto.startsWith('udp')).length,
      exposed: items.filter((i) => i.exposed).length,
      risky,
    },
  };
}

module.exports = [
  ['GET', '/api/ports', overview],
];
