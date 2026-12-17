import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 8788,
  apiToken: '',
  pollIntervalSeconds: 60,
  dropThresholdPercent: 0.05,
  leaseTtlSeconds: 90,
  settlementGraceSeconds: 15,
  pendingConfirmSeconds: 45,
  armed: false,
  agyPath: '',
  notifications: {
    toast: true,
    modalDialog: true,
    sound: true,
    discordWebhook: '',
    barkUrl: '',
    serverChanKey: '',
    feishuWebhook: '',
    dingtalkWebhook: '',
    telegramBotToken: '',
    telegramChatId: '',
    customWebhook: '',
  },
};

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloat(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(max, Math.max(min, n)).toFixed(4));
}

export function generateApiToken() {
  return `ags_${crypto.randomBytes(24).toString('hex')}`;
}

export function writeJsonAtomicSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

export function sanitizeConfig(raw = {}) {
  const notif = raw.notifications && typeof raw.notifications === 'object' ? raw.notifications : {};
  const hostStr = String(raw.host || DEFAULT_CONFIG.host).trim() || DEFAULT_CONFIG.host;
  const apiToken = String(raw.apiToken || '').trim() || generateApiToken();

  return {
    host: hostStr,
    port: clampInt(raw.port, 1024, 65535, DEFAULT_CONFIG.port),
    apiToken,
    pollIntervalSeconds: clampInt(raw.pollIntervalSeconds, 15, 3600, DEFAULT_CONFIG.pollIntervalSeconds),
    dropThresholdPercent: clampFloat(raw.dropThresholdPercent, 0.01, 100, DEFAULT_CONFIG.dropThresholdPercent),
    leaseTtlSeconds: clampInt(raw.leaseTtlSeconds, 15, 600, DEFAULT_CONFIG.leaseTtlSeconds),
    settlementGraceSeconds: clampInt(raw.settlementGraceSeconds, 0, 120, DEFAULT_CONFIG.settlementGraceSeconds),
    pendingConfirmSeconds: clampInt(raw.pendingConfirmSeconds, 0, 300, DEFAULT_CONFIG.pendingConfirmSeconds),
    armed: Boolean(raw.armed),
    agyPath: String(raw.agyPath || '').trim(),
    notifications: {
      toast: notif.toast !== undefined ? Boolean(notif.toast) : DEFAULT_CONFIG.notifications.toast,
      modalDialog: notif.modalDialog !== undefined ? Boolean(notif.modalDialog) : DEFAULT_CONFIG.notifications.modalDialog,
      sound: notif.sound !== undefined ? Boolean(notif.sound) : DEFAULT_CONFIG.notifications.sound,
      discordWebhook: String(notif.discordWebhook || '').trim(),
      barkUrl: String(notif.barkUrl || '').trim(),
      serverChanKey: String(notif.serverChanKey || '').trim(),
      feishuWebhook: String(notif.feishuWebhook || '').trim(),
      dingtalkWebhook: String(notif.dingtalkWebhook || '').trim(),
      telegramBotToken: String(notif.telegramBotToken || '').trim(),
      telegramChatId: String(notif.telegramChatId || '').trim(),
      customWebhook: String(notif.customWebhook || '').trim(),
    },
  };
}

export function loadConfig(configPath) {
  let exists = false;
  let parsed = null;
  try {
    if (fs.existsSync(configPath)) {
      exists = true;
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch (err) {
    console.warn(`[config] Failed to read ${configPath}, regenerating defaults:`, err.message);
  }
  const cfg = sanitizeConfig(parsed || DEFAULT_CONFIG);
  if (!exists || !parsed?.apiToken) {
    saveConfig(configPath, cfg);
  }
  return cfg;
}

export function saveConfig(configPath, config) {
  const clean = sanitizeConfig(config);
  writeJsonAtomicSync(configPath, clean);
  return clean;
}
