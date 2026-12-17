#!/usr/bin/env node
/**
 * AGY Quota Sentinel - Zero-Latency Antigravity Lifecycle Hook Probe
 *
 * Strictly obeys Antigravity protojson hook contract:
 *  - PreInvocation / PostInvocation -> stdout: {}
 *  - Stop -> stdout: {"decision":"stop"}
 *
 * Immediately replies to stdout and spawns a detached micro-flusher so the agent loop
 * experiences 0ms network delay even on offline/unstable roaming Wi-Fi.
 * Failed heartbeats are queued in `spool.jsonl` and batch-replayed with clock-skew calibration.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MAX_SPOOL_ITEMS = 200;

export function resolveConfigPath() {
  const candidates = [
    process.env.AGY_SENTINEL_PROBE_CONFIG,
    path.join(__dirname, 'probe.config.json'),
    process.env.PLUGIN_DATA ? path.join(process.env.PLUGIN_DATA, 'probe.config.json') : null,
    path.join(os.homedir(), '.gemini', 'config', 'quota-sentinel-probe.json'),
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return path.join(__dirname, 'probe.config.json');
}

export function resolveSpoolPath(configPath) {
  if (process.env.AGY_SENTINEL_SPOOL_PATH) return process.env.AGY_SENTINEL_SPOOL_PATH;
  return path.join(path.dirname(configPath), 'spool.jsonl');
}

function loadProbeConfig() {
  const cfgPath = resolveConfigPath();
  let cfg = {};
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
      cfg = JSON.parse(raw);
    }
  } catch {
    // ignore malformed config
  }
  return {
    cfgPath,
    serverUrl: String(process.env.AGY_SENTINEL_URL || cfg.serverUrl || '').replace(/\/+$/, ''),
    apiToken: String(process.env.AGY_SENTINEL_TOKEN || cfg.apiToken || '').trim(),
    deviceId: String(process.env.AGY_SENTINEL_DEVICE_ID || cfg.deviceId || os.hostname() || 'work-laptop').trim(),
  };
}

function readSpool(spoolPath) {
  try {
    if (!fs.existsSync(spoolPath)) return [];
    const raw = fs.readFileSync(spoolPath, 'utf8').trim();
    if (!raw) return [];
    return raw
      .split(/\r?\n/)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeSpool(spoolPath, items) {
  try {
    fs.mkdirSync(path.dirname(spoolPath), { recursive: true });
    const trimmed = items.slice(-MAX_SPOOL_ITEMS);
    if (trimmed.length === 0) {
      fs.rmSync(spoolPath, { force: true });
      return;
    }
    const content = trimmed.map((it) => JSON.stringify(it)).join('\n') + '\n';
    const tmp = `${spoolPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, 'utf8');
    try {
      fs.renameSync(tmp, spoolPath);
    } catch {
      fs.copyFileSync(tmp, spoolPath);
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    // never fail agent loop on spool I/O issues
  }
}

export async function enqueueAndFlush(newEvent = null, { timeoutMs = 3500 } = {}) {
  const cfg = loadProbeConfig();
  const spoolPath = resolveSpoolPath(cfg.cfgPath);
  const existing = readSpool(spoolPath).map((ev) => ({ ...ev, replayed: true }));

  const batch = [...existing];
  if (newEvent) {
    batch.push({
      ...newEvent,
      deviceId: newEvent.deviceId || cfg.deviceId,
      replayed: false,
    });
  }

  if (batch.length === 0) return { ok: true, flushed: 0, queued: 0 };

  if (!cfg.serverUrl) {
    writeSpool(spoolPath, batch);
    return { ok: false, reason: 'missing_server_url', queued: batch.length };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      'Content-Type': 'application/json',
      'X-AGY-Sentinel': '1',
    };
    if (cfg.apiToken) {
      headers.Authorization = `Bearer ${cfg.apiToken}`;
    }

    const res = await fetch(`${cfg.serverUrl}/api/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sentAtMs: Date.now(),
        events: batch,
      }),
      signal: controller.signal,
    });

    if (res.ok) {
      writeSpool(spoolPath, []);
      return { ok: true, flushed: batch.length, queued: 0 };
    }
    writeSpool(spoolPath, batch);
    return { ok: false, status: res.status, queued: batch.length };
  } catch (err) {
    writeSpool(spoolPath, batch);
    return { ok: false, error: err.message, queued: batch.length };
  } finally {
    clearTimeout(timer);
  }
}

export function buildHookOutput(hookEventName) {
  if (hookEventName === 'Stop') {
    return { decision: 'stop' };
  }
  return {};
}

export function buildHeartbeatFromHookInput(input, nowMs = Date.now()) {
  const hookEvent = String(input?.hookEventName || 'PreInvocation');
  const state = hookEvent === 'Stop' ? 'idle' : 'busy';
  return {
    state,
    eventTsMs: nowMs,
    conversationId: input?.conversationId || null,
    modelName: input?.modelName || null,
    hookEvent,
    source: 'agy-hook',
  };
}

function readStdinSyncFast() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function runCli() {
  const args = process.argv.slice(2);

  // Detached background flusher path
  if (args[0] === '--flush-bg') {
    let payload = null;
    if (args[1]) {
      try {
        payload = JSON.parse(Buffer.from(args[1], 'base64').toString('utf8'));
      } catch {
        payload = null;
      }
    }
    await enqueueAndFlush(payload);
    process.exit(0);
  }

  // Standalone spool flush (e.g. triggered by VS Code extension on reconnect)
  if (args[0] === '--flush-only') {
    const res = await enqueueAndFlush(null);
    console.log(JSON.stringify(res));
    process.exit(0);
  }

  // Synchronous test mode (used by automated tests)
  if (args[0] === '--sync') {
    const input = readStdinSyncFast();
    const hb = buildHeartbeatFromHookInput(input);
    const out = buildHookOutput(hb.hookEvent);
    await enqueueAndFlush(hb);
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  }

  // Default: Antigravity Lifecycle Hook invocation (0ms non-blocking!)
  const input = readStdinSyncFast();
  const hb = buildHeartbeatFromHookInput(input);
  const out = buildHookOutput(hb.hookEvent);

  // Emit strict protojson output immediately so Antigravity never waits on network I/O
  process.stdout.write(JSON.stringify(out) + '\n');

  try {
    const encoded = Buffer.from(JSON.stringify(hb), 'utf8').toString('base64');
    const child = spawn(process.execPath, [__filename, '--flush-bg', encoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.unref();
  } catch {
    // Fail open: never block agent execution
  }
  process.exit(0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  runCli();
}
