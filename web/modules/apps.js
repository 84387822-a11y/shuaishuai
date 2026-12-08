/**
 * 应用中心：预置常用自托管应用，面向新手的一键部署。
 *
 * 新手只需要做三件事：选目录 → 确认端口 → 点「一键部署」。
 * 没有 Docker 权限时，页面会直接给出下一步，而不是甩一段命令。
 */

import {
  api, action, badge, button, card, codeBlock, el, field, input, note, spinner, toast,
} from '../ui.js';

let catalog = null;
let keyword = '';
let activeCategory = '全部';
const versionNodes = new Map();

function guessDataRoot(roots) {
  const usable = (roots || []).filter((r) => r.exists);
  const first = (usable[0] && usable[0].path) || '/vol1/media';
  // 放在已授权目录内部，否则会被路径沙箱拒绝
  return `${first.replace(/\/+$/, '')}/docker`;
}

function appUrl(app) {
  if (!app.web) return '';
  const path = (app.web && app.web.path) || '/';
  return `http://${location.hostname}:${app.web.port}${path}`;
}

function randomPassword(length = 14) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const buf = new Uint32Array(length);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => chars[n % chars.length]).join('');
}

/** GitHub 的 tag 格式很杂：v1.2.3、release-5.3.0、1.2，统一成紧凑展示。 */
function versionLabel(app) {
  const raw = String(app.version || app.fallbackVersion || '');
  const clean = raw.replace(/^release[-_]?/i, '').replace(/^v/i, '');
  return /^\d/.test(clean) ? `v${clean}` : clean;
}

/* ------------------------------------------------------------------ */
/* 卡片                                                                */
/* ------------------------------------------------------------------ */

/** 右下角常驻安装进度面板：阶段、已用时、镜像源尝试记录，完成给「打开」。 */
function openDeployProgress(app) {
  const box = el('div', {
    style: {
      position: 'fixed', right: '18px', bottom: '18px', width: '360px', maxWidth: '92vw', zIndex: '60',
      background: 'var(--panel-solid, #fff)', border: '1px solid var(--border-strong)',
      borderRadius: '12px', padding: '12px 14px', boxShadow: '0 10px 30px rgba(0,0,0,.28)',
      display: 'grid', gap: '8px',
    },
  });
  const title = el('div', { style: { fontWeight: 700, fontSize: '13px' }, text: `${app.name} · 安装中` });
  const line = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--muted)' }, });
  const detail = el('div', { style: { font: '11.5px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace', color: 'var(--muted)', whiteSpace: 'pre-wrap', maxHeight: '110px', overflow: 'auto' } });
  const actions = el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', alignItems: 'center' } });
  const closeBtn = el('button', { class: 'btn btn-ghost', type: 'button', text: '收起', onclick: () => box.remove() });
  actions.appendChild(closeBtn);
  box.append(title, line, detail, actions);
  document.body.appendChild(box);
  const t0 = Date.now();

  return {
    update(s) {
      const secs = Math.round((s.elapsed || (Date.now() - t0)) / 1000);
      const phase = ({ pull: '正在拉取镜像', up: '正在启动容器', done: '部署完成', error: '部署失败' })[s.phase] || '处理中';
      line.replaceChildren(spinner(`${phase}…`), el('span', { style: { fontSize: '11.5px' }, text: `已用时 ${secs} 秒` }));
      const attempts = (s.attempts || []).slice(-4).join('\n');
      detail.textContent = (s.step ? `当前：${s.step}\n` : '') + attempts;
      detail.scrollTop = detail.scrollHeight;
    },
    done(r) {
      title.textContent = `${app.name} · 安装成功`;
      line.replaceChildren(el('span', { style: { color: 'var(--ok, #2e7d32)' }, text: '容器已启动' }));
      detail.textContent = r && r.imageHost ? `镜像来源：${r.imageHost}${r.imageHost === '本地' ? '（本机已有）' : ''}` : '';
      if (r && r.url) {
        actions.insertBefore(el('a', { class: 'btn btn-primary', href: r.url, target: '_blank', rel: 'noopener', text: '打开' }), closeBtn);
      }
    },
    error(msg, detailText) {
      title.textContent = `${app.name} · 安装失败`;
      line.replaceChildren(el('span', { style: { color: 'var(--danger, #c62828)' }, text: msg || '失败' }));
      detail.textContent = detailText || '';
    },
  };
}

/** 一键安装：不弹窗、不填参数，全用默认值直接后台部署；端口被占用自动换建议端口。 */
async function quickInstall(app, btn) {
  const panel = openDeployProgress(app);
  toast(`正在安装 ${app.name}…`, 'info');
  let res;
  try {
    res = await api('/api/apps/deploy', { id: app.id }, { timeout: 30 * 1000 });
    if (res && res.portBusy && res.suggestion) {
      toast(`端口 ${res.port} 被占用，自动改用 ${res.suggestion}`, 'info');
      res = await api('/api/apps/deploy', { id: app.id, port: res.suggestion }, { timeout: 30 * 1000 });
    }
  } catch (err) {
    panel.error('无法开始安装：' + (err.message || err));
    toast('安装失败：' + (err.message || err), 'error');
    return;
  }
  if (!res || res.started === false) {
    panel.error(res && res.message ? res.message : '无法开始安装，请到「配置」里看看');
    toast(res && res.message ? res.message : '无法开始安装，请到「配置」里看看', 'warn');
    return;
  }
  const jobId = res.jobId;
  const t0 = Date.now();
  while (Date.now() - t0 < 10 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 2000));
    let s;
    try {
      s = await api('/api/apps/deploy/status?job=' + encodeURIComponent(jobId), undefined, { timeout: 15000 });
    } catch {
      continue;
    }
    if (!s.found) { panel.error('安装任务丢失，请重试'); toast('安装任务丢失，请重试', 'error'); return; }
    panel.update(s);
    if (s.phase === 'done') {
      panel.done(s.result || {});
      toast(`${app.name} 安装成功${app.loginHint ? ' · ' + app.loginHint : ''}`, 'ok');
      window.dispatchEvent(new CustomEvent('apps:refresh'));
      return;
    }
    if (s.phase === 'error') {
      panel.error(s.error || '部署失败', s.detail || '');
      toast('安装失败：' + (s.error || '未知原因') + '（进度面板里有详情）', 'error');
      return;
    }
  }
  panel.error('安装超时，可稍后在 Docker 页确认或重试');
  toast('安装超时，可稍后在 Docker 页确认或重试', 'warn');
}

function appCard(app) {
  const version = el('span', {
    class: 'app-version',
    text: versionLabel(app),
  });
  versionNodes.set(app.id, version);

  const status = app.running
    ? badge('运行中', 'ok')
    : app.installed
      ? badge('已停止', 'warn')
      : badge('未部署', 'default');

  let primary;
  if (app.running) {
    primary = app.web
      ? button('打开', () => window.open(appUrl(app), '_blank', 'noopener'))
      : button('管理台', () => window.open(app.consoleUrl || 'https://login.tailscale.com/admin/machines', '_blank', 'noopener'));
  } else if (app.installed) {
    primary = button('启动', () => action(primary, async () => {
      await api('/api/apps/action', { id: app.id, action: 'start' }, { timeout: 90 * 1000 });
      toast(`${app.name} 已启动`, 'ok');
      await loadCatalog();
    }));
  } else if (app.x86Only && catalog && catalog.arch && catalog.arch !== 'x64') {
    primary = button('仅支持 x86', () => {}, { variant: 'ghost' });
    primary.disabled = true;
  } else if (app.needsMedia) {
    primary = button('选目录安装', () => openDeploy(app));
  } else {
    primary = button('一键安装', () => action(primary, () => quickInstall(app, primary)));
  }

  return el('article', { class: 'app-card' },
    el('div', { class: 'app-card-head' },
      el('div', {
        class: 'app-icon',
        style: { background: `linear-gradient(135deg, ${app.color}, color-mix(in srgb, ${app.color} 55%, #7c3aed))` },
        text: app.icon,
      }),
      el('div', { class: 'app-title' },
        el('h3', { text: app.name }),
        el('span', { class: 'app-cat', text: app.category })),
      el('div', { class: 'app-status' }, status)),
    el('p', { class: 'app-desc', text: app.desc }),
    app.loginHint ? el('div', { class: 'hint', style: { marginTop: '2px' }, text: '登录：' + app.loginHint }) : null,
    el('div', { class: 'app-meta' },
      version,
      el('span', { class: 'app-source', text: app.running ? '容器运行中' : '官方镜像' }),
      app.needsProxy ? badge('需自备加速', 'warn') : null,
      app.x86Only ? badge('仅 x86', 'warn') : null),
    el('div', { class: 'app-actions' },
      primary,
      button('配置', () => openDeploy(app), { variant: 'ghost' })));
}

function renderGrid(container) {
  if (!catalog) return;
  const kw = keyword.trim().toLowerCase();
  const list = catalog.apps.filter((app) => {
    const hitCat = activeCategory === '全部' || app.category === activeCategory;
    const hitKw = !kw || `${app.name} ${app.desc} ${app.category}`.toLowerCase().includes(kw);
    return hitCat && hitKw;
  });

  container.replaceChildren(
    list.length
      ? el('div', { class: 'app-grid' }, ...list.map(appCard))
      : el('div', { class: 'empty', text: '没有匹配的应用，换个关键词试试。' })
  );
}

/* ------------------------------------------------------------------ */
/* 部署弹窗                                                            */
/* ------------------------------------------------------------------ */

function closeOnEsc(handler) {
  window.addEventListener('keydown', handler, { once: true });
  return handler;
}

function openDeploy(app) {
  if (!catalog) return;
  const roots = (catalog._roots || []).filter((r) => r.exists).map((r) => r.path);
  const dockerReady = Boolean(catalog.docker && catalog.docker.available);

  const overlay = el('div', { class: 'modal-overlay' });
  const statusBox = el('div', { class: 'deploy-status' });
  const preview = el('div');

  const dataInput = input({
    value: roots.length ? guessDataRoot(catalog._roots) : '',
    placeholder: '留空 = 使用应用私有目录（不占用媒体授权）',
  });
  const mediaInput = app.needsMedia
    ? input({ value: roots[0] || '', placeholder: '/vol1/media' })
    : null;
  const portInput = app.web
    ? input({ type: 'number', value: String(app.web.port), min: 1, max: 65535 })
    : null;

  // 密码等敏感参数不再自动填充：由用户自己设置，避免「自动生成后忘记」。
  // 需要随机值时，用户可点输入框旁的「随机生成」按钮（主动操作，且会明文显示）。
  const envItems = (app.envParams || []).map((param) => {
    const box = input({
      value: param.default || '',
      type: 'text',
      placeholder: param.secret ? '请自行设置，例如 nas2026pass' : '',
    });
    return { param, input: box, generated: '' };
  });

  function buildParams() {
    const params = { id: app.id, dataDir: dataInput.value.trim() };
    if (portInput) params.port = Number(portInput.value) || app.web.port;
    if (mediaInput) params.mediaDir = mediaInput.value.trim();
    if (envItems.length) {
      const extraEnv = {};
      for (const item of envItems) {
        const value = item.input.value.trim();
        if (value) extraEnv[item.param.key] = value;
      }
      params.extraEnv = extraEnv;
    }
    return params;
  }

  const close = () => {
    overlay.remove();
    document.body.classList.remove('modal-open');
  };

  const suggestBtn = el('button', {
    class: 'mini',
    text: '自动选端口',
    onclick: () => action(suggestBtn, async () => {
      const res = await api('/api/apps/suggest-port', { port: Number(portInput.value) || app.web.port });
      portInput.value = String(res.port);
      if (res.original && res.original !== res.port) toast(`端口 ${res.original} 被占用，已换成 ${res.port}`, 'warn');
    }),
  });

  const deployBtn = button('一键部署', () => action(deployBtn, async () => {
    if (!dockerReady) {
      toast('Docker 还没准备好，请先看页面上的三步说明', 'warn');
      return;
    }
    const params = buildParams();

    // 必填参数校验：例如 LibreTV 必须自己设置访问密码，空着直接拦下
    for (const item of envItems) {
      if (item.param.required && !String(item.input.value || '').trim()) {
        toast(`请先填写「${item.param.label}」`, 'warn');
        item.input.focus();
        return;
      }
    }

    deployBtn.disabled = true;
    try {
      const res = await api('/api/apps/deploy', params, { timeout: 30 * 1000 });

      // 端口被占用：直接给建议端口，一键换端口后重新部署
      if (!res.started && res.portBusy) {
        const kids = [note(res.message, 'warn')];
        if (res.suggestion) {
          kids.push(el('div', { class: 'form-actions' },
            button(`改用端口 ${res.suggestion}`, () => {
              if (portInput) portInput.value = String(res.suggestion);
              statusBox.replaceChildren();
              deployBtn.click();
            }, { variant: 'primary' })));
        }
        statusBox.replaceChildren(...kids);
        return;
      }
      if (!res.started && res.lowDisk) {
        statusBox.replaceChildren(note(res.message, 'warn'));
        return;
      }
      if (!res.started) {
        statusBox.replaceChildren(note(res.message || '未开始部署', 'warn'));
        return;
      }

      await watchDeploy(res.jobId);
    } catch (err) {
      showDeployError(err.message, err.detail || '');
    } finally {
      deployBtn.disabled = false;
    }
  }), { block: true });

  /** 轮询后台部署任务，把阶段、已用时和镜像源尝试记录实时显示出来。 */
  async function watchDeploy(jobId) {
    const startedAt = Date.now();
    const box = el('div', { style: { display: 'grid', gap: '6px' } });
    statusBox.replaceChildren(box);

    const phaseText = (s) => ({
      pull: '正在拉取镜像',
      up: '正在启动容器',
      done: '部署完成',
      error: '部署失败',
    }[s.phase] || '处理中');

    let lastPhase = '';
    while (Date.now() - startedAt < 30 * 60 * 1000) {
      let s;
      try {
        s = await api('/api/apps/deploy/status?job=' + encodeURIComponent(jobId), undefined, { timeout: 15000 });
      } catch {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (!s.found) {
        showDeployError('任务丢失', s.message || '');
        return;
      }

      const secs = Math.round((s.elapsed || 0) / 1000);
      lastPhase = s.phase;
      box.replaceChildren(
        el('div', { class: 'form-actions' },
          spinner(phaseText(s) + '…'),
          el('span', { class: 'hint', text: `已用时 ${secs} 秒` })),
        s.step ? el('div', { class: 'hint', text: '当前：' + s.step }) : null,
        s.attempts && s.attempts.length
          ? codeBlock(s.attempts.join('\n'), { title: '镜像源尝试记录（实时）', lang: 'text' })
          : null,
        note('首次部署要下载镜像，可能需要几分钟，请保持页面打开；关掉也不影响后台继续。', 'info'));

      if (s.phase === 'done') {
        const r = s.result || {};
        const links = [];
        if (r.url) links.push(el('a', { class: 'btn btn-primary', href: r.url, target: '_blank', rel: 'noopener', text: '打开 ' + app.name }));
        if (!r.url && r.consoleUrl) links.push(el('a', { class: 'btn btn-primary', href: r.consoleUrl, target: '_blank', rel: 'noopener', text: '打开管理台' }));
        statusBox.replaceChildren(
          note('部署成功，容器已经启动。', 'ok'),
          app.loginHint ? note('登录：' + app.loginHint, 'info') : null,
          r.imageHost && r.imageHost !== '官方'
            ? note(`镜像来源：${r.imageHost}${r.imageHost === '本地' ? '（本机已有缓存）' : '（已自动使用国内加速源）'}`, 'info')
            : null,
          ...links,
          r.url ? null : note('该应用没有 Web 界面，请在管理台确认设备或运行状态。', 'info'));
        toast(`${app.name} 部署成功`, 'ok');
        window.dispatchEvent(new CustomEvent('apps:refresh'));
        return;
      }
      if (s.phase === 'error') {
        showDeployError(s.error || '部署失败', s.detail || '');
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    showDeployError('部署耗时过长', `已等待 30 分钟仍未完成（最后阶段：${lastPhase || '未知'}）。可在 NAS 上用 docker compose logs 查看进度，或点重试。`);
  }

  function showDeployError(message, detail) {
    statusBox.replaceChildren(
      note('部署失败：' + message, 'error'),
      app.needsProxy ? note('该应用为 GHCR 镜像，国内直连/加速普遍不稳定，建议自备代理或换用其它镜像。', 'warn') : null,
      detail ? codeBlock(detail, { title: '失败详情（含每个镜像源的尝试记录）', lang: 'text' }) : null,
      el('div', { class: 'form-actions' },
        button('重试部署', () => deployBtn.click(), { variant: 'primary' }),
        el('span', { class: 'hint', text: '参数已保留，重试会重新尝试全部镜像源。' })));
  }

  const previewBtn = el('button', {
    class: 'mini',
    text: '生成并预览配置',
    onclick: () => action(previewBtn, async () => {
      const res = await api('/api/apps/compose', buildParams());
      preview.replaceChildren(codeBlock(res.compose, { title: 'docker-compose.yml' }));
    }),
  });

  // 自定义镜像加速地址：某些网络下内置加速源都不可用时的兜底
  const mirrorInput = input({ value: '', placeholder: '可选，填你自己的可用加速地址' });
  // 拉取顺序：官方优先（默认） / 镜像站优先（官方被 DNS 污染或连不上时切这个）
  const pullOrder = el('select', { style: { flex: '1', minWidth: '200px', background: 'var(--bg-soft)', border: '1px solid var(--border-strong)', color: 'var(--text)', padding: '8px 10px', borderRadius: '10px', fontSize: '12.5px' } },
    el('option', { value: '0', text: '官方直连优先（默认，能直连官方最快）' }),
    el('option', { value: '1', text: '镜像站优先（官方被墙/污染时用，切到这）' }));
  const saveMirrorBtn = button('保存', () => action(saveMirrorBtn, async () => {
    const res = await api('/api/apps/settings', { mirror: String(mirrorInput.value || '').trim(), mirrorFirst: Number(pullOrder.value) });
    mirrorInput.value = res.mirror || '';
    pullOrder.value = String(res.mirrorFirst ? 1 : 0);
    toast(res.mirror ? `已保存加速地址：${res.mirror}` : '已清空自定义加速地址', 'ok');
  }), { variant: 'ghost' });
  api('/api/apps/settings')
    .then((s) => { mirrorInput.value = s.mirror || ''; pullOrder.value = String(s.mirrorFirst ? 1 : 0); })
    .catch(() => { /* 读不到就用内置加速源 */ });

  overlay.appendChild(el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
    el('div', { class: 'modal-head' },
      el('div', { class: 'app-icon', style: { background: `linear-gradient(135deg, ${app.color}, color-mix(in srgb, ${app.color} 55%, #7c3aed))` }, text: app.icon }),
      el('div', { class: 'app-title' },
        el('h3', { text: `部署 ${app.name}` }),
        el('span', { class: 'app-cat', text: app.desc })),
      el('button', { class: 'icon-btn', text: '✕', title: '关闭', onclick: close })),
    el('div', { class: 'modal-body' },
      el('div', { class: 'modal-steps' },
        el('span', { class: 'step' }, el('b', { text: '1' }), '选数据目录'),
        el('span', { class: 'step' }, el('b', { text: '2' }), '确认端口'),
        el('span', { class: 'step' }, el('b', { text: '3' }), '点部署，等它跑完')),
      field('应用数据目录（可留空）', dataInput, '留空会用应用私有目录，新手不用先去授权；填路径则必须在授权目录内'),
      app.needsMedia ? field(app.mediaLabel || '媒体目录', mediaInput, '选择你已有的媒体文件夹，容器只读挂载') : null,
      ...envItems.map(({ param, input: box }) =>
        field(param.label, param.secret
          ? el('div', { class: 'port-row' },
              box,
              button('随机生成', () => { box.value = randomPassword(); box.focus(); }, { variant: 'ghost' }))
          : box,
        (param.required ? '必填；' : '') + (param.hint || ''))),
      app.web
        ? field('访问端口', el('div', { class: 'port-row' }, portInput, suggestBtn), '被占用就点「自动选端口」')
        : note('该应用没有 Web 界面，部署后在管理台查看状态。', 'info'),
      el('details', { class: 'modal-advanced' },
        el('summary', { text: '高级：镜像加速 / 查看生成的 docker-compose.yml' }),
        field('拉取顺序（加速/绕墙）', pullOrder, '官方能直连就默认「官方优先」最快；官方被 DNS 污染或连不上时切到「镜像站优先」再点保存'),
        field('镜像加速地址（可选）',
          el('div', { class: 'port-row' },
            mirrorInput,
            saveMirrorBtn),
          '拉不动官方镜像时填写你自己的可用加速地址，部署时会最先尝试；留空则只用内置加速源'),
        previewBtn,
        preview),
      statusBox),
    el('div', { class: 'modal-foot' },
      el('button', { class: 'btn btn-ghost', text: '取消', onclick: close }),
      deployBtn)));

  // 只允许点右上角 ✕ 或「取消」关闭；点击弹窗外的背景一律不关闭，避免误触丢掉已填内容。
  // Esc 也停用：只有右上角 ✕ 或「取消」按钮能关闭弹窗，避免误触关闭丢内容。
  // closeOnEsc((e) => { if (e.key === 'Escape') close(); });

  document.body.appendChild(overlay);
  document.body.classList.add('modal-open');
}

/* ------------------------------------------------------------------ */
/* 页面                                                                */
/* ------------------------------------------------------------------ */

function dockerGuide() {
  return card('Docker 还没准备好，按这三步来', '不需要命令行，装完回来点一下就行',
    el('ol', { class: 'guide-steps' },
      el('li', {}, '打开飞牛「应用中心」，搜索并安装「Docker」；如果已经装了，跳到第 2 步。'),
      el('li', {}, '回到本页，点下面的「重新检测」。'),
      el('li', {}, '仍提示无权限：到「应用中心 → NAS助手 → 应用设置」停用再启用（本版本已申请 docker 组）；Docker 部署的 NAS助手 需要挂载 /var/run/docker.sock。')),
    el('div', { class: 'form-actions' },
      button('重新检测', () => loadCatalog())),
    note('安全提示：能操作 Docker 就等于拥有 NAS 的 root 权限，建议先设置访问密码，且不要把这个端口暴露到公网。', 'warn'));
}

export async function render(root, ctx = {}) {
  const head = el('div');
  const grid = el('div');
  const guide = el('div');
  const tools = el('div');

  catalog = null;
  root.replaceChildren(spinner('正在读取应用目录…'));

  async function loadCatalog() {
    const data = await api('/api/apps/catalog');
    data._roots = (ctx.system && ctx.system.roots) || [];
    catalog = data;
    paint();
    refreshReleases();
  }

  async function refreshReleases() {
    try {
      const res = await api('/api/apps/releases', {});
      for (const [id, info] of Object.entries(res.versions || {})) {
        const node = versionNodes.get(id);
        if (node && info && info.version) node.textContent = versionLabel({ version: info.version });
      }
    } catch {
      /* 离线时保留默认版本，不影响部署 */
    }
  }

  function paint() {
    const dockerReady = Boolean(catalog.docker && catalog.docker.available);
    head.replaceChildren(
      el('section', { class: 'apps-hero' },
        el('div', {},
          el('h2', { text: '不用懂 Docker，点一下就能装' }),
          el('p', { text: '常用自托管应用已经配好镜像、端口和数据目录，选好位置点「一键部署」即可。' })),
        el('div', { class: 'apps-hero-side' },
          dockerReady ? badge(`Docker ${catalog.docker.version || ''} 已就绪`, 'ok') : badge('Docker 未就绪', 'warn'),
          button('刷新', () => loadCatalog(), { variant: 'ghost' }))));

    guide.replaceChildren(dockerReady ? el('div') : dockerGuide());

    tools.replaceChildren(
      el('div', { class: 'app-toolbar' },
        el('div', { class: 'search-box' },
          el('span', { class: 'search-icon', text: '⌕' }),
          input({
            placeholder: '搜索应用，例如 音乐、下载、密码',
            oninput: (e) => {
              keyword = e.target.value;
              renderGrid(grid);
            },
          })),
        el('div', { class: 'cat-chips' },
          ...['全部', ...catalog.categories].map((cat) =>
            el('button', {
              class: 'chip' + (cat === activeCategory ? ' active' : ''),
              text: cat,
              onclick: (e) => {
                activeCategory = cat;
                for (const chip of e.target.parentElement.children) chip.classList.remove('active');
                e.target.classList.add('active');
                renderGrid(grid);
              },
            })))));

    renderGrid(grid);
  }

  try {
    await loadCatalog();
  } catch (err) {
    root.replaceChildren(note('读取应用目录失败：' + err.message, 'error'));
    return;
  }

  root.replaceChildren(head, guide, tools, grid);

  // 部署完成后由弹窗派发 apps:refresh，页面统一刷新列表（修正 loadCatalog 作用域 bug）
  const onRefresh = () => { loadCatalog(); };
  window.addEventListener('apps:refresh', onRefresh);
  window.addEventListener('hashchange', () => {
    window.removeEventListener('apps:refresh', onRefresh);
  }, { once: true });
}
