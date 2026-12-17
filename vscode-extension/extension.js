const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const EDITOR_HEARTBEAT_THROTTLE_MS = 20_000;
const PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'quota-sentinel-probe');

let statusBarItem = null;
let pollTimer = null;
let lastEditorBeatMs = 0;
let latestSummary = null;

function getSettings() {
  const cfg = vscode.workspace.getConfiguration('agyQuotaSentinel');
  return {
    serverUrl: String(cfg.get('serverUrl', 'http://127.0.0.1:8788')).trim().replace(/\/+$/, ''),
    apiToken: String(cfg.get('apiToken', '')).trim(),
    deviceId: String(cfg.get('deviceId', '')).trim() || os.hostname() || 'vscode-laptop',
    pollIntervalSeconds: Math.max(10, Number(cfg.get('pollIntervalSeconds', 30)) || 30),
    trackEditorActivity: Boolean(cfg.get('trackEditorActivity', true)),
  };
}

async function apiRequest(endpoint, method = 'GET', body = null) {
  const { serverUrl, apiToken } = getSettings();
  if (!serverUrl) throw new Error('未配置 serverUrl');

  const headers = { 'X-AGY-Sentinel': '1' };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  if (body) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${serverUrl}${endpoint}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '--';
  return Number.isInteger(n) ? `${n}%` : `${n.toFixed(2)}%`;
}

function renderStatusBar(summary, errMsg = null) {
  if (!statusBarItem) return;
  if (errMsg) {
    statusBarItem.text = '$(shield) AGY: 离线';
    statusBarItem.tooltip = `AGY Quota Sentinel 连接失败: ${errMsg}\n点击打开快捷菜单`;
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    return;
  }

  latestSummary = summary;
  const gemini5h = (summary.items || []).find((i) => i.shortPool === 'Gemini' && i.shortWindow === '5h') || summary.items?.[0];
  const pools = Object.values(summary.ledger24h?.pools || {});
  const primaryPool = pools.find((p) => p.key === gemini5h?.key) || pools[0];

  const remText = gemini5h ? fmtPct(gemini5h.remaining) : '--';
  const selfPct = primaryPool ? fmtPct(primaryPool.selfPct) : '0%';
  const extPct = primaryPool ? fmtPct((primaryPool.externalPct || 0) + (primaryPool.armedPct || 0)) : '0%';

  const icon = summary.armed ? '$(lock)' : '$(shield)';
  statusBarItem.text = `${icon} AGY ${remText} | 我 ${selfPct} · 他 ${extPct}`;

  const lines = [
    `AGY Quota Sentinel v2 (${summary.armed ? '🛡️ 离机锁定中' : '🟢 智能监控中'})`,
    '---',
    ...(summary.items || []).map((i) => `${i.label}: ${fmtPct(i.remaining)}`),
    '---',
    `近 24h 自用事件: ${summary.ledger24h?.selfEvents || 0} 次 | 外部事件: ${(summary.ledger24h?.externalEvents || 0) + (summary.ledger24h?.armedEvents || 0)} 次`,
    summary.pendingCount > 0 ? `⏳ 待确认弱网事件: ${summary.pendingCount} 条` : '',
    '点击切换离机锁定 / 测试全局警报 / 同步 Hook',
  ].filter(Boolean);

  statusBarItem.tooltip = lines.join('\n');

  const hasExternal = ((primaryPool?.externalPct || 0) + (primaryPool?.armedPct || 0)) > 0;
  if (summary.armed || hasExternal) {
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  } else {
    statusBarItem.backgroundColor = undefined;
  }
}

async function refreshSummary() {
  try {
    const data = await apiRequest('/api/summary', 'GET');
    renderStatusBar(data);
  } catch (err) {
    renderStatusBar(null, err.message);
  }
}

async function sendEditorHeartbeat(hookEvent = 'TextEdit') {
  const { deviceId, trackEditorActivity } = getSettings();
  if (!trackEditorActivity) return;
  const now = Date.now();
  if (now - lastEditorBeatMs < EDITOR_HEARTBEAT_THROTTLE_MS) return;
  lastEditorBeatMs = now;

  try {
    await apiRequest('/api/heartbeat', 'POST', {
      sentAtMs: now,
      events: [
        {
          deviceId,
          state: 'busy',
          eventTsMs: now,
          hookEvent,
          source: 'vscode-editor',
          replayed: false,
        },
      ],
    });
  } catch {
    // Non-fatal if server temporarily unreachable
  }
}

async function syncAntigravityHookPlugin() {
  const { serverUrl, apiToken, deviceId } = getSettings();
  const candidates = [
    path.join(__dirname, 'bundled-plugin'),
    path.resolve(__dirname, '..', 'plugin'),
  ];
  const bundledPluginDir = candidates.find((dir) => fs.existsSync(path.join(dir, 'probe.mjs')));
  if (!bundledPluginDir) {
    vscode.window.showErrorMessage('未找到内置探针文件 probe.mjs，请确认扩展目录完整。');
    return;
  }
  const probeSrc = path.join(bundledPluginDir, 'probe.mjs');
  const hooksSrc = path.join(bundledPluginDir, 'hooks.json');
  const manifestSrc = path.join(bundledPluginDir, 'plugin.json');

  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  fs.copyFileSync(manifestSrc, path.join(PLUGIN_DIR, 'plugin.json'));
  fs.copyFileSync(hooksSrc, path.join(PLUGIN_DIR, 'hooks.json'));
  fs.copyFileSync(probeSrc, path.join(PLUGIN_DIR, 'probe.mjs'));

  const cfgPayload = { serverUrl, apiToken, deviceId };
  fs.writeFileSync(path.join(PLUGIN_DIR, 'probe.config.json'), JSON.stringify(cfgPayload, null, 2) + '\n', 'utf8');

  vscode.window.showInformationMessage(
    `✅ 已同步 Antigravity 全局 Hook 插件到 ${PLUGIN_DIR}（设备名: ${deviceId}）`,
  );
}

function schedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  const { pollIntervalSeconds } = getSettings();
  pollTimer = setInterval(refreshSummary, pollIntervalSeconds * 1000);
}

function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'agyQuotaSentinel.quickMenu';
  statusBarItem.text = '$(shield) AGY: 连接中...';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('agyQuotaSentinel.quickMenu', async () => {
      const armed = Boolean(latestSummary?.armed);
      const choice = await vscode.window.showQuickPick(
        [
          { label: armed ? '🔓 解除离机锁定' : '🛡️ 开启离机锁定（离开电脑秒报警）', action: 'arm' },
          { label: '🔄 立即刷新常开主机额度', action: 'refresh' },
          { label: '🔔 触发一次全局警报测试', action: 'testAlert' },
          { label: '🔌 一键安装/同步 Antigravity 全局 Hook 插件', action: 'syncHook' },
          { label: '⚙️ 打开插件设置', action: 'settings' },
        ],
        { placeHolder: 'AGY Quota Sentinel 快捷操作' },
      );
      if (!choice) return;
      if (choice.action === 'arm') await vscode.commands.executeCommand('agyQuotaSentinel.toggleArm');
      else if (choice.action === 'refresh') await vscode.commands.executeCommand('agyQuotaSentinel.refreshNow');
      else if (choice.action === 'testAlert') await vscode.commands.executeCommand('agyQuotaSentinel.testGlobalAlert');
      else if (choice.action === 'syncHook') await vscode.commands.executeCommand('agyQuotaSentinel.syncAntigravityHook');
      else if (choice.action === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', 'agyQuotaSentinel');
    }),

    vscode.commands.registerCommand('agyQuotaSentinel.toggleArm', async () => {
      try {
        const nextArmed = !Boolean(latestSummary?.armed);
        await apiRequest('/api/arm', 'POST', { armed: nextArmed });
        vscode.window.showInformationMessage(nextArmed ? '🛡️ 已开启离机锁定' : '🔓 已解除离机锁定');
        await refreshSummary();
      } catch (err) {
        vscode.window.showErrorMessage(`切换离机锁定失败: ${err.message}`);
      }
    }),

    vscode.commands.registerCommand('agyQuotaSentinel.refreshNow', async () => {
      try {
        await apiRequest('/api/check', 'POST', {});
        await refreshSummary();
        vscode.window.showInformationMessage('🔄 已刷新最新额度');
      } catch (err) {
        vscode.window.showErrorMessage(`刷新失败: ${err.message}`);
      }
    }),

    vscode.commands.registerCommand('agyQuotaSentinel.testGlobalAlert', async () => {
      try {
        const res = await apiRequest('/api/test-alert', 'POST', {});
        const okCount = (res.results || []).filter((r) => r.ok).length;
        vscode.window.showInformationMessage(`🔔 已触发常开主机全局警报（成功通道: ${okCount}）`);
      } catch (err) {
        vscode.window.showErrorMessage(`触发警报失败: ${err.message}`);
      }
    }),

    vscode.commands.registerCommand('agyQuotaSentinel.syncAntigravityHook', syncAntigravityHookPlugin),

    // Track real code edits in VS Code so Tab autocomplete & Ctrl+I inline edits never trigger false alarms
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme === 'file' && e.contentChanges.length > 0) {
        sendEditorHeartbeat('TextEdit');
      }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agyQuotaSentinel')) {
        schedulePolling();
        refreshSummary();
      }
    }),
  );

  schedulePolling();
  refreshSummary();
}

function deactivate() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = { activate, deactivate };
