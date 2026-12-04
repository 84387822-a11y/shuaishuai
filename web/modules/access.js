/**
 * 访问日志 · 可视化大屏（P1）。
 * 数据：GET /api/access/stats（最近 2 小时窗口的内存聚合）。
 * 全屏按钮复用 monitor 的 kiosk 方案（body.kiosk）。
 */

import {
  action,
  api,
  badge,
  button,
  card,
  el,
  note,
  segmented,
  spinner,
  stats,
  toast,
} from '../ui.js';

const REFRESH_MS = 3000;

// 当前实例的轮询定时器；切路由时由模块 _dispose 清理
let currTimer = null;
let fsHandler = null;
let exitBtn = null;

export function _dispose() {
  if (currTimer) { clearInterval(currTimer); currTimer = null; }
  exitKiosk();
}

function onFullscreenChange() {
  // 用户按 ESC / 系统退出全屏时，同步撤掉 kiosk 类，恢复侧栏与顶栏
  if (!document.fullscreenElement && document.body.classList.contains('kiosk')) {
    exitKiosk();
  }
}

function enterKiosk() {
  document.body.classList.add('kiosk');
  if (!exitBtn) {
    exitBtn = el('button', { class: 'kiosk-exit', type: 'button', text: '✕ 退出大屏', onclick: () => exitKiosk() });
    document.body.appendChild(exitBtn);
  }
  if (!fsHandler) {
    fsHandler = onFullscreenChange;
    document.addEventListener('fullscreenchange', fsHandler);
  }
  const elm = document.documentElement;
  if (elm.requestFullscreen) elm.requestFullscreen().catch(() => { /* 不支持则不真正全屏 */ });
}

function exitKiosk() {
  document.body.classList.remove('kiosk');
  if (exitBtn) { exitBtn.remove(); exitBtn = null; }
  if (fsHandler) { document.removeEventListener('fullscreenchange', fsHandler); fsHandler = null; }
  if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
}

function barChart(rows, opts = {}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  const n = rows.length || 1;
  const bars = rows.map((r) => {
    const h = Math.max(2, Math.round((r.value / max) * 100));
    return `<div class="ac-bar" style="height:${h}%" title="${(r.label || '').replace(/"/g, '&quot;')} · ${r.value}"></div>`;
  }).join('');
  return el('div', { class: 'ac-bars' + (opts.class ? ' ' + opts.class : ''), html: bars });
}

function timelineChart(points) {
  return barChart(points.map((p) => ({ label: p.label, value: p.count })), {});
}

function labelStack(items) {
  return items.map((it) => `${it.key} · ${it.count}`).join('　');
}

export async function render(root) {
  const body = el('div', { style: { display: 'grid', gap: '16px' } });
  let range = '60m';

  const rangeEl = segmented(
    [
      { value: '30m', label: '近 30 分' },
      { value: '60m', label: '近 1 小时' },
      { value: '2h', label: '近 2 小时' },
    ],
    range,
    (v) => { range = v; load(); }
  );
  const refreshBtn = button('刷新', () => action(refreshBtn, load), { variant: 'ghost' });
  const kioskBtn = button('⛶ 全屏大屏', () => enterKiosk(), { variant: 'primary' });
  const clearBtn = button('清空', () => clearAll(), { variant: 'ghost' });

  root.append(
    card('访问日志', '最近 2 小时窗口内的访问统计（本应用入口）',
      el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
        rangeEl, refreshBtn, kioskBtn, clearBtn)),
    note('数据来自本应用收到的访问（页面 + API），不含 fnOS 网关/反代的全局日志（属后续 P2）。静态资源已排除，不会刷屏。', 'info'),
    body
  );

  async function load() {
    body.replaceChildren(spinner('正在读取访问数据…'));
    const limit = range === '30m' ? 20 : range === '60m' ? 40 : 80;
    try {
      const d = await api('/api/access/stats?limit=' + limit);
      paint(d);
    } catch (err) {
      body.replaceChildren(note('读取失败：' + (err && err.message ? err.message : err), 'error'));
    }
  }

  async function clearAll() {
    if (!window.confirm('确定清空访问日志与统计？此操作不可撤销。')) return;
    try {
      await api('/api/access/clear', {});
      toast('已清空访问日志', 'ok');
      load();
    } catch (err) {
      toast('清空失败：' + (err && err.message ? err.message : err), 'error');
    }
  }

  function paint(d) {
    const s = d;
    const statusBadge = (c) => {
      const s2 = (c >= 200 && c < 300) ? 'ok' : (c >= 400 && c < 500) ? 'warn' : (c >= 500 ? 'danger' : 'default');
      return badge(String(c), s2);
    };
    const rows = (s.entries || []).map((e) => [
      new Date(e.t).toLocaleTimeString('zh-CN', { hour12: false }),
      e.method,
      e.path,
      statusBadge(e.status),
      e.ms + 'ms',
      (e.ip || '—'),
      (e.ua || '').slice(0, 28) || '—',
    ]);

    body.replaceChildren(
      stats([
        { label: '总请求', value: String(s.total || 0), sub: '最近 2 小时' },
        { label: '独立 IP', value: String(s.uniqueIps || 0) },
        { label: '4xx/5xx', value: String(((s.status && s.status['4xx']) || 0) + ((s.status && s.status['5xx']) || 0)), sub: s.status ? `${s.status['4xx']}/${s.status['5xx']}` : '' },
        { label: '当前窗口', value: String(2) + 'h', sub: '自动滚动' },
      ]),
      card('近 1 小时请求量', '', timelineChart((s.timeline || []))),
      card('访问明细', `${(rows || []).length} 条（最近 ${range}）`,
        el('div', { style: { overflowX: 'auto' } },
          el('table', { class: 'table' },
            el('thead', {}, el('tr', {},
              ...['时间', '方法', '路径', '状态', '耗时', '来源 IP', 'UA'].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...(rows || []).map((r) => el('tr', {}, ...r.map((c) => el('td', {}, c)))))))),
      card('Top 接口', '',
        el('p', { class: 'hint', text: '按 方法+路径 计次' }),
        el('p', { class: 'mono', style: { fontSize: '12.5px', lineHeight: 1.9 }, text: labelStack(s.hits || []) || '（暂无数据）' })),
      card('状态分布', '',
        el('p', { class: 'hint', text: s.status ? `2xx ${s.status['2xx']} · 3xx ${s.status['3xx']} · 4xx ${s.status['4xx']} · 5xx ${s.status['5xx']}` : '' })),
      card('来源地址 Top', '',
        el('p', { class: 'mono', style: { fontSize: '12.5px', lineHeight: 1.9 }, text: labelStack(s.ua || []) || '（暂无数据）' })),
    );
  }

  await load();
  currTimer = setInterval(() => { load().catch(() => {}); }, REFRESH_MS);
}
