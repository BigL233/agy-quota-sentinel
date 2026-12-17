import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_SNAPSHOTS = 5000;
const MAX_HEARTBEATS = 10000;
const MAX_EVENTS = 2000;

export class SentinelStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        source TEXT NOT NULL,
        precision TEXT NOT NULL,
        account_type TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_ts_ms ON snapshots(ts_ms DESC);

      CREATE TABLE IF NOT EXISTS heartbeats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      CREATE INDEX IF NOT EXISTS idx_heartbeats_event_ts ON heartbeats(event_ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_heartbeats_device ON heartbeats(device_id, event_ts_ms DESC);

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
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
      CREATE INDEX IF NOT EXISTS idx_events_ts_ms ON events(ts_ms DESC);
    `);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  addSnapshot(snapshot) {
    const tsMs = snapshot.tsMs ?? new Date(snapshot.ts).getTime();
    this.db.prepare(`
      INSERT INTO snapshots (ts, ts_ms, source, precision, account_type, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      snapshot.ts,
      tsMs,
      snapshot.source || 'unknown',
      snapshot.precision || 'float',
      snapshot.accountType || null,
      JSON.stringify(snapshot),
    );

    // Prune old snapshots periodically
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM snapshots').get();
    if (countRow.cnt > MAX_SNAPSHOTS + 200) {
      this.db.prepare(`
        DELETE FROM snapshots
        WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT ?)
      `).run(MAX_SNAPSHOTS);
    }
  }

  getLatestSnapshot() {
    const row = this.db.prepare('SELECT payload_json FROM snapshots ORDER BY id DESC LIMIT 1').get();
    return row ? JSON.parse(row.payload_json) : null;
  }

  getRecentSnapshots(limit = 200) {
    const rows = this.db.prepare('SELECT payload_json FROM snapshots ORDER BY id DESC LIMIT ?').all(limit);
    return rows.reverse().map((r) => JSON.parse(r.payload_json));
  }

  recordHeartbeat(hb) {
    this.db.prepare(`
      INSERT INTO heartbeats (
        device_id, state, event_ts_ms, server_ts_ms, clock_offset_ms,
        conversation_id, model_name, hook_event, source, replayed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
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

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM heartbeats').get();
    if (countRow.cnt > MAX_HEARTBEATS + 500) {
      this.db.prepare(`
        DELETE FROM heartbeats
        WHERE id NOT IN (SELECT id FROM heartbeats ORDER BY id DESC LIMIT ?)
      `).run(MAX_HEARTBEATS);
    }
  }

  /**
   * Returns latest state of every known probe device, computing whether its lease is currently active.
   */
  getDevicesStatus(nowMs = Date.now(), leaseTtlMs = 90_000, settlementGraceMs = 15_000) {
    const rows = this.db.prepare(`
      SELECT h.*
      FROM heartbeats h
      INNER JOIN (
        SELECT device_id, MAX(id) AS max_id
        FROM heartbeats
        GROUP BY device_id
      ) latest ON h.id = latest.max_id
      ORDER BY h.server_ts_ms DESC
    `).all();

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

  /**
   * Checks whether any registered client device held an active lease or settling window
   * that overlaps with the quota drop interval [windowStartMs, windowEndMs].
   */
  findCoveringActivity(windowStartMs, windowEndMs, leaseTtlMs = 90_000, settlementGraceMs = 15_000) {
    const lookbackStart = windowStartMs - leaseTtlMs - 5_000;
    const lookaheadEnd = windowEndMs + 5_000;

    const rows = this.db.prepare(`
      SELECT device_id, state, event_ts_ms, hook_event, source, replayed
      FROM heartbeats
      WHERE event_ts_ms BETWEEN ? AND ?
      ORDER BY event_ts_ms ASC, id ASC
    `).all(Math.round(lookbackStart), Math.round(lookaheadEnd));

    if (rows.length === 0) return null;

    // Group heartbeats by device and reconstruct active intervals [start, end]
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
          // Idle signal itself covers its settlement grace tail
          intervalStart = hb.event_ts_ms - 5_000;
          intervalEnd = hb.event_ts_ms + settlementGraceMs;
        }

        // Overlap check between [intervalStart, intervalEnd] and [windowStartMs, windowEndMs]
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

  upsertEvent(ev) {
    this.db.prepare(`
      INSERT INTO events (
        id, ts, ts_ms, window_start_ms, window_end_ms, kind, status, armed,
        summary, max_drop_pct, drops_json, matched_device, alerted, alert_results_json, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM events').get();
    if (countRow.cnt > MAX_EVENTS + 200) {
      this.db.prepare(`
        DELETE FROM events
        WHERE id NOT IN (SELECT id FROM events ORDER BY ts_ms DESC LIMIT ?)
      `).run(MAX_EVENTS);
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

  getEventById(id) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    return row ? this.hydrateEvent(row) : null;
  }

  getRecentEvents(limit = 100) {
    const rows = this.db.prepare('SELECT * FROM events ORDER BY ts_ms DESC LIMIT ?').all(limit);
    return rows.map((r) => this.hydrateEvent(r));
  }

  getPendingEvents() {
    const rows = this.db.prepare("SELECT * FROM events WHERE status = 'pending' ORDER BY ts_ms ASC").all();
    return rows.map((r) => this.hydrateEvent(r));
  }

  clearEvents() {
    this.db.prepare('DELETE FROM events').run();
  }

  /**
   * Computes self vs external consumption breakdown over the requested time window (hours).
   * Tracks 5-hour pools separately from weekly pools so totals are never double-counted.
   */
  getLedgerSummary(windowHours = 24, nowMs = Date.now()) {
    const sinceMs = nowMs - windowHours * 3600_000;
    const rows = this.db.prepare('SELECT * FROM events WHERE ts_ms >= ? ORDER BY ts_ms DESC').all(sinceMs);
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

    // Round cleanly to 2 decimal places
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
