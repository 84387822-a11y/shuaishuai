'use strict';

/**
 * 带宽测速：后台任务 + 轮询进度。
 *
 * 准确性要点（这版重写的核心）：
 * 1. 多线路、多线程并发：单连接受 TCP 窗口/单 CDN 限速影响，测不出真实带宽；
 * 2. 跳过预热：前 1.2s 属于 TCP 慢启动 + 握手，计入会明显偏低，测量时剔除；
 * 3. 随机 Range 偏移 + no-cache：避免命中 CDN/本地缓存，测出“内存速度”；
 * 4. 分片循环下载：小文件也会反复拉取，保证测满整个时间窗；
 * 5. 上行单独成败隔离：上行端点不可达不影响下行结果。
 */

const net = require('node:net');
const crypto = require('node:crypto');

const { str, badRequest, HttpError } = require('../lib/util');
const { listLines, getLine } = require('../lib/speed-profiles');

const USER_AGENT = 'ShuaiShuaiNAS-Speedtest/1.1';
/**
 * 上行端点：需要一个「能接收 POST 并尽快消费/丢弃」的公网地址。
 * 单端点 + 单连接 + 一次 8MB 会把 150M 上行测成几十 M（握手 + 慢启动 + 单流受限），
 * 因此改成：多端点候选 + 多线程循环上传 + 剔除预热。
 * 可用 SS_SPEED_UP_URL 指定自有端点（自建 echo / 上传接收服务最佳）。
 */
const UP_URLS = (() => {
  const custom = String(process.env.SS_SPEED_UP_URL || '').trim();
  if (custom) return [custom];
  return [
    'https://speed.cloudflare.com/__up',
    'https://httpbin.org/post',
    'https://postman-echo.com/post',
  ];
})();
const UP_CHUNK = 64 * 1024; // 流式上传的写入块大小（细粒度采样）
const UP_POST_LIMIT = 48 * 1024 * 1024; // 单次 POST 上限，够了就重开一个连接
// 延迟探测默认打国内 CDN（Cloudflare 在国内容易不可达，会误判为丢包）
const PROBE_HOST = 'dldir1v6.qq.com';

const WARMUP_MS = 1200; // 下行预热期，不计入结果
const UP_WARMUP_MS = 2800; // 上行预热更长：流式上传初期会先把数据塞进 TCP 发送缓冲，速率虚高
const BUCKET_MS = 200; // 采样窗口

const tasks = new Map();

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function tcpProbe(host, port = 443, timeout = 3000) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const socket = net.connect({ host, port });
    const finish = (ok) => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      socket.destroy();
      resolve(ok ? ms : null);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** 延迟 / 抖动 / 丢包：连续 TCP 探测。 */
async function ping(ctx) {
  const count = Math.min(20, Math.max(5, Number((ctx.query && ctx.query.get('count')) || 10) || 10));
  const rawHost = ctx.query && ctx.query.get('host');
  const host = rawHost ? str(rawHost, 'host', { max: 128 }) : PROBE_HOST;
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw badRequest('主机名不合法');

  const samples = [];
  let lost = 0;
  for (let i = 0; i < count; i += 1) {
    const ms = await tcpProbe(host, String(host).includes(':') ? 443 : 443);
    if (ms == null) lost += 1;
    else samples.push(ms);
  }
  if (!samples.length) {
    return { host, count, ok_count: 0, loss: 100, latency: null, jitter: null, samples: [] };
  }
  const avg = samples.reduce((s, n) => s + n, 0) / samples.length;
  const min = Math.min(...samples);
  let jitter = 0;
  for (let i = 1; i < samples.length; i += 1) jitter += Math.abs(samples[i] - samples[i - 1]);
  jitter = samples.length > 1 ? jitter / (samples.length - 1) : 0;

  return {
    host,
    count,
    ok_count: samples.length,
    loss: Number(((lost / count) * 100).toFixed(1)),
    latency: Number(avg.toFixed(1)),
    min: Number(min.toFixed(1)),
    jitter: Number(jitter.toFixed(1)),
    samples: samples.map((n) => Number(n.toFixed(1))),
  };
}

/* ------------------------------------------------------------------ */
/* 后台测速任务                                                        */
/* ------------------------------------------------------------------ */

function addBytes(task, n) {
  const now = Date.now();
  task.totalBytes += n;
  if (now - task.startedAt < WARMUP_MS) {
    task.warmupBytes += n;
    return;
  }
  const idx = Math.floor((now - task.startedAt - WARMUP_MS) / BUCKET_MS);
  task.buckets.set(idx, (task.buckets.get(idx) || 0) + n);
}

/** 实时速率：取最近 N 个已满的采样桶（约最近 1 秒）算瞬时下行，让指针/曲线在测速期间就动起来。 */
function liveMbps(task) {
  const keys = [...task.buckets.keys()].sort((a, b) => a - b);
  if (!keys.length) return 0;
  const recent = keys.slice(-5); // 最近 5 × 200ms ≈ 1s
  let bytes = 0;
  for (const k of recent) bytes += task.buckets.get(k) || 0;
  const ms = recent.length * BUCKET_MS;
  return ms > 0 ? Number(((bytes * 8) / (ms / 1000) / 1e6).toFixed(2)) : 0;
}

/* ---------------- 上行：独立时间窗 + 分桶 + 去预热 ---------------- */

function addUpBytes(task, n) {
  const now = Date.now();
  task.upTotal = (task.upTotal || 0) + n;
  const base = task.upStartedAt || task.startedAt;
  if (now - base < UP_WARMUP_MS) {
    task.upWarmupBytes = (task.upWarmupBytes || 0) + n;
    return;
  }
  const idx = Math.floor((now - base - UP_WARMUP_MS) / BUCKET_MS);
  task.upBuckets.set(idx, (task.upBuckets.get(idx) || 0) + n);
}

function liveUpMbps(task) {
  if (!task.upBuckets || !task.upBuckets.size) return 0;
  const keys = [...task.upBuckets.keys()].sort((a, b) => a - b);
  const recent = keys.slice(-5);
  let bytes = 0;
  for (const k of recent) bytes += task.upBuckets.get(k) || 0;
  const ms = recent.length * BUCKET_MS;
  return ms > 0 ? Number(((bytes * 8) / (ms / 1000) / 1e6).toFixed(2)) : 0;
}

function summarizeUpload(task) {
  const keys = task.upBuckets ? [...task.upBuckets.keys()].sort((a, b) => a - b) : [];
  if (!keys.length) {
    task.upMbps = 0;
    task.upPeak = 0;
    task.upSteadyBytes = 0;
    task.upSteadySeconds = 0;
    return;
  }
  const rates = keys.map((k) => ((task.upBuckets.get(k) || 0) * 8) / (BUCKET_MS / 1000) / 1e6);
  const sorted = [...rates].sort((a, b) => a - b);
  const bytes = keys.reduce((s, k) => s + (task.upBuckets.get(k) || 0), 0);
  const ms = keys.length * BUCKET_MS;
  // 中位数抗「缓冲吸收」造成的虚高尖峰，比平均值更接近真实上行
  const mid = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  // 峰值取 95 分位，避免单个尖峰虚高
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  task.upSteadyBytes = bytes;
  task.upSteadySeconds = Number((ms / 1000).toFixed(2));
  task.upMbps = Number(mid.toFixed(2));
  task.upPeak = Number(p95.toFixed(2));
  task.upAvgMbps = Number(((bytes * 8) / (ms / 1000) / 1e6).toFixed(2));
}

/** 单个下载线程：循环拉取，直到时间窗结束或被取消。 */
async function downloadWorker(task, url) {
  let fails = 0;
  while (!task.cancelled && Date.now() < task.deadline) {
    const controller = new AbortController();
    task.controllers.add(controller);
    const remain = Math.max(3000, task.deadline - Date.now() + 4000);
    const timer = setTimeout(() => controller.abort(), remain);
    try {
      const headers = {
        'User-Agent': USER_AGENT,
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      };
      // 随机偏移，避开 CDN 缓存命中和同一段数据
      const offset = Math.floor(Math.random() * 8) * 1024 * 1024;
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const res = await fetch(url, { signal: controller.signal, headers });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) addBytes(task, value.length);
          if (task.cancelled || Date.now() >= task.deadline) break;
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
    } catch {
      fails += 1;
      task.failCount += 1;
      if (fails >= 3) return; // 这条线路该线程放弃，避免拖慢整体
    } finally {
      clearTimeout(timer);
      task.controllers.delete(controller);
    }
  }
}

async function runDownload(task) {
  task.phase = 'download';
  const urls = task.urls;
  if (!urls.length) throw new Error('没有可用的测速地址');

  const workers = [];
  for (let i = 0; i < task.streams; i += 1) {
    workers.push(downloadWorker(task, urls[i % urls.length]));
  }
  await Promise.all(workers);
  task.elapsed = Date.now() - task.startedAt;
}

async function uploadWorker(task, url) {
  const block = task.upBlock;
  while (!task.cancelled && Date.now() < task.upDeadline) {
    const controller = new AbortController();
    task.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), Math.max(5000, task.upDeadline - Date.now() + 5000));
    try {
      // 流式 body：每写一块就计入采样。受 TCP 背压驱动，不受单次 POST 往返延迟限制，
      // 这比「发完一整块再计时」更接近真实上行带宽。
      let sent = 0;
      const body = new ReadableStream({
        pull(ctrl) {
          if (task.cancelled || Date.now() >= task.upDeadline || sent >= UP_POST_LIMIT) {
            try { ctrl.close(); } catch { /* ignore */ }
            return;
          }
          const n = Math.min(UP_CHUNK, UP_POST_LIMIT - sent);
          sent += n;
          addUpBytes(task, n);
          const view = new Uint8Array(n);
          view.set(block.subarray(0, n));
          ctrl.enqueue(view);
        },
      });
      const res = await fetch(url, {
        method: 'POST',
        body,
        duplex: 'half',
        signal: controller.signal,
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/octet-stream' },
      });
      await res.arrayBuffer().catch(() => null);
    } catch (err) {
      task.failCount += 1;
      if (!task.upError) {
        task.upError = (err && err.name === 'AbortError') ? '上行测试超时' : ((err && err.message) || '上行测试失败');
      }
      return; // 该线程放弃，避免反复失败拖慢
    } finally {
      clearTimeout(timer);
      task.controllers.delete(controller);
    }
  }
}

async function runUpload(task) {
  task.phase = 'upload';
  // 上行用独立时间窗：both 模式下行的 deadline 已经耗尽，不能和下行共用
  const upSeconds = Math.max(8, Math.min(15, Math.round((Number(task.seconds) || 10) * 1.0)));
  const startedAt = Date.now();
  task.upStartedAt = startedAt;
  task.upDeadline = startedAt + upSeconds * 1000;
  task.upSeconds = upSeconds;

  if (!task.upBlock) task.upBlock = crypto.randomBytes(UP_CHUNK);
  // 上行更容易被单流限制（高延迟下每块都要等往返），并发数比下行再放大一些
  const streams = Math.max(4, Math.min(8, (Number(task.streams) || 4) * 2));
  task.upStreams = streams;
  const workers = [];
  for (let i = 0; i < streams; i += 1) {
    workers.push(uploadWorker(task, UP_URLS[i % UP_URLS.length]));
  }
  await Promise.all(workers);
  summarizeUpload(task);
}

/** 汇总：去掉预热期，按剩余时间窗算平均与峰值。 */
function summarize(task) {
  const keys = [...task.buckets.keys()].sort((a, b) => a - b);
  if (!keys.length) {
    task.downMbps = 0;
    task.downPeak = 0;
    task.steadyBytes = 0;
    task.steadySeconds = 0;
    return;
  }
  let bytes = 0;
  let peak = 0;
  const samples = [];
  for (const k of keys) {
    const b = task.buckets.get(k) || 0;
    const mbps = (b * 8) / (BUCKET_MS / 1000) / 1e6;
    bytes += b;
    peak = Math.max(peak, mbps);
    samples.push({ t: k * BUCKET_MS, down: Number(mbps.toFixed(2)), up: 0 });
  }
  const steadyMs = keys.length * BUCKET_MS;
  task.steadyBytes = bytes;
  task.steadySeconds = Number((steadyMs / 1000).toFixed(2));
  task.downMbps = Number(((bytes * 8) / (steadyMs / 1000) / 1e6).toFixed(2));
  task.downPeak = Number(peak.toFixed(2));
  task.samples = samples;
}

async function runTask(task) {
  try {
    if (task.mode !== 'up') await runDownload(task);
    summarize(task);
    if (task.mode !== 'down' && !task.cancelled) {
      try {
        await runUpload(task);
      } catch (err) {
        task.upError = (err && err.name === 'AbortError') ? '上行测试超时' : ((err && err.message) || '上行测试失败');
      }
    }
    if (!task.cancelled) task.state = 'done';
    else task.state = 'cancelled';
  } catch (err) {
    if (task.cancelled) {
      task.state = 'cancelled';
    } else {
      task.state = 'error';
      task.error = (err && err.message) || '测速失败';
    }
  } finally {
    summarize(task);
    summarizeUpload(task);
    task.finishedAt = Date.now();
    setTimeout(() => tasks.delete(task.id), 5 * 60 * 1000).unref?.();
  }
}

function lines() {
  return { lines: listLines() };
}

function start(ctx) {
  const body = ctx.body || {};
  const mode = str(body.mode, 'mode', { max: 8, allowEmpty: true }) || 'both';
  if (!['both', 'down', 'up'].includes(mode)) throw badRequest('mode 只能是 both / down / up');
  const seconds = Math.min(30, Math.max(5, Number(body.seconds) || 10));
  const streamsRaw = Number(body.streams);
  const streams = Math.min(8, Math.max(1, Number.isFinite(streamsRaw) ? streamsRaw : 4));

  // 自定义地址优先；否则按线路取
  const customUrl = str(body.url, 'url', { max: 512, allowEmpty: true });
  let urls = [];
  let lineId = 'custom';
  let lineName = '自定义地址';
  if (customUrl) {
    if (!/^https?:\/\//i.test(customUrl)) throw badRequest('测速地址必须是 http(s)');
    urls = [customUrl];
  } else {
    const wanted = str(body.line, 'line', { max: 32, allowEmpty: true }) || 'auto';
    const line = getLine(wanted);
    if (!line) throw badRequest('未知线路：' + wanted);
    urls = line.urls;
    lineId = line.id;
    lineName = line.name;
  }

  const now = Date.now();
  const task = {
    id: newId(),
    mode,
    seconds,
    durationMs: seconds * 1000,
    streams,
    lineId,
    lineName,
    urls,
    state: 'running',
    phase: 'starting',
    startedAt: now,
    deadline: now + seconds * 1000,
    finishedAt: 0,
    downMbps: 0,
    upMbps: 0,
    downPeak: 0,
    upPeak: 0,
    totalBytes: 0,
    warmupBytes: 0,
    steadyBytes: 0,
    steadySeconds: 0,
    elapsed: 0,
    failCount: 0,
    cancelled: false,
    error: '',
    upError: '',
    samples: [],
    buckets: new Map(),
    // 上行（独立时间窗 + 分桶）
    upBuckets: new Map(),
    upBlock: null,
    upStartedAt: 0,
    upDeadline: 0,
    upSeconds: 0,
    upTotal: 0,
    upWarmupBytes: 0,
    upSteadyBytes: 0,
    upSteadySeconds: 0,
    controllers: new Set(),
  };
  tasks.set(task.id, task);
  runTask(task);
  return { taskId: task.id, mode, seconds, streams, line: lineId, lineName, urls: urls.length };
}

function status(ctx) {
  const id = str(ctx.query && ctx.query.get('taskId'), 'taskId', { max: 64 });
  const task = tasks.get(id);
  if (!task) throw new HttpError(404, '测速任务不存在或已过期');

  const running = task.state === 'running' || task.state === 'starting' || task.state === 'download';
  // 下行实时值只在「下行阶段」生效；进入上行后下行应显示已算好的稳态值
  const downPhase = task.phase === 'starting' || task.phase === 'download';
  // 运行中：返回实时速率（最近约 1 秒），让指针/曲线实时动；结束后返回稳态均值
  let downMbps = task.downMbps;
  let downPeak = task.downPeak;
  let samples = task.samples;
  let live = false;
  if (running && downPhase && (task.buckets.size > 0)) {
    downMbps = liveMbps(task);
    downPeak = Math.max(task.downPeak, downMbps);
    // 实时曲线点：从已采样桶取最近若干秒，避免画到 0
    const keys = [...task.buckets.keys()].sort((a, b) => a - b).slice(-40);
    samples = keys.map((k) => ({
      t: k * BUCKET_MS,
      down: Number((((task.buckets.get(k) || 0) * 8) / (BUCKET_MS / 1000) / 1e6).toFixed(2)),
      up: 0,
    }));
    live = true;
  }

  // 上行：运行中同样给实时值
  let upMbps = task.upMbps;
  let upPeak = task.upPeak;
  const upRunning = task.phase === 'upload' && task.state === 'running';
  if (upRunning && task.upBuckets && task.upBuckets.size) {
    upMbps = liveUpMbps(task);
    upPeak = Math.max(task.upPeak, upMbps);
  }

  return {
    id: task.id,
    state: task.state,
    phase: task.phase,
    mode: task.mode,
    seconds: task.seconds,
    streams: task.streams,
    line: task.lineId,
    lineName: task.lineName,
    elapsed: task.finishedAt ? task.finishedAt - task.startedAt : Date.now() - task.startedAt,
    downMbps,
    upMbps,
    downPeak,
    upPeak,
    downMBps: Number((downMbps / 8).toFixed(2)),
    upMBps: Number((upMbps / 8).toFixed(2)),
    totalBytes: task.totalBytes + (task.upTotal || 0),
    warmupBytes: task.warmupBytes,
    steadyBytes: task.steadyBytes,
    steadySeconds: task.steadySeconds,
    upSteadyBytes: task.upSteadyBytes || 0,
    upSteadySeconds: task.upSteadySeconds || 0,
    failCount: task.failCount,
    avgDown: downMbps,
    avgUp: upMbps,
    live,
    samples: samples.slice(-160),
    error: task.error,
    upError: task.upError,
  };
}

function cancel(ctx) {
  const id = str(ctx.body && ctx.body.taskId, 'taskId', { max: 64 });
  const task = tasks.get(id);
  if (!task) throw new HttpError(404, '测速任务不存在');
  task.cancelled = true;
  for (const c of task.controllers) {
    try { c.abort(); } catch { /* ignore */ }
  }
  task.state = 'cancelled';
  return { id, state: task.state };
}

module.exports = [
  ['GET', '/api/speedtest/lines', lines],
  ['GET', '/api/speedtest/ping', ping],
  ['POST', '/api/speedtest/start', start],
  ['GET', '/api/speedtest/status', status],
  ['POST', '/api/speedtest/cancel', cancel],
];
