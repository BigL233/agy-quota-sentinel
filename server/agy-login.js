import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import process from 'node:process';
import { resolveAgyBinary, stripAnsi } from './fetcher.js';

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const URL_WAIT_TIMEOUT_MS = 18_000;
const COMPLETE_WAIT_TIMEOUT_MS = 25_000;

function buildAgyEnv(homeDir) {
  const env = { ...process.env };
  if (homeDir) {
    fs.mkdirSync(homeDir, { recursive: true });
    env.HOME = homeDir;
    env.USERPROFILE = homeDir;
  }
  // Ensure headless Linux uses file-backed token storage consistently with systemd
  if (process.platform !== 'win32' && !env.SSH_CONNECTION) {
    env.SSH_CONNECTION = '1';
  }
  return env;
}

/**
 * Manages interactive `agy login --no-browser` OAuth sessions per user so any member
 * can bind their own Google Antigravity account directly from the web UI.
 */
export class AgyLoginBroker {
  constructor({ agyPath = '' } = {}) {
    this.agyPath = agyPath;
    this.sessions = new Map(); // userId -> session
  }

  cancelUserSession(userId) {
    const existing = this.sessions.get(userId);
    if (!existing) return;
    clearTimeout(existing.expireTimer);
    try {
      existing.child.kill();
    } catch {
      // ignore
    }
    this.sessions.delete(userId);
  }

  stopAll() {
    for (const userId of [...this.sessions.keys()]) {
      this.cancelUserSession(userId);
    }
  }

  async checkLoginStatus(homeDir) {
    const binary = resolveAgyBinary(this.agyPath);
    const env = buildAgyEnv(homeDir);
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let child;
      try {
        child = spawn(binary, ['login', '--status'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        });
      } catch (err) {
        resolve({ signedIn: false, detail: err.message });
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        resolve({ signedIn: false, detail: 'status check timed out' });
      }, 15_000);
      timer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({ signedIn: false, detail: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const cleanOut = stripAnsi(stdout).trim();
        const cleanErr = stripAnsi(stderr).trim();
        resolve({
          signedIn: code === 0,
          detail: cleanOut || cleanErr || (code === 0 ? 'Signed in' : 'Not signed in'),
        });
      });
    });
  }

  async logoutUser(homeDir) {
    const binary = resolveAgyBinary(this.agyPath);
    const env = buildAgyEnv(homeDir);
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let child;
      try {
        child = spawn(binary, ['logout'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        });
      } catch (err) {
        resolve({ ok: false, error: err.message });
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        resolve({ ok: false, error: 'logout timed out' });
      }, 15_000);
      timer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve({
          ok: code === 0,
          message: stripAnsi(stdout || stderr).trim() || (code === 0 ? '已退出登录' : `exit ${code}`),
        });
      });
    });
  }

  /**
   * Starts `agy login --no-browser` in the user's isolated HOME directory and resolves
   * with the official Google OAuth authorization URL.
   */
  startLogin(userId, homeDir) {
    this.cancelUserSession(userId);
    const binary = resolveAgyBinary(this.agyPath);
    const env = buildAgyEnv(homeDir);
    const sessionId = crypto.randomUUID();

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(binary, ['login', '--no-browser'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        });
      } catch (err) {
        reject(new Error(`无法启动 agy CLI: ${err.message}`));
        return;
      }

      const session = {
        sessionId,
        userId,
        homeDir,
        child,
        buffer: '',
        authUrl: null,
        done: false,
        exitCode: null,
        onChunkListeners: [],
        onCloseListeners: [],
        expireTimer: setTimeout(() => {
          this.cancelUserSession(userId);
        }, LOGIN_TIMEOUT_MS),
      };
      session.expireTimer.unref?.();
      this.sessions.set(userId, session);

      let settled = false;
      const urlTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.cancelUserSession(userId);
        reject(new Error(`等待 Google 登录链接超时。输出: ${stripAnsi(session.buffer).trim().slice(0, 200)}`));
      }, URL_WAIT_TIMEOUT_MS);
      urlTimer.unref?.();

      const handleData = (chunk) => {
        const clean = stripAnsi(chunk);
        session.buffer += clean;
        for (const fn of session.onChunkListeners) fn(clean);

        if (!settled) {
          const m = session.buffer.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/);
          if (m) {
            settled = true;
            clearTimeout(urlTimer);
            session.authUrl = m[0];
            resolve({ sessionId, authUrl: m[0] });
          }
        }
      };

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', handleData);
      child.stderr.on('data', handleData);

      child.on('error', (err) => {
        clearTimeout(urlTimer);
        session.done = true;
        this.sessions.delete(userId);
        if (!settled) {
          settled = true;
          reject(new Error(`启动 agy login 失败: ${err.message}`));
        }
      });

      child.on('close', (code) => {
        clearTimeout(urlTimer);
        session.done = true;
        session.exitCode = code;
        clearTimeout(session.expireTimer);
        if (this.sessions.get(userId)?.sessionId === sessionId) {
          this.sessions.delete(userId);
        }
        for (const fn of session.onCloseListeners) fn(code, session.buffer);
        if (!settled) {
          settled = true;
          reject(new Error(`agy login 提前退出 (${code}): ${stripAnsi(session.buffer).trim().slice(0, 200)}`));
        }
      });
    });
  }

  /**
   * Feeds the user-pasted authorization code (or full callback URL) to the pending
   * `agy login --no-browser` process and waits for sign-in confirmation.
   */
  completeLogin(userId, codeOrUrl) {
    const session = this.sessions.get(userId);
    if (!session || session.done) {
      return Promise.reject(new Error('登录会话已过期或不存在，请重新点击「生成 Google 登录链接」'));
    }

    const trimmed = String(codeOrUrl || '').trim();
    if (!trimmed) {
      return Promise.reject(new Error('请输入授权码或回调链接'));
    }

    const startLen = session.buffer.length;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const delta = stripAnsi(session.buffer.slice(startLen)).trim();
        this.cancelUserSession(userId);
        reject(new Error(`验证授权码超时，请重试。输出: ${delta.slice(0, 200)}`));
      }, COMPLETE_WAIT_TIMEOUT_MS);
      timer.unref?.();

      const finishIfSignedIn = () => {
        if (settled) return;
        const delta = stripAnsi(session.buffer.slice(startLen)).trim();
        if (/Signed in as\s+/i.test(delta)) {
          settled = true;
          clearTimeout(timer);
          const line = delta.split(/\r?\n/).find((l) => /Signed in as/i.test(l)) || delta;
          resolve({ ok: true, message: line.trim() });
        }
      };

      session.onChunkListeners.push(() => finishIfSignedIn());
      session.onCloseListeners.push((code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const delta = stripAnsi(session.buffer.slice(startLen)).trim();
        if (code === 0 || /Signed in as/i.test(delta)) {
          const line = delta.split(/\r?\n/).find((l) => /Signed in as/i.test(l)) || delta || '登录成功';
          resolve({ ok: true, message: line.trim() });
        } else {
          reject(new Error(delta || `登录失败 (exit ${code})`));
        }
      });

      try {
        session.child.stdin.write(trimmed + '\n');
        session.child.stdin.end();
      } catch (err) {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error(`写入授权码失败: ${err.message}`));
        }
      }
    });
  }
}
