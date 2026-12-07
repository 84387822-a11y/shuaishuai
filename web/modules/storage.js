/**
 * 硬盘存储：磁盘健康与容量、分区占用。
 * 版式：顶部汇总数字 → 磁盘表 → 分区表（带占用条）。
 */

import { api, badge, button, card, el, note, spinner, stats, table } from '../ui.js';

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(2) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(1) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(0) + ' MB';
  return Math.round(v / 1024) + ' KB';
}

function healthBadge(row) {
  if (row.health === 'PASSED') return badge('正常', 'ok');
  if (row.health === 'FAILED') return badge('异常', 'error');
  return badge('未知', 'default');
}

function usageBar(pct) {
  const level = pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : '';
  return el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '150px' } },
    el('div', { class: 'meter ' + level, style: { flex: '1' } }, el('i', { style: { width: Math.min(100, pct) + '%' } })),
    el('span', { class: 'muted', style: { fontSize: '11.5px', width: '34px', textAlign: 'right' }, text: pct + '%' }));
}

export async function render(root) {
  const out = el('div', { style: { display: 'grid', gap: '16px' } });
  root.append(out);
  out.append(spinner('正在读取磁盘信息…'));

  let d;
  try {
    d = await api('/api/storage/overview');
  } catch (err) {
    out.replaceChildren(note('读取失败：' + (err.message || err), 'error'));
    return;
  }

  const s = d.summary || {};
  const disks = d.disks || [];
  const parts = d.partitions || [];

  out.replaceChildren(
    stats([
      { label: '磁盘数量', value: String(s.diskCount ?? disks.length), sub: '块' },
      { label: '磁盘总容量', value: fmtSize(s.totalSize), sub: '物理容量' },
      { label: '已用 / 可用', value: `${fmtSize(s.totalUsed)} / ${fmtSize(s.totalAvail)}`, sub: '按分区统计' },
      { label: '整体占用', value: `${s.usedPct ?? 0}%`, sub: '分区加权' },
    ]),

    card('磁盘', '型号、类型、温度与 SMART 健康状态',
      table(
        [
          { label: '设备', key: 'name', width: '88px' },
          { label: '型号', render: (row) => row.model || '—' },
          { label: '类型', render: (row) => badge(row.type || '—', 'default'), width: '72px' },
          { label: '容量', render: (row) => fmtSize(row.size), width: '96px' },
          { label: '温度', render: (row) => (row.temp ? `${row.temp} °C` : '—'), width: '80px' },
          { label: '健康', render: healthBadge, width: '80px' },
        ],
        disks,
        { empty: '没有读到磁盘（非 Linux 环境或权限不足）' }
      )),

    card('分区占用', `${parts.length} 个已挂载分区`,
      table(
        [
          { label: '挂载点', key: 'mount' },
          { label: '设备', key: 'dev' },
          { label: '容量', render: (row) => fmtSize(row.size), width: '100px' },
          { label: '已用', render: (row) => fmtSize(row.used), width: '100px' },
          { label: '可用', render: (row) => fmtSize(row.avail), width: '100px' },
          { label: '占用', render: (row) => usageBar(row.usedPct), width: '190px' },
        ],
        parts,
        { empty: '没有分区信息' }
      )),

    occChartCard()
  );
}

/* ---------------- 目录类型占用图（按扩展名分类，深浅主题自适应） ---------------- */

const OCC_COLORS = {
  program: '#4dabf7', video: '#a78bfa', image: '#22e5a0', audio: '#38bdf8',
  archive: '#f59e0b', doc: '#6f8cf7', ebook: '#4dabf7', other: '#7787a3',
};
const OCC_ICONS = {
  program: '📱', video: '🎬', image: '🖼️', audio: '🎵',
  archive: '🗜️', doc: '📄', ebook: '📖', other: '🗂️',
};

function occConic(categories, total) {
  let acc = 0;
  const segs = [];
  for (const c of categories) {
    const p = total ? (c.size / total) * 100 : 0;
    segs.push(`${OCC_COLORS[c.key] || '#7787a3'} ${Math.round(acc * 10) / 10}% ${Math.round((acc + p) * 10) / 10}%`);
    acc += p;
  }
  return segs.join(', ');
}

async function runOccScan(p, area) {
  if (!p) {
    area.replaceChildren(note('请先填写要统计的目录路径', 'error'));
    return;
  }
  area.replaceChildren(spinner(`正在统计「${p}」…`));
  let d;
  try {
    d = await api('/api/storage/occupancy?path=' + encodeURIComponent(p));
  } catch (err) {
    area.replaceChildren(note('统计失败：' + (err.message || err.detail || err), 'error'));
    return;
  }
  const data = d && typeof d === 'object' ? d : {};
  const cats = Array.isArray(data.categories) ? data.categories : [];
  const total = data.totalSize || 0;

  if (!cats.length) {
    area.replaceChildren(note('该目录下没有可按类型统计的文件，或目录为空。', 'default'));
    return;
  }

  const left = el('div', { style: { display: 'grid', gap: '11px' } },
    cats.map((c) => {
      const pct = total ? Math.round((c.size / total) * 100) : 0;
      const color = OCC_COLORS[c.key] || '#7787a3';
      return el('div', { style: { display: 'grid', gridTemplateColumns: '150px minmax(0,1fr) 88px 52px', gap: '10px', alignItems: 'center' } },
        el('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          text: `${OCC_ICONS[c.key] || '📁'} ${c.label}`,
        }),
        el('div', { class: 'meter', style: { width: '100%' } }, el('i', { style: { width: pct + '%', background: color } })),
        el('div', { style: { fontSize: '12px', fontWeight: 700, textAlign: 'right' }, text: fmtSize(c.size) }),
        el('div', { style: { fontSize: '11.5px', color: 'var(--muted)', textAlign: 'right' }, text: pct + '%' }));
    }));

  const donut = el('div', {
    style: {
      position: 'relative', width: '200px', height: '200px', borderRadius: '50%',
      background: `conic-gradient(${occConic(cats, total)})`, margin: '0 auto', flex: 'none',
    },
  },
    el('div', {
      style: {
        position: 'absolute', top: '22px', left: '22px', right: '22px', bottom: '22px',
        borderRadius: '50%', background: 'var(--panel-solid)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      },
    },
      el('div', { style: { fontSize: '17px', fontWeight: 800, lineHeight: 1.2 }, text: total ? fmtSize(total) : '0' }),
      el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }, text: '占用合计' })));

  const right = el('div', { style: { display: 'grid', gap: '10px', alignContent: 'start' } },
    donut,
    el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 12px', fontSize: '11.5px', color: 'var(--muted)', justifyContent: 'center' } },
      cats.map((c) => el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
        el('i', { style: { display: 'inline-block', width: '9px', height: '9px', borderRadius: '3px', background: OCC_COLORS[c.key] || '#7787a3', flex: 'none' } }),
        c.label))));

  const footer = el('div', {
    style: { fontSize: '11.5px', color: 'var(--muted)', marginTop: '10px', border: '1px dashed var(--border-strong)', borderRadius: '8px', padding: '7px 10px' },
    text: `共 ${data.files} 个文件 · 占用 ${fmtSize(total)}${data.truncated ? '（目录过大已截断）' : ''} · 按文件扩展名分类统计。`,
  });

  area.replaceChildren(
    el('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 220px', gap: '20px', marginTop: '16px', alignItems: 'start' } }, left, right),
    footer);
}

function occChartCard() {
  const pathInput = el('input', {
    type: 'text',
    placeholder: '如 /vol2/1000/影音库（/vol* 可直接统计）',
    spellcheck: 'false',
    style: {
      flex: '1', minWidth: '220px', background: 'var(--bg-soft)', border: '1px solid var(--border-strong)',
      color: 'var(--text)', padding: '9px 12px', borderRadius: '10px', fontFamily: 'var(--mono)', fontSize: '12.5px',
    },
  });
  const area = el('div', {}, note('填目录后点「扫描占用」开始统计。'));
  const scan = () => runOccScan(String(pathInput.value || '').trim(), area);
  pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') scan(); });

  return card('目录类型占用图', '选一个已授权目录，按 影音 / 图片 / 音乐 / 文档 / 程序镜像 / 其他 统计空间占用',
    el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginTop: '13px' } },
      pathInput,
      button('扫描占用', scan),
      button('刷新', scan)),
    el('div', { style: { marginTop: '7px', fontSize: '11.5px', color: 'var(--muted)' }, text: '可直接统计 /vol* 存储卷（只读）；其他目录需先在设置里授权。' }),
    area);
}
