'use strict';

/**
 * 测速线路库（国内 CDN 为主）。
 *
 * 背景：默认只测 Cloudflare 在国内容易不可达或极慢，测出来远低于真实带宽。
 * 这里按云厂商分类，每条线路给多个下载地址，测速时多线程并发、轮换地址，
 * 并且在极端情况下忽略 Range / 缓存的影响（随机偏移 + no-store）。
 *
 * 地址来自常见公开大文件（安装包 / 官方素材），仅用于带宽测量。
 */

const LINES = [
  {
    id: 'tencent',
    name: '腾讯（微信 / 应用宝）',
    region: 'cn',
    urls: [
      'https://dldir1v6.qq.com/weixin/Windows/WeChatSetup_x86.exe',
      'https://dldir1v6.qq.com/weixin/android/weixin8072android3100_0x28004835_arm64.apk',
      'https://dlied4.myapp.com/myapp/1104466820/cos.release-40109/10040714_com.tencent.tmgp.sgame_a2480356_8.2.1.9_F0BvnI.apk',
    ],
  },
  {
    id: 'baidu',
    name: '百度（网盘 / 静态）',
    region: 'cn',
    urls: [
      'https://issuecdn.baidupcs.com/issue/netdisk/apk/BaiduNetdiskSetup_wap_share.apk',
      'https://ot2-gdown.baidu.com/appcenter/pkg/upload/8fef14924e8b969bf65011c55b7f0f94?md5hash=0d58cb32326e31818a07ce37fd84ae78&timestamp=1780905849',
    ],
  },
  {
    id: 'aliyun',
    name: '阿里云（图床 CDN）',
    region: 'cn',
    urls: [
      'https://img.alicdn.com/imgextra/i1/O1CN01xA4P9S1JsW2WEg0e1_!!6000000001084-2-tps-2880-560.png',
      'https://wegame.gtimg.com/g.55555-r.c4663/wegame-home/sc02-03.514d7db8.png',
    ],
  },
  {
    id: 'bytedance',
    name: '字节跳动（抖音 CDN）',
    region: 'cn',
    urls: [
      'https://lf9-cdn-tos.bytecdntp.com/cdn/yuntu-index/1.0.4/case/maiteng/detailbg.png',
      'https://lf9-apk.ugapk.cn/package/apk/aweme/5072_390501/aweme_douyin-huidu-gw-aweme-3960_v5072_390501_5308_1783567736.apk?v=1783567737',
    ],
  },
  {
    id: 'netease',
    name: '网易（云音乐）',
    region: 'cn',
    urls: [
      'https://d8.music.126.net/dmusic2/NeteaseCloudMusic_Music_official_3.1.36.205322_32.exe',
      'https://pic-bucket.ws.126.net/photo/0003/2022-04-24/H5N2082C00AJ0003NOS.jpg',
    ],
  },
  {
    id: 'xiaomi',
    name: '小米（CDN）',
    region: 'cn',
    urls: ['https://cdn.cnbj1.fds.api.mi-img.com/huodong/mishop/mi-guide/bundle.js?te=1'],
  },
  {
    id: 'steam',
    name: 'Steam（CDN）',
    region: 'cn',
    urls: ['https://media.steampowered.com/apps/steam-android/steam-3.10.9.apk'],
  },
  {
    id: 'huawei',
    name: '华为云',
    region: 'cn',
    urls: [
      'https://consumer.huawei.com/content/dam/huawei-cbg-site/cn/mkt/mobileservices/appgallery/%E3%80%90%E5%BA%94%E7%94%A8%E5%B8%82%E5%9C%BA%E3%80%912025%E5%B9%B4%E5%BA%A6%E5%AE%89%E5%85%A8%E4%B8%8E%E9%9A%90%E7%A7%81%E6%B2%BB%E7%90%86%E6%8A%A5%E5%91%8A.pdf',
    ],
  },
  {
    id: 'lenovo',
    name: '联想（应用商店）',
    region: 'cn',
    urls: [
      'https://pc-lsw7.lenovomm.cn/dlserver/fileman/43/ali/pcsd-pcmgr-appstore/appstore/advert/apps/Store-ind-30032.exe?sign=b198b522d78561c5cab411b681150243&t=6a432085',
    ],
  },
  {
    id: 'vivo',
    name: 'vivo（CDN）',
    region: 'cn',
    urls: [
      'https://wwwstatic.vivo.com.cn/vivoportal/files/resource/funtouch/1651200648928/images/os2-jude-video.mp4',
    ],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare（海外参考）',
    region: 'global',
    urls: ['https://speed.cloudflare.com/__down?bytes=26214400'],
  },
];

/** 综合线路：把国内线路混在一起，多线程各自取不同厂商，减少单一 CDN 限速的偏差。 */
function combinedUrls() {
  const out = [];
  for (const line of LINES) {
    if (line.region !== 'cn') continue;
    for (const u of line.urls) out.push(u);
  }
  return out;
}

const INDEX = new Map(LINES.map((l) => [l.id, l]));

function getLine(id) {
  if (!id || id === 'auto') return { id: 'auto', name: '综合（多线路并发）', urls: combinedUrls() };
  return INDEX.get(id) || null;
}

function listLines() {
  return [
    { id: 'auto', name: '综合（多线路并发）', region: 'cn', count: combinedUrls().length },
    ...LINES.map((l) => ({ id: l.id, name: l.name, region: l.region, count: l.urls.length })),
  ];
}

module.exports = { LINES, listLines, getLine };
