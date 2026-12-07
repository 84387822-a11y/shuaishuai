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
  'fnOS -N100',
  '小韭',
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
        el('p', { class: 'card-desc', text: '飞牛 fnOS 上的一套本地运维工具箱：一键体检、系统清理、网络诊断（含带宽测速）、安全防护、Docker 治理、硬盘存储、应用中心、监控仪表盘与常用小工具。' })),
      el('div', { class: 'about-tags' },
        badge('本地运行', 'ok'),
        badge('数据不上传', 'ok'),
        badge('零第三方依赖', 'ok'),
        badge('MIT 开源', 'accent'),
        version ? badge('v' + version, 'default') : null),
      el('p', { class: 'about-text', text: '所有扫描、计算与清理都在你自己的 NAS 上完成，不经过任何第三方服务器；涉及改动系统的操作（清理、停止容器）都会先确认再执行。' })),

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

    note('免责声明：本工具仅提供本地运维辅助，所有操作由你自行发起并承担结果；执行清理、停止服务等操作前请确认影响范围，作者不对误操作造成的数据丢失或服务中断负责。第三方应用与镜像的版权归各自作者所有。', 'warn')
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

      // 注意：接口在「已是最新」时 latest 可能为 null，不能再拼进文案（曾出现「1.0.9 null」）
      const curVer = d.current || version || '—';
      const latestVer = d.latest || curVer;
      info.replaceChildren(
        el('span', { class: 'update-ver', text: 'v' + curVer }),
        d.hasUpdate ? badge('发现新版本 v' + latestVer, 'warn') : badge('已是最新', 'ok'),
        el('span', { class: 'hint', text: d.hasUpdate
          ? `最新版本 v${latestVer}，请到 GitHub Releases 下载 .fpk 后在应用中心手动安装。`
          : `当前已是最新版本 ${latestVer}` }),
        d.hasUpdate ? el('a', {
          class: 'btn btn-primary',
          href: `https://github.com/84387822-a11y/shuaishuai-nas/releases/tag/v${latestVer}`,
          target: '_blank',
          rel: 'noreferrer noopener',
          text: '前往 GitHub 下载',
        }) : null);
    }

    // 进入页面自动检查一次（失败不打扰）
    check();

    return el('section', { class: 'card version-card' },
      el('div', { class: 'card-head' },
        el('h3', { text: '版本与更新' }),
        el('p', { class: 'card-desc', text: '可检查是否有新版本；本工具以非 root 运行，不提供自动安装，请到 Releases 下载后手动安装。' })),
      el('div', { class: 'set-row' }, info, el('span', { style: { flex: '1' } }), link, checkBtn));
  }
}
