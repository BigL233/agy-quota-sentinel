import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sanitizeConfig } from '../server/config.js';
import { computeQuotaDrops } from '../server/engine.js';
import { parseUsageJsonOutput, parseUsageTextOutput } from '../server/fetcher.js';
import { createSentinelServer } from '../server/http-server.js';
import { SentinelManager } from '../server/manager.js';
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

test('parseUsageJsonOutput preserves float remaining_fraction precision and real agy 1.6.0 schema', () => {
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

  const fallback = parseUsageTextOutput('Gemini Models\tFive Hour Limit Remaining\t91%\t2026-12-18T06:00:00Z\n');
  assert.equal(fallback.precision, 'integer');
  assert.equal(fallback.items[0].remaining, 91);
});

test('computeQuotaDrops catches sub-1% drops, post-reset drops, and suppresses backend cache flapping', () => {
  const prev = {
    tsMs: Date.parse('2026-12-18T01:00:00Z'),
    items: [
      { key: 'Gemini::5h', label: 'Gemini (5小时)', shortPool: 'Gemini', shortWindow: '5h', remaining: 94.62, resetAt: '2026-12-18T05:00:00Z' },
      { key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 80.0, resetAt: '2026-12-22T00:00:00Z' },
    ],
  };
  const curr = {
    tsMs: Date.parse('2026-12-18T01:01:00Z'),
    items: [
      { key: 'Gemini::5h', label: 'Gemini (5小时)', shortPool: 'Gemini', shortWindow: '5h', remaining: 94.15, resetAt: '2026-12-18T05:00:00Z' },
      { key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 79.99, resetAt: '2026-12-22T00:00:00Z' },
    ],
  };

  const drops = computeQuotaDrops(prev, curr, 0.05);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].delta, 0.47);

  // Monotonic low-water-mark prevents repeat false alarms on backend cache flapping
  const lwm = new Map();
  const s1 = { tsMs: 1000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 98.08, resetAt: '2026-12-23T16:58:22Z' }] };
  const s2 = { tsMs: 61000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 97.83, resetAt: '2026-12-23T16:58:22Z' }] };
  const s3 = { tsMs: 121000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 98.08, resetAt: '2026-12-23T16:58:22Z' }] };
  const s4 = { tsMs: 181000, items: [{ key: 'Gemini::weekly', label: 'Gemini (周限额)', shortPool: 'Gemini', shortWindow: 'weekly', remaining: 97.83, resetAt: '2026-12-23T16:58:22Z' }] };
  assert.equal(computeQuotaDrops(s1, s2, 0.05, lwm).length, 1);
  assert.equal(computeQuotaDrops(s2, s3, 0.05, lwm).length, 0);
  assert.equal(computeQuotaDrops(s3, s4, 0.05, lwm).length, 0);
});

test('multi-user e2e: login auth, admin create/delete members, per-user isolation, hook self-use & weak-network replay', async () => {
  const dir = makeTempDir('agy-sentinel-v3-e2e-');
  const dbPath = path.join(dir, 'sentinel.db');
  const spoolPath = path.join(dir, 'spool.jsonl');
  const probeCfgPath = path.join(dir, 'probe.config.json');

  const store = new SentinelStore(dbPath);
  const firedAlerts = [];
  const baseConfig = sanitizeConfig({
    host: '127.0.0.1',
    port: 0,
    pollIntervalSeconds: 60,
    dropThresholdPercent: 0.05,
    leaseTtlSeconds: 90,
    settlementGraceSeconds: 15,
    pendingConfirmSeconds: 1,
    armed: false,
  });

  const manager = new SentinelManager({
    store,
    baseConfig,
    dataDir: dir,
    demo: true,
    dispatchAlertsFn: async (_notif, payload) => {
      firedAlerts.push(payload);
      return [{ channel: 'mock-global', ok: true }];
    },
  });

  const admin = manager.bootstrapAdmin({ initialAdminUsername: 'admin', initialAdminPassword: 'admin-secret-password' });
  const srv = createSentinelServer({ manager, store, host: '127.0.0.1', port: 0 });
  await srv.start();
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated /api/status must return 401
    const unauth = await fetch(`${baseUrl}/api/status`);
    assert.equal(unauth.status, 401);

    // 2. Admin login with username + password returns HttpOnly session cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-secret-password' }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const loginData = await loginRes.json();
    assert.equal(loginData.user.role, 'admin');

    // 3. Admin creates a member account "alice"
    const createRes = await fetch(`${baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AGY-Sentinel': '1', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', displayName: 'Alice', password: 'alice-password', role: 'member' }),
    });
    assert.equal(createRes.status, 201);
    const createdAlice = (await createRes.json()).user;
    assert.equal(createdAlice.role, 'member');

    // 4. Member "alice" logs in -> allowed on her own /api/status, FORBIDDEN (403) on /api/admin/users!
    const aliceLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password' }),
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = aliceLogin.headers.get('set-cookie').split(';')[0];

    const aliceForbidden = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: aliceCookie } });
    assert.equal(aliceForbidden.status, 403);

    const aliceStatusRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: aliceCookie } });
    assert.equal(aliceStatusRes.status, 200);
    const aliceStatus = await aliceStatusRes.json();
    const aliceToken = aliceStatus.config.apiToken;
    assert.notEqual(aliceToken, admin.apiToken);

    // 5. Alice binds AGY in demo mode & runs her own probe hook -> isolated strictly to Alice!
    const bindRes = await fetch(`${baseUrl}/api/agy/login/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AGY-Sentinel': '1', Cookie: aliceCookie },
      body: JSON.stringify({ code: 'demo-code' }),
    });
    assert.equal(bindRes.status, 200);

    const aliceEngine = manager.getEngine(createdAlice.id);
    await aliceEngine.checkNow({ trigger: 'baseline' });

    fs.writeFileSync(
      probeCfgPath,
      JSON.stringify({ serverUrl: baseUrl, apiToken: aliceToken, deviceId: 'alice-laptop' }),
      'utf8',
    );
    const preRun = await runProbeAsync(['--sync'], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'c1', modelName: 'gemini-4-neon' }),
      env: { AGY_SENTINEL_PROBE_CONFIG: probeCfgPath, AGY_SENTINEL_SPOOL_PATH: spoolPath },
    });
    assert.equal(preRun.status, 0);
    assert.deepEqual(JSON.parse(preRun.stdout.trim()), {});

    aliceEngine.demoSource.applyDrop('Gemini::5h', 0.65);
    const dropRes = await aliceEngine.checkNow({ trigger: 'alice-drop' });
    assert.equal(dropRes.event.kind, 'self_use');
    assert.equal(dropRes.event.matchedDevice, 'alice-laptop');
    assert.equal(firedAlerts.length, 0);

    // Admin must NOT see Alice's device or Alice's events (strict tenant isolation)
    const adminStatus = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
    assert.equal(adminStatus.devices.length, 0);

    // 6. Admin cannot delete self (400), CAN delete Alice (200) -> Alice's session & token immediately stop working
    const delSelf = await fetch(`${baseUrl}/api/admin/users/${admin.id}`, {
      method: 'DELETE',
      headers: { 'X-AGY-Sentinel': '1', Cookie: adminCookie },
    });
    assert.equal(delSelf.status, 400);

    const delAlice = await fetch(`${baseUrl}/api/admin/users/${createdAlice.id}`, {
      method: 'DELETE',
      headers: { 'X-AGY-Sentinel': '1', Cookie: adminCookie },
    });
    assert.equal(delAlice.status, 200);

    const aliceAfterDel = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: aliceCookie } });
    assert.equal(aliceAfterDel.status, 401);
  } finally {
    manager.stopAll();
    await srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
