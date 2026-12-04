'use strict';

/**
 * 访问密码：查看状态、设置/修改密码。
 * 密码写入 auth.env（0600，由 fnOS 的 cmd/main 以 SS_AUTH_FILE 传入），
 * 写入后下次读取即生效，并清空所有旧会话（其他设备需重新登录）。
 */

const { badRequest, HttpError } = require('../lib/util');
const auth = require('../lib/auth');

function status() {
  return { enabled: auth.enabled(), writable: auth.canSetPassword() };
}

function change(ctx) {
  const body = (ctx && ctx.body) || {};
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  const confirm = body.confirmPassword === undefined ? null : String(body.confirmPassword);

  if (confirm !== null && confirm !== next) throw badRequest('两次输入的新密码不一致');
  if (next.length < 6) throw badRequest('新密码至少 6 位');
  if (next.length > 128) throw badRequest('新密码过长（最多 128 位）');

  const enabled = auth.enabled();
  if (enabled) {
    if (!current) throw badRequest('请输入当前密码');
    if (!auth.checkPassword(current)) throw new HttpError(400, '当前密码不正确');
    if (next === current) throw badRequest('新密码不能与当前密码相同');
  }

  if (!auth.canSetPassword()) {
    throw new HttpError(400, '当前部署通过环境变量 SS_PASSWORD 设置密码，无法在页面修改；请修改环境变量后重启');
  }

  auth.setPassword(next);
  return { ok: true, enabled: true, message: '密码已更新，其他设备需要重新登录' };
}

module.exports = [
  ['GET', '/api/settings/password', status],
  ['POST', '/api/settings/password', change],
];
