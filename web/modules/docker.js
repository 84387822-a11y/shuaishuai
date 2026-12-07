/**
 * Docker 治理：卡片式容器列表。
 * 容器卡带「打开」(运行中且有端口映射时) / 启动·停止 / 重启 / 日志；镜像行带「仓库」外链。
 * 全部调用真实后端：/api/docker/overview /action /logs。
 */

import { action, api, button, el, note, spinner, toast } from '../ui.js';

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/* 解析 "0.0.0.0:4533->4533/tcp" → { host, hostPort } */
function parseBinding(ports) {
  const m = /(\S+?):(\d+)\s*->/.exec(String(ports || ''));
  return m ? { host: m[1], hostPort: Number(m[2]) } : null;
}

function openWeb(host, hostPort) {
  const h = (host === '0.0.0.0' || host === '::' || !host) ? location.hostname : host;
  window.open(`http://${h}:${hostPort}`, '_blank', 'noopener');
}

/** 头像/仓库链接：docker.io → hub.docker.com；ghcr.io → github 包页 */
function repoUrl(image) {
  let name = String(image || '').replace(/@sha256:.*$/, '');
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  if (colon > slash) name = name.slice(0, colon);
  if (name.startsWith('ghcr.io/')) {
    const parts = name.slice('ghcr.io/'.length).split('/');
    const org = parts[0];
    const pkg = parts[1] || parts[0];
    return `https://github.com/${org}/${pkg}/pkgs/container/${pkg}`;
  }
  if (name.startsWith('docker.io/')) name = name.slice('docker.io/'.length);
  return name.includes('/') ? `https://hub.docker.com/r/${name}` : `https://hub.docker.com/_/${name}`;
}

function fmtState(s, status) {
  const v = String(s || '').toLowerCase();
  const st = String(status || '');
  if (v === 'running') return { col: 'var(--ok)', txt: '运行中', dot: 'var(--ok)' };
  if (/oom|137/i.test(st)) return { col: 'var(--danger)', txt: '已退出 · OOM', dot: 'var(--danger)' };
  if (/exit|stop|dead/.test(v)) return { col: 'var(--muted)', txt: '已停止', dot: 'var(--border-strong)' };
  return { col: 'var(--muted)', txt: s || '未知', dot: 'var(--border-strong)' };
}

export async function render(root) {
  const out = el('div', { style: { display: 'grid', gap: '16px', maxWidth: '860px', margin: '0 auto' } });
  const logBox = el('div', { style: { maxWidth: '860px', margin: '0 auto' } });
  const refresh = button('刷新', () => action(refresh, load), { variant: 'primary' });

  root.append(
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', maxWidth: '860px', margin: '0 auto' } },
      el('span', { style: { fontSize: '17px', fontWeight: 650 }, text: 'Docker' }),
      el('div', { style: { marginLeft: 'auto' } }, refresh)),
    out, logBox);

  async function doAction(name, act) {
    if (act === 'stop' && !window.confirm(`确定停止容器 ${name}？`)) return;
    try {
      await api('/api/docker/action', { name, action: act }, { timeout: 90 * 1000 });
      toast(`已${act} ${name}`, 'ok');
      await load();
    } catch (err) {
      toast('操作失败：' + (err.message || err), 'error');
    }
  }

  async function showLogs(name) {
    logBox.replaceChildren(spinner('正在读取日志…'));
    try {
      const r = await api('/api/docker/logs?name=' + encodeURIComponent(name) + '&lines=200');
      logBox.replaceChildren(el('div', { style: { border: '1px solid var(--border)', borderRadius: '10px', overflow: 'hidden', background: 'var(--panel)' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', borderBottom: '1px solid var(--border)', fontSize: '12.5px', fontWeight: 600 } },
          el('span', {}, `日志 · ${name}`),
          el('span', { style: { marginLeft: 'auto', color: 'var(--muted)', fontSize: '11px', fontWeight: 400 }, text: `最近 ${r.lines} 行` })),
        el('pre', { style: { margin: 0, padding: '12px 14px', font: `11.5px/1.6 ${MONO}`, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: '420px', overflow: 'auto' } },
          String(r.text || '（没有日志输出）').replace(/</g, '&lt;'))));
      logBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      logBox.replaceChildren(note('读取日志失败：' + (err.message || err), 'error'));
    }
  }

  async function load() {
    out.replaceChildren(spinner('正在读取 Docker…'));
    logBox.replaceChildren();
    try {
      const d = await api('/api/docker/overview');
      if (!d.available) { out.replaceChildren(note(d.error || '本机 Docker 不可用', 'warn')); return; }
      const containers = d.containers || [];
      const images = d.images || [];
      const running = containers.filter((c) => String(c.state).toLowerCase() === 'running').length;

      /* 概览数字 */
      const stats = el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: '10px' } },
        statCard(String(running), '运行中', 'var(--ok)'),
        statCard(String(containers.length - running), '已停止', 'var(--muted)'),
        statCard(String(images.length), '镜像', 'var(--text)'));

      /* 容器卡片 */
      const cards = containers.map((c) => {
        const s = fmtState(c.state, c.status);
        const bind = s.txt === '运行中' ? parseBinding(c.ports) : null;
        const initial = (c.name || '?').trim().charAt(0).toUpperCase();
        const ops = el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' } },
          bind ? button('打开', () => openWeb(bind.host, bind.hostPort), { variant: 'primary', style: { padding: '5px 12px', fontSize: '12px' } }) : null,
          c.state === 'running'
            ? button('停止', () => doAction(c.name, 'stop'), { variant: 'ghost', style: { padding: '5px 12px', fontSize: '12px', color: 'var(--danger)', borderColor: 'color-mix(in srgb, var(--danger) 40%, transparent)' } })
            : button('启动', () => doAction(c.name, 'start'), { variant: 'primary', style: { padding: '5px 12px', fontSize: '12px' } }),
          button('重启', () => doAction(c.name, 'restart'), { variant: 'ghost', style: { padding: '5px 12px', fontSize: '12px' } }),
          button('日志', () => showLogs(c.name), { variant: 'ghost', style: { padding: '5px 12px', fontSize: '12px' } }));

        return el('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: '13px',
            background: 'var(--panel)', border: '1px solid ' + (s.txt.indexOf('OOM') >= 0 || s.col === 'var(--danger)' ? 'var(--danger)' : 'var(--border)'),
            borderRadius: '12px', padding: '12px 15px',
          },
        },
          el('div', { style: { width: '42px', height: '42px', borderRadius: '10px', background: 'var(--accent-soft)', display: 'grid', placeItems: 'center', fontWeight: 700, fontSize: '15px', color: 'var(--accent)', flex: 'none' }, text: initial }),
          el('div', { style: { flex: '1', minWidth: '0' } },
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              el('span', { style: { fontSize: '14px', fontWeight: 650 }, text: c.name }),
              el('span', { style: { width: '7px', height: '7px', borderRadius: '50%', background: s.dot } }),
              el('span', { style: { fontSize: '11.5px', color: s.col }, text: s.txt })),
            el('div', { style: { font: `11.5px ${MONO}`, color: 'var(--muted)', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, text: c.image || '' }),
            el('div', { style: { display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' } },
              bind ? chip(String(bind.hostPort)) : null,
              c.network ? chip('网络 ' + c.network) : null,
              c.mounts ? chip(c.mounts) : null)),
          ops);
      });

      const containerSection = el('div', { style: { display: 'grid', gap: '9px' } },
        el('div', { style: { fontSize: '11px', letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--muted)', padding: '2px 2px' }, text: `容器 · ${containers.length}` }),
        cards.length ? el('div', { style: { display: 'grid', gap: '8px' } }, ...cards)
          : el('div', { style: { color: 'var(--muted)', fontSize: '12.5px' }, text: '没有容器' }));

      /* 镜像列表 */
      const imgRows = images.map((im) => el('div', { style: { display: 'flex', alignItems: 'center', gap: '11px', border: '1px solid var(--border)', borderRadius: '10px', padding: '9px 13px', background: 'var(--panel)' } },
        el('span', { style: { font: `12px ${MONO}`, flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, text: im.ref || '' }),
        im.id ? el('span', { style: { font: `11px ${MONO}`, color: 'var(--muted)', flex: 'none' }, text: String(im.id).slice(0, 7) }) : null,
        im.size ? el('span', { style: { font: `11px ${MONO}`, color: 'var(--muted)', flex: 'none' }, text: im.size }) : null,
        el('a', { href: repoUrl(im.ref), target: '_blank', rel: 'noopener', style: { fontSize: '12px', color: 'var(--accent)', flex: 'none', textDecoration: 'none' } }, '仓库 ↗')));

      const imgSection = el('div', { style: { display: 'grid', gap: '9px' } },
        el('div', { style: { fontSize: '11px', letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--muted)', padding: '2px 2px' }, text: `镜像 · ${images.length}` }),
        imgRows.length ? el('div', { style: { display: 'grid', gap: '6px' } }, ...imgRows)
          : el('div', { style: { color: 'var(--muted)', fontSize: '12.5px' }, text: '没有镜像' }));

      out.replaceChildren(stats, containerSection, imgSection);
    } catch (err) {
      out.replaceChildren(note('读取失败：' + (err.message || err), 'error'));
    }
  }

  function statCard(v, label, color) {
    return el('div', { style: { border: '1px solid var(--border)', borderRadius: '11px', padding: '11px 14px', background: 'var(--panel)' } },
      el('div', { style: { font: `600 20px/1 ${MONO}`, color }, text: v }),
      el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }, text: label }));
  }

  function chip(text) {
    return el('span', { style: { font: `11px ${MONO}`, color: 'var(--accent)', background: 'var(--accent-soft)', borderRadius: '5px', padding: '1px 7px' }, text });
  }

  await load();
}
