/**
 * 端口占用：本机所有监听端口、归属进程与对外暴露情况。
 * 只读扫描，不修改任何服务。
 */

import { action, api, badge, button, card, el, input, note, segmented, spinner, stats, table } from '../ui.js';

/** 弹窗：某个端口当前正在通讯的连接明细（对端地址 / 状态）。 */
function openConns(row) {
  document.body.classList.add('modal-open');
  const overlay = el('div', { class: 'modal-overlay' });
  const conns = row.connections || [];
  function close() { document.body.classList.remove('modal-open'); overlay.remove(); }

  const list = conns.length
    ? el('div', {}, ...conns.map((c) => el('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 12px', borderBottom: '1px solid var(--border)', fontSize: '12.5px' },
      },
        badge(String(c.state || 'ESTAB'), c.state === 'ESTAB' ? 'warn' : 'default'),
        el('span', { class: 'mono', style: { flex: '1', minWidth: '0', wordBreak: 'break-all' }, text: '来自 ' + (c.peer || '—') }))))
    : note('当前没有活动连接', 'info');

  const modal = el('section', { class: 'modal', style: { width: 'min(560px, 94vw)' } },
    el('div', { class: 'modal-head' },
      el('div', { class: 'app-title' },
        el('h3', { text: `正在通讯 · 端口 ${row.port}` }),
        el('span', { class: 'app-cat', text: (row.process || row.guessName || '未知服务') + ' · ' + (row.addr || '') })),
      el('button', { class: 'icon-btn', text: '✕', title: '关闭', onclick: close })),
    el('div', { class: 'modal-body' },
      el('div', { class: 'clean-list-title', text: `当前 ${conns.length} 条连接（对端地址）` }),
      list,
      note('连接来源 IP 可见；「哪个系统用户 / 进程」需要 root 读取进程归属，非 root 看不到。', 'info')),
    el('div', { class: 'modal-foot' },
      el('span', { style: { flex: '1' } }),
      button('关闭', close, { variant: 'ghost' })));

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

export async function render(root) {
  let data = null;
  let filter = 'all';
  let keyword = '';

  const searchEl = input({ placeholder: '搜索端口 / 进程 / 地址', oninput: (e) => { keyword = e.target.value.trim(); paint(); } });
  const filterEl = segmented(
    [
      { value: 'all', label: '全部' },
      { value: 'tcp', label: 'TCP' },
      { value: 'udp', label: 'UDP' },
      { value: 'exposed', label: '仅对外' },
      { value: 'risky', label: '高风险' },
    ],
    filter,
    (v) => { filter = v; paint(); }
  );
  const refreshBtn = button('刷新', () => action(refreshBtn, load), { variant: 'primary' });

  const body = el('div');
  root.append(
    card('端口占用', '列出本机所有监听端口与暴露范围；以非 root 运行时读不到他人的进程名，会按常见端口给出推断',
      el('div', { class: 'form-actions' }, filterEl, refreshBtn),
      el('div', { class: 'form-actions' }, searchEl),
      note('只读扫描：优先用 ss，其次 netstat。修改服务监听地址请到对应服务配置里操作。', 'info')),
    body
  );

  function filtered() {
    const all = (data && data.items) || [];
    const kw = keyword.toLowerCase();
    return all.filter((it) => {
      if (filter === 'tcp' && !it.proto.startsWith('tcp')) return false;
      if (filter === 'udp' && !it.proto.startsWith('udp')) return false;
      if (filter === 'exposed' && !it.exposed) return false;
      if (filter === 'risky' && !it.risky) return false;
      if (!kw) return true;
      return String(it.port).includes(kw)
        || String(it.process || '').toLowerCase().includes(kw)
        || String(it.addr || '').toLowerCase().includes(kw)
        || String(it.user || '').toLowerCase().includes(kw);
    });
  }

  function riskCell(row) {
    if (row.risky) return badge('高危 · ' + row.riskLabel, 'warn');
    if (row.exposeLevel === 'all') return badge('所有网卡', 'error');
    if (row.exposeLevel === 'public') return badge('公网', 'error');
    if (row.exposeLevel === 'lan') return badge('内网', 'warn');
    return badge('仅本机', 'ok');
  }

  function paint() {
    if (!data) return;
    if (!data.available) {
      body.replaceChildren(note(data.note || '端口扫描不可用', 'warn'));
      return;
    }
    const s = data.summary || {};
    const rows = filtered();
    body.replaceChildren(
      stats([
        { label: '监听端口', value: String(s.total || 0), sub: `来源 ${data.tool}` },
        { label: 'TCP', value: String(s.tcp || 0) },
        { label: 'UDP', value: String(s.udp || 0) },
        { label: '对外暴露', value: String(s.exposed || 0), sub: '0.0.0.0 / :: / 公网 IP' },
        { label: '仅内网', value: String(s.lan || 0), sub: '绑定内网 IP 或网卡' },
        { label: '仅本机', value: String(s.local || 0), sub: '127.0.0.1 / ::1' },
        { label: '通讯中', value: String(s.activePorts ?? 0), sub: (s.activeTotal || 0) + ' 条连接 · 点端口可看来源 IP' },
        { label: '高风险', value: String((s.risky || []).length), sub: '数据库/明文等' },
      ]),
      card('端口列表', `共 ${rows.length} 条`,
        table(
          [
            { label: '端口', key: 'port', width: '90px' },
            { label: '协议', render: (r) => el('span', { class: 'mono', text: r.proto.toUpperCase() }), width: '90px' },
            { label: '监听地址', render: (r) => el('span', { class: 'mono path-wrap', text: r.addr || '—' }) },
            {
              label: '进程',
              render: (r) => (r.process
                ? el('span', { text: r.process })
                : r.guessName
                  ? el('span', { class: 'hint', text: r.guessName + '（按端口推断）', title: '本工具以非 root 运行，读不到其他用户的进程名' })
                  : el('span', { class: 'hint', text: '—', title: '本工具以非 root 运行，读不到其他用户的进程名' })),
            },
            { label: 'PID', render: (r) => el('span', { class: 'mono', text: r.pid ? String(r.pid) : '—' }), width: '80px' },
            { label: '用户', render: (r) => el('span', { class: 'mono', text: r.user || '—' }), width: '90px' },
            { label: '在通讯', render: (r) => (r.active > 0
              ? el('button', { class: 'btn btn-ghost', type: 'button', text: `连接 ${r.active} · 查看`, style: { padding: '3px 8px', fontSize: '12px' }, onclick: () => openConns(r) })
              : badge('—', 'default')), width: '120px' },
            { label: '暴露', render: (r) => riskCell(r), width: '150px' },
          ],
          rows,
          { empty: '没有匹配的端口' }
        )),
      (s.risky || []).length
        ? note('高风险端口：' + s.risky.map((x) => `${x.port}（${x.label}${x.process ? ' / ' + x.process : ''}）`).join('、'), 'warn')
        : note('未发现常见高风险端口对外监听。', 'ok')
    );
  }

  async function load() {
    body.replaceChildren(spinner('正在读取端口占用…'));
    try {
      data = await api('/api/ports');
    } catch (err) {
      body.replaceChildren(note('读取失败：' + (err && err.message ? err.message : err), 'error'));
      return;
    }
    paint();
  }

  await load();
}
