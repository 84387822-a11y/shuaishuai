'use strict';

/**
 * 一键体检：一次查完 NAS 最该关心的 10 个维度，只读、不改动系统。
 *
 * 维度：系统与负载 / 内存与交换 / 存储容量 / 阵列(RAID)
 *       网络 / 关键服务 / Docker / 安全基线 / 内核日志
 *
 * 每项返回 { id, category, title, level(ok|warn|bad|unknown), summary, detail, advice }
 * 命令缺失或平台不支持时降级为「跳过」而不是报错。
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');

const { run, findBin, ttlCacheMs } = require('../lib/util');

/**
 * TCP 连通性探测：不需要 root，也不依赖 ICMP。
 * 用于 ping 无权限或网关禁 ping 时判断网关是否真的可达。
 */
function tcpProbe(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = new net.Socket();
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* 忽略 */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try {
      sock.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/** 依次探测常见管理端口，任一端口能建连即认为网关在线。 */
async function gatewayTcpReachable(host) {
  for (const port of [80, 443, 53, 22]) {
    // 53/22 多为 TCP 服务，能建连说明主机在线
    if (await tcpProbe(host, port)) return port;
  }
  return 0;
}

const CATEGORIES = [
  { key: 'system', label: '系统与负载' },
  { key: 'memory', label: '内存与交换' },
  { key: 'storage', label: '存储容量' },
  { key: 'cleanup', label: '可清理垃圾' },
  { key: 'raid', label: '阵列与文件系统' },
  { key: 'network', label: '网络' },
  { key: 'service', label: '关键服务' },
  { key: 'docker', label: 'Docker' },
  { key: 'security', label: '安全基线' },
  { key: 'log', label: '内核日志' },
];

const item = (id, category, title, level, summary, advice, detail) => ({
  id, category, title, level, summary, advice: advice || '', detail: detail || '',
});

const isLinux = process.platform === 'linux';

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/* ---------------- 系统与负载 ---------------- */

async function systemItems() {
  const items = [];
  const cores = os.cpus().length || 1;
  const [l1, l5, l15] = os.loadavg();
  const ratio = l1 / cores;
  items.push(item(
    'load', 'system', 'CPU 负载',
    ratio >= 1.5 ? 'bad' : ratio >= 0.8 ? 'warn' : 'ok',
    `1 分钟 ${l1.toFixed(2)} / 5 分钟 ${l5.toFixed(2)} / 15 分钟 ${l15.toFixed(2)}（${cores} 核）`,
    ratio >= 1 ? '有进程长期占满 CPU，可在「服务进程」里查看占用最高的进程' : '',
  ));

  const up = os.uptime();
  const days = Math.floor(up / 86400);
  const hours = Math.floor((up % 86400) / 3600);
  items.push(item(
    'uptime', 'system', '运行时长',
    up < 600 ? 'warn' : 'ok',
    days ? `${days} 天 ${hours} 小时` : `${hours} 小时`,
    up < 600 ? '系统刚重启过，若非主动重启建议查看内核日志是否有异常' : '',
  ));

  // CPU 温度（thermal zone）
  let temp = null;
  try {
    const zones = fs.readdirSync('/sys/class/thermal').filter((n) => n.startsWith('thermal_zone'));
    for (const z of zones) {
      const t = Number(readText(`/sys/class/thermal/${z}/temp`).trim());
      if (Number.isFinite(t) && t > 0) temp = Math.max(temp || 0, Math.round(t / 1000));
    }
  } catch { /* 无传感器 */ }
  if (temp !== null) {
    items.push(item(
      'cpu-temp', 'system', 'CPU 温度',
      temp >= 90 ? 'bad' : temp >= 80 ? 'warn' : 'ok',
      `${temp} °C`,
      temp >= 80 ? '温度偏高，检查散热风扇与机箱通风' : '',
    ));
  }

  items.push(item(
    'kernel', 'system', '系统内核',
    'ok',
    `${os.type()} ${os.release()}`,
    '',
    isLinux ? `主机名 ${os.hostname()}` : '当前不是 Linux，部分检查会跳过',
  ));
  return items;
}

/* ---------------- 内存与交换 ---------------- */

function memoryItems() {
  const items = [];
  const total = os.totalmem();
  const free = os.freemem();
  const usedPct = total ? Math.round(((total - free) / total) * 100) : 0;
  const mb = (n) => Math.round(n / 1048576);
  items.push(item(
    'memory', 'memory', '内存占用',
    usedPct >= 95 ? 'bad' : usedPct >= 85 ? 'warn' : 'ok',
    `已用 ${usedPct}%（${mb(total - free)} MB / ${mb(total)} MB）`,
    usedPct >= 90 ? '内存吃紧，检查是否有容器/进程泄漏' : '',
  ));

  if (isLinux) {
    const meminfo = readText('/proc/meminfo');
    const swapTotal = Number((/SwapTotal:\s+(\d+)/.exec(meminfo) || [])[1] || 0) * 1024;
    const swapFree = Number((/SwapFree:\s+(\d+)/.exec(meminfo) || [])[1] || 0) * 1024;
    if (swapTotal > 0) {
      const swapPct = Math.round(((swapTotal - swapFree) / swapTotal) * 100);
      items.push(item(
        'swap', 'memory', '交换分区',
        swapPct >= 80 ? 'warn' : 'ok',
        `已用 ${swapPct}%（${mb(swapTotal - swapFree)} MB / ${mb(swapTotal)} MB）`,
        swapPct >= 60 ? '交换使用较多，说明物理内存紧张' : '',
      ));
    } else {
      items.push(item('swap', 'memory', '交换分区', 'ok', '未启用交换分区', ''));
    }
  }
  return items;
}

/* ---------------- 存储容量 ---------------- */

async function storageItems() {
  const items = [];
  if (!isLinux) {
    items.push(item('platform', 'storage', '存储检查', 'warn', '非 Linux 环境，已跳过', ''));
    return items;
  }

  const df = await run('df', ['-kP'], { timeout: 8000 });
  const lines = String(df.stdout || '').split('\n').slice(1);
  let n = 0;
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [dev, sizeK, usedK, availK, pctStr, mount] = parts;
    if (/^(tmpfs|devtmpfs|overlay|squashfs|none)$/.test(dev) && !mount.startsWith('/vol')) continue;
    const pct = Number(String(pctStr).replace('%', ''));
    if (!Number.isFinite(pct) || pct <= 0) continue;
    n += 1;
    const gb = (k) => (Number(k) / 1048576).toFixed(1);
    items.push(item(
      'disk:' + mount, 'storage', `容量 ${mount}`,
      pct >= 95 ? 'bad' : pct >= 85 ? 'warn' : 'ok',
      `已用 ${pct}%（剩 ${gb(availK)} GB / 共 ${gb(sizeK)} GB）`,
      pct >= 85 ? '空间紧张，可到「系统清理」回收日志与缓存，或「文件管理」查大文件' : '',
      `设备 ${dev}`,
    ));
  }

  // inode：小文件海量时容量没满也会写不进去
  const dfi = await run('df', ['-iP'], { timeout: 8000 });
  for (const line of String(dfi.stdout || '').split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const mount = parts[5];
    if (!mount.startsWith('/vol')) continue;
    const pct = Number(String(parts[4]).replace('%', ''));
    if (!Number.isFinite(pct) || pct < 85) continue;
    items.push(item(
      'inode:' + mount, 'storage', `inode ${mount}`,
      pct >= 95 ? 'bad' : 'warn',
      `inode 已用 ${pct}%`,
      '文件数量接近上限，即使还有空间也可能无法新建文件',
    ));
  }

  if (!n) items.push(item('disk', 'storage', '存储容量', 'warn', '未读到磁盘信息', ''));
  return items;
}

/* ---------------- 可清理垃圾（复用系统清理的只读扫描） ---------------- */

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(2) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

async function cleanupItems() {
  try {
    const mod = require('./cleanup');
    const scanTargets = mod && mod.scanTargets;
    if (typeof scanTargets !== 'function') return { items: [], total: 0, count: 0 };

    const d = await scanTargets();
    const total = Number(d.total) || 0;
    const targets = d.targets || [];
    const cats = (d.categories || []).filter((c) => c.size > 0)
      .map((c) => `${c.name} ${fmtSize(c.size)}`).join('、');

    // 上次清理释放了多少（供展示）
    const last = (mod.lastCleanup && typeof mod.lastCleanup === 'function')
      ? mod.lastCleanup() : null;

    const itemBase = {
      items: [item(
        'cleanup', 'cleanup', '可清理垃圾',
        total >= 5 * 1024 ** 3 ? 'warn' : 'ok',
        total > 0
          ? `约 ${fmtSize(total)} 可释放（${cats || targets.length + ' 项'}）`
          : '暂无可清理内容',
        total > 0 ? '点上方「去系统清理」勾选后一键释放' : (last && last.freed_bytes ? `上次清理释放 ${fmtSize(last.freed_bytes)}` : ''),
        targets.slice(0, 6).map((t) => `${t.title || t.id} ${fmtSize(t.size)}`).join(' · '),
      )],
      total,
      count: targets.length,
      last,
    };
    return itemBase;
  } catch {
    return { items: [], total: 0, count: 0, last: null };
  }
}
;



// 说明：本应用以非 root 运行，smartctl 通常无法读取磁盘 SMART；
// 「硬盘健康」维度已从体检中移除，避免给出无法判定的项。


/* ---------------- 阵列与文件系统 ---------------- */

async function raidItems() {
  const items = [];
  if (!isLinux) return items;

  const mdstat = readText('/proc/mdstat');
  if (mdstat) {
    const arrays = mdstat.split('\n').filter((l) => /^md\d+\s*:/.test(l));
    for (const line of arrays) {
      const name = line.split(':')[0].trim();
      const degraded = /degraded|faulty|_/i.test(line.split('\n')[0]) && !/\[U+\]/.test(line);
      items.push(item(
        'raid:' + name, 'raid', `软阵列 ${name}`,
        degraded ? 'bad' : 'ok',
        degraded ? '阵列降级或有成员盘异常' : '阵列状态正常',
        degraded ? '尽快更换故障盘并重建，避免数据风险' : '',
        line.trim().slice(0, 160),
      ));
    }
  }

  const bin = findBin('btrfs');
  if (bin) {
    const mounts = String((await run('mount', [], { timeout: 8000 })).stdout || '')
      .split('\n').filter((l) => / btrfs /.test(l))
      .map((l) => l.split(/\s+/)[4]).filter((m) => m && m.startsWith('/vol'));
    for (const m of mounts.slice(0, 6)) {
      const r = await run(bin, ['device', 'stats', m], { timeout: 10000 });
      const text = String(r.stdout || '');
      const errs = (text.match(/(read|write|flush|corruption)_errs\s+(\d+)/g) || [])
        .map((s) => Number(s.split(/\s+/)[1])).reduce((a, b) => a + b, 0);
      if (errs > 0) {
        items.push(item('btrfs:' + m, 'raid', `文件系统 ${m}`, 'warn',
          `btrfs 累计错误 ${errs} 次`, '存在底层读写错误，检查硬盘与线缆', text.slice(0, 200)));
      }
    }
  }
  if (!items.length) items.push(item('raid', 'raid', '阵列与文件系统', 'ok', '未检测到软阵列，文件系统无异常上报', ''));
  return items;
}

/* ---------------- 网络 ---------------- */

async function networkItems() {
  const items = [];
  if (!isLinux) {
    items.push(item('net', 'network', '网络检查', 'warn', '非 Linux 环境，已跳过', ''));
    return items;
  }

  const route = String((await run('ip', ['route'], { timeout: 6000 })).stdout || '');
  const gw = (/default via (\S+)/.exec(route) || [])[1];
  if (gw) {
    const ping = await run('ping', ['-c', '2', '-W', '2', gw], { timeout: 8000 });
    const pout = `${ping.stdout || ''}\n${ping.stderr || ''}`;
    const noPingPerm = /operation not permitted|permission denied|socket:/i.test(pout);
    if (ping.code === 0) {
      items.push(item('gateway', 'network', '网关连通', 'ok', `网关 ${gw} 可达`, ''));
    } else {
      // ping 不通或没有 ICMP 权限时，用 TCP 探测兜底（不需要 root，结论更准）
      const port = await gatewayTcpReachable(gw);
      if (port) {
        items.push(item(
          'gateway', 'network', '网关连通', 'ok',
          `网关 ${gw} 可达（${noPingPerm ? '无 ping 权限' : 'ping 未响应'}，已通过 TCP ${port} 端口确认）`,
          '',
        ));
      } else if (noPingPerm) {
        items.push(item(
          'gateway', 'network', '网关连通', 'unknown',
          `无 ping 权限，TCP 探测也未连通网关 ${gw}，无法判断`,
          '本工具以非 root 运行；可打开路由器管理页或任意网页确认网络是否正常',
        ));
      } else {
        items.push(item(
          'gateway', 'network', '网关连通', 'warn',
          `网关 ${gw} 未响应 ping，TCP 探测也未连通`,
          '部分路由器禁用 ICMP 与管理端口（属正常）；可打开任意网页确认，若网页也打不开再查网线/交换机/路由器',
        ));
      }
    }
  } else {
    items.push(item('gateway', 'network', '网关连通', 'warn', '没有读到默认网关', '网络可能未配置'));
  }

  const dns = await run('getent', ['hosts', 'www.baidu.com'], { timeout: 6000 });
  items.push(item(
    'dns', 'network', 'DNS 解析', dns.code === 0 ? 'ok' : 'warn',
    dns.code === 0 ? '域名解析正常' : '域名解析失败',
    dns.code === 0 ? '' : '检查 DNS 设置，或上游网络是否可用',
  ));

  // 网卡错误包（只统计处于 up 状态且有流量的网卡）
  try {
    const nics = fs.readdirSync('/sys/class/net').filter((n) => n !== 'lo');
    for (const nic of nics) {
      const oper = readText(`/sys/class/net/${nic}/operstate`).trim();
      if (oper !== 'up') continue;
      const rx = Number(readText(`/sys/class/net/${nic}/statistics/rx_errors`).trim()) || 0;
      const tx = Number(readText(`/sys/class/net/${nic}/statistics/tx_errors`).trim()) || 0;
      if (rx + tx > 0) {
        items.push(item('nic:' + nic, 'network', `网卡 ${nic}`, 'warn',
          `收发错误 ${rx + tx} 个`, '网卡有错误包，检查网线、水晶头或驱动'));
      }
    }
  } catch { /* 忽略 */ }
  return items;
}

/* ---------------- 关键服务 ---------------- */

const KEY_SERVICES = [
  { key: 'smbd', label: 'SMB 共享' },
  { key: 'nfsd', label: 'NFS' },
  { key: 'sshd', label: 'SSH' },
  { key: 'dockerd', label: 'Docker 引擎' },
];

async function serviceItems() {
  const items = [];
  if (!isLinux) return items;
  const pgrep = findBin('pgrep');
  if (!pgrep) return items;

  for (const svc of KEY_SERVICES) {
    const r = await run(pgrep, ['-x', svc.key], { timeout: 5000 });
    const running = r.code === 0;
    items.push(item(
      'svc:' + svc.key, 'service', svc.label,
      running ? 'ok' : 'warn',
      running ? '运行中' : '未运行',
      running ? '' : `如果确实在用该服务，请到 fnOS 应用/系统设置里启动（${svc.key}）`,
    ));
  }
  return items;
}

/* ---------------- Docker ---------------- */

async function dockerItems() {
  const bin = findBin('docker');
  if (!bin) return [item('docker', 'docker', 'Docker', 'ok', '未安装 Docker，已跳过', '')];

  const ps = await run(bin, ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}'], { timeout: 10000 });
  if (ps.code !== 0) {
    return [item('docker', 'docker', 'Docker', 'warn', 'Docker 未运行或无权访问', '检查 Docker 服务状态', String(ps.stderr || '').slice(0, 160))];
  }
  const lines = String(ps.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let running = 0;
  const stopped = [];
  const restarting = [];
  for (const line of lines) {
    const [name, state, status] = line.split('\t');
    if (state === 'running') {
      running += 1;
      if (/Restarting|unhealthy/i.test(status || '')) restarting.push(name);
    } else {
      if (stopped.length < 6) stopped.push(name);
    }
  }
  const bad = restarting.length > 0;
  const warn = stopped.length > 0;
  return [item(
    'docker', 'docker', 'Docker 容器',
    bad ? 'bad' : warn ? 'warn' : 'ok',
    `运行中 ${running} 个 · 未运行 ${stopped.length} 个`,
    bad ? `容器反复重启：${restarting.join('、')}，查看其日志`
      : warn ? `未运行：${stopped.join('、')}（若是主动停止可忽略）` : '',
    lines.length ? lines.slice(0, 6).join(' | ') : '没有容器',
  )];
}

/* ---------------- 安全基线 ---------------- */

const RISKY_PORTS = new Set(['22', '23', '445', '3306', '5432', '6379', '9200', '27017']);

async function securityItems() {
  const items = [];
  if (!isLinux) return items;

  const sshd = readText('/etc/ssh/sshd_config');
  if (sshd) {
    const rootLogin = (/^\s*PermitRootLogin\s+(\S+)/m.exec(sshd) || [])[1] || 'prohibit-password';
    const pwdAuth = (/^\s*PasswordAuthentication\s+(\S+)/m.exec(sshd) || [])[1] || 'yes';
    const noRoot = /^no$/i.test(rootLogin);
    const keyOnly = /^no$/i.test(pwdAuth);
    items.push(item(
      'ssh', 'security', 'SSH 配置',
      noRoot && keyOnly ? 'ok' : 'warn',
      `root 登录 ${rootLogin} · 密码登录 ${pwdAuth}`,
      !noRoot || !keyOnly ? '如需更高安全性，可关闭 root 直登并改用密钥登录' : '',
    ));
  }

  // 防火墙规则检测需要 root（ufw / nft），本应用以非 root 运行，故体检不再检测该项，
  // 避免误报「未检测到启用的防火墙」。可到「设置 → 安全性」用系统自带界面查看。

  const ss = findBin('ss');
  if (ss) {
    const r = await run(ss, ['-ltnp'], { timeout: 8000 });
    const exposed = [];
    for (const line of String(r.stdout || '').split('\n')) {
      if (!/0\.0\.0\.0|\[::\]/.test(line)) continue;
      const m = /:(\d+)\s/.exec(line);
      if (m && RISKY_PORTS.has(m[1]) && !exposed.includes(m[1])) exposed.push(m[1]);
    }
    items.push(item(
      'ports', 'security', '对外高危端口',
      exposed.length ? 'warn' : 'ok',
      exposed.length ? `对全网监听：${exposed.join(', ')}` : '未发现对外开放的高危端口',
      exposed.length ? '如非必需，建议限制来源网段或改用内网访问' : '',
    ));
  }
  return items;
}

/* ---------------- 内核日志 ---------------- */

async function logItems() {
  const items = [];
  if (!isLinux) return items;
  const dmesg = findBin('dmesg');
  if (!dmesg) return items;

  const r = await run(dmesg, ['-l', 'err,emerg,alert', '--time-format', 'iso'], { timeout: 8000 });
  const lines = String(r.stdout || r.stderr || '').split('\n').filter(Boolean);
  const ioErr = lines.filter((l) => /I\/O error|EXT4-fs error|BTRFS error|blk_update_request|medium error/i.test(l));
  const other = lines.filter((l) => !ioErr.includes(l));

  if (ioErr.length) {
    items.push(item('log-io', 'log', '磁盘 I/O 错误', 'bad',
      `发现 ${ioErr.length} 条 I/O 错误`, '这类错误常与硬盘/线缆/供电有关，尽快备份并检查', ioErr.slice(0, 3).join(' | ').slice(0, 240)));
  }
  items.push(item(
    'log-err', 'log', '内核错误日志',
    other.length > 20 ? 'warn' : 'ok',
    other.length ? `本次启动以来 ${other.length} 条` : '没有错误日志',
    other.length > 20 ? '错误较多，建议逐条排查' : '',
    other.slice(0, 3).join(' | ').slice(0, 240),
  ));
  return items;
}

/* ---------------- 演示数据（本地预览用，SS_DEMO=1 生效） ---------------- */

function demoData() {
  const mk = (id, category, title, level, summary, advice) => item(id, category, title, level, summary, advice);
  const items = [
    mk('load', 'system', 'CPU 负载', 'ok', '1 分钟 0.42 / 5 分钟 0.55 / 15 分钟 0.61（4 核）'),
    mk('uptime', 'system', '运行时长', 'ok', '17 天 6 小时'),
    mk('cpu-temp', 'system', 'CPU 温度', 'ok', '42 °C'),
    mk('kernel', 'system', '系统内核', 'ok', 'Linux 6.1.0-fnos'),
    mk('memory', 'memory', '内存占用', 'ok', '已用 54%（4102 MB / 7616 MB）'),
    mk('swap', 'memory', '交换分区', 'ok', '已用 12%（240 MB / 2048 MB）'),
    mk('disk:/', 'storage', '容量 /', 'ok', '已用 38%（剩 39.7 GB / 共 64.0 GB）'),
    mk('disk:/vol1', 'storage', '容量 /vol1', 'warn', '已用 88%（剩 0.5 TB / 共 4.0 TB）', '空间紧张，可到「系统清理」回收日志与缓存，或「文件管理」查大文件'),
    mk('cleanup', 'cleanup', '可清理垃圾', 'warn', '约 317.3 MB 可释放（容器与镜像 200.6 MB、应用与文件 116.7 MB）', '点上方「去系统清理」勾选后一键释放'),
    mk('smart:/dev/sda', 'health', '硬盘 /dev/sda', 'ok', '健康状态正常 · 931.51 GB · 31 °C'),
    mk('smart:/dev/sdb', 'health', '硬盘 /dev/sdb', 'ok', '健康状态正常 · 119.24 GB'),
    mk('raid', 'raid', '阵列与文件系统', 'ok', '未检测到软阵列，文件系统无异常上报'),
    mk('gateway', 'network', '网关连通', 'ok', '网关 192.168.1.1 可达'),
    mk('dns', 'network', 'DNS 解析', 'ok', '域名解析正常'),
    mk('svc:smbd', 'service', 'SMB 共享', 'ok', '运行中'),
    mk('svc:docker', 'service', 'Docker 引擎', 'ok', '运行中'),
    mk('svc:nfsd', 'service', 'NFS', 'warn', '未运行', '如果确实在用该服务，请到 fnOS 应用/系统设置里启动（nfsd）'),
    mk('docker', 'docker', 'Docker 容器', 'ok', '运行中 6 个 · 未运行 1 个', '未运行：qbittorrent（若是主动停止可忽略）'),
    mk('ssh', 'security', 'SSH 配置', 'ok', 'root 登录 no · 密码登录 no'),
    mk('firewall', 'security', '防火墙', 'warn', '未检测到启用的防火墙', 'NAS 暴露在局域网/公网时建议开启防火墙规则'),
    mk('ports', 'security', '对外高危端口', 'ok', '未发现对外开放的高危端口'),
    mk('log-err', 'log', '内核错误日志', 'ok', '没有错误日志'),
  ];
  return finish(items, true, {
    cleanup: { total: 332_711_000, count: 2, last: { executed_at: new Date().toISOString(), freed_bytes: 1_204_000_000, freed_count: 5 } },
  });
}

function finish(items, demo, extra) {
  const bad = items.filter((i) => i.level === 'bad').length;
  const warn = items.filter((i) => i.level === 'warn').length;
  const ok = items.filter((i) => i.level === 'ok').length;
  const unknown = items.length - ok - warn - bad;
  const score = Math.max(0, Math.min(100, 100 - bad * 15 - warn * 5));
  return {
    scanned_at: new Date().toISOString(),
    demo: Boolean(demo),
    score,
    // total 只统计可评分（ok/warn/bad）项，避免带上 unknown 后前端环形图扇区合不满 100%；unknown 单独上报
    summary: { ok, warn, bad, unknown, total: ok + warn + bad },
    cleanup: (extra && extra.cleanup) || { total: 0, count: 0, last: null },
    categories: CATEGORIES,
    items,
    host: {
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      uptime: os.uptime(),
    },
  };
}

/* ---------------- 汇总 ---------------- */

const checkupScanCache = ttlCacheMs('checkup-scan', 20_000);

async function loadScan() {
  if (process.env.SS_DEMO === '1') return demoData();

  const cleanupRes = await cleanupItems().catch(() => ({ items: [], total: 0, count: 0, last: null }));
  const groups = await Promise.all([
    systemItems(),
    (async () => memoryItems())(),
    storageItems(),
    raidItems(),
    networkItems(),
    serviceItems(),
    dockerItems(),
    securityItems(),
    logItems(),
  ]);
  return finish([...groups.flat(), ...(cleanupRes.items || [])], false, {
    cleanup: { total: cleanupRes.total || 0, count: cleanupRes.count || 0, last: cleanupRes.last || null },
  });
}

async function scan(ctx) {
  const refresh = ctx && ctx.query && String(ctx.query.get('refresh') || '') === '1';
  return checkupScanCache.memo('scan', () => loadScan(), { refresh });
}

async function history() {
  return { items: [] };
}

module.exports = [
  ['GET', '/api/checkup/scan', scan],
  ['GET', '/api/checkup/history', history],
];
