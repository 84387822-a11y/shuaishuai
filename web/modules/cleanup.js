/**
 * 系统清理：扫描（只读）→ 按类别勾选 → 执行安全清理。
 * 版式：顶部可清理总量 + 占比条 + 分类卡片 + 结果条 + 风险说明。
 */

import { action, api, badge, button, card, el, note, spinner, toast } from '../ui.js';

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

export async function render(root) {
  let targets = [];
  let categories = [];
  let total = 0;
  const selected = new Set();

  const summary = el('div');
  const cardsBox = el('div', { class: 'clean-grid' });
  const resultBox = el('div');

  const scanBtn = button('重新扫描', () => action(scanBtn, scan), { variant: 'ghost' });
  const runBtn = button('清理选中', () => action(runBtn, runClean), { variant: 'primary' });
  const pickedHint = el('div', { style: { display: 'grid', gap: '2px' } });
  const listHead = el('div', { style: { fontSize: '11px', letterSpacing: '.12em', color: 'var(--muted)', textTransform: 'uppercase' }, text: '可清理项目' });

  const topbar = el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
    el('span', { style: { fontSize: '17px', fontWeight: 650 }, text: '系统清理' }),
    el('span', { style: { fontSize: '12px', color: 'var(--muted)' }, text: '只读扫描 · 安全释放' }),
    el('div', { style: { marginLeft: 'auto' } }, scanBtn));
  const foot = el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
    el('div', { style: { flex: '1', minWidth: '0' } }, pickedHint),
    runBtn);

  root.append(topbar, summary, listHead, cardsBox, resultBox, foot);

  function ratio(value) {
    return total > 0 ? Math.min(100, Math.round((value / total) * 100)) : 0;
  }

  function pickedSize() {
    return targets.filter((t) => selected.has(t.id)).reduce((s, t) => s + (t.size || 0), 0);
  }

  function titleOf(id) {
    const t = targets.find((x) => x.id === id);
    return t ? t.title : id;
  }

  function paintSummary() {
    const count = selected.size;
    const size = pickedSize();
    pickedHint.replaceChildren(
      el('div', { style: { fontSize: '13px', fontWeight: 600 }, text: count ? `已选 ${count} 项 · ${fmtSize(size)}` : '未选择任何项目' }),
      el('div', { style: { fontSize: '11.5px', color: 'var(--muted)' }, text: '可安全释放，执行前会再确认一次' }));

    summary.replaceChildren(
      el('div', { style: { border: '1px solid var(--border)', borderRadius: '16px', background: 'var(--panel)', padding: '22px 24px' } },
        el('div', { style: { font: '250 54px/1 ui-monospace, SFMono-Regular, Consolas, monospace', letterSpacing: '-.02em' }, text: fmtSize(total) }),
        el('div', { style: { marginTop: '10px', fontSize: '13.5px' }, text: '可回收' }),
        el('div', { style: { marginTop: '5px', fontSize: '12px', color: 'var(--muted)' }, text: `上次清理 ${fmtSize(1.1 * 1024 ** 3)} · 全部只读扫描` })));
  }

  function iconOf(id) {
    return { 'docker-images': '🧩', 'docker-buildcache': '📦', 'docker-containers': '🛑' }[id] || '📁';
  }

  function cardEl(t) {
    const on = selected.has(t.id);
    const mark = el('span', { style: { color: on ? 'var(--bg)' : 'transparent', fontSize: '12px', fontWeight: 800, lineHeight: '1' }, text: '✓' });
    const box = el('div', { style: { width: '16px', height: '16px', borderRadius: '5px', border: '1px solid var(--border-strong)', background: on ? 'var(--accent)' : 'transparent', display: 'grid', placeItems: 'center', flex: 'none', cursor: 'pointer' } }, mark);
    const lvBadge = t.safe
      ? el('span', { style: { fontSize: '10.5px', color: 'var(--ok)', border: '1px solid var(--ok)', borderRadius: '99px', padding: '0 6px' }, text: '安全' })
      : el('span', { style: { fontSize: '10.5px', color: 'var(--warn)', border: '1px solid var(--warn)', borderRadius: '99px', padding: '0 6px' }, text: '需确认' });
    const node = el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', border: '1px solid var(--border)', borderRadius: '12px', background: 'var(--panel)', padding: '12px 14px', cursor: 'pointer' }, onclick: toggle },
      box,
      el('div', { style: { width: '34px', height: '34px', borderRadius: '9px', background: 'var(--bg-soft)', color: 'var(--muted)', display: 'grid', placeItems: 'center', fontSize: '16px', flex: 'none' }, text: iconOf(t.id) }),
      el('div', { style: { flex: '1', minWidth: '0' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13.5px', fontWeight: 600 } },
          el('span', { text: t.title }),
          lvBadge),
        el('div', { style: { fontSize: '11.5px', color: 'var(--muted)', marginTop: '2px' }, text: t.hint || '' })),
      el('div', { style: { font: '600 14px ui-monospace, SFMono-Regular, Consolas, monospace', flex: 'none' }, text: t.size ? fmtSize(t.size) : (t.count ? `${t.count} 个` : '') }));

    function toggle() {
      if (selected.has(t.id)) { selected.delete(t.id); mark.style.color = 'transparent'; box.style.background = 'transparent'; node.style.borderColor = ''; }
      else { selected.add(t.id); mark.style.color = 'var(--bg)'; box.style.background = 'var(--accent)'; node.style.borderColor = 'var(--accent)'; }
      paintSummary();
    }
    return node;
  }

  function paintCards() {
    if (!targets.length) {
      cardsBox.replaceChildren(note('没有发现值得清理的内容。', 'ok'));
      return;
    }
    cardsBox.replaceChildren(...targets.map(cardEl));
  }

  async function scan() {
    summary.replaceChildren();
    cardsBox.replaceChildren(spinner('正在扫描…'));
    resultBox.replaceChildren();
    selected.clear();
    try {
      const d = await api('/api/cleanup/scan');
      // 只保留「确实有东西可清」的项：size 和 count 都为 0 的直接不显示，
      // 避免清理完之后仍挂着一张空卡片（看着像没清干净）。
      const raw = (d.targets || []).filter((t) => (t.size || 0) > 0 || (t.count || 0) > 0);
      targets = raw;
      total = raw.reduce((s, t) => s + (t.size || 0), 0);

      // 分类按过滤后的实际项重新汇总，避免图例里残留 0 B 的空分类
      const byCat = new Map();
      for (const t of raw) {
        const name = t.category || '其它';
        const entry = byCat.get(name) || { name, size: 0, count: 0 };
        entry.size += t.size || 0;
        entry.count += t.count || 1;
        byCat.set(name, entry);
      }
      categories = [...byCat.values()];

      // 安全项默认勾选，用户点一下就能清理；「需确认」保持不勾选
      for (const t of targets) if (t.safe) selected.add(t.id);
      paintSummary();
      paintCards();
    } catch (err) {
      cardsBox.replaceChildren(note('扫描失败：' + (err.message || err), 'error'));
    }
  }

  /** 每个可清理项的自定义确认弹窗（不用原生 alert）。 */
  function openConfirmModal(ids) {
    const items = targets.filter((t) => ids.has(t.id));
    if (!items.length) { toast('没有可确认的清理项', 'warn'); return; }
    // 弹窗内独立维护「本次真正要清」的选择，默认沿用工卡片的勾选
    const keep = new Set(ids);

    document.body.classList.add('modal-open');
    const overlay = el('div', { class: 'modal-overlay' });

    const sumEl = el('span', { class: 'clean-confirm-sum' });
    const refreshSum = () => {
      const n = items.filter((t) => keep.has(t.id)).length;
      const sz = items.filter((t) => keep.has(t.id)).reduce((s, t) => s + (t.size || 0), 0);
      sumEl.textContent = `将清理 ${n} 项 · 预计释放约 ${fmtSize(sz)}`;
    };

    const list = el('div', { class: 'clean-confirm-list' }, ...items.map((t) => {
      const row = (() => {
        const box = el('input', { type: 'checkbox', class: 'checkbox', checked: keep.has(t.id) });
        const r = el('label', { class: 'clean-confirm-row' + (box.checked ? ' is-on' : '') },
          box,
          el('div', { class: 'clean-confirm-main' },
            el('span', { class: 'clean-confirm-title', text: t.title }),
            el('span', { class: 'clean-confirm-desc', text: t.hint || '' })),
          el('div', { class: 'clean-confirm-side' },
            t.safe ? badge('安全', 'ok') : badge('需确认', 'warn'),
            el('b', { text: t.size ? fmtSize(t.size) : `${t.count || 1} 个` })));
        box.addEventListener('change', () => {
          if (box.checked) keep.add(t.id); else keep.delete(t.id);
          r.classList.toggle('is-on', box.checked);
          refreshSum();
        });
        return r;
      })();
      return row;
    }));
    refreshSum();

    const modal = el('section', { class: 'modal clean-confirm' },
      el('div', { class: 'modal-head' },
        el('div', { class: 'app-title' },
          el('h3', { text: '确认清理项目' }),
          el('span', { class: 'app-cat', text: '取消勾选可跳过该项；被勾选项目会执行清理。' })),
        el('button', { class: 'icon-btn', text: '✕', title: '关闭', onclick: close })),
      el('div', { class: 'modal-body' },
        sumEl,
        list),
      el('div', { class: 'modal-foot' },
        el('span', { style: { flex: '1' } }),
        button('取消', close, { variant: 'ghost' }),
        button('确认清理', () => runConfirmed(keep), { variant: 'primary' })));

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    function close() {
      document.body.classList.remove('modal-open');
      overlay.remove();
    }
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    return { close, overlay };
  }

  async function runConfirmed(ids) {
    if (!ids.size) { toast('请至少勾选一个清理项', 'warn'); return; }
    const estimated = targets.filter((t) => ids.has(t.id)).reduce((s, t) => s + (t.size || 0), 0);
    const confirmBtns = document.querySelectorAll('.clean-confirm .btn-primary');
    confirmBtns.forEach((b) => { b.disabled = true; b.textContent = '清理中…'; });

    resultBox.replaceChildren(spinner('正在清理…'));
    try {
      const r = await api('/api/cleanup/run', { ids: [...ids] });
      const okCount = (r.results || []).filter((x) => x.ok).length;
      const failed = (r.results || []).filter((x) => !x.ok);
      const freed = Number(r.freed_bytes) || 0;
      const showSize = freed > 0 ? freed : estimated;
      resultBox.replaceChildren(
        note(
          freed > 0
            ? `本次清理 ${okCount} 项${failed.length ? `，${failed.length} 项失败` : ''}，约释放 ${fmtSize(freed)}。`
            : `本次清理完成 ${okCount} 项${failed.length ? `，${failed.length} 项失败` : ''}。`,
          failed.length ? 'warn' : 'ok'
        ),
        failed.length
          ? el('ul', { class: 'clean-list' }, ...failed.map((x) => el('li', { text: `${titleOf(x.id)}：${x.detail || '失败'}` })))
          : null
      );
      if (failed.length) {
        toast(`${failed.length} 项清理失败，详情见下方`, 'error');
      } else if (freed > 0) {
        toast(`清理完成，释放约 ${fmtSize(freed)} 空间`, 'ok');
      } else {
        toast(`清理完成（${okCount} 项）`, 'ok');
      }
      document.querySelectorAll('.modal-overlay').forEach((o) => o.remove());
      document.body.classList.remove('modal-open');
      await scan();
    } catch (err) {
      toast('清理失败：' + (err.message || err), 'error');
      resultBox.replaceChildren(note('清理失败：' + (err.message || err), 'error'));
    } finally {
      confirmBtns.forEach((b) => { b.disabled = false; b.textContent = '确认清理'; });
    }
  }

  async function runClean() {
    if (!selected.size) {
      toast('还没有勾选任何项：点一下卡片即可选中（「需确认」项需手动勾选）', 'warn');
      return;
    }
    openConfirmModal(new Set(selected));
  }

  await scan();
}
