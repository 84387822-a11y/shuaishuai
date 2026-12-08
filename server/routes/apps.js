'use strict';

/**
 * 应用中心：预置常用自托管应用，生成 docker-compose 并可一键部署。
 *
 * 安全边界：
 * - 只允许部署目录里预置的镜像，不接受用户传入任意 image / compose；
 * - 端口、路径都做校验，数据目录必须落在授权目录内；
 * - Docker 权限不足时降级为「生成配置 + 复制命令」，不尝试提权。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const {
  str, int, badRequest, HttpError, run, findBin, resolveUserPath, DATA_DIR, ROOTS,
} = require('../lib/util');

const APPS_DIR = path.join(DATA_DIR, 'apps');
const APPS_CONFIG = path.join(DATA_DIR, 'apps-config.json');

/** 应用中心设置：自定义加速地址 + 记住「上次成功的镜像站 / 最近失败的镜像站」。 */
function loadAppsConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(APPS_CONFIG, 'utf8'));
    return {
      mirror: typeof raw.mirror === 'string' ? raw.mirror : '',
      goodMirror: typeof raw.goodMirror === 'string' ? raw.goodMirror : '',
      badMirrors: (raw && typeof raw.badMirrors === 'object' && raw.badMirrors) ? raw.badMirrors : {},
      // 镜像拉取顺序：0=官方优先（默认，能直连官方用官方，快）；1=镜像站优先（官方被 DNS 污染/被墙时切这个）
      mirrorFirst: raw && (raw.mirrorFirst === 1 || raw.mirrorFirst === true) ? 1 : 0,
    };
  } catch {
    return { mirror: '', goodMirror: '', badMirrors: {}, mirrorFirst: 0 };
  }
}

function saveAppsConfig(patch) {
  const next = { ...loadAppsConfig(), ...patch };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(APPS_CONFIG, JSON.stringify(next, null, 2), 'utf8');
  } catch { /* 写入失败时不阻塞部署 */ }
  return next;
}

/** 校验自定义加速地址：只允许主机名[:端口]，避免被当成 URL/命令注入。 */
function normalizeMirror(value) {
  const raw = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!raw) return '';
  if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(raw)) {
    throw badRequest('镜像加速地址格式不正确，应形如 ghcr.dockerproxy.net 或 192.168.1.10:5000');
  }
  return raw.toLowerCase();
}
const CACHE_FILE = path.join(DATA_DIR, 'releases-cache.json');
const CACHE_TTL = 6 * 60 * 60 * 1000;

// 拉不到官方源时按顺序尝试的国内镜像（前面快、后面兜底）
// Docker Hub 镜像站只能代理 docker.io 的镜像，ghcr.io 必须用 ghcr 专用镜像。
// 国内镜像站（按实测可用性排序，不可达的会在拉取前被探测跳过）
const DOCKERHUB_MIRRORS = [
  'docker.m.daocloud.io', // 实测可用（优先）
  'docker.1ms.run',       // 实测可用
  'hub.rat.dev',          // 实测可用
  'docker.1panel.live',   // 1Panel
  'docker.m.ixdev.cn',    // CNIX
  'docker-registry.nmqu.com', // 奶昔论坛
  'docker.xuanyuan.me',   // 轩辕镜像（免费版）
  'dockerproxy.net',
];
const GHCR_MIRRORS = [
  'ghcr.nju.edu.cn',      // 南京大学镜像（国内较常用，优先试）
  'ghcr.chenby.cn',
  'ghcr.1ms.run',
  'ghcr.dockerproxy.net',
  'ghcr.m.daocloud.io',
];
// 大镜像下载 + 解压可能要几分钟：超时过短会在 Download complete 之后把进程强杀，
// 造成「镜像其实已下载却被判失败」（真机日志已复现）。给足时间。
const PULL_TIMEOUT = 300000;
const MIRROR_PULL_TIMEOUT = 180000;
// 所有尝试共享的总时限；太短会在正常拉取完成前就收口（曾误伤真实安装）。
const MAX_PULL_TOTAL = 600000;
// GHCR 官方直连是唯一可行源时，给更长的下载时间（镜像较大且国内链路慢）
const GHCR_OFFICIAL_TIMEOUT = 300000;

/**
 * 探测镜像仓库是否可达（国内常无法直连 Docker Hub / GHCR）。
 * 不可达时直接跳过该候选，避免每次部署先白等一个完整超时。
 * 一次部署内缓存结果，避免重复探测。
 */
const reachCache = new Map();
function registryReachable(host, timeoutMs = 2500) {
  if (reachCache.has(host)) return reachCache.get(host);
  const task = new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const req = https.request({ host, port: 443, path: '/v2/', method: 'GET', timeout: timeoutMs }, (res) => {
        res.resume();
        done(true); // 200 / 401 / 403 都说明网络可达（仓库本来就要鉴权）
      });
      req.on('timeout', () => { req.destroy(); done(false); });
      req.on('error', () => done(false));
      req.end();
    } catch {
      done(false);
    }
  });
  reachCache.set(host, task);
  return task;
}

/** 从镜像引用里取出仓库主机名；没有主机段（如 nginx:latest）视为 Docker Hub 官方。 */
function registryHostOf(ref) {
  const first = String(ref || '').split('/')[0];
  const isHost = first.includes('.') || first.includes(':') || first === 'localhost';
  return isHost ? first : 'registry-1.docker.io';
}

/** 拆出镜像的仓库与路径，判断该用哪套镜像源。 */
function splitImage(image) {
  const name = String(image || '').split('@')[0];
  const parts = name.split('/');
  // 只有「带斜杠」且第一段含 . / : / localhost 时才是指定仓库；
  // 否则 nginx:latest 这类会把 tag 的冒号误当成端口。
  const hasRegistry = parts.length > 1
    && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost');
  if (!hasRegistry) {
    const path = name.includes('/') ? name : 'library/' + name; // 官方库镜像补 library/
    return { registry: 'docker.io', path, hub: true, ghcr: false };
  }
  const rest = name.slice(parts[0].length + 1);
  return {
    registry: parts[0],
    path: rest,
    hub: parts[0] === 'docker.io' || parts[0] === 'index.docker.io',
    ghcr: parts[0] === 'ghcr.io',
  };
}

/**
 * 生成拉取候选：官方优先，然后按仓库类型追加国内镜像。
 * 已经是国内镜像地址（如 ghcr.nju.edu.cn/xxx）的不再加前缀，避免拼错。
 */
/** 如果配的是国内镜像地址，失败时回退到它的上游官方仓库。 */
const MIRROR_UPSTREAM = {
  'docker.1ms.run': 'docker.io',
  'docker.m.daocloud.io': 'docker.io',
  'docker.m.daocloud.net': 'docker.io',
  'dockerproxy.net': 'docker.io',
  'ghcr.m.daocloud.io': 'ghcr.io',
};

function pullCandidates(image) {
  const info = splitImage(image);
  const list = [];
  const push = (ref, host, mirror) => {
    const norm = String(ref).toLowerCase();
    if (list.some((x) => String(x.ref).toLowerCase() === norm)) return;
    list.push({ ref, host, mirror: mirror || null });
  };

  // 已写死成国内镜像的条目：先试它自己，再回退官方
  const mirrorUpstream = MIRROR_UPSTREAM[info.registry];
  if (mirrorUpstream && !info.hub && !info.ghcr) {
    push(image, '镜像站', info.registry);
    const official = mirrorUpstream === 'docker.io'
      ? (info.path.includes('/') ? `docker.io/${info.path}` : `docker.io/library/${info.path}`)
      : `${mirrorUpstream}/${info.path}`;
    push(official, '官方', null);
    return list;
  }

  // info.path 已包含 tag（如 librespark/libretv:latest）
  // 官方直连优先：环境若能直连（手动 docker compose 能装都行），直接秒装；
  // 被失效镜像站拖死是本产品最大卡点。官方失败才回镜像站兜底。
  push(image, '官方', null);
  if (info.hub) {
    for (const m of DOCKERHUB_MIRRORS) push(`${m}/${info.path}`, m, m);
  } else if (info.ghcr) {
    for (const m of GHCR_MIRRORS) push(`${m}/${info.path}`, m, m);
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* 应用目录                                                            */
/* ------------------------------------------------------------------ */

const CATALOG = [
  {
    id: 'navidrome',
    name: 'Navidrome',
    category: '音乐',
    icon: '🎵',
    color: '#4dabf7',
    desc: '轻量音乐服务器，兼容 Subsonic / OpenSubsonic 协议',
    repo: 'navidrome/navidrome',
    image: 'deluan/navidrome:latest',
    fallback: '0.54',
    container: 'navidrome',
    ports: [{ host: 4533, container: 4533, label: 'Web' }],
    volumes: [
      { kind: 'data', container: '/data' },
      { kind: 'media', container: '/music', ro: true, label: '音乐目录' },
    ],
    web: { port: 4533, path: '/' },
  },
  {
    id: 'lx-music',
    name: '洛雪音乐服务（lxserver）',
    category: '音乐',
    icon: '🎶',
    color: '#fb7185',
    desc: '洛雪音乐服务：音乐 API / Web 播放器服务端。镜像在 GHCR，国内需能连 ghcr.io 才能一键拉取',
    repo: 'XCQ0607/lxserver',
    image: 'ghcr.io/xcq0607/lxserver:latest',
    fallback: '2.2.1',
    container: 'lxserver',
    ports: [{ host: 9527, container: 9527, label: 'Web' }],
    volumes: [
      { kind: 'data', container: '/server/data' },
      { kind: 'data', container: '/server/cache', sub: 'cache' },
      { kind: 'data', container: '/server/music', sub: 'music' },
    ],
    env: { NODE_ENV: 'production', ENABLE_WEBPLAYER_AUTH: 'true' },
    envParams: [
      {
        key: 'ADMIN_PASSWORD',
        label: '管理员密码',
        default: 'password',
        secret: true,
        hint: '默认账号 admin / 密码 password，登录后请尽快修改',
      },
      {
        key: 'WEBPLAYER_PASSWORD',
        label: 'Web 播放器密码',
        default: 'password',
        secret: true,
        hint: '默认密码 password，可自行修改',
      },
    ],
    web: { port: 9527, path: '/' },
  },
  {
    id: 'jellyfin',
    name: 'Jellyfin',
    category: '媒体',
    icon: '🎬',
    color: '#a78bfa',
    desc: '开源媒体服务器，电影、剧集、音乐统一管理',
    repo: 'jellyfin/jellyfin',
    image: 'jellyfin/jellyfin:latest',
    fallback: '10.10',
    container: 'jellyfin',
    ports: [{ host: 8096, container: 8096, label: 'Web' }],
    volumes: [
      { kind: 'data', container: '/config' },
      { kind: 'data', container: '/cache', sub: 'cache' },
      { kind: 'media', container: '/media', ro: true, label: '媒体目录' },
    ],
    env: { TZ: 'Asia/Shanghai', PUID: '1000', PGID: '1000' },
    web: { port: 8096, path: '/' },
  },
  {
    id: 'alist',
    name: 'Alist',
    category: '网盘',
    icon: '☁️',
    color: '#34d399',
    desc: '聚合多个网盘，统一 WebDAV / 直链访问',
    repo: 'AlistGo/alist',
    image: 'xhofe/alist:latest',
    fallback: '3.4',
    container: 'alist',
    ports: [{ host: 5244, container: 5244, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/opt/alist/data' }],
    env: { TZ: 'Asia/Shanghai', PUID: '1000', PGID: '1000', UMASK: '022' },
    web: { port: 5244, path: '/' },
  },
  {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    category: '工具',
    icon: '🔐',
    color: '#fbbf24',
    desc: '轻量 Bitwarden 服务端，自建密码库',
    repo: 'dani-garcia/vaultwarden',
    image: 'vaultwarden/server:latest',
    fallback: '1.32',
    container: 'vaultwarden',
    ports: [{ host: 8081, container: 80, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/data' }],
    env: { TZ: 'Asia/Shanghai', SIGNUPS_ALLOWED: 'true' },
    web: { port: 8081, path: '/' },
  },
  {
    id: 'uptime-kuma',
    name: 'Uptime Kuma',
    category: '监控',
    icon: '📈',
    color: '#f472b6',
    desc: '自托管可用性监控，支持告警通知',
    repo: 'louislam/uptime-kuma',
    image: 'louislam/uptime-kuma:1',
    fallback: '1.23',
    container: 'uptime-kuma',
    ports: [{ host: 3001, container: 3001, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/app/data' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 3001, path: '/' },
  },
  {
    id: 'filebrowser',
    name: 'File Browser',
    category: '工具',
    icon: '📁',
    color: '#60a5fa',
    desc: '网页文件管理器，浏览与分享 NAS 文件',
    repo: 'filebrowser/filebrowser',
    image: 'filebrowser/filebrowser:latest',
    fallback: '2.31',
    container: 'filebrowser',
    ports: [{ host: 8082, container: 80, label: 'Web' }],
    volumes: [
      { kind: 'media', container: '/srv', ro: false, label: '共享目录' },
      { kind: 'data', container: '/database' },
    ],
    env: { TZ: 'Asia/Shanghai', PUID: '1000', PGID: '1000' },
    web: { port: 8082, path: '/' },
  },
  {
    id: 'memos',
    name: 'Memos',
    category: '工具',
    icon: '📝',
    color: '#c084fc',
    desc: '轻量碎片化笔记，支持标签与搜索',
    repo: 'usememos/memos',
    image: 'neosmemo/memos:stable',
    fallback: '0.22',
    container: 'memos',
    ports: [{ host: 5230, container: 5230, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/var/opt/memos' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 5230, path: '/' },
  },
  {
    id: 'adguardhome',
    name: 'AdGuard Home',
    category: '网络',
    icon: '🛡️',
    color: '#22d3ee',
    desc: '全网广告拦截与 DNS 服务（DNS 用 5353，避免占用系统 53 端口）',
    repo: 'AdguardTeam/AdGuardHome',
    image: 'adguard/adguardhome:latest',
    fallback: '0.107',
    container: 'adguardhome',
    ports: [
      { host: 5353, container: 53, label: 'DNS', proto: 'tcp' },
      { host: 5353, container: 53, label: 'DNS', proto: 'udp' },
      { host: 3000, container: 3000, label: 'Web' },
    ],
    volumes: [
      { kind: 'data', container: '/opt/adguardhome/work' },
      { kind: 'data', container: '/opt/adguardhome/conf', sub: 'conf' },
    ],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 3000, path: '/' },
  },
  {
    id: 'syncthing',
    name: 'Syncthing',
    category: '同步',
    icon: '🔄',
    color: '#4ade80',
    desc: '点对点文件同步，跨设备保持一致',
    repo: 'syncthing/syncthing',
    image: 'syncthing/syncthing:latest',
    fallback: '1.27',
    container: 'syncthing',
    ports: [
      { host: 8384, container: 8384, label: 'Web' },
      { host: 22000, container: 22000, label: '同步' },
    ],
    volumes: [{ kind: 'data', container: '/var/syncthing' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 8384, path: '/' },
  },
  {
    id: 'songloft',
    name: 'Songloft',
    category: '音乐',
    icon: '🎧',
    color: '#22d3ee',
    desc: '自托管音乐服务器，扫描本地曲库，带 Web 播放器',
    repo: 'songloft-org/songloft',
    image: 'songloft/songloft:latest',
    fallback: '2.0',
    container: 'songloft',
    ports: [{ host: 58091, container: 58091, label: 'Web' }],
    volumes: [
      { kind: 'data', container: '/app/data' },
      { kind: 'media', container: '/app/music', ro: true, label: '音乐目录' },
    ],
    env: { LISTEN_PORT: '58091', PUID: '1000', PGID: '1000' },
    envParams: [
      { key: 'ADMIN_USERNAME', label: '管理员账号', default: 'admin' },
      {
        key: 'ADMIN_PASSWORD',
        label: '管理员密码',
        default: '',
        secret: true,
        hint: '留空会自动生成随机密码，部署后请保存',
      },
    ],
    web: { port: 58091, path: '/' },
  },
  {
    id: 'pansou',
    name: 'PanSou 盘搜',
    category: '搜索',
    icon: '🔍',
    color: '#34d399',
    desc: '网盘/磁力资源聚合搜索，Web 模式一键部署开箱即用',
    repo: 'fish2018/pansou',
    image: 'ghcr.io/fish2018/pansou-web:latest',
    fallback: '1.0',
    container: 'pansou',
    ports: [
      { host: 8083, container: 80, label: 'Web' },
      { host: 8888, container: 8888, label: '后端/API' },
    ],
    volumes: [{ kind: 'data', container: '/app/data' }],
    env: { DOMAIN: 'localhost', PANSOU_PORT: '8888', PANSOU_HOST: '127.0.0.1', CACHE_ENABLED: 'true' },
    envParams: [
      { key: 'ENABLED_PLUGINS', label: '启用插件（逗号分隔）', default: 'dyyjpro,duoduo,hunhepan,pansearch,pikpak' },
      { key: 'CHANNELS', label: 'TG 频道（逗号分隔）', default: '', hint: '留空使用默认频道' },
      { key: 'PROXY', label: '代理（可选）', default: '', hint: '如 socks5://192.168.1.10:1080' },
    ],
    web: { port: 8083, path: '/' },
  },
  {
    id: 'omnibox',
    name: 'Omnibox 全能搜索',
    category: '搜索',
    icon: '🔎',
    color: '#a78bfa',
    desc: '影视/音乐/网盘/直播一站式聚合搜索平台，支持爬源订阅',
    repo: 'Silent1566/OmniBox-Spider',
    image: 'lampon/omnibox:latest',
    fallback: '2.0',
    container: 'omnibox',
    ports: [{ host: 7023, container: 7023, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/app/data' }],
    env: { TZ: 'Asia/Shanghai', DATABASE_TYPE: 'sqlite' },
    web: { port: 7023, path: '/' },
  },
  {
    id: 'libretv',
    name: 'LibreTV',
    category: '直播',
    icon: '📺',
    color: '#f472b6',
    desc: '免费影视聚合 + IPTV 直播（M3U/EPG），无状态一键部署',
    repo: 'LibreSpark/LibreTV',
    image: 'ghcr.io/librespark/libretv:latest',
    fallback: '1.0',
    container: 'libretv',
    ports: [{ host: 8080, container: 8080, label: 'Web' }],
    volumes: [],
    env: {},
    envParams: [
      {
        key: 'PASSWORD',
        label: '访问密码',
        default: '',
        secret: true,
        required: true,
        hint: '请自行设置登录密码（不自动生成，避免忘记）；LibreTV 要求必须设置 PASSWORD',
      },
    ],
    web: { port: 8080, path: '/' },
  },
  {
    id: 'ysp-live',
    name: '央视频全频道直播（YSP Live）',
    category: '直播',
    icon: '📺',
    color: '#E60012',
    desc: '央视频（CCTV）全网全频道直播源代理，输出 M3U 直播列表，可导入 APTV / nanoTV / IPTV 等播放器，支持 4K',
    image: 'wuenci514/ysp-live:latest',
    repo: 'wuenci666/ysp-live-docker',
    fallback: 'v20261124-G',
    container: 'ysp-live',
    ports: [{ host: 8767, container: 8767, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/app/data' }],
    shmSize: '256mb',
    env: {
      TZ: 'Asia/Shanghai',
      YSP_ZAP_DEBOUNCE: '0',
      YSP_LINKS_PER_DEVICE: '10',
    },
    x86Only: true,
    web: { port: 8767, path: '/' },
  },
  {
    id: 'tailscale',
    name: 'Tailscale',
    category: '网络',
    icon: '🔗',
    color: '#8b9dff',
    desc: '基于 WireGuard 的组网工具，远程访问不用公网 IP',
    repo: 'tailscale/tailscale',
    image: 'tailscale/tailscale:latest',
    fallback: '1.8',
    container: 'tailscale',
    ports: [],
    networkMode: 'host',
    capAdd: ['NET_ADMIN'],
    devices: ['/dev/net/tun:/dev/net/tun'],
    volumes: [{ kind: 'data', container: '/var/lib/tailscale' }],
    env: { TS_STATE_DIR: '/var/lib/tailscale', TS_USERSPACE: 'false', TS_AUTO_UPDATE: 'true' },
    envParams: [
      {
        key: 'TS_AUTHKEY',
        label: 'Tailscale 授权密钥',
        default: '',
        secret: true,
        hint: '在 Tailscale 后台 Auth keys 生成，tskey-auth- 开头；留空需进容器手动登录',
      },
      { key: 'TS_HOSTNAME', label: '设备名称', default: 'nas-helper' },
    ],
    web: null,
    consoleUrl: 'https://login.tailscale.com/admin/machines',
  },
  {
    id: 'gitea',
    name: 'Gitea',
    category: '协作',
    icon: '📦',
    color: '#3fb950',
    desc: '轻量自托管 Git 代码托管，私有仓库、Issue、Actions，替代 GitHub 私有库',
    repo: 'go-gitea/gitea',
    image: 'gitea/gitea:latest',
    fallback: '1.22',
    container: 'gitea',
    ports: [{ host: 3300, container: 3000, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/data' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 3300, path: '/' },
  },
  {
    id: 'it-tools',
    name: 'IT-Tools',
    category: '工具',
    icon: '🧰',
    color: '#54aeff',
    desc: '开发者在线工具箱：编码/哈希/JSON/时间戳/Cron 等几十个常用小工具',
    repo: 'CorentinTh/it-tools',
    image: 'corentinth/it-tools:latest',
    fallback: '2024',
    container: 'it-tools',
    ports: [{ host: 8180, container: 80, label: 'Web' }],
    volumes: [],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 8180, path: '/' },
  },
  {
    id: 'stirling-pdf',
    name: 'Stirling PDF',
    category: '工具',
    icon: '📄',
    color: '#e5534b',
    desc: '本地 PDF 工具箱：合并/拆分/压缩/转换/OCR，全部在本机处理不上传',
    repo: 'Stirling-Tools/Stirling-PDF',
    image: 'frooodle/s-pdf:latest',
    fallback: '0.29',
    container: 'stirling-pdf',
    ports: [{ host: 8480, container: 8080, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/configs' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 8480, path: '/' },
  },
  {
    id: 'actual-budget',
    name: 'Actual Budget',
    category: '效率',
    icon: '💰',
    color: '#d4a72c',
    desc: '本地记账/预算管理，多设备同步，数据只存自己 NAS',
    repo: 'actualbudget/actual',
    image: 'actualbudget/actual-server:latest',
    fallback: '24.10',
    container: 'actual-budget',
    ports: [{ host: 5006, container: 5006, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/appdata' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 5006, path: '/' },
  },
  {
    id: 'rsshub',
    name: 'RSSHub',
    category: '阅读',
    icon: '📡',
    color: '#c99a3c',
    desc: '万物皆可 RSS：把网站/社交/视频更新转成 RSS 订阅源',
    repo: 'DIYgod/RSSHub',
    image: 'diygod/rsshub:latest',
    fallback: '2024',
    container: 'rsshub',
    ports: [{ host: 1200, container: 1200, label: 'Web' }],
    volumes: [],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 1200, path: '/' },
  },
  {
    id: 'linkding',
    name: 'Linkding',
    category: '阅读',
    icon: '🔖',
    color: '#6f8cf7',
    desc: '轻量书签管理器，支持标签、全文检索、浏览器插件与自动快照',
    repo: 'sissbruecker/linkding',
    image: 'sissbruecker/linkding:latest',
    fallback: '1.36',
    container: 'linkding',
    ports: [{ host: 9090, container: 9090, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/etc/linkding/data' }],
    env: { TZ: 'Asia/Shanghai' },
    envParams: [
      {
        key: 'LD_SUPERUSER_NAME',
        label: '管理员用户名',
        default: 'admin',
        hint: '首次登录用的管理员账号',
      },
      {
        key: 'LD_SUPERUSER_PASSWORD',
        label: '管理员密码',
        default: '',
        secret: true,
        hint: '自行设置强密码（不填则进容器执行创建命令）',
      },
    ],
    web: { port: 9090, path: '/' },
  },
  {
    id: 'changedetection',
    name: 'Changedetection.io',
    category: '工具',
    icon: '🔔',
    color: '#d4a72c',
    desc: '监控网页变化（价格/库存/公告），一变就通知，全部本地运行',
    repo: 'dgtlmoon/changedetection.io',
    image: 'dgtlmoon/changedetection.io:latest',
    fallback: '0.50',
    container: 'changedetection',
    ports: [{ host: 5000, container: 5000, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/datastore' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 5000, path: '/' },
  },
  {
    id: 'ntfy',
    name: 'Ntfy',
    category: '通知',
    icon: '📣',
    color: '#6f8cf7',
    desc: '极轻量推送服务：脚本/监控有事件就推到手机，curl 就能发',
    repo: 'binwiederhier/ntfy',
    image: 'binwiederhier/ntfy:latest',
    fallback: '2.11',
    container: 'ntfy',
    ports: [{ host: 2586, container: 80, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/var/cache/ntfy' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 2586, path: '/' },
  },
  {
    id: 'gotify',
    name: 'Gotify',
    category: '通知',
    icon: '🔔',
    color: '#3fb68b',
    desc: '自托管消息推送，手机 App 收通知，支持 token 发消息',
    repo: 'gotify/server',
    image: 'gotify/server:latest',
    fallback: '2.6',
    container: 'gotify',
    ports: [{ host: 8280, container: 80, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/app/data' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 8280, path: '/' },
  },
  {
    id: 'homepage',
    name: 'Homepage',
    category: '工具',
    icon: '🏠',
    color: '#54aeff',
    desc: 'NAS 导航首页：把常用服务和书签聚合成一个面板',
    repo: 'gethomepage/homepage',
    image: 'gethomepage/homepage:latest',
    fallback: '0.10',
    container: 'homepage',
    ports: [{ host: 3010, container: 3000, label: 'Web' }],
    volumes: [{ kind: 'data', container: '/app/config' }],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 3010, path: '/' },
  },
  {
    id: 'drawio',
    name: 'Draw.io',
    category: '工具',
    icon: '✏️',
    color: '#e5534b',
    desc: '在线流程图/架构图/思维导图，默认存浏览器也可导出',
    repo: 'jgraph/drawio',
    image: 'jgraph/drawio:latest',
    fallback: '24',
    container: 'drawio',
    ports: [{ host: 8580, container: 8080, label: 'Web' }],
    volumes: [],
    env: { TZ: 'Asia/Shanghai' },
    web: { port: 8580, path: '/' },
  },
  {
    id: 'iptv',
    name: 'iPTV',
    category: '影音',
    icon: '📺',
    color: '#2f9e44',
    desc: '自托管 IPTV 直播源管理与分发：内置央视频、咪咕、凤凰、港澳台、省区县广电、景观、体育、B站/抖音/斗鱼等 1000+ 频道，支持 M3U/TXT/EPG 输出与自定义源',
    repo: 'akiralereal/iptv',
    image: 'akiralereal/iptv:latest',
    fallback: '5.13',
    container: 'iptv',
    ports: [{ host: 1905, container: 1905, label: 'Web' }],
    volumes: [
      { kind: 'data', container: '/iptv/data' },
    ],
    env: { TZ: 'Asia/Shanghai', mport: '1905' },
    envParams: [
      {
        key: 'mpass',
        label: '访问密码（可选）',
        secret: true,
        hint: '留空则不设密码，访问 http://ip:1905/admin；设置后需用 http://ip:1905/<密码>/... 访问',
      },
      {
        key: 'mhost',
        label: '对外访问地址（可选）',
        hint: '如 http://192.168.1.100:1905；仅反代/外网访问时填',
      },
    ],
    web: { port: 1905, path: '/' },
  },
];

const BY_ID = new Map(CATALOG.map((a) => [a.id, a]));

/** 各应用装好后怎么登录（新手最容易卡在这里）。 */
const LOGIN_HINTS = {
  navidrome: '首次打开创建管理员账号',
  'lx-music': '默认账号 admin / 密码 password，登录后请修改',
  jellyfin: '首次打开按向导创建管理员账号',
  alist: '默认 admin；初始密码见容器日志（或执行 alist admin random 重置）',
  vaultwarden: '第一个注册的账号即管理员，建议先注册',
  'uptime-kuma': '首次打开创建管理员账号',
  filebrowser: '默认 admin / admin，登录后请修改',
  memos: '首次打开注册账号',
  adguardhome: '首次打开按向导设置账号',
  syncthing: '默认无密码，首次打开可在设置里加 GUI 密码',
  songloft: '首次打开按应用内提示登录',
  pansou: '首次打开按应用内提示登录',
  omnibox: '首次打开按应用内提示登录',
  libretv: '默认无登录，直接打开',
  'ysp-live': '无需登录，直接打开',
  tailscale: '需填 Auth Key 或进容器登录',
  gitea: '首次打开按向导创建管理员',
  'it-tools': '无需登录',
  'stirling-pdf': '无需登录',
  'actual-budget': '首次打开设置服务器密码',
  rsshub: '无需登录',
  linkding: '用部署时设置的管理员账号密码登录',
  changedetection: '默认无登录，可直接使用',
  ntfy: '默认无需登录（可自行开启鉴权）',
  gotify: '默认 admin / admin，登录后请修改',
  homepage: '无需登录',
  drawio: '无需登录',
  iptv: '管理台 /admin：设了访问密码(mpass)则需用 http://ip:1905/<密码>/admin，否则直接进',
};

/* ------------------------------------------------------------------ */
/* 版本缓存                                                            */
/* ------------------------------------------------------------------ */

let releaseCache = {};
try {
  releaseCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
} catch {
  releaseCache = {};
}

async function saveCache() {
  try {
    await fsp.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await fsp.writeFile(CACHE_FILE, JSON.stringify(releaseCache, null, 2), 'utf8');
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

async function fetchRelease(repo) {
  const cached = releaseCache[repo];
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const headers = {
      'User-Agent': 'NAS-Helper',
      Accept: 'application/vnd.github+json',
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const json = await res.json();
    const info = {
      version: String(json.tag_name || '').replace(/^v/i, ''),
      url: json.html_url || '',
      at: Date.now(),
    };
    releaseCache[repo] = info;
    return info;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Docker                                                              */
/* ------------------------------------------------------------------ */

async function dockerState() {
  const bin = findBin('docker');
  const state = { available: false, bin, version: null, error: null };
  if (!bin) {
    state.error = '未找到 docker 命令';
    return state;
  }
  const result = await run(bin, ['info', '--format', '{{.ServerVersion}}'], { timeout: 4000 });
  if (result.code === 0) {
    state.available = true;
    state.version = result.stdout.trim();
  } else {
    state.error = (result.stderr || '无法连接 Docker 守护进程').trim().split('\n')[0];
  }
  return state;
}

async function containers(bin) {
  if (!bin) return [];
  const result = await run(bin, ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}\t{{.Ports}}'], { timeout: 5000 });
  if (result.code !== 0) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, status, ports] = line.split('\t');
      return { name, status: status || '', ports: ports || '', running: /up/i.test(status || '') };
    });
}

/* ------------------------------------------------------------------ */
/* compose 生成                                                        */
/* ------------------------------------------------------------------ */

function yamlValue(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(text) && !/^[0-9]+$/.test(text)) {
    // 这些形态不加引号会被 YAML 误解析（列表项/键值对/注释/布尔），一律引用
    if (/^-/.test(text) || /:$/.test(text) || /:\s/.test(text) || /(^|\s)#/.test(text) || /^(true|false|null|yes|no|on|off)$/i.test(text)) {
      return JSON.stringify(text);
    }
    return text;
  }
  return JSON.stringify(text);
}

function hostPathFor(app, volume, dataRoot, mediaDir) {
  // 固定卷：直接原样输出（如 /:/hostfs:ro、/var/run/docker.sock），用于高权限监控类应用。
  // 只允许白名单内的安全绝对路径，避免任意挂载。
  if (volume.kind === 'fixed') {
    const allowed = new Set(['/:', '/var/run/docker.sock', '/etc/localtime']);
    const src = String(volume.host || '').replace(/\/+$/, '') || ':';
    const base = src.split(':')[0];
    if (!allowed.has(base)) throw badRequest(`不允许挂载 ${base}`);
    return `${src}${volume.ro ? ':ro' : ''}:${volume.container}`;
  }
  if (volume.kind === 'media') {
    if (!mediaDir) throw badRequest(`${app.name} 需要选择一个${volume.label || '数据目录'}`);
    return mediaDir;
  }
  const sub = volume.sub || '';
  return path.posix.join(dataRoot, app.id, sub);
}

function buildCompose(app, { dataRoot, mediaDir, port, extraEnv }) {
  const lines = [
    '# 由 NAS助手 生成',
    'services:',
    `  ${app.id}:`,
    `    image: ${app.image}`,
    `    container_name: ${app.container}`,
    '    restart: unless-stopped',
  ];

  if (app.privileged) lines.push('    privileged: true');

  // 共享内存大小（部分应用如直播代理需要，默认 64MB 会不够）
  if (app.shmSize) lines.push(`    shm_size: ${app.shmSize}`);

  if (app.networkMode) lines.push(`    network_mode: ${app.networkMode}`);

  if (app.capAdd && app.capAdd.length) {
    lines.push('    cap_add:');
    for (const cap of app.capAdd) lines.push(`      - ${cap}`);
  }

  if (app.devices && app.devices.length) {
    lines.push('    devices:');
    for (const device of app.devices) lines.push(`      - ${yamlValue(device)}`);
  }

  if (app.ports && app.ports.length) {
    lines.push('    ports:');
    for (const p of app.ports) {
      // 用户改的是「Web 界面」的宿主端口：命中 web 端口对应的那条映射才替换宿主端口，
      // 容器端口保持原样（否则 vaultwarden/filebrowser 的容器内 80 端口永远匹配不上 web.port，改端口会静默失效）。
      const host = Number(p.host) === Number(app.web && app.web.port) && port ? port : p.host;
      const proto = p.proto === 'udp' ? '/udp' : '';
      lines.push(`      - "${host}:${p.container}${proto}"`);
    }
  }

  const env = { ...(app.env || {}), ...(extraEnv || {}) };
  if (Object.keys(env).length) {
    lines.push('    environment:');
    for (const [key, value] of Object.entries(env)) {
      lines.push(`      ${key}: ${yamlValue(value)}`);
    }
  }

  if (app.volumes && app.volumes.length) {
    lines.push('    volumes:');
    for (const volume of app.volumes) {
      const host = hostPathFor(app, volume, dataRoot, mediaDir);
      const ro = volume.ro ? ':ro' : '';
      lines.push(`      - ${yamlValue(`${host}:${volume.container}${ro}`)}`);
    }
  }

  return lines.join('\n') + '\n';
}

function resolveParams(app, body, opts) {
  const requireAll = !(opts && opts.requireAll === false);
  const port = int(body.port, '端口', { min: 1, max: 65535, fallback: app.web ? app.web.port : 8080 });

  // 没填数据目录时，默认放到应用自己的私有目录：
  // 新手不需要先做目录授权，也能把不需要媒体库的应用装起来。
  const dataInput = body.dataDir ? str(body.dataDir, '数据目录', { max: 1024 }) : '';
  let dataRoot;
  if (dataInput) {
    dataRoot = resolveUserPath(dataInput, { mustExist: false, allowMissingLeaf: true });
  } else {
    dataRoot = path.join(DATA_DIR, 'docker');
    try {
      fs.mkdirSync(dataRoot, { recursive: true });
    } catch {
      /* Docker 守护进程也会创建 */
    }
  }

  let mediaDir = null;
  if (app.volumes.some((v) => v.kind === 'media')) {
    mediaDir = resolveUserPath(str(body.mediaDir, '媒体目录', { max: 1024 }), { mustExist: true });
  }

  // 只接受目录里声明过的参数，避免用户往 compose 里塞任意环境变量
  const extraEnv = {};
  if (app.envParams) {
    const provided = body.extraEnv && typeof body.extraEnv === 'object' ? body.extraEnv : {};
    for (const param of app.envParams) {
      const raw = provided[param.key];
      if (raw === undefined || raw === null) {
        if (requireAll && param.required && !param.default) {
          throw badRequest(`请填写「${param.label}」（该应用必须设置）`);
        }
        continue;
      }
      const value = String(raw).trim();
      if (value.length > 512 || /[\r\n]/.test(value)) {
        throw badRequest(`${param.label} 不合法`);
      }
      if (requireAll && param.required && !value && !param.default) {
        throw badRequest(`请填写「${param.label}」（该应用必须设置）`);
      }
      if (value) extraEnv[param.key] = value;
    }
  }

  return { port, dataRoot, mediaDir, extraEnv };
}

/* ------------------------------------------------------------------ */
/* 镜像源兜底                                                        */
/* ------------------------------------------------------------------ */

/**
 * 依次尝试「镜像站 → 官方」拉取镜像。
 * 返回最终可用于 compose 的 image 引用（可能被替换成镜像站前缀）。
 * onProgress(text) 用于把每一步进度推给前端（部署进度可见）。
 */
async function resolveImage(bin, app, onProgress) {
  const base = app.image;
  const log = [];
  const startedAt = Date.now();
  const overBudget = () => Date.now() - startedAt > MAX_PULL_TOTAL;
  const cfg = loadAppsConfig();
  const customMirror = cfg.mirror;
  const BAD_TTL = 10 * 60 * 1000;
  const markGood = (m) => { if (m) saveAppsConfig({ goodMirror: m }); };
  const markBad = (m) => {
    if (!m) return;
    try { saveAppsConfig({ badMirrors: { ...(cfg.badMirrors || {}), [m]: Date.now() } }); } catch { /* ignore */ }
  };
  const recentBad = (m) => {
    const t = cfg.badMirrors && cfg.badMirrors[m];
    return Boolean(t) && Date.now() - t < BAD_TTL;
  };
  const say = (text) => {
    log.push(text);
    if (typeof onProgress === 'function') {
      try { onProgress(text); } catch { /* 忽略回调异常 */ }
    }
  };

  // 拉取结束后以「本地实际是否存在该镜像」为准：
  // docker pull 在最后解压阶段超时被 kill 时退出码非 0，但镜像可能已经落地，
  // 只看退出码会误判失败，进而让 compose up 又去访问已挂的镜像站。
  const hasLocal = async (ref) => {
    const r = await run(bin, ['image', 'inspect', ref], { timeout: 15000 });
    return r.code === 0;
  };

  // 0) 本地已经有这个镜像就直接用：断网也能部署，省掉无谓的超时等待
  if (await hasLocal(base)) {
    say(`✓ 本地已有镜像：${base}`);
    return { image: base, host: '本地', mirror: null, attempts: log };
  }

  // 0.5) 用户自定义镜像加速地址优先（仅当它代理的仓库类型与镜像一致时）
  const info = splitImage(base);
  const customIsGhcr = /^ghcr[.-]/i.test(customMirror);
  const customApplies = Boolean(customMirror) && (info.ghcr ? customIsGhcr : !customIsGhcr);
  if (customMirror && !customApplies) {
    say(`⤵ 自定义加速器 ${customMirror} 与 ${info.ghcr ? 'GHCR' : 'Docker Hub'} 镜像不匹配，跳过`);
  }
  if (customMirror && customApplies && !overBudget()) {
    const customRef = `${customMirror}/${info.path}`;
    say(`… 尝试自定义加速器 ${customMirror}`);
    if (await registryReachable(customMirror)) {
      const res = await run(bin, ['pull', customRef], { timeout: MIRROR_PULL_TIMEOUT });
      if (res.code === 0) {
        markGood(customMirror);
        say(`✓ 自定义加速器: 成功`);
        return { image: customRef, host: '自定义加速', mirror: customMirror, attempts: log };
      }
      const detail = (res.stderr || res.stdout || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
      say(`✗ 自定义加速器: ${detail}, ${res.code}`);
      // 退出码非 0 但镜像层其实已下载完成（下载后解压超时被杀）→ 认本地镜像，别误判失败
      if (await hasLocal(customRef)) {
        markGood(customMirror);
        say(`↻ 自定义加速器: 退出码 ${res.code}，但镜像已在本地，按成功处理`);
        return { image: customRef, host: '自定义加速', mirror: customMirror, attempts: log };
      }
      markBad(customMirror);
    } else {
      say('⤵ 自定义加速器: 网络不可达，跳过');
    }
  }

  // 1) 候选排序：按「拉取顺序」模式决定官方/镜像站谁优先
  const candidates = pullCandidates(base)
    .filter((a) => !(a.mirror && recentBad(a.mirror)))
    .sort((a, b) => {
      // mirrorFirst=1：镜像站优先（记过好用的 0、其它镜像站 1、官方 2）；否则官方优先
      const score = (x) => (x.mirror
        ? (cfg.mirrorFirst ? (x.mirror === cfg.goodMirror ? 0 : 1) : (x.mirror === cfg.goodMirror ? 1 : 2))
        : (cfg.mirrorFirst ? 2 : 0));
      return score(a) - score(b);
    });
  for (const attempt of candidates) {
    if (overBudget()) {
      say('⏱ 总时长已超限，停止继续尝试');
      break;
    }
    // 先探网络：官方源被墙、或镜像站已挂时直接跳过，不浪费一个完整超时
    const host = registryHostOf(attempt.ref);
    say(`… 尝试 ${attempt.host}（${host}）`);
    // 官方源不做预探测：docker daemon 的 registry-mirrors 可能正好能通，
    // 而 DNS 污染会让本进程探测 docker.io / ghcr.io 失败、误跳过本可成功的官方名。
    if (attempt.mirror && !(await registryReachable(host))) {
      say(`⤵ ${attempt.host}: 网络不可达，跳过`);
      continue;
    }
    const isGhcrOfficial = !attempt.mirror && /^ghcr\.io\//i.test(String(attempt.ref));
    const tmo = attempt.mirror ? MIRROR_PULL_TIMEOUT : (isGhcrOfficial ? GHCR_OFFICIAL_TIMEOUT : PULL_TIMEOUT);
    const res = await run(bin, ['pull', attempt.ref], { timeout: tmo });
    const ok = res.code === 0;
    const detail = (res.stderr || res.stdout || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
    say(`${ok ? '✓' : '✗'} ${attempt.host}: ${ok ? '成功' : detail}, ${res.code}`);
    if (ok) {
      markGood(attempt.mirror);
      return { image: attempt.ref, host: attempt.host, mirror: attempt.mirror, attempts: log };
    }
    // 退出码非 0 但镜像其实已经下载完成（常见于解压阶段超时）
    if (await hasLocal(attempt.ref)) {
      say(`↻ ${attempt.host}: 退出码 ${res.code}，但镜像已在本地，按成功处理`);
      markGood(attempt.mirror);
      return { image: attempt.ref, host: attempt.host, mirror: attempt.mirror, attempts: log };
    }
    markBad(attempt.mirror);
  }

  // 2) 全部失败：仍返回官方引用，让 compose up 用本地缓存再试一次
  return { image: base, host: '无法拉取', mirror: null, attempts: log };
}

async function catalog() {
  const docker = await dockerState();
  const list = await containers(docker.bin);

  return {
    docker: { available: docker.available, version: docker.version, error: docker.error },
    arch: process.arch,
    categories: [...new Set(CATALOG.map((a) => a.category))],
    apps: CATALOG.map((app) => {
      // FPK 应用：只提供 GitHub 跳转卡片，不涉及 Docker 部署
      if (app.link) {
        return {
          id: app.id,
          name: app.name,
          category: app.category,
          icon: app.icon,
          color: app.color,
          desc: app.desc,
          repo: '',
          link: true,
          linkUrl: app.link.url,
          linkText: app.link.text || '前往 GitHub 下载安装',
          githubUrl: app.githubUrl || '',
          pkg: app.pkg || 'FPK',
          ports: [],
          web: null,
          envParams: [],
          needsMedia: false,
          installed: false,
          running: false,
          status: 'GitHub 安装',
        };
      }
      const hit = list.find((c) => c.name === app.container);
      const release = releaseCache[app.repo] || null;
      return {
        id: app.id,
        name: app.name,
        category: app.category,
        icon: app.icon,
        color: app.color,
        desc: app.desc,
        repo: app.repo,
        image: app.image,
        needsProxy: /^ghcr\.io\//i.test(app.image || ''),
        x86Only: Boolean(app.x86Only),
        loginHint: LOGIN_HINTS[app.id] || '',
        fallbackVersion: app.fallback,
        version: release ? release.version : null,
        releaseUrl: release ? release.url : `https://github.com/${app.repo}/releases`,
        ports: app.ports.map((p) => p.host),
        web: app.web || null,
        consoleUrl: app.consoleUrl || null,
        envParams: (app.envParams || []).map((p) => ({
          key: p.key,
          label: p.label,
          default: p.default,
          secret: Boolean(p.secret),
          required: Boolean(p.required),
          hint: p.hint || '',
        })),
        needsMedia: app.volumes.some((v) => v.kind === 'media'),
        mediaLabel: (app.volumes.find((v) => v.kind === 'media') || {}).label || '数据目录',
        installed: Boolean(hit),
        running: Boolean(hit && hit.running),
        status: hit ? hit.status : '未部署',
      };
    }),
  };
}

async function releases(ctx) {
  const requested = Array.isArray(ctx.body.ids) && ctx.body.ids.length
    ? ctx.body.ids.filter((id) => BY_ID.has(id))
    : CATALOG.map((a) => a.id);
  // 只查有 repo 的应用（link 卡片 / 无仓库的应用没有远端 Tag 可查，避免请求 malformed URL）
  const ids = requested.filter((id) => { const a = BY_ID.get(id); return Boolean(a && a.repo); });

  const result = {};
  const queue = [...ids];
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) {
      const id = queue.shift();
      const app = BY_ID.get(id);
      try {
        const info = await fetchRelease(app.repo);
        result[id] = { version: info.version, url: info.url };
      } catch {
        result[id] = null;
      }
    }
  });
  await Promise.all(workers);
  await saveCache();
  return { versions: result };
}

async function compose(ctx) {
  const id = str(ctx.body.id, '应用', { max: 64 });
  const app = BY_ID.get(id);
  if (!app) throw badRequest('应用不存在');

  const params = resolveParams(app, ctx.body, { requireAll: false });
  const text = buildCompose(app, params);

  return {
    id,
    name: app.name,
    image: app.image,
    compose: text,
    port: params.port,
    dataDir: path.posix.join(params.dataRoot, app.id),
    mediaDir: params.mediaDir,
    notes: [
      '确认端口没有被占用；冲突时改端口重新生成。',
      '数据目录会由 Docker 自动创建，请确保上级目录存在且有写入权限。',
      '镜像来自官方仓库，升级时重新拉取镜像即可，数据卷不受影响。',
    ],
  };
}

/* ------------------------------------------------------------------ */
/* 部署任务：后台执行 + 前端轮询进度                                     */
/* 一次性长请求会因拉取大镜像超时而失败且看不到进度，                   */
/* 因此改为「立即返回 jobId，后台继续跑，前端轮询状态」。               */
/* ------------------------------------------------------------------ */

const DEPLOY_JOBS = new Map();
const JOB_KEEP = 60 * 60 * 1000; // 完成后保留 1 小时供前端查询

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of DEPLOY_JOBS) {
    if (job.endedAt && now - job.endedAt > JOB_KEEP) DEPLOY_JOBS.delete(id);
  }
}

function jobView(job) {
  return {
    jobId: job.id,
    appId: job.appId,
    appName: job.appName,
    phase: job.phase, // pull | up | done | error
    step: job.step,
    elapsed: Date.now() - job.startedAt,
    attempts: job.attempts.slice(-14),
    error: job.error || null,
    detail: job.detail || '',
    result: job.result || null,
  };
}

/** 部署前检查磁盘剩余空间：镜像 + 数据目录通常需要几百 MB。 */
async function diskAvailBytes() {
  try {
    const r = await run('df', ['-kP', DATA_DIR], { timeout: 6000 });
    const lines = String(r.stdout || '').trim().split('\n');
    for (let k = lines.length - 1; k >= 0; k -= 1) {
      const cols = lines[k].trim().split(/\s+/);
      if (cols.length >= 4 && /^\d+$/.test(cols[3])) return Number(cols[3]) * 1024;
    }
  } catch { /* 忽略 */ }
  return null;
}

async function deploy(ctx) {
  const id = str(ctx.body.id, '应用', { max: 64 });
  const app = BY_ID.get(id);
  if (!app) throw badRequest('应用不存在');

  // 仅 x86 的应用（官方镜像无 arm64）在 ARM 设备上直接拒绝，避免白等一次失败
  if (app.x86Only && process.arch !== 'x64') {
    return { started: false, message: '该应用只提供 x86 镜像，当前 ARM 设备无法部署' };
  }

  const docker = await dockerState();
  if (!docker.available) {
    throw new HttpError(
      503,
      '当前无法操作 Docker：' + (docker.error || '未安装或未授权'),
      '可先生成 compose 复制到终端执行；若要让应用直接部署，需要把应用用户加入 docker 组，或改用 Docker 部署本工具。'
    );
  }

  const params = resolveParams(app, ctx.body);

  // 部署前检查：逐一确认所有声明的宿主端口（含 DNS 等非 Web 端口）
  const busyPorts = [];
  for (const portDef of app.ports || []) {
    const isWebPort = Boolean(app.web) && Number(portDef.host) === Number(app.web.port);
    const hostPort = isWebPort && params.port ? params.port : Number(portDef.host);
    if (!hostPort) continue;
    if (!(await portFree(hostPort))) {
      busyPorts.push({ port: hostPort, label: portDef.label || '端口', web: isWebPort });
    }
  }
  if (busyPorts.length) {
    const webBusy = busyPorts.find((b) => b.web) || null;
    let suggestion = null;
    if (webBusy) {
      for (let p2 = webBusy.port + 1; p2 <= Math.min(65535, webBusy.port + 30); p2 += 1) {
        if (await portFree(p2)) { suggestion = p2; break; }
      }
    }
    const names = busyPorts.map((b) => `${b.label} ${b.port}`).join('、');
    return {
      started: false,
      portBusy: true,
      port: webBusy ? webBusy.port : busyPorts[0].port,
      suggestion,
      message: webBusy && suggestion
        ? `${names} 已被占用，建议 Web 端口改用 ${suggestion}`
        : `${names} 已被占用${webBusy ? '，请手动换一个端口' : '（该端口常被系统服务占用，需先在系统里停用对应服务或改用其他端口）'}`,
    };
  }

  // 部署前检查：磁盘空间
  const avail = await diskAvailBytes();
  if (avail != null && avail < 512 * 1024 * 1024) {
    return {
      started: false,
      lowDisk: true,
      message: `磁盘剩余空间不足（${(avail / 1048576).toFixed(0)} MB），至少需要 512 MB 再部署`,
    };
  }

  pruneJobs();
  const job = {
    id: 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    appId: app.id,
    appName: app.name,
    phase: 'pull',
    step: '准备开始',
    startedAt: Date.now(),
    endedAt: 0,
    attempts: [],
    error: null,
    detail: '',
    result: null,
  };
  DEPLOY_JOBS.set(job.id, job);

  const hostIp = ctx.req && ctx.req.headers && ctx.req.headers.host
    ? String(ctx.req.headers.host).split(':')[0]
    : 'NAS-IP';

  // 后台执行，不阻塞本次响应
  deployWorker(job, app, params, docker.bin, hostIp).catch((err) => {
    job.phase = 'error';
    job.error = '部署失败：' + (err && err.message ? err.message : String(err));
    job.endedAt = Date.now();
  });

  return { started: true, jobId: job.id, message: '已开始部署，正在后台拉取镜像' };
}

async function deployWorker(job, app, params, bin, hostIp) {
  // 1) 拉镜像（镜像站优先，逐个尝试；进度写入 job.attempts）
  job.phase = 'pull';
  job.step = '正在拉取镜像';
  const resolved = await resolveImage(bin, app, (text) => {
    job.attempts.push(text);
    if (/尝试 /.test(text)) job.step = text.replace(/^… /, '');
  });

  if (resolved.host === '无法拉取') {
    job.phase = 'error';
    job.error = '镜像拉取失败';
    job.detail = [
      `镜像：${resolved.image}`,
      '',
      '尝试记录：',
      ...resolved.attempts,
      '',
      /^ghcr\.io\//i.test(resolved.image)
        ? '该应用使用 GHCR 镜像，国内加速器普遍不稳定/已失效，建议自备代理或换用其它镜像。'
        : '可能原因：镜像站暂时不可用，或 NAS 无法访问镜像仓库。',
      '可在 NAS 上手动导入镜像后，点「重试部署」：',
      `  docker pull ${resolved.image}`,
    ].join('\n');
    job.endedAt = Date.now();
    return;
  }

  // 2) 生成 compose 并启动
  job.phase = 'up';
  job.step = '正在启动容器';
  const text = buildCompose({ ...app, image: resolved.image }, params);
  const dir = path.join(APPS_DIR, app.id);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'docker-compose.yml');
  await fsp.writeFile(file, text, 'utf8');

  const result = await run(bin, ['compose', '-f', file, 'up', '-d'], { timeout: 300000 });
  const output = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-20).join('\n');

  if (result.code !== 0) {
    job.phase = 'error';
    job.error = '容器启动失败';
    job.detail = [
      output,
      '',
      '[镜像拉取记录]',
      ...resolved.attempts,
      '',
      `[最终镜像] ${resolved.image}（${resolved.host}）`,
    ].join('\n');
    job.endedAt = Date.now();
    return;
  }

  // 3) 健康检查：compose 返回 0 只代表容器被创建，
  //    真正可用要求容器处于 running 且没有在重启循环里。
  job.step = '正在确认容器状态';
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const inspect = await run(bin, ['inspect', '-f', '{{.State.Status}}|{{.State.Restarting}}|{{.State.ExitCode}}', app.container], { timeout: 8000 });
  const stateLine = String(inspect.stdout || '').trim();
  if (inspect.code === 0 && stateLine && !/^running\|false/.test(stateLine)) {
    const logs = await run(bin, ['logs', '--tail', '40', app.container], { timeout: 12000 });
    const logText = `${logs.stdout || ''}${logs.stderr || ''}`.trim().split('\n').slice(-30).join('\n');
    job.phase = 'error';
    job.error = '容器已创建但未正常运行（' + stateLine.replace(/\|/g, ' / ') + '）';
    job.detail = [
      logText ? '[容器日志（最后 30 行）]' : '',
      logText,
      logText ? '' : '',
      `[镜像] ${resolved.image}（${resolved.host}）`,
      '',
      '常见原因与处理：',
      '· 端口被占用 → 换一个 Web 端口重试（部署前会自动检测并给建议）',
      '· 必填参数没填（如访问密码）→ 填写后重试',
      '· 镜像与设备架构不匹配（设备是 x86 却用了 arm 镜像）→ 换用对应架构的镜像',
      '· 数据目录没有写权限 → 数据目录留空，改用应用私有目录',
    ].join('\n');
    job.endedAt = Date.now();
    return;
  }

  job.phase = 'done';
  job.step = '部署完成';
  job.endedAt = Date.now();
  job.result = {
    id: app.id,
    composeFile: file,
    output,
    url: app.web ? `http://${hostIp}:${params.port}${(app.web && app.web.path) || '/'}` : null,
    consoleUrl: app.consoleUrl || null,
    imageUsed: resolved.image,
    imageHost: resolved.host,
    hint: '容器已启动，首次访问可能需要初始化配置。',
  };
}

function appsSettings() {
  return { ...loadAppsConfig(), mirrorHint: '可选：填你自己的镜像加速地址，会最先尝试；留空则只用内置加速源。' };
}

function saveAppsSettings(ctx) {
  const { mirror, mirrorFirst } = loadAppsConfig();
  const next = saveAppsConfig({
    mirror: normalizeMirror(ctx.body && ctx.body.mirror),
    mirrorFirst: (ctx.body && (ctx.body.mirrorFirst === 1 || ctx.body.mirrorFirst === '1' || ctx.body.mirrorFirst === true)) ? 1 : 0,
  });
  return { ok: true, ...next };
}

function deployStatus(ctx) {
  const jobId = String((ctx.query && ctx.query.get && ctx.query.get('job')) || '');
  const job = DEPLOY_JOBS.get(jobId);
  if (!job) {
    return { found: false, message: '任务不存在或已过期（应用重启后任务会丢失，请重新部署）' };
  }
  return { found: true, ...jobView(job) };
}

async function action(ctx) {
  const id = str(ctx.body.id, '应用', { max: 64 });
  const app = BY_ID.get(id);
  if (!app) throw badRequest('应用不存在');
  const op = str(ctx.body.action, '操作', { max: 16 });
  if (!['start', 'stop', 'restart'].includes(op)) throw badRequest('不支持的操作');

  const docker = await dockerState();
  if (!docker.available) throw new HttpError(503, '当前无法操作 Docker：' + (docker.error || '未安装或未授权'));

  const result = await run(docker.bin, [op, app.container], { timeout: 30000 });
  if (result.code !== 0) {
    throw new HttpError(500, '操作失败', (result.stderr || result.stdout || '').trim().split('\n')[0]);
  }
  return { id, action: op, output: (result.stdout || '').trim() };
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '0.0.0.0');
  });
}

/** 给小白用的端口建议：端口被占用时自动往后找，不让用户自己判断。 */
async function suggestPort(ctx) {
  let port = int(ctx.body.port, '端口', { min: 1, max: 65535, fallback: 8080 });
  for (let i = 0; i < 30 && port <= 65535; i += 1, port += 1) {
    if (await portFree(port)) return { port, original: Number(ctx.body.port) || null };
  }
  throw badRequest('附近没有找到空闲端口，请手动指定');
}

module.exports = [
  ['GET', '/api/apps/catalog', catalog],
  ['POST', '/api/apps/releases', releases],
  ['POST', '/api/apps/compose', compose],
  ['POST', '/api/apps/deploy', deploy],
  ['GET', '/api/apps/deploy/status', deployStatus],
  ['GET', '/api/apps/settings', appsSettings],
  ['POST', '/api/apps/settings', saveAppsSettings],
  ['POST', '/api/apps/action', action],
  ['POST', '/api/apps/suggest-port', suggestPort],
];

// 供测试：镜像候选生成（不影响运行时）
module.exports.pullCandidates = pullCandidates;
