import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_ESCAPE_RE, '');
}

export function resolveAgyBinary(customPath = '') {
  const envPath = process.env.AGY_BIN || '';
  const candidates = [customPath, envPath].filter(Boolean);

  if (process.platform === 'win32') {
    candidates.push(path.join(os.homedir(), '.gemini', 'bin', 'agy.exe'));
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    }
    candidates.push(path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(
      path.join(os.homedir(), '.gemini', 'bin', 'agy'),
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
      '/usr/bin/agy',
    );
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function normalizePoolName(rawPool) {
  const s = String(rawPool || 'Unknown');
  if (/gemini/i.test(s)) return 'Gemini';
  if (/claude|gpt|third[-_\s]?party/i.test(s)) return 'Claude/GPT';
  return s;
}

function normalizeWindow(rawWindow) {
  const s = String(rawWindow || '');
  if (/five\s*hour|5\s*h|5-hour|rolling_5h/i.test(s)) return { shortWindow: '5h', zh: '5小时' };
  if (/weekly|week|7d|rolling_7d/i.test(s)) return { shortWindow: 'weekly', zh: '周限额' };
  return { shortWindow: s.toLowerCase() || 'window', zh: s || '限额' };
}

function normalizeResetAt(rawReset) {
  const s = String(rawReset || '').trim();
  if (!s || s.startsWith('1970-01-01')) return null;
  return s;
}

/**
 * Parse official `agy usage --json` output (Antigravity CLI v1.5.22+).
 * Preserves full floating-point `remaining_fraction` precision (0.01% sensitivity).
 */
export function parseUsageJsonOutput(stdout) {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return null;

  // Locate JSON envelope even if CLI prints preamble lines
  const startIdx = clean.indexOf('{');
  const endIdx = clean.lastIndexOf('}');
  if (startIdx < 0 || endIdx <= startIdx) return null;

  let parsed;
  try {
    parsed = JSON.parse(clean.slice(startIdx, endIdx + 1));
  } catch {
    return null;
  }

  const data = parsed?.data || parsed?.command?.data || parsed;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  if (groups.length === 0) return null;

  const items = [];
  for (const group of groups) {
    const poolName = group.name || group.id || group.description || 'unknown';
    const shortPool = normalizePoolName(poolName);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];

    for (const bucket of buckets) {
      const frac = Number(bucket.remaining_fraction ?? bucket.remainingFraction);
      if (!Number.isFinite(frac)) continue;

      const remaining = Number(Math.max(0, Math.min(100, frac * 100)).toFixed(4));
      const winRaw = bucket.window || bucket.limit_type || bucket.id || 'window';
      const { shortWindow, zh } = normalizeWindow(winRaw);
      const resetAt = normalizeResetAt(bucket.reset_time ?? bucket.resetTime);

      items.push({
        key: `${shortPool}::${shortWindow}`,
        pool: poolName,
        shortPool,
        window: bucket.name || winRaw,
        shortWindow,
        label: `${shortPool} (${zh})`,
        remaining,
        remainingFraction: Number(Math.max(0, Math.min(1, frac)).toFixed(6)),
        resetAt,
      });
    }
  }

  if (items.length === 0) return null;

  return {
    accountType: data.account_type || data.accountType || null,
    precision: 'float',
    items,
  };
}

/**
 * Fallback parser for legacy `agy usage` TSV text output (integer percentage).
 */
export function parseUsageTextOutput(stdout) {
  const items = [];
  const cleanText = stripAnsi(stdout);
  const lines = cleanText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parts = line.split('\t').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 3) {
      parts = line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    }
    if (parts.length < 3) continue;

    const pool = parts[0];
    const windowName = parts[1];
    const pctMatch = parts[2].match(/^(\d+(?:\.\d+)?)%$/);
    if (!pctMatch) continue;

    const remaining = Number(Number(pctMatch[1]).toFixed(4));
    const resetAt = normalizeResetAt(parts[3]);
    const shortPool = normalizePoolName(pool);
    const { shortWindow, zh } = normalizeWindow(windowName);

    items.push({
      key: `${shortPool}::${shortWindow}`,
      pool,
      shortPool,
      window: windowName,
      shortWindow,
      label: `${shortPool} (${zh})`,
      remaining,
      remainingFraction: Number((remaining / 100).toFixed(6)),
      resetAt,
    });
  }

  if (items.length === 0) return null;
  return {
    accountType: null,
    precision: 'integer',
    items,
  };
}

function execBinary(binary, args, timeoutMs = 45_000, homeDir = null) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;

    const env = { ...process.env };
    if (homeDir) {
      fs.mkdirSync(homeDir, { recursive: true });
      env.HOME = homeDir;
      env.USERPROFILE = homeDir;
    }
    if (process.platform !== 'win32' && !env.SSH_CONNECTION) {
      env.SSH_CONNECTION = '1';
    }

    try {
      child = spawn(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      });
    } catch (err) {
      reject(new Error(`Failed to spawn "${binary}": ${err.message}`));
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`"${binary} ${args.join(' ')}" timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`Cannot execute "${binary}": ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    });
  });
}

export class DemoQuotaSource {
  constructor() {
    this.state = {
      'Gemini::5h': 94.62,
      'Gemini::weekly': 82.15,
      'Claude/GPT::5h': 100.0,
      'Claude/GPT::weekly': 68.4,
    };
  }

  applyDrop(poolKey = 'Gemini::5h', deltaPct = 0.85) {
    if (this.state[poolKey] === undefined) return false;
    this.state[poolKey] = Number(Math.max(0, this.state[poolKey] - deltaPct).toFixed(4));
    return true;
  }

  snapshot() {
    const now = Date.now();
    return {
      ts: new Date(now).toISOString(),
      tsMs: now,
      source: 'demo-simulator',
      precision: 'float',
      accountType: 'Google AI Pro (Demo)',
      items: [
        {
          key: 'Gemini::5h',
          pool: 'Gemini Models',
          shortPool: 'Gemini',
          window: '5-hour',
          shortWindow: '5h',
          label: 'Gemini (5小时)',
          remaining: this.state['Gemini::5h'],
          remainingFraction: Number((this.state['Gemini::5h'] / 100).toFixed(6)),
          resetAt: new Date(now + 4 * 3600_000).toISOString(),
        },
        {
          key: 'Gemini::weekly',
          pool: 'Gemini Models',
          shortPool: 'Gemini',
          window: 'weekly',
          shortWindow: 'weekly',
          label: 'Gemini (周限额)',
          remaining: this.state['Gemini::weekly'],
          remainingFraction: Number((this.state['Gemini::weekly'] / 100).toFixed(6)),
          resetAt: new Date(now + 5 * 86400_000).toISOString(),
        },
        {
          key: 'Claude/GPT::5h',
          pool: 'Claude and GPT models',
          shortPool: 'Claude/GPT',
          window: '5-hour',
          shortWindow: '5h',
          label: 'Claude/GPT (5小时)',
          remaining: this.state['Claude/GPT::5h'],
          remainingFraction: Number((this.state['Claude/GPT::5h'] / 100).toFixed(6)),
          resetAt: null,
        },
        {
          key: 'Claude/GPT::weekly',
          pool: 'Claude and GPT models',
          shortPool: 'Claude/GPT',
          window: 'weekly',
          shortWindow: 'weekly',
          label: 'Claude/GPT (周限额)',
          remaining: this.state['Claude/GPT::weekly'],
          remainingFraction: Number((this.state['Claude/GPT::weekly'] / 100).toFixed(6)),
          resetAt: new Date(now + 3 * 86400_000).toISOString(),
        },
      ],
    };
  }
}

export async function fetchQuotaSnapshot({ agyPath = '', timeoutMs = 45_000, demoSource = null, homeDir = null } = {}) {
  if (demoSource) {
    return demoSource.snapshot();
  }

  const binary = resolveAgyBinary(agyPath);
  const now = Date.now();

  // 1. Prefer official `agy usage --json` (exact float remaining_fraction)
  const jsonRun = await execBinary(binary, ['usage', '--json'], timeoutMs, homeDir);
  if (jsonRun.code === 0) {
    const parsed = parseUsageJsonOutput(jsonRun.stdout);
    if (parsed) {
      return {
        ts: new Date(now).toISOString(),
        tsMs: now,
        source: `agy-cli-json:${binary}`,
        precision: parsed.precision,
        accountType: parsed.accountType,
        items: parsed.items,
      };
    }
  }

  // 2. Fallback to legacy `agy usage` TSV text output
  const textRun = await execBinary(binary, ['usage'], timeoutMs, homeDir);
  if (textRun.code !== 0) {
    const msg = stripAnsi(textRun.stderr).trim() || stripAnsi(textRun.stdout).trim() || `exit code ${textRun.code}`;
    throw new Error(`agy usage failed (${textRun.code}): ${msg}`);
  }

  const fallback = parseUsageTextOutput(textRun.stdout);
  if (!fallback) {
    throw new Error(`agy usage returned no parseable quota rows: ${stripAnsi(textRun.stdout).trim().slice(0, 200)}`);
  }

  return {
    ts: new Date(now).toISOString(),
    tsMs: now,
    source: `agy-cli-tsv:${binary}`,
    precision: fallback.precision,
    accountType: fallback.accountType,
    items: fallback.items,
  };
}
