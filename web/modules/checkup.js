/**
 * 一键体检：一次查完 10 个维度（系统/内存/存储/硬盘健康/阵列/网络/服务/Docker/安全/日志）。
 * 结果按分类分组，标出「异常 / 注意 / 正常」，并给出处理建议。
 */

import { action, api, badge, button, card, el, note, segmented, spinner, stats } from '../ui.js';

const LEVEL = {
  ok: { text: '正常', kind: 'ok' },
  warn: { text: '注意', kind: 'warn' },
  bad: { text: '异常', kind: 'error' },
  unknown: { text: '无法判定', kind: 'accent' },
};

const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'issue', label: '仅看问题' },
];

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(2) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

export async function render(root) {
  const out = el('div', { style: { display: 'grid', gap: '16px' } });
  let scanning = false;
  let data = null;
  let filter = 'all';

  const btn = button('开始体检', () => action(btn, run), { variant: 'primary' });

  root.append(
    card('一键体检', '系统负载、内存、存储容量、阵列、网络、关键服务、Docker、安全基线、内核日志，全部只读',
      el('div', { class: 'set-row' }, btn,
        el('span', { class: 'hint', text: '体检大约需要 10~30 秒，期间不影响系统运行。' }))),
    out
  );

  function paint() {
    if (!data) return;
    const s = data.summary || { ok: 0, warn: 0, bad: 0 };
    const cats = data.categories || [];
    const items = (data.items || []).filter((it) => (filter === 'all' ? true : it.level !== 'ok'));

    const groups = cats
      .map((c) => ({ ...c, items: items.filter((it) => it.category === c.key) }))
      .filter((c) => c.items.length);

    const total = s.total || Math.max(1, s.ok + s.warn + s.bad);
    const rpct = (n) => Math.round((n / total) * 100);
    const a = rpct(s.ok), b = rpct(s.warn), c = rpct(s.bad);
    const segs = [];
    let acc = 0;
    const push = (color, n) => { if (n > 0) { segs.push(`${color} ${acc}% ${acc + n}%`); acc += n; } };
    push('var(--ok)', a); push('var(--warn)', b); push('var(--danger)', c);
    if (acc < 100) segs.push(`var(--border) ${acc}% 100%`);
    const score = Number(data.score != null ? data.score : 0);
    const scoreColor = score >= 80 ? 'var(--ok)' : score >= 60 ? 'var(--warn)' : 'var(--danger)';

    out.replaceChildren(
      el('div', { class: 'check-top' },
        el('div', { class: 'score-donut', style: { background: `conic-gradient(${segs.join(',')})` } },
          el('div', { class: 'sd-inner' },
            el('div', { class: 'sd-num', style: { color: scoreColor } }, el('b', { text: String(score) })),
            el('span', { class: 'sd-label', text: '健康分' }),
            el('i', { class: 'sd-hint', text: s.bad ? '有异常项需处理' : s.warn ? '基本正常，有需留意项' : '状态良好' }))),
        el('div', { class: 'check-legend' },
          stats([
            { label: '正常', value: s.ok, sub: '项' },
            { label: '注意', value: s.warn, sub: '项' },
            { label: '异常', value: s.bad, sub: '项' },
            { label: '无法判定', value: s.unknown || 0, sub: '项' },
          ]))),
      el('div', { class: 'check-bar' },
        segmented(FILTERS, filter, (v) => { filter = v; paint(); }),
        data.demo ? badge('演示数据', 'accent') : null,
        el('span', { class: 'hint', text: `检测时间 ${new Date(data.scanned_at || Date.now()).toLocaleString()}` }),
        data.cleanup && (data.cleanup.total > 0 || (data.cleanup.last && data.cleanup.last.freed_bytes > 0))
          ? el('div', { class: 'check-cleanup' },
              el('span', { text: `可清理约 ${fmtSize(data.cleanup.total)}` }),
              data.cleanup.last && data.cleanup.last.freed_bytes > 0
                ? el('span', { class: 'check-cleanup-last', text: `上次已清理约 ${fmtSize(data.cleanup.last.freed_bytes)}` })
                : null,
              button('去系统清理', () => { location.hash = '#/cleanup'; }, { variant: 'primary' }))
          : null),
      groups.length
        ? el('div', { class: 'check-groups' }, ...groups.map((g) => el('div', { class: 'check-group' },
          el('div', { class: 'check-group-title' },
            el('span', { text: g.label }),
            el('span', { class: 'check-group-count', text: `${g.items.length} 项` })),
          el('div', { class: 'check-rows' }, ...g.items.map((it) => {
            const lv = LEVEL[it.level] || LEVEL.unknown;
            return el('div', { class: `check-row check-${it.level}` },
              el('span', { class: 'check-dot' }),
              el('div', { class: 'check-main' },
                el('div', { class: 'check-line' },
                  el('strong', { text: it.title }),
                  badge(lv.text, lv.kind)),
                el('div', { class: 'check-sum', text: it.summary }),
                it.advice ? el('div', { class: 'check-advice', text: '建议：' + it.advice }) : null,
                it.detail ? el('div', { class: 'check-detail', text: it.detail }) : null));
          })))))
        : note('没有需要处理的问题，状态良好。', 'ok')
    );
  }


  async function run() {
    if (scanning) return;
    scanning = true;
    out.replaceChildren(spinner('正在体检…'));
    try {
      data = await api('/api/checkup/scan');
      paint();
    } catch (err) {
      out.replaceChildren(note('体检失败：' + (err.message || err), 'error'));
    } finally {
      scanning = false;
    }
  }

  await run();
}
