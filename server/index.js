#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from './config.js';
import { QuotaSentinelEngine } from './engine.js';
import { DemoQuotaSource } from './fetcher.js';
import { createSentinelServer } from './http-server.js';
import { SentinelStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');

function parseArgs(argv) {
  const args = {
    demo: process.env.AGY_SENTINEL_DEMO === '1',
    open: false,
    port: null,
    host: null,
    testAlert: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--demo') args.demo = true;
    if (argv[i] === '--open') args.open = true;
    if (argv[i] === '--test-alert') args.testAlert = true;
    if (argv[i] === '--port' && argv[i + 1]) {
      args.port = Number(argv[i + 1]);
      i += 1;
    }
    if (argv[i] === '--host' && argv[i + 1]) {
      args.host = String(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true, detached: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    }
  } catch {
    // ignore headless failures
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(CONFIG_PATH);
  const host = args.host || process.env.HOST || config.host || '127.0.0.1';
  const port = args.port || Number(process.env.PORT) || config.port || 8788;

  const dbFile = args.demo ? 'sentinel.demo.db' : 'sentinel.db';
  const dbPath = path.join(ROOT_DIR, 'data', dbFile);
  const store = new SentinelStore(dbPath);
  const demoSource = args.demo ? new DemoQuotaSource() : null;

  const engine = new QuotaSentinelEngine({
    config,
    saveConfigFn: (next) => saveConfig(CONFIG_PATH, next),
    store,
    demoSource,
  });

  if (args.testAlert) {
    const res = await engine.sendTestAlert();
    console.log('[test-alert]', JSON.stringify(res, null, 2));
    store.close();
    process.exit(0);
  }

  const httpServer = createSentinelServer({ engine, store, host, port });
  await httpServer.start();
  engine.start();

  const localUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  console.log('======================================================');
  console.log('  🛡️ AGY Quota Sentinel v2.0 (双机高精度额度哨兵) 已启动');
  console.log(`  控制台地址:   ${localUrl}`);
  console.log(`  监听地址:     ${host}:${port}`);
  console.log(`  探针密钥:     ${config.apiToken}`);
  console.log(`  轮询间隔:     每 ${config.pollIntervalSeconds} 秒 (阈值 ${config.dropThresholdPercent}%)`);
  console.log(`  弱网确认窗:   ${config.pendingConfirmSeconds} 秒 | 结算缓冲: ${config.settlementGraceSeconds} 秒`);
  console.log(`  运行模式:     ${args.demo ? 'DEMO 模拟模式 (独立 SQLite)' : '实时监控 (agy usage --json)'}`);
  console.log('======================================================');

  if (args.open) {
    openBrowser(localUrl);
  }

  const shutdown = async () => {
    console.log('\n正在停止 AGY Quota Sentinel...');
    engine.stop();
    await httpServer.close();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
