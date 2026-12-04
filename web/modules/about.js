/**
 * 关于：产品介绍、支持作者（微信/支付宝）、产品反馈（QQ 群）与简单免责声明。
 */

import { action, api, badge, button, copyText, el, note, toast } from '../ui.js';

const QQ = '1129803707';

/* 类型中文 */
const TYPE_LABEL = { bug: 'BUG', suggestion: '建议', other: '其它' };
const TYPE_ICON = { bug: '🐞', suggestion: '💡', other: '💬' };

/**
 * 致谢滚动字幕里出现的名字（手动维护）。
 * 每次发版在末尾追加一个昵称即可，例如加到数组末尾：
 *   '新朋友昵称',
 */
const THANKS_LIST = [
  '🧊Cold blood🧊',
  '指南针-',
  '老胖超',
  '定',
  '网上飘',
  'lxl',
  '渐行渐远',
];

function greeting() {
  const h = new Date().getHours();
  if (h < 6) return '夜深了,注意休息';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 19) return '下午好';
  return '晚上好';
}

function qrBlock({ title, file, caption }) {
  const src = new URL(file, document.baseURI).href;
  return el('figure', { class: 'qr-block' },
    el('div', { class: 'qr-thumb' }, el('img', { src, alt: title, loading: 'lazy' })),
    caption ? el('figcaption', { class: 'qr-cap', text: caption }) : null);
}

export async function render(root) {
  let version = '';
  try {
    const sys = await api('/api/system');
    version = (sys && sys.app && sys.app.version) || '';
  } catch {
    /* 读不到版本不影响展示 */
  }

  const copyBtn = button('复制群号', async () => {
    try {
      await copyText(QQ, copyBtn);
      toast('已复制 QQ 群号：' + QQ, 'ok');
    } catch {
      toast('复制失败，请手动选择群号', 'warn');
    }
  }, { variant: 'ink' });

  root.append(
    versionCard(),

    el('section', { class: 'card' },
      el('div', { class: 'card-head' },
        el('h3', { text: 'NAS助手' }),
        el('p', { class: 'card-desc', text: '飞牛 fnOS 上的一套本地运维工具箱：一键体检、系统清理、网络诊断（含带宽测速）、安全防护、服务进程、Docker 治理、硬盘存储、文件管理、应用中心、监控仪表盘与常用小工具。' })),
      el('div', { class: 'about-tags' },
        badge('本地运行', 'ok'),
        badge('数据不上传', 'ok'),
        badge('零第三方依赖', 'ok'),
        badge('MIT 开源', 'accent'),
        version ? badge('v' + version, 'default') : null),
      el('p', { class: 'about-text', text: '所有扫描、计算与清理都在你自己的 NAS 上完成，不经过任何第三方服务器；涉及改动系统的操作（清理、停止容器、结束进程）都会先确认再执行。' })),

    thanksTicker(),

    el('section', { class: 'about-pair' },
      el('div', { class: 'card support-card' },
        el('div', { class: 'card-head' },
          el('h3', { text: '请我喝杯 8+1' })),
        el('div', { class: 'qr-row' },
          qrBlock({ title: '微信', file: 'assets/qr/wechat.jpg', caption: '微信' }),
          qrBlock({ title: '支付宝', file: 'assets/qr/alipay.jpg', caption: '支付宝' }))),

      el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('h3', { text: '产品反馈' }),
          el('p', { class: 'card-desc', text: '用不了、跑不对、想加功能，直接进群说。' })),
        el('div', { class: 'feedback-row' },
          qrBlock({ title: 'QQ 群', file: 'assets/qr/qq.png' }),
          el('div', { class: 'feedback-meta' },
            el('div', { class: 'feedback-num', text: QQ }),
            copyBtn)))),

    note('免责声明：本工具仅提供本地运维辅助，所有操作由你自行发起并承担结果；执行清理、停止服务、结束进程等操作前请确认影响范围，作者不对误操作造成的数据丢失或服务中断负责。第三方应用与镜像的版权归各自作者所有。', 'warn')
  );

  /* ---------------- 致谢滚动字幕（名单手动维护） ---------------- */
  function thanksTicker() {
    const viewport = el('div', { class: 'ticker' });
    const track = el('div', { class: 'ticker-track' });
    viewport.appendChild(track);

    function build() {
      // THANKS_LIST 支持两种写法：'昵称' 或 { name, why }（why 可选）
      const items = THANKS_LIST.map((x) => {
        const name = typeof x === 'string' ? x : (x && x.name);
        const why = (typeof x === 'object' && x && x.why) || '一直以来的支持';
        return el('span', { class: 'ticker-item', text: `感谢 ${name} ♥ ${why}` });
      });
      items.push(el('span', { class: 'ticker-item', text: '感谢每一位贡献者，让 NAS助手 越来越好 ♥' }));
      // 复制两份实现无缝循环
      track.replaceChildren(...items, ...items);
    }
    build();

    // 点字幕暂停/继续
    viewport.addEventListener('click', () => track.classList.toggle('paused'));

    return el('section', { class: 'card' },
      el('div', { class: 'card-head' },
        el('h3', { text: '致谢' }),
        el('p', { class: 'card-desc', text: '感谢提交 BUG 与提出意见建议的朋友。点字幕可暂停；名单由每次发版手动维护。' })),
      viewport);
  }

  function versionCard() {
    const info = el('div', { class: 'update-info' }, el('span', { class: 'hint', text: '点击「检查更新」从 GitHub 获取最新版本。' }));
    const checkBtn = button('检查更新', () => action(checkBtn, check), { variant: 'ghost' });
    const link = el('a', {
      class: 'link-btn',
      href: 'https://github.com/84387822-a11y/shuaishuai-nas/releases',
      target: '_blank',
      rel: 'noreferrer noopener',
      text: '版本发布与更新日志',
    });
    let updateBtn = null;

    async function check() {
      info.replaceChildren(el('span', { class: 'hint', text: '正在检查…' }));
      let d;
      try {
        d = await api('/api/update/check?refresh=1');
      } catch (err) {
        info.replaceChildren(note('检查失败：' + (err.message || err), 'error'));
        return;
      }

      if (d.error) {
        info.replaceChildren(
          el('span', { class: 'update-ver', text: 'v' + (d.current || version || '—') }),
          el('span', { class: 'hint', text: d.error + '，可点右侧链接查看发布页。' }));
        return;
      }

      info.replaceChildren(
        el('span', { class: 'update-ver', text: 'v' + d.current }),
        d.hasUpdate ? badge('发现新版本 v' + d.latest, 'warn') : badge('已是最新', 'ok'),
        el('span', { class: 'hint', text: d.hasUpdate ? `最新版本 v${d.latest}` : `当前已是最新版本 ${d.latest || d.current}` }),
        d.hasUpdate ? updateBtn = button('立即更新', () => startUpdate(d.latest), { variant: 'primary' }) : null);
    }

    async function startUpdate(target) {
      if (!window.confirm(`确认更新到 v${target}？应用会自动重启，期间页面会短暂断开。`)) return;
      const box = el('div', { class: 'update-progress' }, el('span', { class: 'hint', text: '正在下载安装包…' }));
      info.replaceChildren(box);
      try {
        const r = await api('/api/update/install', {});
        if (!r.started) {
          info.replaceChildren(el('span', { class: 'hint', text: r.message || '未开始更新' }));
          return;
        }
        box.replaceChildren(el('span', { class: 'hint', text: `安装包已下载（${(r.size / 1048576).toFixed(1)} MB），正在安装，应用会自动重启…` }));
        await pollStatus(r.current, r.target);
      } catch (err) {
        info.replaceChildren(
          note('更新失败：' + (err.message || err), 'warn'),
          el('div', { class: 'set-row' },
            el('span', { class: 'hint', text: '可到 Releases 页面手动下载安装包。' }),
            link));
      }
    }

    async function pollStatus(from, target) {
      const deadline = Date.now() + 3 * 60 * 1000; // 最多等 3 分钟
      let last = null;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        let s;
        try {
          s = await api('/api/update/status');
        } catch {
          continue; // 应用重启期间请求会失败，继续等
        }
        last = s;
        if (s.done) {
          info.replaceChildren(
            el('span', { class: 'update-ver', text: 'v' + s.current }),
            badge('已更新到 v' + s.current, 'ok'),
            el('span', { class: 'hint', text: '更新完成，建议刷新页面或重新打开应用。' }),
            button('刷新页面', () => location.reload(), { variant: 'ghost' }));
          return;
        }
        // 已安装成功、只差重启：明确告知，不再显示「未完成」
        if (s.installed) {
          info.replaceChildren(
            el('span', { class: 'update-ver', text: 'v' + s.current }),
            badge('新版本已安装', 'ok'),
            el('span', { class: 'hint', text: s.restarting
              ? '安装完成，正在重启应用…重启后版本即生效。'
              : '安装完成，但应用没有自动重启。请到「应用中心 → NAS助手 → 停止，再启动」使新版本生效。' }),
            button('刷新页面', () => location.reload(), { variant: 'ghost' }));
          return;
        }
        if (s.exit_code !== null && s.exit_code !== 0) {
          showStuck(`自动安装没有完成（退出码 ${s.exit_code}）`, s);
          return;
        }
      }
      // 超时：多半是 appcenter-cli 没跑起来 / 卡住 / 无权限，把日志摊开让用户能自查
      showStuck('安装长时间没有完成', last);
    }

    /** 安装卡住/失败时：说明原因 + 展示日志 + 给手动安装命令。 */
    function showStuck(reason, s) {
      const file = (s && s.file) || '';
      const log = (s && s.log) || '';
      const box = el('div', { style: { display: 'grid', gap: '8px' } },
        note(`${reason}。安装包已保存到：${file || '应用数据目录'}`, 'warn'),
        el('div', { class: 'hint', text: '常见原因：NAS 上没有 appcenter-cli、当前用户无安装权限、或该版本不支持 install-fpk 子命令。' }),
        el('div', { class: 'hint' },
          el('span', { text: '可手动安装：应用中心 → 手动安装，选择上面的 .fpk 文件；或在 NAS 上执行 ' }),
          el('code', { class: 'mono', text: `appcenter-cli install-fpk ${file || '<安装包路径>'}` })),
        log ? el('details', { open: '' },
          el('summary', { class: 'hint', text: '查看安装日志（关键）' }),
          el('pre', { class: 'code-block', style: { marginTop: '8px', whiteSpace: 'pre-wrap', maxHeight: '240px', overflow: 'auto' }, text: log || '(日志为空：子进程可能没启动)' })
        ) : el('div', { class: 'hint', text: '日志为空：说明 appcenter-cli 子进程可能没有启动，请检查 NAS 上是否存在该命令。' }),
        el('div', { class: 'set-row' },
          el('span', { class: 'hint', text: log ? '' : '' }),
          button('刷新页面', () => location.reload(), { variant: 'ghost' })));
      info.replaceChildren(box);
    }

    // 进入页面自动检查一次（失败不打扰）
    check();

    return el('section', { class: 'card version-card' },
      el('div', { class: 'card-head' },
        el('h3', { text: '版本与更新' }),
        el('p', { class: 'card-desc', text: '发现新版本时可一键下载并安装，应用会自动重启；也可到 Releases 手动下载。' })),
      el('div', { class: 'set-row' }, info, el('span', { style: { flex: '1' } }), link, checkBtn));
  }
}
