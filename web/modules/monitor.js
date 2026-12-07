/**
 * 监控仪表盘：时间、设备、性能、CPU/内存、网络曲线、存储池、硬盘温度健康、
 * Docker 容器。深色科技风视觉样式参考自社区开源作品 NasPulse。
 *
 * 数据来自本机 /proc 与 /sys，Docker 状态单独接口、低频刷新。
 */

import { api, badge, button, bytes, duration, el, input, note, spinner, toast } from '../ui.js';

const REFRESH_MS = 2000;
const DOCKER_REFRESH_MS = 15000;
const HISTORY = 40;

const COLOR = {
  cpu: '#4dabf7',
  mem: '#a78bfa',
  netRx: '#34d399',
  netTx: '#f472b6',
};

const history = { rx: [], tx: [] };
let gradientSeq = 0;

function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function rateText(v) {
  if (v === null || v === undefined) return '—';
  return bytes(v) + '/s';
}

function tempText(v) {
  return Number.isFinite(v) ? `${v} °C` : '—';
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function clockParts(date) {
  const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return {
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    date: `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`,
    week: week[date.getDay()],
  };
}

/* ------------------------------------------------------------------ */
/* 图表                                                                */
/* ------------------------------------------------------------------ */

function spark(values, color, opts = {}) {
  const width = 260;
  const height = 56;
  const list = values.length ? values : [];
  if (list.length < 2) return el('div', { class: 'spark spark-empty' });

  const max = Math.max(opts.max || 0, ...list, 1);
  const step = width / (HISTORY - 1);
  const offset = HISTORY - list.length;
  const points = list.map((value, i) => {
    const x = (offset + i) * step;
    const y = height - 5 - (value / max) * (height - 12);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const id = `pulse-spark-${gradientSeq++}`;

  return el('div', {
    class: 'spark',
    html: `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity=".35"></stop>
        <stop offset="100%" stop-color="${color}" stop-opacity="0"></stop>
      </linearGradient></defs>
      <path d="M${points[0].split(',')[0]},${height} L${points.join(' L')} L${width},${height} Z" fill="url(#${id})"></path>
      <polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2"
        vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></polyline>
    </svg>`,
  });
}

/** 双线网络曲线（上传/下载），自动按峰值归一。 */
function netChart(rx, tx) {
  const width = 640;
  const height = 150;
  const all = [...rx, ...tx];
  if (all.length < 2) return el('div', { class: 'net-chart empty' }, el('span', { text: '正在采样…' }));

  const max = Math.max(...all, 1);
  const step = (width - 2) / (HISTORY - 1);

  const line = (values, color) => {
    const offset = HISTORY - values.length;
    const points = values.map((v, i) => {
      const x = 1 + (offset + i) * step;
      const y = height - 10 - (v / max) * (height - 24);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `<polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2"
      vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></polyline>`;
  };

  const grid = [0, 33, 66, 100]
    .map((t) => {
      const y = height - 10 - (t / 100) * (height - 24);
      return `<line x1="0" y1="${y.toFixed(1)}" x2="${width}" y2="${y.toFixed(1)}"
        stroke="currentColor" stroke-opacity=".08" stroke-dasharray="3 5"></line>`;
    })
    .join('');

  return el('div', {
    class: 'net-chart',
    html: `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      ${grid}${line(tx, COLOR.netTx)}${line(rx, COLOR.netRx)}
    </svg>`,
  });
}

/* ------------------------------------------------------------------ */
/* 卡片                                                                */
/* ------------------------------------------------------------------ */

/** 卡片标题前的小圆点颜色（颜色只做点缀，不铺满卡片）。 */
const CARD_DOT = {
  网络: '#22c55e',
  Docker: '#3b82f6',
  存储: '#a78bfa',
  能耗: '#f59e0b',
  CPU: '#60a5fa',
  内存: '#a78bfa',
  硬盘: '#a78bfa',
  网络流量: '#22c55e',
  温度: '#f59e0b',
};

function pulseCard(title, extra, ...body) {
  const color = CARD_DOT[title] || 'var(--muted)';
  return el('section', { class: 'pulse-card' },
    el('div', { class: 'pulse-head' },
      el('span', { class: 'pulse-title' },
        el('i', { class: 'pulse-dot', style: { background: color } }),
        title),
      extra || null),
    el('div', { class: 'pulse-body' }, ...body));
}

function metric(label, value, sub) {
  return el('div', { class: 'pulse-metric' },
    el('span', { class: 'pm-label', text: label }),
    el('b', { class: 'pm-value', text: value }),
    sub ? el('span', { class: 'pm-sub', text: sub }) : null);
}

function bar(percent, tone) {
  return el('div', { class: 'meter' + (tone ? ' ' + tone : '') },
    el('i', { style: { width: `${pct(percent)}%` } }));
}

/* ---------------- 时间 / 天气 ---------------- */
/* ---------------- 天气 / 农历 小组件 ---------------- */

/** WMO 天气码 → 图标（前端展示用）。 */
function weatherIcon(code) {
  const n = Number(code);
  if (n === 0 || n === 1) return '☀️';
  if (n === 2) return '⛅';
  if (n === 3) return '☁️';
  if (n === 45 || n === 48) return '🌫️';
  if (n >= 51 && n <= 57) return '🌦️';
  if (n >= 61 && n <= 67) return '🌧️';
  if (n >= 71 && n <= 77) return '🌨️';
  if (n >= 80 && n <= 82) return '🌧️';
  if (n >= 85 && n <= 86) return '🌨️';
  if (n >= 95) return '⛈️';
  return '🌡️';
}

/** 用 Intl 中文农历日历，本地算农历（不塞数据表）。 */
function lunarText(date) {
  try {
    const f = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric' });
    return String(f.format(date) || '').trim();
  } catch {
    return '';
  }
}

function weatherCell(weather) {
  if (!weather || !weather.enabled) {
    return el('div', { class: 'weather-box' },
      el('div', { class: 'cb-label', text: '天气' }),
      el('div', { class: 'cb-big', text: '离线' }),
      el('div', { class: 'cb-sub', text: '填城市名后显示' }));
  }
  if (weather.error) {
    return el('div', { class: 'weather-box' },
      el('div', { class: 'cb-label', text: '天气' }),
      el('div', { class: 'cb-big', text: '—' }),
      el('div', { class: 'cb-sub', text: weather.error }));
  }
  const temp = weather.temperature === null ? '—' : `${Math.round(weather.temperature)}°`;
  const feels = weather.feelsLike === null ? '' : `体感 ${Math.round(weather.feelsLike)}°`;
  return el('div', { class: 'weather-box' },
    el('div', { class: 'cb-label', text: weather.city || '天气' }),
    el('div', { class: 'cb-big', text: `${weatherIcon(weather.code)} ${temp}` }),
    el('div', { class: 'cb-sub', text: `${weather.condition || ''} · ${feels}` }));
}

function forecastStrip(days, includeLabel) {
  const labels = ['今天', '明天', '后天'];
  const list = Array.isArray(days) ? days.slice(0, 3) : [];
  if (!list.length) return null;
  return el('div', { class: 'forecast' },
    ...list.map((d, i) => el('div', { class: 'forecast-day' },
      el('span', { class: 'fd-label', text: labels[i] || '' }),
      el('span', { class: 'fd-icon', text: weatherIcon(d.code) }),
      el('span', { class: 'fd-temp', text: `${d.tempMax === null ? '—' : d.tempMax + '°'} / ${d.tempMin === null ? '—' : d.tempMin + '°'}` }),
      el('span', { class: 'fd-cond', text: d.condition || '' }))));
}

function clockCard(data, date, status, weather) {
  const parts = clockParts(date);
  const lunar = lunarText(date);
  let wx;
  if (weather && weather.enabled && !weather.error && weather.temperature !== null) {
    wx = `${weather.city || ''} ${Math.round(weather.temperature)}° ${weather.condition || ''}`.trim();
    if (weather.stale) {
      const t = new Date(weather.staleAt || '');
      if (!Number.isNaN(t.getTime())) {
        wx += `（数据 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}）`;
      }
    }
  } else if (weather && weather.error) {
    wx = '天气：' + weather.error;
  } else {
    wx = '天气：离线（填城市名）';
  }
  return el('section', { class: 'pulse-card clock-card span-all' },
    el('div', { class: 'clock-top' },
      el('div', { class: 'clock-date', text: `${parts.date} ${parts.week}` }),
      status),
    el('div', { class: 'clock-time', text: parts.time }),
    el('div', { class: 'clock-sub' },
      lunar ? el('span', { class: 'clock-lunar', text: '农历 ' + lunar }) : null,
      el('span', { class: 'clock-wx', text: wx })),
    el('div', { class: 'clock-meta' },
      el('span', { class: 'live-dot' }),
      el('span', { text: `${data.hostname || 'NAS'} · 运行 ${duration(data.uptime)}` })),
    forecastStrip(weather && weather.days));
}

/* ---------------- Docker ---------------- */
function dockerCard(state) {
  const ok = state && state.available;
  return pulseCard('Docker 容器',
    el('span', { class: 'pulse-chip', text: ok ? `${state.running} 运行 / ${state.total} 总数` : '不可用' }),
    ok
      ? (state.items.length
          ? el('div', { class: 'container-list' }, ...state.items.slice(0, 8).map((c) =>
              el('div', { class: 'container-row' },
                el('span', { class: `container-dot ${c.running ? 'on' : 'off'}` }),
                el('div', { class: 'container-main' },
                  el('b', { text: c.name }),
                  el('span', { text: c.image })),
                el('span', { class: 'container-status', text: c.running ? '运行中' : '已停止' }))))
          : el('div', { class: 'empty', text: '没有 Docker 容器' }))
      : el('div', { class: 'docker-offline' },
          el('div', { text: state && state.error ? state.error : '未检测到 Docker' }),
          el('div', { class: 'hint', text: '安装 Docker 并让应用用户加入 docker 组后，这里会显示容器状态。' })));
}

/* ------------------------------------------------------------------ */
/* 页面                                                                */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 仪表盘卡片（深色科技风：英文小标题 + 大数字 + 发光细条，样式参考自 NasPulse） */
/* ------------------------------------------------------------------ */

/** 数值徽章：越高越差。 */
function levelBadge(value, warnAt, badAt, labels = ['平稳', '偏高', '过高']) {
  if (value === null || value === undefined) return badge('—', 'default');
  const lv = value >= badAt ? 'error' : value >= warnAt ? 'warn' : 'ok';
  const text = value >= badAt ? labels[2] : value >= warnAt ? labels[1] : labels[0];
  return badge(text, lv);
}

/** 一行「标签 → 数值」。 */
function npRow(label, value) {
  return el('div', { class: 'np-row' },
    el('span', { class: 'np-label', text: label }),
    el('span', { class: 'np-value' }, value));
}

function npBig(value, unit) {
  return el('div', { class: 'np-main' },
    el('b', { class: 'np-big', text: String(value) }),
    unit ? el('span', { class: 'np-unit', text: unit }) : null);
}

/** HEALTH：环形分 + 一句话。 */
function npHealthCard(data) {
  const h = data.health || { score: 0, issues: [], text: '未知' };
  const score = Number(h.score) || 0;
  const color = score >= 80 ? 'var(--np-green)' : score >= 60 ? 'var(--np-amber)' : 'var(--np-red)';
  const card = pulseCard('HEALTH',
    el('span', { class: 'np-chip', text: h.issues && h.issues.length ? `${h.issues.length} 提示` : '正常' }),
    el('div', { class: 'np-health' },
      el('div', { class: 'score-donut np-ring', style: { background: `conic-gradient(${color} 0 ${score}%, rgba(255,255,255,.08) ${score}% 100%)` } },
        el('div', { class: 'sd-inner' }, el('b', { style: { color }, text: String(score) }))),
      el('div', { class: 'np-health-text' },
        el('strong', { text: h.text || '—' }),
        el('span', { text: (h.issues && h.issues[0]) || '各项指标正常' }))));
  return card;
}

/** DEVICE：设备与系统信息。 */
function npDeviceCard(data) {
  const mem = data.memory || {};
  return pulseCard('设备信息',
    el('span', { class: 'np-chip', text: data.primaryIp ? '在线' : '离线' }),
    el('div', { class: 'np-list' },
      npRow('节点', data.hostname || '—'),
      npRow('处理器', data.cpuModel || '—'),
      npRow('内存', bytes(mem.total)),
      npRow('本机 IP', data.primaryIp || '—')));
}

/** RESOURCE：CPU / 内存 / 负载 / 运行时长。 */
function npResourceCard(data) {
  const mem = data.memory || {};
  const load = data.load || [];
  const cpu = data.cpu;
  return pulseCard('CPU · 内存 · 温度',
    el('span', { class: 'np-chip', text: cpu === null ? '采样中' : '实时' }),
    el('div', { class: 'np-metric' },
      el('div', { class: 'np-metric-head' },
        el('span', { class: 'np-label', text: 'CPU' }),
        el('b', { class: 'np-val', text: cpu === null ? '—' : `${cpu}%` })),
      bar(cpu, 'np-bar-green')),
    el('div', { class: 'np-metric' },
      el('div', { class: 'np-metric-head' },
        el('span', { class: 'np-label', text: '内存' }),
        el('b', { class: 'np-val', text: `${pct(mem.percent)}%` })),
      bar(mem.percent, 'np-bar-purple')),
    el('div', { class: 'np-metric' },
      el('div', { class: 'np-metric-head' },
        el('span', { class: 'np-label', text: '温度' }),
        el('b', { class: 'np-val', text: Number.isFinite(data.cpuTemp) ? `${Math.round(data.cpuTemp)} °C` : '—' })),
      bar(Number.isFinite(data.cpuTemp) ? Math.min(100, data.cpuTemp) : 0, 'np-bar-amber')),
    el('div', { class: 'np-list np-list-tight' },
      npRow('负载', `${Number.isFinite(load[0]) ? load[0].toFixed(2) : '—'} / ${Number.isFinite(load[1]) ? load[1].toFixed(2) : '—'} / ${Number.isFinite(load[2]) ? load[2].toFixed(2) : '—'}`),
      npRow('运行时长', duration(data.uptime))));
}

/** PERFORMANCE：温度 / 风扇 / 容器。 */
function npPerfCard(data, dockerState) {
  const fans = Array.isArray(data.fans) ? data.fans : [];
  const fan = fans[0];
  const ok = dockerState && dockerState.available;
  return pulseCard('PERFORMANCE',
    el('span', { class: 'np-chip', text: Number.isFinite(data.cpuTemp) ? (data.cpuTemp >= 75 ? '偏热' : '正常') : '—' }),
    el('div', { class: 'np-main' },
      el('b', { class: 'np-big', text: Number.isFinite(data.cpuTemp) ? String(Math.round(data.cpuTemp)) : '—' }),
      el('span', { class: 'np-unit', text: '°C' })),
    el('div', { class: 'np-grid2' },
      el('div', { class: 'np-cell' },
        el('span', { class: 'np-label', text: 'FAN' }),
        el('b', { class: 'np-cell-val', text: fan ? `${fan.rpm} RPM` : '—' })),
      el('div', { class: 'np-cell' },
        el('span', { class: 'np-label', text: 'CONTAINER' }),
        el('b', { class: 'np-cell-val', text: ok ? `${dockerState.running}/${dockerState.total}` : '—' }))));
}

/** NETWORK：上传/下载 + 曲线。 */
function npNetCard(data) {
  const net = data.net;
  const card = pulseCard('网络流量',
    el('span', { class: 'np-chip', text: data.connections === null || data.connections === undefined ? '—' : `${data.connections} 连接` }),
    el('div', { class: 'np-net-rates' },
      el('div', { class: 'np-net-item' },
        el('span', { class: 'np-label', text: '上传' }),
        el('b', { class: 'np-net-val up', text: rateText(net ? net.tx : null) })),
      el('div', { class: 'np-net-item' },
        el('span', { class: 'np-label', text: '下载' }),
        el('b', { class: 'np-net-val down', text: rateText(net ? net.rx : null) }))),
    netChart(history.rx, history.tx));
  card.classList.add('np-net-card');
  return card;
}

/** STORAGE：读写速率 + 存储池占用。 */
function npStorageCard(data) {
  const io = data.diskIo || { read: 0, write: 0 };
  const pools = Array.isArray(data.pools) ? data.pools : [];
  const card = pulseCard('存储池',
    el('span', { class: 'np-chip', text: `${pools.length} 个卷` }),
    el('div', { class: 'np-grid2' },
      el('div', { class: 'np-cell' },
        el('span', { class: 'np-label', text: '读取' }),
        el('b', { class: 'np-cell-val', text: rateText(io.read) })),
      el('div', { class: 'np-cell' },
        el('span', { class: 'np-label', text: '写入' }),
        el('b', { class: 'np-cell-val', text: rateText(io.write) }))),
    el('div', { class: 'np-pools' }, ...pools.slice(0, 4).map((p) => el('div', { class: 'np-pool' },
      el('div', { class: 'np-pool-head' },
        el('span', { class: 'np-pool-name', text: p.mountpoint }),
        el('span', { class: 'np-pool-pct', text: `${p.percent || 0}% · ${bytes(p.used)} / ${bytes(p.size)}` })),
      bar(p.percent, (p.percent || 0) >= 90 ? '' : 'np-bar-green')))));
  card.classList.add('np-storage-card');
  return card;
}

/** HARD DRIVE：每块盘一列。 */
function npDrivesCard(data) {
  const disks = Array.isArray(data.disks) ? data.disks : [];
  const card = pulseCard('硬盘',
    el('span', { class: 'np-chip', text: `${disks.length} 块` }),
    disks.length
      ? el('div', { class: 'np-drives' }, ...disks.slice(0, 6).map((d) => {
          const name = String(d.device || '').replace('/dev/', '');
          const healthOk = Number.isFinite(d.temperature) ? d.temperature < 55 : null;
          const model = String(d.model || '').trim();
          const usage = d.usage || {};
          return el('div', { class: 'np-drive' },
            el('div', { class: 'np-drive-size', text: bytes(d.size) }),
            el('div', { class: 'np-drive-type', text: `${name} · ${d.rotational === true ? 'SATA HDD' : d.rotational === false ? 'SSD' : 'DISK'}` }),
            model ? el('div', { class: 'np-drive-model', text: model, title: model }) : null,
            usage.percent ? bar(usage.percent, usage.percent >= 90 ? 'danger' : '') : null,
            el('div', { class: 'np-drive-meta' },
              el('span', { text: '温度' }),
              el('b', { text: Number.isFinite(d.temperature) ? `${d.temperature}°C` : '—' })),
            el('div', { class: 'np-drive-meta' },
              el('span', { text: '健康' }),
              el('b', { class: healthOk === false ? 'np-bad' : 'np-good', text: healthOk === null ? '—' : healthOk ? '正常' : '偏热' })),
            el('div', { class: 'np-drive-meta' },
              el('span', { text: '已用' }),
              el('b', { text: usage.percent ? `${usage.percent}%` : '—' })));
        }))
      : el('div', { class: 'empty', text: '没有发现磁盘' }));
  card.classList.add('np-drive-card');
  return card;
}

/** ENERGY：功率与电费。 */
function npPowerCard(data) {
  const p = data.power;
  const money = (v) => `¥${(Number(v) || 0).toFixed(2)}`;
  if (!p) {
    const empty = pulseCard('能耗', null, el('div', { class: 'empty', text: '当前平台不支持能耗估算' }));
    empty.classList.add('np-power-card');
    return empty;
  }
  const card = pulseCard('能耗',
    el('span', { class: 'np-chip', text: '估算' }),
    el('div', { class: 'np-main' },
      el('b', { class: 'np-big', text: String(Math.round(p.watts)) }),
      el('span', { class: 'np-unit', text: 'W' })),
    el('div', { class: 'np-list np-list-tight' },
      npRow('今日', `${money(p.todayCost)} · ${(p.todayKwh || 0).toFixed(2)} 度`),
      npRow('本月', `${money(p.monthCost)} · 预估 ${money(p.monthEstimate)}`)));
  card.classList.add('np-power-card');
  return card;
}

/** 数据卡片的中文名（用于「添加卡片」面板）。 */
const CARD_NAMES = {
  clock: '时间天气',
  device: '设备信息',
  resource: 'CPU · 内存 · 温度',
  net: '网络流量',
  power: '能耗',
  storage: '存储池',
  drives: '硬盘',
  perf: '性能',
};
const CARD_RENDER_IDS = new Set(Object.keys(CARD_NAMES));

/** 可添加的快捷卡（一键跳转）。 */
const SHORTCUTS = {
  'sc-apps': { title: '应用中心', icon: '🗂', hash: '#/apps', desc: '一键部署常用应用' },
  'sc-checkup': { title: '一键体检', icon: '🩺', hash: '#/checkup', desc: '10 项系统检查' },
  'sc-cleanup': { title: '系统清理', icon: '🧹', hash: '#/cleanup', desc: '回收磁盘空间' },
  'sc-docker': { title: 'Docker', icon: '🐳', hash: '#/docker', desc: '容器与镜像' },
  'sc-net': { title: '网络诊断', icon: '🌐', hash: '#/netdiag', desc: '连通性与测速' },
};

const LAYOUT_KEY = 'ss-dash-layout';
const DEFAULT_LAYOUT = ['clock', 'device', 'resource', 'net', 'power', 'storage', 'drives'];

function shortcutCard(id) {
  const s = SHORTCUTS[id];
  return quickCard({ icon: s.icon, title: s.title, desc: s.desc, href: s.hash });
}

/** 通用快捷卡（页面入口 / 已安装应用）。 */
function quickCard({ icon, title, desc, href }) {
  return el('a', { class: 'pulse-card np-shortcut', href },
    el('span', { class: 'np-shortcut-icon', text: icon }),
    el('span', { class: 'np-shortcut-main' },
      el('strong', { text: title }),
      el('span', { text: desc })),
    el('span', { class: 'np-shortcut-go', text: '打开 →' }));
}

/** 按名字生成稳定的渐变色（目录里没有该应用时用）。 */
const TILE_COLORS = ['#4dabf7', '#a78bfa', '#f472b6', '#34d399', '#f59e0b', '#38bdf8', '#fb7185', '#22d3ee'];
function tileColor(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) % 9973;
  return TILE_COLORS[h % TILE_COLORS.length];
}

/**
 * 已安装应用卡：沿用「应用中心」的卡片样式
 * （图标 + 名称 + 分类 + 描述 + 打开按钮），点击直达该应用。
 */
function appCard(id, installedApps, catalog) {
  const appname = id.slice(4); // 'app:' 前缀
  const hit = installedApps.find((a) => a.appname === appname);
  const raw = hit && hit.name ? String(hit.name) : '';
  const name = (!raw || raw.includes('${') || raw.includes('{{')) ? appname : raw;

  // 在应用中心目录里找同名条目，复用它的图标/颜色/分类/描述
  const cat = (catalog || []).find((a) => a.id === appname)
    || (catalog || []).find((a) => String(a.name || '').toLowerCase() === name.toLowerCase());

  const icon = (cat && cat.icon) || name.trim().slice(0, 1).toUpperCase();
  const color = (cat && cat.color) || tileColor(appname);
  const category = (cat && cat.category) || '已安装';
  const desc = (cat && cat.desc) || '本机已安装的应用，点击直接打开';
  const version = (hit && hit.version) || (cat && cat.version) || '';

  const href = cat && cat.web && cat.web.port
    ? `http://${location.hostname}:${cat.web.port}${cat.web.path || '/'}`
    : `/app/${encodeURIComponent(appname)}`;

  const tile = el('article', { class: 'pulse-card app-tile', title: desc },
    el('div', { class: 'app-tile-head' },
      el('span', {
        class: 'app-tile-icon',
        style: { background: `linear-gradient(135deg, ${color}, color-mix(in srgb, ${color} 55%, #7c3aed))` },
        text: icon,
      }),
      el('div', { class: 'app-tile-title' },
        el('strong', { text: name }),
        el('span', { class: 'app-tile-cat', text: category })),
      el('span', { class: 'app-tile-badge', text: '已安装' })),
    el('p', { class: 'app-tile-desc', text: desc }),
    el('div', { class: 'app-tile-foot' },
      el('span', { class: 'app-tile-ver', text: version ? `v${version}` : '' }),
      el('button', {
        type: 'button', class: 'btn btn-primary app-tile-open', text: '打开',
        onclick: (e) => { e.stopPropagation(); window.location.href = href; },
      })));
  tile.addEventListener('click', () => { window.location.href = href; });
  return tile;
}

export async function render(root) {
  const content = el('div', { class: 'pulse-grid monitor-grid' });
  const status = el('span', { class: 'pill pill-ok', text: '实时' });
  const weatherInput = input({ placeholder: '城市名，如 上海、北京、广州', class: 'input pulse-weather-input' });
  const weatherBar = el('span', { class: 'muted small', text: '天气：离线（未配置）' });
  const addPanel = el('div', { class: 'dash-add' });
  let timer = null;
  let dockerTimer = null;
  let dockerState = null;
  let weatherState = null;
  let lastData = null;
  let editing = false;
  let installedApps = [];
  let catalog = [];
  let layout = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
      if (Array.isArray(saved) && saved.length) {
        return saved.filter((id) => CARD_RENDER_IDS.has(id) || SHORTCUTS[id] || String(id).startsWith('app:'));
      }
    } catch { /* ignore */ }
    return [...DEFAULT_LAYOUT];
  })();

  const CARD_RENDER = {
    clock: (d) => clockCard(d, new Date(), status, weatherState),
    device: (d) => npDeviceCard(d),
    resource: (d) => npResourceCard(d),
    net: (d) => npNetCard(d),
    power: (d) => npPowerCard(d),
    storage: (d) => npStorageCard(d),
    drives: (d) => npDrivesCard(d),
    perf: (d) => npPerfCard(d, dockerState),
  };

  function saveLayout() {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* ignore */ }
  }

  function repaint() {
    if (lastData) paint(lastData);
  }

  function moveCard(id, dir) {
    const i = layout.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= layout.length) return;
    [layout[i], layout[j]] = [layout[j], layout[i]];
    saveLayout();
    repaint();
  }

  function removeCard(id) {
    layout = layout.filter((x) => x !== id);
    saveLayout();
    repaint();
  }

  function addCard(id) {
    if (!layout.includes(id)) layout.push(id);
    saveLayout();
    repaint();
  }

  /** 编辑模式：卡片可拖拽 + 左右移动/移除按钮。 */
  function decorate(node, id) {
    node.classList.add('dash-editing');
    node.setAttribute('draggable', 'true');
    node.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', id);
      e.dataTransfer.effectAllowed = 'move';
      node.classList.add('dash-dragging');
    });
    node.addEventListener('dragend', () => node.classList.remove('dash-dragging'));
    node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('dash-over'); });
    node.addEventListener('dragleave', () => node.classList.remove('dash-over'));
    node.addEventListener('drop', (e) => {
      e.preventDefault();
      node.classList.remove('dash-over');
      const from = e.dataTransfer.getData('text/plain');
      if (!from || from === id) return;
      layout = layout.filter((x) => x !== from);
      layout.splice(layout.indexOf(id), 0, from);
      saveLayout();
      repaint();
    });

    const tools = el('div', { class: 'dash-tools' },
      el('button', { type: 'button', title: '前移', text: '←', onclick: (e) => { e.preventDefault(); moveCard(id, -1); } }),
      el('button', { type: 'button', title: '后移', text: '→', onclick: (e) => { e.preventDefault(); moveCard(id, 1); } }),
      el('button', { type: 'button', title: '移除', text: '✕', onclick: (e) => { e.preventDefault(); removeCard(id); } }));
    node.appendChild(tools);
  }

  function paintAddPanel() {
    if (!editing) { addPanel.replaceChildren(); addPanel.style.display = 'none'; return; }
    addPanel.style.display = '';
    const all = [...Object.keys(CARD_RENDER), ...Object.keys(SHORTCUTS)];
    const available = all.filter((id) => !layout.includes(id));
    const name = (id) => (SHORTCUTS[id] ? SHORTCUTS[id].title : CARD_NAMES[id] || id);
    const freeApps = installedApps.filter((a) => !layout.includes('app:' + a.appname));

    addPanel.replaceChildren(
      el('div', { class: 'dash-add-row' },
        el('span', { class: 'dash-add-title', text: '监控卡片：' }),
        ...available.slice(0, 12).map((id) => el('button', {
          type: 'button', class: 'dash-add-item', text: `＋ ${name(id)}`,
          onclick: () => addCard(id),
        })),
        available.length ? null : el('span', { class: 'hint', text: '已全部添加' })),
      el('div', { class: 'dash-add-row' },
        el('span', { class: 'dash-add-title', text: '已安装应用：' }),
        ...(freeApps.length
          ? freeApps.slice(0, 12).map((a) => el('button', {
              type: 'button', class: 'dash-add-item', text: `＋ ${a.name}`,
              onclick: () => addCard('app:' + a.appname),
            }))
          : [el('span', { class: 'hint', text: installedApps.length ? '都已添加' : '未检测到已安装应用' })]),
        el('span', { style: { flex: '1' } }),
        el('button', {
          type: 'button', class: 'btn btn-ghost', text: '恢复默认',
          onclick: () => { layout = [...DEFAULT_LAYOUT]; saveLayout(); repaint(); },
        })));
  }

  function paint(data) {
    lastData = data;
    history.rx.push(data.net ? data.net.rx : 0);
    history.tx.push(data.net ? data.net.tx : 0);
    if (history.rx.length > HISTORY) history.rx.shift();
    if (history.tx.length > HISTORY) history.tx.shift();

    const nodes = [];
    for (const id of layout) {
      let node = null;
      if (SHORTCUTS[id]) node = shortcutCard(id);
      else if (String(id).startsWith('app:')) node = appCard(id, installedApps, catalog);
      else if (CARD_RENDER[id]) node = CARD_RENDER[id](data);
      if (!node) continue;
      if (editing) decorate(node, id);
      nodes.push(node);
    }
    if (data.hint) nodes.unshift(note(data.hint, 'warn'));
    content.replaceChildren(...nodes);
    paintAddPanel();
    status.textContent = data.cpu === null ? '采样中' : '实时';
    status.className = 'pill ' + (data.cpu === null ? 'pill-warn' : 'pill-ok');
  }

  function applyWeather(w) {
    weatherState = w;
    if (weatherInput && w && w.city) weatherInput.value = w.city;
    if (!weatherState || !weatherState.enabled) {
      weatherBar.textContent = '天气：离线（未配置，填城市名保存）';
    } else if (weatherState.error) {
      weatherBar.textContent = `天气：${weatherState.city || ''} · ${weatherState.error}`;
    } else {
      const temp = weatherState.temperature === null ? '—' : `${Math.round(weatherState.temperature)}°`;
      let line = `天气：${weatherState.city || ''} ${temp} ${weatherState.condition || ''}`;
      if (weatherState.stale) {
        const t = new Date(weatherState.staleAt || '');
        if (!Number.isNaN(t.getTime())) {
          line += `（数据 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}，天气源暂不可达）`;
        }
      }
      weatherBar.textContent = line;
    }
    if (lastData) paint(lastData);
  }

  let autoLocated = false;
  async function autoLocate() {
    try {
      const w = await api('/api/monitor/weather/locate', {});
      applyWeather(w);
      toast((w && w.message) || '已自动识别本机城市', 'ok');
    } catch (err) {
      toast((err && err.message) || '自动识别失败，请手动填写城市', 'warn');
    }
  }

  async function loadWeather() {
    try {
      const w = await api('/api/monitor/weather');
      applyWeather(w);
      // 首次且还没配置城市时，自动识别一次本机城市
      if (!autoLocated && (!w || !w.enabled)) {
        autoLocated = true;
        await autoLocate();
      }
    } catch {
      weatherBar.textContent = '天气：获取失败';
    }
  }

  async function saveWeather() {
    try {
      const w = await api('/api/monitor/weather', { city: weatherInput.value.trim() });
      toast(w.set ? w.message : '天气已更新', 'ok');
      applyWeather(w);
    } catch (err) {
      toast(err.message, 'warn');
    }
  }

  async function load(silent) {
    if (!silent) content.replaceChildren(spinner('正在读取运行状态…'));
    try {
      const data = await api('/api/monitor');
      paint(data);
    } catch (err) {
      if (!silent) content.replaceChildren(note('读取运行状态失败：' + err.message, 'error'));
      else toast('运行状态刷新失败：' + err.message, 'error');
    }
  }

  async function loadDocker() {
    try {
      const data = await api('/api/monitor/docker');
      dockerState = data;
      if (lastData) paint(lastData); // 刷新后重绘，让 Docker 卡更新
    } catch {
      /* Docker 不可用时保持原样 */
    }
  }

  // 全屏监控模式：隐藏应用外壳，仪表盘铺满屏幕；支持浏览器原生全屏
  const exitBtn = el('button', { class: 'kiosk-exit', type: 'button', text: '✕ 退出监控', onclick: () => exitKiosk() });
  function enterKiosk() {
    document.body.classList.add('kiosk');
    const elm = document.documentElement;
    if (elm.requestFullscreen) elm.requestFullscreen().catch(() => { /* 不支持则不真正全屏 */ });
    root.appendChild(exitBtn);
  }
  function exitKiosk() {
    document.body.classList.remove('kiosk');
    if (exitBtn.parentNode) exitBtn.parentNode.removeChild(exitBtn);
    if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
  }
  document.addEventListener('fullscreenchange', function onFs() {
    // 用户按 Esc 退出全屏时，同步退出监控模式
    if (!document.fullscreenElement && document.body.classList.contains('kiosk')) {
      document.body.classList.remove('kiosk');
      if (exitBtn.parentNode) exitBtn.parentNode.removeChild(exitBtn);
    }
  });

  const editBtn = button('✎ 编辑布局', () => {
    editing = !editing;
    editBtn.textContent = editing ? '✓ 完成' : '✎ 编辑布局';
    repaint();
  }, { variant: 'ghost' });

  const toolbar = el('div', { class: 'pulse-toolbar' },
    button('刷新', () => { load(false); loadDocker(); loadWeather(); }, { variant: 'ghost' }),
    editBtn,
    button('⛶ 全屏监控', () => enterKiosk(), { variant: 'primary' }));
  const locateBtn = button('自动识别', () => autoLocate(), { variant: 'ghost' });
  locateBtn.title = '通过公网 IP 识别城市（会向第三方 IP 定位服务发送你的公网 IP）；失败时退回本机时区推断';
  const weatherRow = el('div', { class: 'pulse-weather-bar' },
    el('span', { class: 'field-label', text: '天气城市' }),
    weatherInput,
    button('保存并刷新', () => saveWeather(), { variant: 'ghost' }),
    button('更新天气', () => loadWeather(), { variant: 'ghost' }),
    locateBtn,
    weatherBar);
  // 天气与工具栏合并成一行，避免顶部留一大块空白
  root.appendChild(el('div', { class: 'pulse-top-row' }, weatherRow, toolbar));
  root.appendChild(addPanel);
  root.appendChild(content);

  async function loadCatalog() {
    try {
      const d = await api('/api/apps/catalog');
      catalog = (d && d.apps) || [];
      if (editing) repaint();
    } catch { /* 目录不可用时退回纯文字卡 */ }
  }

  async function loadInstalled() {
    try {
      const d = await api('/api/installed');
      installedApps = (d && d.apps) || [];
      if (editing) repaint();
    } catch { /* 没有已安装应用接口时忽略 */ }
  }

  await load(false);
  loadDocker();
  loadWeather();
  loadInstalled();
  loadCatalog();

  timer = setInterval(() => load(true), REFRESH_MS);
  dockerTimer = setInterval(loadDocker, DOCKER_REFRESH_MS);
  window.addEventListener('hashchange', () => {
    clearInterval(timer);
    clearInterval(dockerTimer);
  }, { once: true });
}
