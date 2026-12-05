'use strict';

/**
 * 已安装应用列表：扫描 fnOS 应用安装目录，读出 appname / 显示名 / 版本。
 * 只读；目录不存在或没有权限时返回空列表，不报错。
 *
 * 用途：仪表盘的「添加卡片」可以把已安装应用加成快捷卡，一键打开。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 常见的 fnOS 应用安装根目录（有的系统在 /usr/local/apps，有的在 /var/apps）。 */
const ROOTS = ['/usr/local/apps', '/var/apps', '/vol1/@appstore', '/vol2/@appstore'];
const SELF = 'shuaishuai';

/** 解析 fpk 的 manifest（KEY = VALUE 格式）。 */
function readManifest(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, 'manifest'), 'utf8');
    const map = {};
    for (const line of text.split('\n')) {
      const m = /^\s*([A-Za-z_][\w]*)\s*=\s*(.*)$/.exec(line);
      if (m) map[m[1]] = m[2].trim();
    }
    return map;
  } catch {
    return null;
  }
}

function scanInstalled() {
  const apps = [];
  const seen = new Set();

  for (const root of ROOTS) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue; // 目录不存在或无权限
    }
    for (const name of names) {
      const dir = path.join(root, name);
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;

      const mf = readManifest(dir);
      if (!mf || !mf.appname) continue;
      if (mf.appname === SELF) continue;
      // 跳过 fnOS 系统内置组件（appname 形如 trim.photos / trim.vm），只列用户装的应用
      if (/^trim\./i.test(mf.appname)) continue;
      if (seen.has(mf.appname)) continue;
      seen.add(mf.appname);

      // 有些应用 manifest 的 display_name 是未渲染的模板（如 ${common.display_name}），退回 appname
      const rawName = String(mf.display_name || '').trim();
      const name = (!rawName || rawName.includes('${') || rawName.includes('{{')) ? mf.appname : rawName;

      apps.push({
        appname: mf.appname,
        name,
        version: mf.version || '',
        root,
      });
    }
  }

  return apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

async function list() {
  // 演示/预览模式给几条示例，方便看效果（真机走实际扫描）
  if (process.env.SS_DEMO === '1') {
    const apps = [
      { appname: 'jellyfin', name: 'Jellyfin', version: '10.9.11' },
      { appname: 'alist', name: 'AList', version: '3.30.0' },
      { appname: 'qbittorrent', name: 'qBittorrent', version: '4.6.2' },
      { appname: 'uptime-kuma', name: 'Uptime Kuma', version: '1.23' },
    ];
    return { demo: true, apps, count: apps.length };
  }

  const apps = scanInstalled();
  return { apps, count: apps.length };
}

module.exports = [
  ['GET', '/api/installed', list],
];
