import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sanitizeConfig } from '../server/config.js';
import { computeQuotaDrops, QuotaSentinelEngine } from '../server/engine.js';
import { DemoQuotaSource, parseUsageJsonOutput, parseUsageTextOutput } from '../server/fetcher.js';
import { createSentinelServer } from '../server/http-server.js';
import { SentinelStore } from '../server/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT = path.resolve(__dirname, '..', 'plugin', 'probe.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runProbeAsync(args, { input = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROBE_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

test('parseUsageJsonOutput preserves float remaining_fraction precision (0.01%) and parseUsageTextOutput falls back cleanly', () => {
  const jsonSample = JSON.stringify({
    command: 'usage',
    status: 'SUCCESS',
    data: {
      account_type: 'Google AI Pro',
      groups: [
        {
          id: 'gemini-models',
          description: 'Gemini Models',
          buckets: [
            { id: '5-hour', remaining_fraction: 0.8245, reset_time: '2026-12-18T06:00:00Z' },
            { id: 'weekly', remaining_fraction: 0.6412, reset_time: '2026-12-22T00:00:00Z' },
          ],
        },
        {
          id: 'third-party-models',
          description: 'Claude and GPT models',
          buckets: [
            { id: '5-hour', remaining_fraction: 1.0, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  });

  const parsed = parseUsageJsonOutput(jsonSample);
  assert.ok(parsed);
  assert.equal(parsed.precision, 'float');
  assert.equal(parsed.accountType, 'Google AI Pro');
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].remaining, 82.45);
  assert.equal(parsed.items[1].remaining, 64.12);
  assert.equal(parsed.items[2].resetAt, null);

  const tsv = 'Gemini Models\tFive Hour Limit Remaining\t91%\t2026-12-18T06:00:00Z\n';
  const fallback = parseUsageTextOutput(tsv);
  assert.equal(fallback.precision, 'integer');
  assert.equal(fallback.items[0].remaining, 91);

  // Real agy 1.6.0 `agy usage --json` envelope (`command.data.groups`)
  const realAgy160 = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9833298921585083, reset_time: '2026-12-23T16:58:22Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9800946116447449, reset_time: '2026-12-17T22:44:04Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  const parsedReal = parseUsageJsonOutput(realAgy160);
  assert.equal(parsedReal.precision, 'float');
  assert.equal(parsedReal.items.length, 4);
  assert.equal(parsedReal.items[0].key, 'Gemini::weekly');
  assert.equal(parsedReal.items[0].remaining, 98.333);
  assert.equal(parsedReal.items[1].key, 'Gemini::5h');
  assert.equal(parsedReal.items[1].remaining, 98.0095);
  assert.equal(parsedReal.items[2].key, 'Claude/GPT::weekly');
  assert.equal(parsedReal.items[2].remaining, 100);
});

test('computeQuotaDrops catches sub-1% float drops, filters noise, and catches post-reset consumption', () => {
  const prev = {
    ts: '2026-12-18T01:00:00Z',
    tsMs: Date.parse('2026-12-18T01:00:00Z'),
    items: [
      { key: 'Gemini::5h', label: 'Gemini (5小时)', shortPool: 'Gemini', shortWindow: '5h', remaining: 94.62, resetAt: '2026-12-18T05:00:00Z' },
      { key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 80.0, resetAt: '2026-12-22T00:00:00Z' },
    ],
  };
  const curr = {
    ts: '2026-12-18T01:01:00Z',
    tsMs: Date.parse('2026-12-18T01:01:00Z'),
    items: [
      { key: 'Gemini::5h', label: 'Gemini (5小时)', shortPool: 'Gemini', shortWindow: '5h', remaining: 94.15, resetAt: '2026-12-18T05:00:00Z' },
      { key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 79.99, resetAt: '2026-12-22T00:00:00Z' },
    ],
  };

  const drops = computeQuotaDrops(prev, curr, 0.05);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].key, 'Gemini::5h');
  assert.equal(drops[0].delta, 0.47);
  assert.equal(drops[0].afterReset, false);

  // Post-reset drop
  const afterReset = {
    ts: '2026-12-18T05:02:00Z',
    tsMs: Date.parse('2026-12-18T05:02:00Z'),
    items: [
      { key: 'Gemini::5h', label: 'Gemini (5小时)', shortPool: 'Gemini', shortWindow: '5h', remaining: 99.2, resetAt: '2026-12-18T10:02:00Z' },
      { key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 79.99, resetAt: '2026-12-22T00:00:00Z' },
    ],
  };
  const resetDrops = computeQuotaDrops(curr, afterReset, 0.05);
  assert.equal(resetDrops.length, 1);
  assert.equal(resetDrops[0].afterReset, true);
  assert.equal(resetDrops[0].delta, 0.8);

  // Monotonic low-water-mark prevents repeat false alarms on backend cache flapping (98.08 -> 97.83 -> 98.08 -> 97.83)
  const lwm = new Map();
  const s1 = { tsMs: 1000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 98.08, resetAt: '2026-12-23T16:58:22Z' }] };
  const s2 = { tsMs: 61000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 97.83, resetAt: '2026-12-23T16:58:22Z' }] };
  const s3 = { tsMs: 121000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 98.08, resetAt: '2026-12-23T16:58:22Z' }] };
  const s4 = { tsMs: 181000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 97.83, resetAt: '2026-12-23T16:58:22Z' }] };
  assert.equal(computeQuotaDrops(s1, s2, 0.05, lwm).length, 1);
  assert.equal(computeQuotaDrops(s2, s3, 0.05, lwm).length, 0);
  assert.equal(computeQuotaDrops(s3, s4, 0.05, lwm).length, 0);
});

test('end-to-end two-phase verification: hook self-use, weak-network spool replay, external confirmation alert, armed immediate alert & auth guards', async () => {
  const dir = makeTempDir('agy-sentinel-e2e-');
  const dbPath = path.join(dir, 'sentinel.db');
  const spoolPath = path.join(dir, 'spool.jsonl');
  const probeCfgPath = path.join(dir, 'probe.config.json');

  const store = new SentinelStore(dbPath);
  const demoSource = new DemoQuotaSource();
  const firedAlerts = [];

  let cfg = sanitizeConfig({
    host: '127.0.0.1',
    port: 0,
    pollIntervalSeconds: 60,
    dropThresholdPercent: 0.05,
    leaseTtlSeconds: 90,
    settlementGraceSeconds: 15,
    pendingConfirmSeconds: 1, // Fast 1s confirmation window for test
    armed: false,
  });

  const engine = new QuotaSentinelEngine({
    config: cfg,
    saveConfigFn: (next) => {
      cfg = sanitizeConfig(next);
      return cfg;
    },
    store,
    demoSource,
    dispatchAlertsFn: async (_notif, payload) => {
      firedAlerts.push(payload);
      return [{ channel: 'mock-global', ok: true }];
    },
  });

  const srv = createSentinelServer({ engine, store, host: '127.0.0.1', port: 0 });
  await srv.start();
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Establish initial baseline snapshot
    const baseline = await engine.checkNow({ trigger: 'baseline' });
    assert.equal(baseline.ok, true);
    assert.equal(baseline.drops.length, 0);

    // Write probe config pointing to test server
    fs.writeFileSync(
      probeCfgPath,
      JSON.stringify({ serverUrl: baseUrl, apiToken: cfg.apiToken, deviceId: 'roaming-laptop' }),
      'utf8',
    );

    // --- Scenario A: Real Antigravity PreInvocation hook -> self_use (ZERO alerts) ---
    const preRun = await runProbeAsync(['--sync'], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        modelName: 'gemini-4-neon',
      }),
      env: { AGY_SENTINEL_PROBE_CONFIG: probeCfgPath, AGY_SENTINEL_SPOOL_PATH: spoolPath },
    });
    assert.equal(preRun.status, 0);
    assert.deepEqual(JSON.parse(preRun.stdout.trim()), {});

    demoSource.applyDrop('Gemini::5h', 0.65);
    const selfRes = await engine.checkNow({ trigger: 'test-self' });
    assert.equal(selfRes.event.kind, 'self_use');
    assert.equal(selfRes.event.matchedDevice, 'roaming-laptop');
    assert.equal(firedAlerts.length, 0);

    // Real Antigravity Stop hook -> strict {"decision":"stop"} protojson output
    const stopRun = await runProbeAsync(['--sync'], {
      input: JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-1' }),
      env: { AGY_SENTINEL_PROBE_CONFIG: probeCfgPath, AGY_SENTINEL_SPOOL_PATH: spoolPath },
    });
    assert.equal(stopRun.status, 0);
    assert.deepEqual(JSON.parse(stopRun.stdout.trim()), { decision: 'stop' });

    // --- Scenario B: Offline spool queue + weak-network delayed replay cancels pending alert ---
    // Simulate offline laptop by pointing probe temporarily to closed port 1
    fs.writeFileSync(
      probeCfgPath,
      JSON.stringify({ serverUrl: 'http://127.0.0.1:1', apiToken: cfg.apiToken, deviceId: 'roaming-laptop' }),
      'utf8',
    );
    // Wait past settlement grace? Use injected snapshots shifted +60s into the future so prior Stop doesn't cover it
    const futureBaseMs = Date.now() + 60_000;
    const snapBeforeOffline = demoSource.snapshot();
    snapBeforeOffline.tsMs = futureBaseMs;
    snapBeforeOffline.ts = new Date(futureBaseMs).toISOString();
    await engine.checkNow({ trigger: 'shift-baseline', injectedSnapshot: snapBeforeOffline });

    // Laptop writes a heartbeat while offline at futureBaseMs + 10s
    fs.writeFileSync(
      spoolPath,
      JSON.stringify({
        deviceId: 'roaming-laptop',
        state: 'busy',
        eventTsMs: futureBaseMs + 10_000,
        hookEvent: 'PreInvocation',
        source: 'agy-hook',
        replayed: false,
      }) + '\n',
      'utf8',
    );

    // Server sees a drop at futureBaseMs + 20s with no heartbeat yet -> enters PENDING_VERIFY
    demoSource.applyDrop('Gemini::5h', 0.4);
    const snapAfterOffline = demoSource.snapshot();
    snapAfterOffline.tsMs = futureBaseMs + 20_000;
    snapAfterOffline.ts = new Date(futureBaseMs + 20_000).toISOString();
    const pendingRes = await engine.checkNow({ trigger: 'test-pending', injectedSnapshot: snapAfterOffline });
    assert.equal(pendingRes.event.kind, 'pending_verify');
    assert.equal(pendingRes.event.status, 'pending');
    assert.equal(firedAlerts.length, 0);

    // Laptop reconnects within 1s confirmation window and flushes spool!
    fs.writeFileSync(
      probeCfgPath,
      JSON.stringify({ serverUrl: baseUrl, apiToken: cfg.apiToken, deviceId: 'roaming-laptop' }),
      'utf8',
    );
    const flushRun = await runProbeAsync(['--flush-only'], {
      env: { AGY_SENTINEL_PROBE_CONFIG: probeCfgPath, AGY_SENTINEL_SPOOL_PATH: spoolPath },
    });
    assert.equal(flushRun.status, 0);
    const flushJson = JSON.parse(flushRun.stdout.trim());
    assert.equal(flushJson.ok, true);
    assert.equal(flushJson.flushed, 1);

    // Pending event must now be reconciled as self_use_delayed and NEVER fire an alert!
    const reconciledEv = store.getEventById(pendingRes.event.id);
    assert.equal(reconciledEv.kind, 'self_use_delayed');
    assert.equal(reconciledEv.status, 'resolved');
    assert.equal(firedAlerts.length, 0);

    // --- Scenario C: Genuine family-group external drop escalates after pendingConfirmSeconds -> FIRES GLOBAL ALERT ---
    const extBaseMs = futureBaseMs + 300_000;
    const snapExt0 = demoSource.snapshot();
    snapExt0.tsMs = extBaseMs;
    snapExt0.ts = new Date(extBaseMs).toISOString();
    await engine.checkNow({ trigger: 'ext-base', injectedSnapshot: snapExt0 });

    demoSource.applyDrop('Gemini::5h', 1.25);
    const snapExt1 = demoSource.snapshot();
    snapExt1.tsMs = extBaseMs + 30_000;
    snapExt1.ts = new Date(extBaseMs + 30_000).toISOString();
    const extPending = await engine.checkNow({ trigger: 'ext-drop', injectedSnapshot: snapExt1 });
    assert.equal(extPending.event.status, 'pending');
    assert.equal(firedAlerts.length, 0);

    // Wait 1.3s for the 1s pending confirmation timer to fire
    await new Promise((r) => setTimeout(r, 1300));
    const confirmedEv = store.getEventById(extPending.event.id);
    assert.equal(confirmedEv.kind, 'external_confirmed');
    assert.equal(confirmedEv.alerted, true);
    assert.equal(firedAlerts.length, 1);
    assert.match(firedAlerts[0].title, /家庭组他人消耗/);

    // --- Scenario D: Armed lock fires IMMEDIATE global alert ---
    const armRes = await fetch(`${baseUrl}/api/arm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiToken}` },
      body: JSON.stringify({ armed: true }),
    });
    assert.equal(armRes.status, 200);

    demoSource.applyDrop('Gemini::5h', 0.3);
    const snapArmed = demoSource.snapshot();
    snapArmed.tsMs = extBaseMs + 60_000;
    snapArmed.ts = new Date(extBaseMs + 60_000).toISOString();
    const armedRes = await engine.checkNow({ trigger: 'armed-drop', injectedSnapshot: snapArmed });
    assert.equal(armedRes.event.kind, 'armed_drop');
    assert.equal(armedRes.event.alerted, true);
    assert.equal(firedAlerts.length, 2);

    // --- Scenario E: Remote authentication & security guards ---
    const unauthRemote = await fetch(`${baseUrl}/api/summary`, {
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    });
    assert.equal(unauthRemote.status, 401);

    const authRemote = await fetch(`${baseUrl}/api/summary`, {
      headers: { 'X-Forwarded-For': '203.0.113.9', Authorization: `Bearer ${cfg.apiToken}` },
    });
    assert.equal(authRemote.status, 200);
    const summary = await authRemote.json();
    assert.equal(summary.armed, true);
    assert.ok(summary.ledger24h.pools['Gemini::5h'].selfPct >= 1.05);
    assert.ok(summary.ledger24h.pools['Gemini::5h'].externalPct >= 1.25);

    // Config endpoint strips sensitive fields
    const tamperRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiToken}` },
      body: JSON.stringify({ agyPath: 'C:\\evil.exe', apiToken: 'hacked', pollIntervalSeconds: 45 }),
    });
    assert.equal(tamperRes.status, 200);
    assert.equal(engine.config.agyPath, '');
    assert.notEqual(engine.config.apiToken, 'hacked');
    assert.equal(engine.config.pollIntervalSeconds, 45);
  } finally {
    engine.stop();
    await srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
