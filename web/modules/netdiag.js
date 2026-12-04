/**
 * 网络诊断：连通性、带宽测速、流量统计、路由追踪、局域网设备。
 * 全部为本机探测，不抓包、不改网络配置。
 */

import {
  action, api, badge, button, card, codeBlock, el, input, note, segmented, spinner, stats, table, tabs, toast,
} from '../ui.js';
import { billingTab } from './billing.js';

const MAX_GAUGE = 1000; // 仪表盘满量程 Mbps

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

/** 把「多少秒」格式化成中文时长（秒/分钟/小时）。 */
function fmtDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return '—';
  if (s < 1) return '< 1 秒';
  if (s < 60) return `${Math.round(s)} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  return `${(s / 3600).toFixed(1)} 小时`;
}

/**
 * 参考测速工具的「实际体验」：把 Mbps 换算成日常场景的耗时/能不能播，
 * 比干看数字更容易理解。下行用下载时间，上行给上传耗时。
 */
function experienceRows(d) {
  const downMBps = (Number(d.downMbps) || 0) / 8; // MB/s
  const upMBps = (Number(d.upMbps) || 0) / 8;
  const sec = (mb, mbs) => (mbs > 0 ? mb / mbs : 0);

  // 能否流畅播放：4K 原盘 ~80Mbps、4K 在线 ~25Mbps、1080p ~10Mbps
  const down = Number(d.downMbps) || 0;
  let play = '仅能浏览网页 / 看标清';
  if (down >= 150) play = '可流畅播放 4K 原盘（蓝光级）';
  else if (down >= 80) play = '可流畅播放 4K 在线';
  else if (down >= 25) play = '可流畅播放 1080p 高清';
  else if (down >= 10) play = '可流畅播放 720p';
  else if (down >= 4) play = '可流畅播放标清';

  const rows = [{ label: '实际体验', value: play }];
  if (downMBps > 0) {
    rows.push({ label: '照片 5 MB', value: fmtDuration(sec(5, downMBps)) });
    rows.push({ label: '音乐专辑 500 MB', value: fmtDuration(sec(500, downMBps)) });
    rows.push({ label: '4K 电影 60 GB', value: fmtDuration(sec(60 * 1024, downMBps)) });
  }
  if (upMBps > 0) {
    rows.push({ label: '上传 1 GB 视频', value: fmtDuration(sec(1024, upMBps)) });
  }
  return rows;
}

/* ---------------- SVG 小部件 ---------------- */

function svgEl(name, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/** 圆环仪表：中央大数字（实时 Mbps）+ 换算 MB/s + 阶段提示 */
function ringGauge(label) {
  const size = 220;
  const r = 92;
  const c = 2 * Math.PI * r;
  const cx = size / 2;
  const svg = svgEl('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}` });
  const bg = svgEl('circle', { class: 'ring-bg', cx, cy: cx, r, fill: 'none', stroke: 'var(--border)', 'stroke-width': 14 });
  const fg = svgEl('circle', {
    class: 'ring-fg',
    cx, cy: cx, r, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 14,
    'stroke-linecap': 'round', transform: `rotate(-90 ${cx} ${cx})`,
    'stroke-dasharray': `0 ${c}`,
  });

  // 阶段提示（下载中 / 上传中 / 完成）——深色面板，文字固定浅色
  const stage = svgEl('text', {
    x: cx, y: cx - 54, 'text-anchor': 'middle', fill: 'var(--muted)',
    style: 'font-size:10.5px;letter-spacing:.08em',
  });
  stage.textContent = '就绪';

  // 主数字（Mbps）——深层面板固定浅色
  const text = svgEl('text', {
    x: cx, y: cx + 8, 'text-anchor': 'middle', fill: 'var(--text)',
    style: 'font-size:36px;font-weight:700;font-variant-numeric:tabular-nums',
  });
  text.textContent = '0';

  // 单位
  const unit = svgEl('text', {
    x: cx, y: cx + 28, 'text-anchor': 'middle', fill: 'var(--muted)',
    style: 'font-size:10.5px;letter-spacing:.12em',
  });
  unit.textContent = (label || 'Mbps').toUpperCase();

  // 换算后的 MB/s（参考图里的「≈ 22.8 MB/s」）
  const mbs = svgEl('text', {
    x: cx, y: cx + 52, 'text-anchor': 'middle', fill: 'var(--accent)',
    style: 'font-size:13px;font-weight:600',
  });
  mbs.textContent = '≈ 0.0 MB/s';

  svg.append(bg, fg, stage, text, unit, mbs);

  return {
    node: svg,
    set(mbps, opts = {}) {
      const v = Math.max(0, Number(mbps) || 0);
      const pct = Math.min(1, v / MAX_GAUGE);
      fg.setAttribute('stroke-dasharray', `${(c * pct).toFixed(2)} ${c}`);
      text.textContent = Number.isFinite(v) && v > 0 ? v.toFixed(2) : '0';
      mbs.textContent = `≈ ${(v / 8).toFixed(1)} MB/s`;
      if (opts.stage !== undefined) stage.textContent = opts.stage || '就绪';
    },
  };
}

/** 实时曲线：下行蓝、上行绿 */
function curveChart() {
  const w = 560;
  const h = 160;
  const svg = svgEl('svg', { width: '100%', height: h, viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'none' });
  // 深色面板固定浅色系（不跟随站点主题，避免白天模式下深底变浅字/浅线看不清）
  const grid = svgEl('g', { stroke: 'var(--border)', 'stroke-width': 1 });
  for (let i = 1; i <= 3; i += 1) {
    const y = (h / 4) * i;
    grid.appendChild(svgEl('line', { x1: 0, y1: y, x2: w, y2: y }));
  }
  const down = svgEl('polyline', { fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2 });
  const up = svgEl('polyline', { fill: 'none', stroke: 'var(--ok)', 'stroke-width': 2 });
  svg.append(grid, down, up);

  return {
    node: svg,
    set(samples) {
      const list = Array.isArray(samples) ? samples : [];
      if (list.length < 2) return;
      const yMax = Math.max(MAX_GAUGE / 10, ...list.map((s) => Math.max(s.down || 0, s.up || 0)));
      const px = (i) => (i / (list.length - 1)) * w;
      const py = (v) => h - (Math.min(yMax, v) / yMax) * (h - 8) - 4;
      down.setAttribute('points', list.map((s, i) => `${px(i).toFixed(1)},${py(s.down || 0).toFixed(1)}`).join(' '));
      up.setAttribute('points', list.map((s, i) => `${px(i).toFixed(1)},${py(s.up || 0).toFixed(1)}`).join(' '));
    },
  };
}

/* ---------------- 各标签页 ---------------- */

function connTab() {
  const box = el('div', { style: { display: 'grid', gap: '16px' } });
  const btn = button('开始检测', () => action(btn, run), { variant: 'primary' });
  const out = el('div', { style: { display: 'grid', gap: '12px' } });
  box.append(el('div', { class: 'form-actions' }, btn), note('检测常用站点：DNS 解析 + TCP 443 连接时延。', 'info'), out);

  async function run() {
    out.replaceChildren(spinner('正在检测…'));
    try {
      const d = await api('/api/netdiag/ping');
      out.replaceChildren(
        stats([
          { label: '可达', value: `${d.ok_count}/${d.total}`, sub: '个站点' },
          { label: '平均延迟', value: `${d.avg_ms} ms`, sub: '仅统计可达' },
        ]),
        table(
          [
            { label: '站点', key: 'name' },
            { label: '地址', key: 'host' },
            { label: 'IP', render: (row) => el('span', { class: 'mono wrap-any', text: row.ip || '—' }) },
            { label: '结果', render: (row) => (row.ok ? badge(row.ms + ' ms', 'ok') : badge(row.error || '不通', 'error')) },
          ],
          d.items || [],
          { empty: '没有数据' }
        )
      );
    } catch (err) {
      out.replaceChildren(note('检测失败：' + (err.message || err), 'error'));
    }
  }
  return box;
}

function speedTab() {
  const gauge = ringGauge('下行 Mbps');
  const curve = curveChart();
  const mode = { value: 'both' };
  const peek = el('div', { class: 'speed-stats' });
  const latencyRow = el('div', { class: 'speed-stats' });
  const lineInfo = el('div', { class: 'muted', text: '线路：综合（多线路并发）· 4 线程' });
  const trafficInfo = el('div', { class: 'muted', style: { fontSize: '11.5px' } });

  // 线路选择（国内 CDN 为主，避免只测海外端点导致结果偏低）
  const lineSel = el('select', { class: 'input select speed-line-select' },
    el('option', { value: 'auto', text: '综合（多线路并发）' }));
  lineSel.addEventListener('change', () => { lineInfo.textContent = `线路：${lineSel.selectedOptions[0]?.text || lineSel.value} · 4 线程`; });
  api('/api/speedtest/lines').then((r) => {
    const opts = (r && r.lines) || [];
    if (!opts.length) return;
    lineSel.replaceChildren(...opts.map((l) => el('option', { value: l.id, text: l.name })));
    lineSel.value = 'auto';
  }).catch(() => { /* 拿不到线路就用综合 */ });

  const startBtn = button('开始测速', () => action(startBtn, start), { variant: 'primary' });
  const stopBtn = button('停止', () => action(stopBtn, stop), { variant: 'ghost' });
  const expBox = el('div', { class: 'speed-experience' });

  const box = el('div', { style: { display: 'grid', gap: '16px' } },
    note('测速会消耗流量（约 100~300MB）。默认 4 线程并发、剔除前 1.2 秒预热，取稳定段平均；结果与所选线路有关，建议多测几条对比。上行受测速端点影响较大（公共端点多在境外），如需准确可设环境变量 SS_SPEED_UP_URL 指向自建上传端点。', 'warn'),
    el('div', { class: 'speed-panel' },
      el('div', { class: 'speed-left' },
        gauge.node,
        el('div', { class: 'speed-actions' }, startBtn, stopBtn),
        el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, lineSel),
        lineInfo,
        trafficInfo,
        el('div', { class: 'speed-modes' },
          segmented(
            [{ value: 'both', label: '双向' }, { value: 'down', label: '仅下行' }, { value: 'up', label: '仅上行' }],
            mode.value,
            (v) => { mode.value = v; }
          ))),
      el('div', { class: 'speed-right' }, peek, expBox)),
    card('实时曲线', '蓝色为下行，绿色为上行', curve.node)
  );

  let timer = null;
  let taskId = null;
  let pings = null; // 延迟/抖动/丢包（start 时测一次，render 并入右列六卡）

  function render(d) {
    const down = Number(d.downMbps || 0);
    const up = Number(d.upMbps || 0);
    // 圆盘按阶段显示当前正在测的方向（下载阶段看下行，上传阶段看上行）
    const phase = d.phase || '';
    const isUp = phase === 'upload';
    const shown = isUp ? up : down;
    const stageText = d.state === 'done' ? (up > 0 ? '测速完成 · 上行' : (down > 0 ? '测速完成 · 下行' : '测速完成'))
      : d.state === 'error' ? '测速失败'
        : d.state === 'cancelled' ? '已取消'
          : isUp ? '上传中…' : phase === 'download' ? '下载中…' : '准备中…';
    gauge.set(shown, { stage: stageText });
    curve.set(d.samples || []);

    const downMB = (down / 8).toFixed(1);
    const upMB = (up / 8).toFixed(1);
    const upSub = d.upError ? `MB/s · ${d.upError}` : `${upMB} MB/s`;
    // 最终六卡（两列×三行铺满）：上行放第一标「最终」，因为是最后测的方向
    const p = pings || {};
    const statsCards = [
      { label: '上传 UPLOAD（最终）', value: up ? `${up.toFixed(2)}` : '—', sub: upSub },
      { label: '下载 DOWNLOAD', value: `${down.toFixed(2)}`, sub: `${downMB} MB/s` },
      { label: '下行峰值', value: `${Number(d.downPeak || 0).toFixed(2)}`, sub: `${(Number(d.downPeak || 0) / 8).toFixed(1)} MB/s` },
      { label: '延迟 PING', value: p.latency == null ? '—' : `${p.latency}`, sub: 'ms' },
      { label: '抖动 JITTER', value: p.jitter == null ? '—' : `${p.jitter}`, sub: 'ms' },
      { label: '丢包 LOSS', value: `${p.loss ?? 0}`, sub: '%' },
    ];
    // 运行中：上行卡不带「最终」，下行改实时标签
    if (d.state === 'running') {
      statsCards[0].label = isUp ? '上传 UPLOAD（实时）' : (down ? '上传 UPLOAD' : '上传 UPLOAD');
      if (!isUp) statsCards[1].label = '下载 DOWNLOAD（实时）';
    }
    peek.replaceChildren(stats(statsCards));
    lineInfo.textContent = `线路：${d.lineName || '—'} · ${d.streams || 4} 线程 · ↓ ${downMB} MB/s · ↑ ${upMB} MB/s`;
    trafficInfo.textContent = d.totalBytes
      ? `本次传输 ${fmtBytes(d.totalBytes)} · ${Number(d.steadySeconds || 0).toFixed(0)}s 有效采样`
      : '';

    // 实际体验：只在有结果时展示（下行或上行任一有值）
    const done = d.state === 'done';
    if (done && (down > 0 || up > 0)) {
      const rows = experienceRows(d);
      expBox.replaceChildren(
        el('div', { class: 'speed-exp-head', text: '实际体验' }),
        ...rows.map((r) => el('div', { class: 'speed-exp-row' },
          el('span', { class: 'speed-exp-label', text: r.label }),
          el('span', { class: 'speed-exp-value', text: r.value })))
      );
      expBox.style.display = '';
    } else {
      expBox.replaceChildren();
      expBox.style.display = 'none';
    }
  }

  async function poll() {
    try {
      const d = await api('/api/speedtest/status?taskId=' + encodeURIComponent(taskId));
      render(d);
      if (d.state === 'done' || d.state === 'error' || d.state === 'cancelled') {
        clearInterval(timer);
        timer = null;
        if (d.state === 'error') toast('测速失败：' + (d.error || ''), 'error');
        if (d.state === 'done') toast('测速完成', 'ok');
      }
    } catch (err) {
      clearInterval(timer);
      timer = null;
      toast('获取测速进度失败：' + (err.message || err), 'error');
    }
  }

  async function start() {
    try {
      const r = await api('/api/speedtest/start', { mode: mode.value, seconds: 10, line: lineSel.value, streams: 4 });
      taskId = r.taskId;
      gauge.set(0);
      curve.set([]);
      clearInterval(timer);
      timer = setInterval(poll, 300);
      // 同时测一次延迟/抖动/丢包
      api('/api/speedtest/ping?count=10')
        .then((p) => { pings = p; })
        .catch(() => { /* 忽略 */ });
    } catch (err) {
      toast('启动测速失败：' + (err.message || err), 'error');
    }
  }

  async function stop() {
    if (!taskId) return;
    try {
      await api('/api/speedtest/cancel', { taskId });
    } catch { /* 忽略 */ }
  }

  return box;
}

function trafficTab() {
  const box = el('div', { style: { display: 'grid', gap: '12px' } });
  const btn = button('刷新流量', () => action(btn, run), { variant: 'primary' });
  const out = el('div');
  box.append(el('div', { class: 'form-actions' }, btn), note('速率为两次采样差分，点两次即可看到变化。', 'info'), out);

  async function run() {
    out.replaceChildren(spinner('正在采样…'));
    try {
      const d = await api('/api/netdiag/traffic');
      const items = (d.items || []).filter((i) => i.rx > 0 || i.tx > 0 || i.rx_rate > 0).slice(0, 12);
      out.replaceChildren(table(
        [
          { label: '接口', key: 'name' },
          { label: '接收累计', render: (row) => fmtBytes(row.rx) },
          { label: '发送累计', render: (row) => fmtBytes(row.tx) },
          { label: '接收速率', render: (row) => fmtBytes(row.rx_rate) + '/s' },
          { label: '发送速率', render: (row) => fmtBytes(row.tx_rate) + '/s' },
        ],
        items,
        { empty: d.available === false ? (d.note || '非 Linux 环境') : '没有接口数据' }
      ));
    } catch (err) {
      out.replaceChildren(note('采样失败：' + (err.message || err), 'error'));
    }
  }
  return box;
}

function traceTab() {
  const hostInput = input({ placeholder: 'github.com', value: 'github.com' });
  const out = el('div');
  const btn = button('开始追踪', () => action(btn, run), { variant: 'ghost' });
  const box = el('div', { style: { display: 'grid', gap: '12px' } },
    el('div', { class: 'form-actions' }, hostInput, btn),
    note('需要本机安装 traceroute；最多 16 跳。', 'info'), out);

  async function run() {
    out.replaceChildren(spinner('正在追踪…'));
    try {
      const d = await api('/api/netdiag/traceroute?host=' + encodeURIComponent(hostInput.value.trim() || 'github.com'));
      out.replaceChildren(d.available ? codeBlock(d.text || '（无输出）') : note(d.note || '不可用', 'warn'));
    } catch (err) {
      out.replaceChildren(note('追踪失败：' + (err.message || err), 'error'));
    }
  }
  return box;
}

function lanTab() {
  const out = el('div');
  const btn = button('读取局域网设备', () => action(btn, run), { variant: 'primary' });
  const box = el('div', { style: { display: 'grid', gap: '12px' } },
    el('div', { class: 'form-actions' }, btn),
    note('来自系统邻居表（ARP），不做主动扫描。', 'info'), out);

  async function run() {
    out.replaceChildren(spinner('正在读取…'));
    try {
      const d = await api('/api/netdiag/lan');
      out.replaceChildren(table(
        [
          { label: 'IP', render: (row) => el('span', { class: 'mono wrap-any', text: row.ip || '—' }) },
          { label: '接口', key: 'dev' },
          { label: 'MAC', key: 'mac' },
          { label: '状态', key: 'state' },
        ],
        d.items || [],
        { empty: '没有邻居记录（可能已过期）' }
      ));
    } catch (err) {
      out.replaceChildren(note('读取失败：' + (err.message || err), 'error'));
    }
  }
  return box;
}

export async function render(root) {
  root.append(tabs([
    { label: '连通性', render: connTab },
    { label: '带宽测速', render: speedTab },
    { label: '流量统计', render: trafficTab },
    { label: '流量计费', render: billingTab },
    { label: '路由追踪', render: traceTab },
    { label: '局域网设备', render: lanTab },
  ]));
}
