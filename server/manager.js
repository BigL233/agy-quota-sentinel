import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { AgyLoginBroker } from './agy-login.js';
import { generateRandomPassword } from './auth.js';
import { QuotaSentinelEngine } from './engine.js';
import { DemoQuotaSource } from './fetcher.js';
import { DEFAULT_USER_ID } from './store.js';

export class SentinelManager {
  constructor({
    store,
    baseConfig,
    dataDir,
    demo = false,
    dispatchAlertsFn = undefined,
    fetchSnapshotFn = undefined,
  }) {
    this.store = store;
    this.baseConfig = baseConfig;
    this.dataDir = dataDir;
    this.demo = demo;
    this.dispatchAlertsFn = dispatchAlertsFn;
    this.fetchSnapshotFn = fetchSnapshotFn;
    this.engines = new Map(); // userId -> QuotaSentinelEngine
    this.loginBroker = new AgyLoginBroker({ agyPath: baseConfig.agyPath });
    this.initialAdminPassword = null;
  }

  /**
   * Ensures at least one admin user exists. On first upgrade from v2, preserves
   * baseConfig.apiToken and system HOME so existing admin AGY login & laptop probes work seamlessly.
   */
  bootstrapAdmin({ initialAdminUsername = 'admin', initialAdminPassword = '' } = {}) {
    const users = this.store.listUsers();
    let admin = users.find((u) => u.role === 'admin');
    if (!admin) {
      const pwd = initialAdminPassword || process.env.ADMIN_PASSWORD || generateRandomPassword();
      const homeDir = os.homedir();
      admin = this.store.createUser({
        id: DEFAULT_USER_ID,
        username: initialAdminUsername,
        displayName: '管理员',
        password: pwd,
        role: 'admin',
        agyHomeDir: homeDir,
        apiToken: this.baseConfig.apiToken,
        initialConfig: this.baseConfig,
      });
      this.initialAdminPassword = pwd;
      try {
        const pwdFile = path.join(this.dataDir, '.initial_admin_password');
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.writeFileSync(pwdFile, `${admin.username}:${pwd}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // ignore
      }
    }

    // Mount engines for all existing users
    for (const user of this.store.listUsers()) {
      this.ensureEngine(user);
    }
    return admin;
  }

  ensureEngine(user) {
    if (this.engines.has(user.id)) {
      return this.engines.get(user.id);
    }
    const scopedStore = this.store.forUser(user.id);
    const demoSource = this.demo ? new DemoQuotaSource() : null;
    const opts = {
      config: { ...user.config, agyPath: this.baseConfig.agyPath || user.config.agyPath },
      saveConfigFn: (next) => this.store.updateUserConfig(user.id, next),
      store: scopedStore,
      homeDir: user.agyHomeDir,
      demoSource,
    };
    if (this.dispatchAlertsFn) opts.dispatchAlertsFn = this.dispatchAlertsFn;
    if (this.fetchSnapshotFn) opts.fetchSnapshotFn = this.fetchSnapshotFn;

    const engine = new QuotaSentinelEngine(opts);
    this.engines.set(user.id, engine);
    return engine;
  }

  getEngine(userId) {
    const existing = this.engines.get(userId);
    if (existing) return existing;
    const user = this.store.getUserById(userId);
    if (!user) return null;
    return this.ensureEngine(user);
  }

  startAll() {
    let stagger = 0;
    for (const user of this.store.listUsers()) {
      const engine = this.ensureEngine(user);
      engine.restorePendingTimers();
      // Stagger startup polls slightly so multiple accounts don't burst CPU simultaneously
      engine.scheduleNext(1000 + stagger * 2500);
      stagger += 1;
    }
  }

  stopAll() {
    this.loginBroker.stopAll();
    for (const engine of this.engines.values()) {
      engine.stop();
    }
  }

  createMember({ username, password, displayName = '', role = 'member' }) {
    const userId = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const userHome = path.join(this.dataDir, 'users', userId, 'home');
    fs.mkdirSync(userHome, { recursive: true });

    const defaultMemberConfig = {
      ...this.baseConfig,
      armed: false,
      notifications: {
        toast: false,
        modalDialog: false,
        sound: false,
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

    const user = this.store.createUser({
      id: userId,
      username,
      displayName: displayName || username,
      password,
      role,
      agyHomeDir: userHome,
      initialConfig: defaultMemberConfig,
    });

    const engine = this.ensureEngine(user);
    engine.start();
    return user;
  }

  deleteMember(targetUserId, actingAdminId) {
    if (targetUserId === actingAdminId) {
      throw new Error('不能删除当前正在登录的管理员账号');
    }
    const target = this.store.getUserById(targetUserId);
    if (!target) {
      throw new Error('目标账号不存在');
    }

    this.loginBroker.cancelUserSession(targetUserId);
    const engine = this.engines.get(targetUserId);
    if (engine) {
      engine.stop();
      this.engines.delete(targetUserId);
    }

    this.store.deleteUser(targetUserId);

    // Clean up isolated per-user home directory (never touch system root/user home!)
    const usersBase = path.resolve(this.dataDir, 'users');
    const resolvedTargetHome = path.resolve(target.agyHomeDir || '');
    if (resolvedTargetHome.startsWith(usersBase + path.sep)) {
      try {
        fs.rmSync(path.dirname(resolvedTargetHome), { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
    return true;
  }

  async refreshAgyStatus(userId) {
    const user = this.store.getUserById(userId);
    if (!user) throw new Error('User not found');
    if (this.demo) {
      const label = `${user.username}@demo.local (Demo)`;
      this.store.updateUserAgyAccount(userId, label);
      return { signedIn: true, detail: `Signed in as ${label}` };
    }
    const status = await this.loginBroker.checkLoginStatus(user.agyHomeDir);
    if (status.signedIn) {
      const m = status.detail.match(/Signed in as\s+([^\r\n]+)/i);
      this.store.updateUserAgyAccount(userId, m ? m[1].trim() : '已绑定 AGY 账号');
    } else {
      this.store.updateUserAgyAccount(userId, null);
    }
    return status;
  }

  async startAgyLogin(userId) {
    const user = this.store.getUserById(userId);
    if (!user) throw new Error('User not found');
    if (this.demo) {
      return {
        sessionId: 'demo-session',
        authUrl: 'https://accounts.google.com/o/oauth2/auth?demo=1',
      };
    }
    return this.loginBroker.startLogin(userId, user.agyHomeDir);
  }

  async completeAgyLogin(userId, code) {
    const user = this.store.getUserById(userId);
    if (!user) throw new Error('User not found');
    let res;
    if (this.demo) {
      res = { ok: true, message: `Signed in as ${user.username}@demo.local (Demo)` };
    } else {
      res = await this.loginBroker.completeLogin(userId, code);
    }

    const m = String(res.message || '').match(/Signed in as\s+([^\r\n]+)/i);
    this.store.updateUserAgyAccount(userId, m ? m[1].trim() : '已绑定 AGY 账号');

    // Trigger an immediate fresh quota check for this user
    const engine = this.getEngine(userId);
    if (engine) {
      engine.checkNow({ trigger: 'post-login' }).catch(() => {});
    }
    return res;
  }

  async logoutAgy(userId) {
    const user = this.store.getUserById(userId);
    if (!user) throw new Error('User not found');
    this.loginBroker.cancelUserSession(userId);
    if (!this.demo) {
      await this.loginBroker.logoutUser(user.agyHomeDir);
    }
    this.store.updateUserAgyAccount(userId, null);
    return { ok: true };
  }

  getSafeUser(user) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      agyAccount: user.agyAccount,
      createdAt: user.createdAt,
    };
  }

  listUsersForAdmin() {
    const now = Date.now();
    return this.store.listUsers().map((u) => {
      const engine = this.getEngine(u.id);
      const st = engine ? engine.getStatus({ includeSecrets: false }) : null;
      return {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        agyAccount: u.agyAccount,
        armed: Boolean(st?.armed),
        lastCheckedAt: st?.lastCheckedAt || null,
        lastError: st?.lastError || null,
        deviceCount: st?.devices?.length || 0,
        snapshotCount: st?.latestSnapshot?.items?.length || 0,
        createdAt: u.createdAt,
      };
    });
  }
}
