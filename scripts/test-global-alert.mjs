#!/usr/bin/env node
/**
 * Single-machine global alert verification script:
 * Tests Windows/macOS/Linux native global TopMost modal alert + OS Toast notification + sound.
 */
import { dispatchAlerts } from '../server/notifier.js';

const mode = process.argv[2] || 'all';
const timeStr = new Date().toLocaleString('zh-CN', { hour12: false });

const notifications = {
  modalDialog: mode === 'all' || mode === 'modal',
  toast: mode === 'all' || mode === 'toast',
  sound: true,
};

console.log(`[verify] Firing single-machine global alert (mode=${mode})...`);
const results = await dispatchAlerts(notifications, {
  title: '🚨 AGY Quota Sentinel · 单机全局警报实测',
  body: `测试场景：Gemini (5小时) 94.62% → 93.77% (-0.85%)\n验证时间：${timeStr}\n如果你看到了此系统级置顶弹窗 / 右下角通知，说明本机全局警报链路完全打通！`,
  event: { kind: 'test', ts: new Date().toISOString(), drops: [] },
});

console.log('[verify] Dispatch results:', JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
if (failed.length > 0) {
  console.error('[verify] Some channels failed:', failed);
  process.exit(1);
}
console.log('[verify] All enabled global alert channels succeeded.');
