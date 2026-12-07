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
  // 选中数量/大小单独显示，避免长文本把按钮撑破
  const pickedHint = el('span', { class: 'hint clean-picked', text: '' });

  root.append(
    card('系统清理', '只清理安全项：Docker 悬空镜像 / 构建缓存 / 已停止容器 / 悬空网络 / 悬空数据卷 / 容器日志截断',
      el('div', { class: 'set-row' }, scanBtn, runBtn, pickedHint,
        el('span', { class: 'hint', text: '点卡片即可勾选；标「需确认」的默认不勾选，执行前会再确认一次。' }))),
    summary,
    cardsBox,
    resultBox,
    el('details', { class: 'clean-note' },
      el('summary', { text: '清理边界与风险说明' }),
      el('ul', { class: 'clean-list' },
        el('li', { text: '只删除「安全清理」项：Docker 悬空镜像、构建缓存、已停止容器、悬空网络与数据卷、容器日志截断。' }),
        el('li', { text: '标「需确认」的条目默认不勾选，需要你手动选中才会清理。' }),
        el('li', { text: '不会删除任何应用数据目录、共享目录或正在运行容器使用中的文件。' })))
  );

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
    pickedHint.textContent = count ? `已选 ${count} 项 · ${fmtSize(size)}` : '还没有勾选';

    summary.replaceChildren(
      card('可清理', `${targets.length} 项`,
        el('div', { class: 'clean-head' },
          el('div', { class: 'clean-big', text: fmtSize(total) }),
          el('div', { class: 'clean-sub', text: `可释放 · 已勾选 ${count} 项 ${fmtSize(size)}` }),
          el('span', { style: { flex: '1' } }),
          button('全选', () => { targets.forEach((t) => selected.add(t.id)); paintSummary(); paintCards(); }, { variant: 'ghost' }),
          button('清空', () => { selected.clear(); paintSummary(); paintCards(); }, { variant: 'ghost' })),
        el('div', { class: 'meter', style: { marginTop: '12px' } }, el('i', { style: { width: ratio(size) + '%' } })),
        el('div', { class: 'clean-legend' },
          ...categories.map((c) => el('span', { class: 'clean-legend-item' },
            el('i', { class: 'dot' }), `${c.name} ${fmtSize(c.size)}`))))
    );
  }

  function cardEl(t) {
    const box = el('input', { type: 'checkbox', class: 'checkbox' });
    box.checked = selected.has(t.id);
    const node = el('label', { class: 'clean-card' + (box.checked ? ' is-on' : '') },
      el('div', { class: 'clean-card-top' },
        box,
        t.safe ? badge('安全', 'ok') : badge('需确认', 'warn')),
      el('div', { class: 'clean-card-title', text: t.title }),
      el('div', { class: 'clean-card-size', text: t.size ? fmtSize(t.size) : `${t.count || 1} 个` }),
      el('div', { class: 'clean-card-meta', text: `${t.count || 1} 项` }));

    box.addEventListener('change', () => {
      if (box.checked) selected.add(t.id);
      else selected.delete(t.id);
      node.classList.toggle('is-on', box.checked);
      paintSummary();
    });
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
