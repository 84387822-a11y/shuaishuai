'use strict';

/**
 * 访问统计 / 大屏数据（P1）。
 * 数据来自 server/lib/access-log.js 的内存聚合（最近 2 小时窗口）。
 */

const { int } = require('../lib/util');
const access = require('../lib/access-log');

function stats(ctx) {
  const limit = int(ctx.query.get('limit'), 'limit', { min: 5, max: 100, fallback: 20 });
  return access.stats({ limit });
}

function clear() {
  return access.clear();
}

module.exports = [
  ['GET', '/api/access/stats', stats],
  ['POST', '/api/access/clear', clear],
];
