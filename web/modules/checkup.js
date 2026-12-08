/**
 * 一键体检：评分环 + 一键修复条 + 待处理拉片 + 正常折叠。
 * 数据来自 /api/checkup/scan；「一键修复」调用真实 /api/docker/repair（只重启反复重启/不健康容器）。
 */

import { action, api, badge, button, el, note, segmented, spinner, stats, toast } from '../ui.js';

const LEVEL = {
  ok: { text: '正常', kind: 'ok' },
  warn: { text: '注意', kind: 'warn' },
  bad: { text: '异常', kind: 'error' },
  unknown: { text: '无法判定', kind: 'accent' },
};
const CAT = {
  system: '系统', memory: '内存', storage: '存储', raid: '阵列', network: '网络',
  service: '服务', docker: 'Docker', security: '安全', log: '日志', cleanup: '清理',
};

function jumpFor(cat) {
  if (cat === 'docker' || cat === 'service') return { href: '#/docker', label: '去 Docker' };
  if (cat === 'storage' || cat === 'cleanup') return { href: '#/cleanup', label: '去清理' };
  if (cat === 'security' || cat === 'network') return { href: '#/security', label: '去安全' };
  return null;
}

export async function render(root) {
  const out = el('div', { style: { display: 'grid', gap: '14px' } });
  let data = null;
  let scanning = false;
  let filter = 'all';

  const reBtn = button('重新体检', () => action(reBtn, run), { variant: 'primary' });

  root.append(
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } },
      el('span', { style: { fontSize: '17px', fontWeight: 650 }, text: '一键体检' }),
      el('div', { style: { marginLeft: 'auto' } }, reBtn)),
    el('div', {}, segmented([{ value: 'all', label: '全部' }, { value: 'issue', label: '仅看问题' }], filter, (v) => { filter = v; paint(); })),
    out
  );

  function paint() {
    if (!data) return;
    const s = data.summary || {};
    const items = data.items || [];
    const nonOk = items.filter((it) => it.level !== 'ok');
    const okItems = items.filter((it) => it.level === 'ok');
    const score = Number(data.score != null ? data.score : 0);
    const scoreColor = score >= 80 ? 'var(--ok)' : score >= 60 ? 'var(--warn)' : 'var(--danger)';

    const total = s.total || Math.max(1, (s.ok || 0) + (s.warn || 0) + (s.bad || 0));
    const rpct = (n) => Math.round((n / total) * 100);
    let acc = 0; const segs = [];
    const push = (c, n) => { if (n > 0) { segs.push(`${c} ${acc}% ${acc + n}%`); acc += n; } };
    push('var(--ok)', rpct(s.ok || 0));
    push('var(--warn)', rpct(s.warn || 0));
    push('var(--danger)', rpct(s.bad || 0));
    if (acc < 100) segs.push(`var(--border) ${acc}% 100%`);

    const repairable = items.filter((it) => it.category === 'docker' && it.level !== 'ok');

    const nodes = [
      el('div', { class: 'check-top' },
        el('div', { class: 'score-donut', style: { background: `conic-gradient(${segs.join(',')})` } },
          el('div', { class: 'sd-inner' },
            el('div', { class: 'sd-num', style: { color: scoreColor } }, el('b', { text: String(score) })),
            el('span', { class: 'sd-label', text: '健康分' }),
            el('i', { class: 'sd-hint', text: s.bad ? '有异常项需处理' : s.warn ? '基本正常，有需留意项' : '状态良好' }))),
        el('div', { class: 'check-legend' }, stats([
          { label: '正常', value: s.ok || 0, sub: '项' },
          { label: '注意', value: s.warn || 0, sub: '项' },
          { label: '异常', value: s.bad || 0, sub: '项' },
          { label: '无法判定', value: s.unknown || 0, sub: '项' },
        ]))),

      repairable.length ? repairBar(repairable.length) : null,

      nonOk.length
        ? el('div', { class: 'check-groups' },
            el('div', { class: 'check-group' },
              el('div', { class: 'check-group-title' },
                el('span', { text: '待处理' }),
                el('span', { class: 'check-group-count', text: `${nonOk.length} 项` })),
              el('div', { class: 'check-rows' }, ...nonOk.map(problemRow))))
        : note('没有需要处理的问题，状态良好。', 'ok'),

      (okItems.length && filter === 'all') ? okFold(okItems) : null,
    ].filter(Boolean);
    out.replaceChildren(...nodes);
  }

  function repairBar(n) {
    return el('div', {
      style: { display: 'flex', alignItems: 'center', gap: '12px', background: 'var(--accent-soft)', border: '1px solid var(--accent)', borderRadius: '12px', padding: '10px 14px' },
    },
      el('div', {},
        el('div', { style: { fontWeight: 700, fontSize: '13px' }, text: `${n} 项可一键修复` }),
        el('div', { style: { color: 'var(--muted)', fontSize: '11.5px' }, text: '重启「反复重启 / 不健康」的容器；其余需手动处理' })),
      el('div', { style: { marginLeft: 'auto' } },
        button('一键修复', () => repairNow(), { variant: 'primary', style: { padding: '6px 14px' } })));
  }

  function problemRow(it) {
    const lv = LEVEL[it.level] || LEVEL.unknown;
    const j = jumpFor(it.category);
    const detailBox = it.detail ? el('div', { class: 'check-detail', style: { display: 'none' }, text: it.detail }) : null;
    return el('div', { class: `check-row check-${it.level}`, style: { alignItems: 'flex-start' } },
      el('span', { class: 'check-dot' }),
      el('div', { class: 'check-main' },
        el('div', { class: 'check-line' },
          el('strong', { text: it.title }),
          el('span', { style: { marginLeft: '6px', fontSize: '11px', color: 'var(--muted)' }, text: CAT[it.category] || it.category || '' }),
          badge(lv.text, lv.kind)),
        el('div', { class: 'check-sum', text: it.summary || '' }),
        it.advice ? el('div', { class: 'check-advice', text: '建议：' + it.advice }) : null,
        detailBox),
      el('div', { style: { marginLeft: 'auto', display: 'flex', gap: '6px', flex: 'none', flexWrap: 'wrap', justifyContent: 'flex-end' } },
        (it.category === 'docker' && it.level !== 'ok') ? button('重启', () => repairNow(), { variant: 'ghost', style: { padding: '4px 10px', fontSize: '12px' } }) : null,
        j ? button(j.label, () => { location.hash = j.href; }, { variant: 'ghost', style: { padding: '4px 10px', fontSize: '12px' } }) : null,
        it.detail ? button('详情', () => { detailBox.style.display = detailBox.style.display === 'none' ? '' : 'none'; }, { variant: 'ghost', style: { padding: '4px 10px', fontSize: '12px' } }) : null));
  }

  function okFold(okItems) {
    const panel = el('div', { style: { display: 'none', marginTop: '8px' } },
      ...okItems.map((it) => el('div', { class: 'check-row check-ok', style: { borderTop: '1px dashed var(--border)' } },
        el('span', { class: 'check-dot' }),
        el('div', { class: 'check-main' },
          el('div', { class: 'check-line' }, el('strong', { text: it.title }), badge('正常', 'ok')),
          el('div', { class: 'check-sum', text: it.summary || '' })))));
    const head = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--muted)', fontSize: '12.5px', cursor: 'pointer', padding: '8px 2px' } },
      el('span', { style: { color: 'var(--ok)' }, text: '✓' }),
      el('span', { style: { color: 'var(--ok)', background: 'color-mix(in srgb, var(--ok) 12%, transparent)', borderRadius: '99px', padding: '0 9px', fontSize: '11px' }, text: `已完成 ${okItems.length} 项 · 全部正常` }),
      el('span', { style: { marginLeft: 'auto' }, text: '▸ 展开' }));
    head.addEventListener('click', () => {
      const open = panel.style.display !== 'none';
      panel.style.display = open ? 'none' : '';
      head.lastChild.textContent = open ? '▸ 展开' : '▾ 收起';
    });
    return el('div', {}, head, panel);
  }

  async function repairNow() {
    try {
      const r = await api('/api/docker/repair', {});
      toast(r.message || '已完成修复', r.started > 0 ? 'ok' : 'warn');
      await run();
    } catch (err) {
      toast('修复失败：' + (err.message || err), 'error');
    }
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
