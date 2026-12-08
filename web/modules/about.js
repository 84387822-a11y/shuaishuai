/**
 * 关于：产品介绍、支持作者（微信/支付宝）、产品反馈（QQ 群）与简单免责声明。
 */

import { action, api, badge, button, copyText, el, note, toast } from '../ui.js';

const QQ = '1129803707';

/* 类型中文 */
const TYPE_LABEL = { bug: 'BUG', suggestion: '建议', other: '其它' };
const TYPE_ICON = { bug: '🐞', suggestion: '💡', other: '💬' };

/*
 * 致谢名单（手动维护）。分两份：
 *  - THANKS_CURRENT：本次版本新增致谢（顶部单排滚动）
 *  - THANKS_HISTORY：历史版本已致谢（下方三列静态网格）
 * 每次发版：把本次名单的人并入历史名单，再往 THANKS_CURRENT 填本次新增。
 * 只要名字在任一份里，界面上就一定能看到（滚动区 + 历史网格都会展示）。
 */
// 本次版本致谢（滚动）
const THANKS_CURRENT = [
  'yxpy1008',
  '🧊Cold blood🧊',
  '熬夜修仙',
];
// 历史致谢（网格）：此前版本已致谢（上一版本次名单并入这里）
const THANKS_HISTORY = [
  'fnOS -N100',
  '小韭',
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

  /* ---------------- 致谢名单：本次滚动 + 历史网格（任一名单的人都可见） ---------------- */
  function thanksTicker() {
    function item(x) {
      const name = typeof x === 'string' ? x : (x && x.name);
      const why = (typeof x === 'object' && x && x.why) || '一直以来的支持';
      return { name, why };
    }

    // 本次版本新增：单排滚动
    const curItems = THANKS_CURRENT.map(item);
    const track = el('div', { class: 'ticker-track' },
      ...curItems.flatMap((t) => [el('span', { class: 'ticker-item', text: `感谢 ${t.name} ♥ ${t.why}` }), el('span', { class: 'ticker-item', text: ' · ' })]),
      // 复制一份做无缝循环
      ...curItems.map((t) => el('span', { class: 'ticker-item', text: `感谢 ${t.name} ♥ ${t.why}` })));
    const ticker = el('div', { class: 'ticker' }, track);
    ticker.addEventListener('click', () => track.classList.toggle('paused')); // 点字幕暂停/继续

    // 历史版本：三列静态网格
    const grid = el('div', { class: 'thanks-grid' });
    grid.replaceChildren(...THANKS_HISTORY.map((x) => {
      const { name, why } = item(x);
      return el('div', { class: 'thanks-item' },
        el('span', { class: 'thanks-heart', text: '♥' }),
        el('span', { text: name }),
        el('span', { class: 'hint', style: { marginLeft: '4px' }, text: why }));
    }));

    return el('section', { class: 'card' },
      el('div', { class: 'card-head' },
        el('h3', { text: '致谢' }),
        el('p', { class: 'card-desc', text: '感谢提交 BUG 与提出意见建议的朋友。本次名单单排滚动、历史名单网格展示；名单由每次发版手动维护。' })),
      el('div', { class: 'clean-list-title', text: '本次版本新增', style: { marginBottom: '8px' } }),
      ticker,
      el('div', { class: 'clean-list-title', text: '历史致谢', style: { margin: '16px 0 8px' } }),
      grid);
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
