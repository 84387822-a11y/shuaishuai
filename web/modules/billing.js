/**
 * 流量计费：按天统计本机实际流量，可设单价估算费用。
 * 数据由后端每 60s 采样 /proc/net/dev 差分落盘，本页只读展示 + 配置。
 */

import { action, api, badge, button, card, checkbox, el, input, note, spinner, stats, table, toast } from '../ui.js';

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(2) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

function barRow(label, bytes, maxBytes, color) {
  const pct = maxBytes > 0 ? Math.min(100, (bytes / maxBytes) * 100) : 0;
  return el('div', { class: 'billing-day' },
    el('span', { class: 'billing-day-label', text: label }),
    el('div', { class: 'meter' },
      el('i', { class: 'meter-fill', style: { width: pct.toFixed(1) + '%', background: color || 'var(--accent)' } })),
    el('span', { class: 'billing-day-val', text: fmtBytes(bytes) }));
}

export function billingTab() {
  const box = el('div', { style: { display: 'grid', gap: '14px' } });
  const out = el('div');
  const refreshBtn = button('刷新', () => action(refreshBtn, load), { variant: 'primary' });

  // 配置区
  const priceInput = input({ type: 'number', step: '0.01', min: 0, placeholder: '0.00', style: { width: '120px' } });
  const quotaInput = input({ type: 'number', step: '1', min: 0, placeholder: '0', style: { width: '120px' } });
  const saveBtn = button('保存配置', () => action(saveBtn, saveConfig), { variant: 'ghost' });
  const cfgInfo = el('span', { class: 'muted', style: { fontSize: '12px' } });
  const runState = el('span'); // 显示 运行中/已停止

  // 总开关：关闭时后端停掉采样定时器（真正省资源），已累计数据保留
  let enabled = true;
  const enableSwitch = checkbox('启用流量计费', enabled, async (v) => {
    enabled = v;
    try {
      const r = await api('/api/billing/enable', { enabled: v });
      toast(v ? '流量计费已开启' : '流量计费已关闭', 'ok');
      renderRunState(r.running);
    } catch (err) {
      enabled = !v; // 失败回滚
      enableSwitch.value = !v;
      toast(err.message || '切换失败', 'error');
    }
  });

  function renderRunState(running) {
    runState.replaceChildren(
      el('span', { class: running ? 'badge badge-ok' : 'badge badge-warn', text: running ? '● 采样运行中' : '● 已停止' }));
  }

  box.append(
    card('计费配置', '',
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '8px' } },
        enableSwitch,
        runState,
        el('span', { class: 'muted', style: { fontSize: '11px' }, text: '关闭后停止后台定时采样（省资源），已累计数据保留；重新打开继续统计。' })),
      el('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
        el('label', { class: 'field-label', text: '单价(元/GB)' }), priceInput,
        el('label', { class: 'field-label', text: '免费额度(GB)' }), quotaInput,
        saveBtn),
      el('p', { class: 'muted', style: { fontSize: '12px', margin: '8px 0 0' },
        text: '单价 0 = 不计价；免费额度 0 = 不限量（超出部分才按单价计费）。' }),
      cfgInfo),
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } }, refreshBtn),
    out
  );

  async function load() {
    out.replaceChildren(spinner('正在读取计费数据…'));
    try {
      const d = await api('/api/billing');
      if (!d) throw new Error('无返回');

      enabled = d.config.enabled !== false;
      enableSwitch.value = enabled;
      renderRunState(Boolean(d.config.running));

      priceInput.value = d.config.pricePerGB;
      quotaInput.value = d.config.quotaGB || 0;

      const month = d.month || {};
      const cost = d.cost || {};
      const maxB = Math.max(1, ...(d.daily || []).map((x) => x.total));

      // 今日用量按 GB/MB 自适应，但统一保留两位小数（否则会显示 1002.19170761108 这种长浮点）
      const todayBytes = (d.today && d.today.total) || 0;
      const todayGb = todayBytes / 1024 ** 3;
      const todayInGb = todayGb >= 1;
      const todayValue = (todayInGb ? todayGb : todayBytes / 1024 ** 2).toFixed(2);

      const costLine = d.config.pricePerGB > 0
        ? stats([
            { label: '本月用量', value: Number(month.gb ?? 0).toFixed(2), sub: 'GB' },
            { label: '本月费用', value: Number(cost.cost ?? 0).toFixed(2), sub: '元' },
            { label: '计费量', value: Number(cost.billableGB ?? 0).toFixed(2), sub: 'GB' },
            { label: '免费额度', value: String(d.config.quotaGB || '不限'), sub: 'GB' },
          ])
        : stats([
            { label: '本月用量', value: Number(month.gb ?? 0).toFixed(2), sub: 'GB' },
            { label: '今日', value: todayValue, sub: todayInGb ? 'GB' : 'MB' },
            { label: '计费单价', value: '未设置', sub: '元/GB' },
            { label: '统计至', value: d.period ? d.period.to : '-', sub: '' },
          ]);

      const rows = (d.daily || []).slice().reverse().map((x) => ({
        day: x.day,
        down: fmtBytes(x.rx),
        up: fmtBytes(x.tx),
        total: fmtBytes(x.total),
      }));

      cfgInfo.textContent = `统计窗口：${d.period ? d.period.from : '-'} ~ ${d.period ? d.period.to : '-'} · 已采样日至 ${d.lastSampleAt ? new Date(d.lastSampleAt).toLocaleString() : '-'}`;

      // 采样状态说明：刚开启时必然是 0，必须让用户知道「在建立基准，稍后才有数据」
      const sp = d.sampling || {};
      let sampleHint = null;
      if (!enabled) {
        sampleHint = note('计费已关闭，后台不采样（省资源）。勾选上方开关并保存后才会开始统计。', 'info');
      } else if (sp.lastError) {
        sampleHint = note('采样异常：' + sp.lastError, 'warn');
      } else if (!sp.rounds) {
        sampleHint = note('已开启，正在建立采样基准：后台每 ' + (sp.intervalSec || 60) + ' 秒读一次流量计数器，约 1 分钟后开始出现数据。', 'info');
      } else if (!sp.samplesWithTraffic) {
        sampleHint = note(`已采样 ${sp.rounds} 次，但这段时间网卡没有流量（设备空闲时属正常）。`, 'info');
      } else {
        sampleHint = note(`采样正常：已累计 ${sp.samplesWithTraffic} 次有效增量，最近一次 ${sp.intervalSec || 60} 秒内新增 ${fmtBytes(sp.lastDeltaBytes || 0)}。`, 'ok');
      }

      out.replaceChildren(
        month && month.gb !== undefined ? costLine : null,
        sampleHint,
        el('div', { class: 'billing-quota', style: { display: 'grid', gap: '8px' } },
          ...(d.daily || []).map((x) => ({
            label: x.day.replace(/^\d{4}-/, ''),
            bytes: x.total,
            max: maxB,
            color: x.day === (d.period && d.period.to) ? 'var(--ok)' : 'var(--accent)'
          })).map((r) => barRow(r.label, r.bytes, r.max, r.color))
        ),
        table(
          [
            { label: '日期', key: 'day' },
            { label: '上行', key: 'up' },
            { label: '下行', key: 'down' },
            { label: '合计', key: 'total' },
          ],
          rows,
          { empty: '暂无数据（服务运行后每 60 秒采样一次）' }
        )
      );
    } catch (err) {
      out.replaceChildren(note('读取失败：' + (err.message || err), 'error'));
    }
  }

  async function saveConfig() {
    const price = Number(priceInput.value || 0);
    const quota = Number(quotaInput.value || 0);
    try {
      const r = await api('/api/billing/config', { pricePerGB: price, quotaGB: quota });
      toast('计费配置已保存', 'ok');
      cfgInfo.textContent = `当前单价 ${r.pricePerGB} 元/GB · 免费额度 ${r.quotaGB || '不限'} GB`;
      load();
    } catch (err) {
      toast('保存失败：' + (err.message || err), 'error');
    }
  }

  load();
  return box;
}
