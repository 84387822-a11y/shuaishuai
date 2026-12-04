#!/usr/bin/env node
/**
 * 用官方 fnpack 打包（支持开发者证书签名）。
 *
 * 为什么需要它：fnOS 应用中心要求「可信签名」——签名由 fnpack 生成
 * META-INF/signature.json、META-INF/checksums.json、META-INF/developer.crt。
 * 本项目自带的 build-fpk.mjs 产出的是未签名包，仅适合本地手动安装。
 *
 * 用法：
 *   node scripts/build-fnpack.mjs --platform x86 --nosign
 *   node scripts/build-fnpack.mjs --platform x86 --key D:\keys\developer.key --cert D:\keys\developer.crt
 *   node scripts/build-fnpack.mjs --platform both          # 用已导入(fnpack cert import)的证书
 *
 * 依赖：fnpack（官方 CLI）。可用环境变量 FNPACK 指定路径，默认找
 *   <repo>/tools/fnpack.exe、PATH 中的 fnpack。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FPK = path.join(ROOT, 'fpk');
const DIST = path.join(ROOT, 'dist');
// 注意：Windows 上部分安全软件（如火绒/联想安全）会拦截「未签名程序」写入
// AppData\Local\Temp 与桌面等目录。实测 fnpack 能正常写普通用户目录，
// 所以构建工作目录默认放在用户目录下，可用 FNPACK_WORKDIR 覆盖。
const WORKDIR = process.env.FNPACK_WORKDIR || path.join(os.homedir(), '.ss-fnpack-work');
const STAGE_ROOT = path.join(WORKDIR, 'stage');
const CHILD_TMP = path.join(WORKDIR, 'tmp');

const args = process.argv.slice(2);
function arg(name, fallback = '') {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
}
const flag = (name) => args.includes(`--${name}`);

const platformArg = arg('platform', 'x86');
const keyPath = arg('key', process.env.FN_KEY || '');
const certPath = arg('cert', process.env.FN_CERT || '');
const noSign = flag('nosign');
const versionArg = arg('version', '');

const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = versionArg || PKG.version;

function findFnpack() {
  const cands = [
    process.env.FNPACK || '',
    path.join(ROOT, 'tools', 'fnpack.exe'),
    path.join(ROOT, 'tools', 'fnpack'),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  // PATH 兜底
  const probe = spawnSync('fnpack', ['--help'], { encoding: 'utf8' });
  if (probe.status === 0) return 'fnpack';
  return null;
}

function appnameOf(manifestText) {
  const m = /^appname\s*=\s*(.+)$/m.exec(manifestText);
  return m ? m[1].trim() : 'app';
}

function copyDir(src, dst) {
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}.git${path.sep}`) && !p.endsWith('.log'),
  });
}

function buildStage(platform) {
  const stage = path.join(STAGE_ROOT, platform);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });

  let manifest = fs.readFileSync(path.join(FPK, 'manifest'), 'utf8');
  manifest = manifest.replace(/^version\s*=.*$/m, `version         = ${VERSION}`);
  manifest = manifest.replace(/^platform\s*=.*$/m, `platform        = ${platform}`);
  // fnpack 会自行计算校验，去掉旧 checksum 避免误导
  manifest = manifest.replace(/^checksum\s*=.*\n?/m, '');
  fs.writeFileSync(path.join(stage, 'manifest'), manifest, 'utf8');

  fs.copyFileSync(path.join(FPK, 'ICON.PNG'), path.join(stage, 'ICON.PNG'));
  fs.copyFileSync(path.join(FPK, 'ICON_256.PNG'), path.join(stage, 'ICON_256.PNG'));
  for (const dir of ['cmd', 'config', 'wizard']) {
    copyDir(path.join(FPK, dir), path.join(stage, dir));
  }

  // app/ = 应用运行目录；desktop_uidir=ui 要求 app/ui 存在
  const appDir = path.join(stage, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  copyDir(path.join(ROOT, 'server'), path.join(appDir, 'server'));
  copyDir(path.join(ROOT, 'web'), path.join(appDir, 'web'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(appDir, 'package.json'));
  for (const extra of ['LICENSE', 'README.md']) {
    const src = path.join(ROOT, extra);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(appDir, extra));
  }
  copyDir(path.join(FPK, 'ui'), path.join(appDir, 'ui'));

  return { stage, manifest };
}

function main() {
  const fnpack = findFnpack();
  if (!fnpack) {
    console.error('[fnpack] 未找到 fnpack。请下载官方 CLI 放到 tools/fnpack.exe，或设置 FNPACK 环境变量。');
    console.error('[fnpack] 下载：https://static2.fnnas.com/fnpack/fnpack-1.3.4-windows-amd64');
    process.exit(1);
  }

  const platforms = platformArg === 'both' ? ['x86', 'arm'] : [platformArg];
  fs.mkdirSync(DIST, { recursive: true });

  const outputs = [];
  for (const platform of platforms) {
    const { stage, manifest } = buildStage(platform);
    const appname = appnameOf(manifest);

    const fnArgs = ['build', '-d', stage];
    if (noSign) fnArgs.push('--nosign');
    else {
      if (keyPath) fnArgs.push('--key', keyPath);
      if (certPath) fnArgs.push('--cert', certPath);
    }

    console.log(`[fnpack] ${platform} 打包中… (${path.basename(fnpack)})`);
    fs.mkdirSync(CHILD_TMP, { recursive: true });
    const res = spawnSync(fnpack, fnArgs, {
      cwd: stage,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, TEMP: CHILD_TMP, TMP: CHILD_TMP, TMPDIR: CHILD_TMP },
    });
    const out = `${res.stdout || ''}${res.stderr || ''}`;
    if (out.trim()) console.log(out.trim());
    if (res.status !== 0) {
      console.error(`[fnpack] ${platform} 打包失败（exit ${res.status}）`);
      process.exit(1);
    }

    // 定位产物：优先 stage 目录，其次 cwd
    const wanted = `${appname}_${VERSION}_${platform}.fpk`;
    const candidates = [path.join(stage, wanted), path.join(ROOT, wanted), path.join(stage, `${appname}.fpk`)];
    let found = candidates.find((p) => fs.existsSync(p));
    if (!found) {
      // 兜底：在两个目录里找 *.fpk
      for (const dir of [stage, ROOT]) {
        const hit = fs.readdirSync(dir).find((f) => f.endsWith('.fpk'));
        if (hit) { found = path.join(dir, hit); break; }
      }
    }
    if (!found) {
      console.error(`[fnpack] ${platform} 产物未找到，请检查上面的输出`);
      process.exit(1);
    }

    const target = path.join(DIST, `${appname}_${VERSION}_${platform}.fpk`);
    fs.copyFileSync(found, target);
    if (path.resolve(found) !== path.resolve(target)) fs.rmSync(found, { force: true });
    const size = fs.statSync(target).size;
    console.log(`[fnpack] ✓ ${path.basename(target)}  ${(size / 1024 / 1024).toFixed(2)} MB${noSign ? '（未签名，仅本地测试）' : '（已签名）'}`);
    outputs.push(target);
  }

  console.log('');
  for (const f of outputs) console.log(`产物：${path.relative(ROOT, f)}`);
}

main();
