import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateSessionToken, getSessionTtlMs, hashPassword } from './auth.js';
import { generateApiToken, sanitizeConfig } from './config.js';

const MAX_SNAPSHOTS_PER_USER = 5000;
const MAX_HEARTBEATS_PER_USER = 10000;
const MAX_EVENTS_PER_USER = 2000;
export const DEFAULT_USER_ID = 'admin';

export class SentinelStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  hasColumn(tableName, colName) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some((c) => c.name === colName);
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        password_hash TEXT NOT NULL,
        api_token TEXT UNIQUE NOT NULL,
        agy_home_dir TEXT NOT NULL,
        config_json TEXT NOT NULL,
        agy_account TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL DEFAULT 'admin',
        ts TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        source TEXT NOT NULL,
        precision TEXT NOT NULL,
        account_type TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS heartbeats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL DEFAULT 'admin',
        device_id TEXT NOT NULL,
        state TEXT NOT NULL,
        event_ts_ms INTEGER NOT NULL,
        server_ts_ms INTEGER NOT NULL,
        clock_offset_ms INTEGER NOT NULL DEFAULT 0,
        conversation_id TEXT,
        model_name TEXT,
        hook_event TEXT,
        source TEXT,
        replayed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'admin',
        ts TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        window_start_ms INTEGER NOT NULL,
        window_end_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        armed INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        max_drop_pct REAL NOT NULL DEFAULT 0,
        drops_json TEXT NOT NULL,
        matched_device TEXT,
        alerted INTEGER NOT NULL DEFAULT 0,
        alert_results_json TEXT NOT NULL DEFAULT '[]',
        resolved_at TEXT
      );
    `);

    // Seamless migration from v2 single-user tables
    if (!this.hasColumn('snapshots', 'user_id')) {
      this.db.exec("ALTER TABLE snapshots ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';");
    }
    if (!this.hasColumn('heartbeats', 'user_id')) {
      this.db.exec("ALTER TABLE heartbeats ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';");
    }
    if (!this.hasColumn('events', 'user_id')) {
      this.db.exec("ALTER TABLE events ADD COLUMN user_id TEXT NOT NULL DEFAULT 'admin';");
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_snapshots_user_ts ON snapshots(user_id, ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_heartbeats_user_ts ON heartbeats(user_id, event_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_id, ts_ms DESC);
    `);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  // ==================== User & Session Management ====================

  hydrateUser(row) {
    if (!row) return null;
    let parsedCfg = {};
    try {
      parsedCfg = JSON.parse(row.config_json || '{}');
    } catch {
      parsedCfg = {};
    }
    const cleanCfg = sanitizeConfig({ ...parsedCfg, apiToken: row.api_token });
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      passwordHash: row.password_hash,
      apiToken: row.api_token,
      agyHomeDir: row.agy_home_dir,
      agyAccount: row.agy_account || null,
      config: cleanCfg,
      createdAt: row.created_at,
    };
  }

  listUsers() {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY CASE WHEN role = \'admin\' THEN 0 ELSE 1 END, created_at ASC').all();
    return rows.map((r) => this.hydrateUser(r));
  }

  getUserById(id) {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return this.hydrateUser(row);
  }

  getUserByUsername(username) {
    const row = this.db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(String(username || '').trim());
    return this.hydrateUser(row);
  }

  getUserByApiToken(apiToken) {
    if (!apiToken) return null;
    const row = this.db.prepare('SELECT * FROM users WHERE api_token = ?').get(String(apiToken).trim());
    return this.hydrateUser(row);
  }

  createUser({
    id = null,
    username,
    displayName = '',
    password,
    role = 'member',
    agyHomeDir,
    apiToken = null,
    initialConfig = {},
  }) {
    const cleanUsername = String(username || '').trim();
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(cleanUsername)) {
      throw new Error('用户名仅支持 2-32 位字母、数字、点、下划线或短横线');
    }
    if (this.getUserByUsername(cleanUsername)) {
      throw new Error(`用户名 "${cleanUsername}" 已存在`);
    }

    const userId = id || crypto.randomUUID();
    const cleanRole = role === 'admin' ? 'admin' : 'member';
    const tok = apiToken || generateApiToken();
    const pwdHash = hashPassword(password);
    const cleanCfg = sanitizeConfig({ ...initialConfig, apiToken: tok });
    const createdAt = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO users (id, username, display_name, role, password_hash, api_token, agy_home_dir, config_json, agy_account, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
      userId,
      cleanUsername,
      String(displayName || cleanUsername).trim().slice(0, 48),
      cleanRole,
      pwdHash,
      tok,
      agyHomeDir,
      JSON.stringify(cleanCfg),
      createdAt,
    );

    return this.getUserById(userId);
  }

  updateUserConfig(userId, nextConfig) {
    const user = this.getUserById(userId);
    if (!user) throw new Error('User not found');
    const clean = sanitizeConfig({ ...nextConfig, apiToken: user.apiToken });
    this.db.prepare('UPDATE users SET config_json = ? WHERE id = ?').run(JSON.stringify(clean), userId);
    return clean;
  }

  updateUserAgyAccount(userId, agyAccount) {
    this.db.prepare('UPDATE users SET agy_account = ? WHERE id = ?').run(agyAccount || null, userId);
  }

  updateUserPassword(userId, newPassword) {
    const hash = hashPassword(newPassword);
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  }

  deleteUser(userId) {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM snapshots WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM heartbeats WHERE user_id = ?').run(userId);
    this.db.prepare('DELETE FROM events WHERE user_id = ?').run(userId);
    const info = this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    return info.changes > 0;
  }

  createSession(userId) {
    const token = generateSessionToken();
    const now = Date.now();
    const expiresAt = now + getSessionTtlMs();
    this.db.prepare('INSERT INTO sessions (token, user_id, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?)').run(
      token,
      userId,
      now,
      expiresAt,
    );
    // Clean expired sessions
    this.db.prepare('DELETE FROM sessions WHERE expires_at_ms < ?').run(now);
    return { token, expiresAt };
  }

  getUserBySession(token) {
    if (!token) return null;
    const now = Date.now();
    const row = this.db.prepare('SELECT user_id, expires_at_ms FROM sessions WHERE token = ?').get(String(token));
    if (!row) return null;
    if (row.expires_at_ms < now) {
      this.db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
      return null;
    }
    return this.getUserById(row.user_id);
  }

  deleteSession(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(String(token));
  }

  // ==================== Scoped Per-User Store View ====================

  forUser(userId) {
    return new UserScopedStore(this, userId);
  }

  // ==================== Per-User Telemetry Methods ====================

  addSnapshot(snapshot, userId = DEFAULT_USER_ID) {
    const tsMs = snapshot.tsMs ?? new Date(snapshot.ts).getTime();
    this.db.prepare(`
      INSERT INTO snapshots (user_id, ts, ts_ms, source, precision, account_type, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      snapshot.ts,
      tsMs,
      snapshot.source || 'unknown',
      snapshot.precision || 'float',
      snapshot.accountType || null,
      JSON.stringify(snapshot),
    );

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM snapshots WHERE user_id = ?').get(userId);
    if (countRow.cnt > MAX_SNAPSHOTS_PER_USER + 200) {
      this.db.prepare(`
        DELETE FROM snapshots
        WHERE user_id = ? AND id NOT IN (SELECT id FROM snapshots WHERE user_id = ? ORDER BY id DESC LIMIT ?)
      `).run(userId, userId, MAX_SNAPSHOTS_PER_USER);
    }
  }

  getLatestSnapshot(userId = DEFAULT_USER_ID) {
    const row = this.db.prepare('SELECT payload_json FROM snapshots WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
    return row ? JSON.parse(row.payload_json) : null;
  }

  getRecentSnapshots(limit = 200, userId = DEFAULT_USER_ID) {
    const rows = this.db.prepare('SELECT payload_json FROM snapshots WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit);
    return rows.reverse().map((r) => JSON.parse(r.payload_json));
  }

  recordHeartbeat(hb, userId = DEFAULT_USER_ID) {
    this.db.prepare(`
      INSERT INTO heartbeats (
        user_id, device_id, state, event_ts_ms, server_ts_ms, clock_offset_ms,
        conversation_id, model_name, hook_event, source, replayed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      hb.deviceId,
      hb.state,
      Math.round(hb.eventTsMs),
      Math.round(hb.serverTsMs),
      Math.round(hb.clockOffsetMs || 0),
      hb.conversationId || null,
      hb.modelName || null,
      hb.hookEvent || null,
      hb.source || 'hook',
      hb.replayed ? 1 : 0,
    );

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM heartbeats WHERE user_id = ?').get(userId);
    if (countRow.cnt > MAX_HEARTBEATS_PER_USER + 500) {
      this.db.prepare(`
        DELETE FROM heartbeats
        WHERE user_id = ? AND id NOT IN (SELECT id FROM heartbeats WHERE user_id = ? ORDER BY id DESC LIMIT ?)
      `).run(userId, userId, MAX_HEARTBEATS_PER_USER);
    }
  }

  getDevicesStatus(nowMs = Date.now(), leaseTtlMs = 90_000, settlementGraceMs = 15_000, userId = DEFAULT_USER_ID) {
    const rows = this.db.prepare(`
      SELECT h.*
      FROM heartbeats h
      INNER JOIN (
        SELECT device_id, MAX(id) AS max_id
        FROM heartbeats
        WHERE user_id = ?
        GROUP BY device_id
      ) latest ON h.id = latest.max_id
      ORDER BY h.server_ts_ms DESC
    `).all(userId);

    return rows.map((r) => {
      const ageMs = Math.max(0, nowMs - r.event_ts_ms);
      const isBusy = r.state === 'busy' && ageMs <= leaseTtlMs;
      const inGrace = r.state === 'idle' && ageMs <= settlementGraceMs;
      return {
        deviceId: r.device_id,
        state: r.state,
        effectiveState: isBusy ? 'busy' : inGrace ? 'settling' : 'idle',
        lastEventAt: new Date(r.event_ts_ms).toISOString(),
        lastReceivedAt: new Date(r.server_ts_ms).toISOString(),
        ageSeconds: Math.round(ageMs / 1000),
        clockOffsetMs: r.clock_offset_ms,
        modelName: r.model_name,
        hookEvent: r.hook_event,
        source: r.source,
      };
    });
  }

  findCoveringActivity(windowStartMs, windowEndMs, leaseTtlMs = 90_000, settlementGraceMs = 15_000, userId = DEFAULT_USER_ID) {
    const lookbackStart = windowStartMs - leaseTtlMs - 5_000;
    const lookaheadEnd = windowEndMs + 5_000;

    const rows = this.db.prepare(`
      SELECT device_id, state, event_ts_ms, hook_event, source, replayed
      FROM heartbeats
      WHERE user_id = ? AND event_ts_ms BETWEEN ? AND ?
      ORDER BY event_ts_ms ASC, id ASC
    `).all(userId, Math.round(lookbackStart), Math.round(lookaheadEnd));

    if (rows.length === 0) return null;

    const byDevice = new Map();
    for (const row of rows) {
      if (!byDevice.has(row.device_id)) byDevice.set(row.device_id, []);
      byDevice.get(row.device_id).push(row);
    }

    for (const [deviceId, list] of byDevice.entries()) {
      for (let i = 0; i < list.length; i++) {
        const hb = list[i];
        const next = list[i + 1];

        let intervalStart = hb.event_ts_ms;
        let intervalEnd = hb.event_ts_ms;

        if (hb.state === 'busy') {
          const ttlEnd = hb.event_ts_ms + leaseTtlMs;
          if (next && next.state === 'idle') {
            intervalEnd = Math.min(ttlEnd, next.event_ts_ms + settlementGraceMs);
          } else {
            intervalEnd = ttlEnd;
          }
        } else if (hb.state === 'idle') {
          intervalStart = hb.event_ts_ms - 5_000;
          intervalEnd = hb.event_ts_ms + settlementGraceMs;
        }

        if (intervalStart <= windowEndMs && intervalEnd >= windowStartMs) {
          return {
            deviceId,
            hookEvent: hb.hook_event,
            source: hb.source,
            replayed: Boolean(hb.replayed),
            matchedAt: new Date(hb.event_ts_ms).toISOString(),
          };
        }
      }
    }

    return null;
  }

  upsertEvent(ev, userId = DEFAULT_USER_ID) {
    this.db.prepare(`
      INSERT INTO events (
        id, user_id, ts, ts_ms, window_start_ms, window_end_ms, kind, status, armed,
        summary, max_drop_pct, drops_json, matched_device, alerted, alert_results_json, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        status = excluded.status,
        summary = excluded.summary,
        matched_device = excluded.matched_device,
        alerted = excluded.alerted,
        alert_results_json = excluded.alert_results_json,
        resolved_at = excluded.resolved_at
    `).run(
      ev.id,
      userId,
      ev.ts,
      Math.round(ev.tsMs),
      Math.round(ev.windowStartMs),
      Math.round(ev.windowEndMs),
      ev.kind,
      ev.status,
      ev.armed ? 1 : 0,
      ev.summary,
      ev.maxDropPct || 0,
      JSON.stringify(ev.drops || []),
      ev.matchedDevice || null,
      ev.alerted ? 1 : 0,
      JSON.stringify(ev.alertResults || []),
      ev.resolvedAt || null,
    );

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM events WHERE user_id = ?').get(userId);
    if (countRow.cnt > MAX_EVENTS_PER_USER + 200) {
      this.db.prepare(`
        DELETE FROM events
        WHERE user_id = ? AND id NOT IN (SELECT id FROM events WHERE user_id = ? ORDER BY ts_ms DESC LIMIT ?)
      `).run(userId, userId, MAX_EVENTS_PER_USER);
    }
  }

  hydrateEvent(row) {
    return {
      id: row.id,
      ts: row.ts,
      tsMs: row.ts_ms,
      windowStartMs: row.window_start_ms,
      windowEndMs: row.window_end_ms,
      kind: row.kind,
      status: row.status,
      armed: Boolean(row.armed),
      summary: row.summary,
      maxDropPct: row.max_drop_pct,
      drops: JSON.parse(row.drops_json),
      matchedDevice: row.matched_device,
      alerted: Boolean(row.alerted),
      alertResults: JSON.parse(row.alert_results_json || '[]'),
      resolvedAt: row.resolved_at,
    };
  }

  getEventById(id, userId = DEFAULT_USER_ID) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ? AND user_id = ?').get(id, userId);
    return row ? this.hydrateEvent(row) : null;
  }

  getRecentEvents(limit = 100, userId = DEFAULT_USER_ID) {
    const rows = this.db.prepare('SELECT * FROM events WHERE user_id = ? ORDER BY ts_ms DESC LIMIT ?').all(userId, limit);
    return rows.map((r) => this.hydrateEvent(r));
  }

  getPendingEvents(userId = DEFAULT_USER_ID) {
    const rows = this.db.prepare("SELECT * FROM events WHERE user_id = ? AND status = 'pending' ORDER BY ts_ms ASC").all(userId);
    return rows.map((r) => this.hydrateEvent(r));
  }

  clearEvents(userId = DEFAULT_USER_ID) {
    this.db.prepare('DELETE FROM events WHERE user_id = ?').run(userId);
  }

  getLedgerSummary(windowHours = 24, nowMs = Date.now(), userId = DEFAULT_USER_ID) {
    const sinceMs = nowMs - windowHours * 3600_000;
    const rows = this.db.prepare('SELECT * FROM events WHERE user_id = ? AND ts_ms >= ? ORDER BY ts_ms DESC').all(userId, sinceMs);
    const events = rows.map((r) => this.hydrateEvent(r));

    const totals = {
      windowHours,
      eventCount: events.length,
      selfEvents: 0,
      externalEvents: 0,
      armedEvents: 0,
      pendingEvents: 0,
      pools: {},
    };

    for (const ev of events) {
      if (ev.kind === 'self_use' || ev.kind === 'self_use_delayed') totals.selfEvents += 1;
      else if (ev.kind === 'external_confirmed') totals.externalEvents += 1;
      else if (ev.kind === 'armed_drop') totals.armedEvents += 1;
      else if (ev.status === 'pending') totals.pendingEvents += 1;

      for (const drop of ev.drops) {
        if (!totals.pools[drop.key]) {
          totals.pools[drop.key] = {
            key: drop.key,
            label: drop.label,
            shortPool: drop.shortPool,
            shortWindow: drop.shortWindow,
            selfPct: 0,
            externalPct: 0,
            armedPct: 0,
            pendingPct: 0,
          };
        }
        const p = totals.pools[drop.key];
        const delta = Number(drop.delta) || 0;
        if (ev.kind === 'self_use' || ev.kind === 'self_use_delayed') p.selfPct += delta;
        else if (ev.kind === 'external_confirmed') p.externalPct += delta;
        else if (ev.kind === 'armed_drop') p.armedPct += delta;
        else if (ev.status === 'pending') p.pendingPct += delta;
      }
    }

    for (const p of Object.values(totals.pools)) {
      p.selfPct = Number(p.selfPct.toFixed(2));
      p.externalPct = Number(p.externalPct.toFixed(2));
      p.armedPct = Number(p.armedPct.toFixed(2));
      p.pendingPct = Number(p.pendingPct.toFixed(2));
      p.totalPct = Number((p.selfPct + p.externalPct + p.armedPct + p.pendingPct).toFixed(2));
    }

    return totals;
  }
}

class UserScopedStore {
  constructor(rootStore, userId) {
    this.root = rootStore;
    this.userId = userId;
  }

  addSnapshot(snapshot) { return this.root.addSnapshot(snapshot, this.userId); }
  getLatestSnapshot() { return this.root.getLatestSnapshot(this.userId); }
  getRecentSnapshots(limit = 200) { return this.root.getRecentSnapshots(limit, this.userId); }
  recordHeartbeat(hb) { return this.root.recordHeartbeat(hb, this.userId); }
  getDevicesStatus(nowMs, leaseTtlMs, graceMs) { return this.root.getDevicesStatus(nowMs, leaseTtlMs, graceMs, this.userId); }
  findCoveringActivity(s, e, ttl, grace) { return this.root.findCoveringActivity(s, e, ttl, grace, this.userId); }
  upsertEvent(ev) { return this.root.upsertEvent(ev, this.userId); }
  getEventById(id) { return this.root.getEventById(id, this.userId); }
  getRecentEvents(limit = 100) { return this.root.getRecentEvents(limit, this.userId); }
  getPendingEvents() { return this.root.getPendingEvents(this.userId); }
  clearEvents() { return this.root.clearEvents(this.userId); }
  getLedgerSummary(hours = 24, nowMs = Date.now()) { return this.root.getLedgerSummary(hours, nowMs, this.userId); }
}
