import crypto from 'node:crypto';
import { fetchQuotaSnapshot } from './fetcher.js';
import { dispatchAlerts } from './notifier.js';

function didWindowResetBetween(prevItem, currItem, currTsMs) {
  if (!prevItem?.resetAt) return false;
  const prevResetMs = new Date(prevItem.resetAt).getTime();
  if (!Number.isFinite(prevResetMs)) return false;

  if (Number.isFinite(currTsMs) && prevResetMs <= currTsMs) {
    return true;
  }

  if (currItem?.resetAt) {
    const currResetMs = new Date(currItem.resetAt).getTime();
    if (Number.isFinite(currResetMs) && currResetMs - prevResetMs > 5 * 60_000) {
      return true;
    }
  }
  return false;
}

/**
 * Computes floating-point quota drops >= thresholdPercent (default 0.05%).
 * Uses an optional `cycleLowWaterMarks` map (key -> { minRemaining, resetAt }) to prevent
 * repeated false alarms when Google's distributed backend caches temporarily bounce back up
 * to an older value within the same reset cycle (e.g., 98.08% -> 97.83% -> 98.08% -> 97.83%).
 * Automatically catches consumption right after a quota window resets to 100%.
 */
export function computeQuotaDrops(prevSnapshot, currSnapshot, thresholdPercent = 0.05, cycleLowWaterMarks = null) {
  if (!prevSnapshot?.items || !currSnapshot?.items) return [];
  const prevMap = new Map(prevSnapshot.items.map((item) => [item.key, item]));
  const currTsMs = currSnapshot.tsMs ?? new Date(currSnapshot.ts).getTime();
  const drops = [];

  for (const curr of currSnapshot.items) {
    const prev = prevMap.get(curr.key);
    if (!prev) continue;

    if (didWindowResetBetween(prev, curr, currTsMs)) {
      if (cycleLowWaterMarks) {
        cycleLowWaterMarks.set(curr.key, { minRemaining: curr.remaining, resetAt: curr.resetAt || null });
      }
      const postResetDelta = Number((100 - curr.remaining).toFixed(4));
      if (postResetDelta >= thresholdPercent) {
        drops.push({
          key: curr.key,
          label: curr.label,
          shortPool: curr.shortPool,
          shortWindow: curr.shortWindow,
          from: 100,
          to: curr.remaining,
          delta: postResetDelta,
          afterReset: true,
        });
      }
      continue;
    }

    // Apply monotonic low-water-mark within the same reset cycle so backend cache flapping never double-alerts
    let baseline = prev.remaining;
    if (cycleLowWaterMarks) {
      const wm = cycleLowWaterMarks.get(curr.key);
      if (wm && !didWindowResetBetween({ resetAt: wm.resetAt }, curr, currTsMs)) {
        baseline = Math.min(baseline, wm.minRemaining);
      }
      const nextMin = Math.min(baseline, curr.remaining);
      cycleLowWaterMarks.set(curr.key, { minRemaining: nextMin, resetAt: curr.resetAt || wm?.resetAt || null });
    }

    const delta = Number((baseline - curr.remaining).toFixed(4));
    if (delta >= thresholdPercent) {
      drops.push({
        key: curr.key,
        label: curr.label,
        shortPool: curr.shortPool,
        shortWindow: curr.shortWindow,
        from: baseline,
        to: curr.remaining,
        delta,
        afterReset: false,
      });
    }
  }
  return drops;
}

export function isSnapshotStale(prevSnapshot, currSnapshot, pollIntervalSeconds = 60) {
  if (!prevSnapshot?.ts || !currSnapshot?.ts) return true;
  const prevDemo = prevSnapshot.source === 'demo-simulator';
  const currDemo = currSnapshot.source === 'demo-simulator';
  if (prevDemo !== currDemo) return true;

  const prevMs = prevSnapshot.tsMs ?? new Date(prevSnapshot.ts).getTime();
  const currMs = currSnapshot.tsMs ?? new Date(currSnapshot.ts).getTime();
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) return true;

  const maxGapMs = Math.max(300, pollIntervalSeconds * 3 + 60) * 1000;
  return currMs - prevMs > maxGapMs;
}

export function formatPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0%';
  return Number.isInteger(n) ? `${n}%` : `${Number(n.toFixed(2))}%`;
}

export function formatDropSummary(drops) {
  return drops
    .map((d) => `${d.label}: ${formatPct(d.from)} → ${formatPct(d.to)} (-${formatPct(d.delta)}${d.afterReset ? ', 重置后消耗' : ''})`)
    .join('；');
}

export class QuotaSentinelEngine {
  constructor({
    config,
    saveConfigFn,
    store,
    homeDir = null,
    demoSource = null,
    dispatchAlertsFn = dispatchAlerts,
    fetchSnapshotFn = fetchQuotaSnapshot,
  }) {
    this.config = config;
    this.saveConfigFn = saveConfigFn;
    this.store = store;
    this.homeDir = homeDir;
    this.demoSource = demoSource;
    this.dispatchAlertsFn = dispatchAlertsFn;
    this.fetchSnapshotFn = fetchSnapshotFn;

    this.pollTimer = null;
    this.pendingTimers = new Map();
    this.cycleLowWaterMarks = new Map();
    this.checking = false;
    this.lastError = null;
    this.lastCheckedAt = null;
    this.nextCheckAt = null;
    this.hydrateLowWaterMarks();
  }

  hydrateLowWaterMarks() {
    const recent = this.store.getRecentSnapshots(20);
    if (recent.length === 0) return;
    const latest = recent[recent.length - 1];
    for (const item of latest.items || []) {
      let minRem = item.remaining;
      for (let i = recent.length - 2; i >= 0; i--) {
        const older = (recent[i].items || []).find((x) => x.key === item.key);
        if (!older) continue;
        if (didWindowResetBetween(older, item, latest.tsMs)) break;
        if (older.remaining < minRem) minRem = older.remaining;
      }
      this.cycleLowWaterMarks.set(item.key, { minRemaining: minRem, resetAt: item.resetAt || null });
    }
  }

  start() {
    this.restorePendingTimers();
    this.scheduleNext(1000);
  }

  stop() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const t of this.pendingTimers.values()) {
      clearTimeout(t);
    }
    this.pendingTimers.clear();
    this.nextCheckAt = null;
  }

  scheduleNext(delayMs = null) {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const ms = delayMs !== null ? delayMs : Math.max(15, this.config.pollIntervalSeconds) * 1000;
    this.nextCheckAt = new Date(Date.now() + ms).toISOString();
    this.pollTimer = setTimeout(async () => {
      await this.checkNow({ trigger: 'scheduled' });
      this.scheduleNext();
    }, ms);
    this.pollTimer.unref?.();
  }

  restorePendingTimers() {
    const pending = this.store.getPendingEvents();
    const now = Date.now();
    const confirmMs = this.config.pendingConfirmSeconds * 1000;
    for (const ev of pending) {
      const elapsed = now - ev.tsMs;
      const remaining = Math.max(1000, confirmMs - elapsed);
      this.armPendingConfirmation(ev.id, remaining);
    }
  }

  updateConfig(partial) {
    const prevInterval = this.config.pollIntervalSeconds;
    const merged = {
      ...this.config,
      ...partial,
      notifications: {
        ...this.config.notifications,
        ...(partial.notifications || {}),
      },
    };
    this.config = this.saveConfigFn(merged);
    if (this.pollTimer && this.config.pollIntervalSeconds !== prevInterval) {
      this.scheduleNext();
    }
    return this.config;
  }

  setArmed(armed) {
    return this.updateConfig({ armed: Boolean(armed) });
  }

  /**
   * Ingests one or more heartbeats from roaming work machines (Antigravity Hook / VS Code Extension).
   * Calibrates client clock skew on replayed offline-spool events and immediately reconciles any
   * PENDING_VERIFY events so weak-network delayed heartbeats cancel false alarms.
   */
  ingestHeartbeats(rawEvents, { sentAtMs = null, nowMs = Date.now() } = {}) {
    const list = Array.isArray(rawEvents) ? rawEvents : [rawEvents];
    const parsedSentAt = Number(sentAtMs);
    const clockOffsetMs = Number.isFinite(parsedSentAt) && parsedSentAt > 0
      ? Math.max(-3600_000, Math.min(3600_000, nowMs - parsedSentAt))
      : 0;

    let accepted = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const deviceId = String(item.deviceId || 'work-laptop').trim().slice(0, 64) || 'work-laptop';
      const state = item.state === 'idle' ? 'idle' : 'busy';
      const rawEventTs = Number(item.eventTsMs ?? (item.eventTs ? new Date(item.eventTs).getTime() : NaN));
      const replayed = Boolean(item.replayed);

      // For live heartbeats, anchor to server clock; for replayed spool heartbeats, calibrate with clock offset
      let eventTsMs = nowMs;
      if (Number.isFinite(rawEventTs) && rawEventTs > 0) {
        eventTsMs = replayed ? rawEventTs + clockOffsetMs : Math.min(nowMs, rawEventTs + clockOffsetMs);
      }

      this.store.recordHeartbeat({
        deviceId,
        state,
        eventTsMs,
        serverTsMs: nowMs,
        clockOffsetMs,
        conversationId: item.conversationId ? String(item.conversationId).slice(0, 128) : null,
        modelName: item.modelName ? String(item.modelName).slice(0, 64) : null,
        hookEvent: item.hookEvent ? String(item.hookEvent).slice(0, 64) : null,
        source: item.source ? String(item.source).slice(0, 32) : 'hook',
        replayed,
      });
      accepted += 1;
    }

    const reconciled = this.reconcilePendingEvents();
    return { ok: true, accepted, clockOffsetMs, reconciled };
  }

  /**
   * Re-checks all pending events against newly arrived heartbeats.
   * If a delayed heartbeat covers a pending drop window, cancels the pending alert cleanly.
   */
  reconcilePendingEvents() {
    const pending = this.store.getPendingEvents();
    const leaseTtlMs = this.config.leaseTtlSeconds * 1000;
    const graceMs = this.config.settlementGraceSeconds * 1000;
    const reconciledIds = [];

    for (const ev of pending) {
      const match = this.store.findCoveringActivity(ev.windowStartMs, ev.windowEndMs, leaseTtlMs, graceMs);
      if (match) {
        const timer = this.pendingTimers.get(ev.id);
        if (timer) {
          clearTimeout(timer);
          this.pendingTimers.delete(ev.id);
        }
        ev.kind = match.replayed ? 'self_use_delayed' : 'self_use';
        ev.status = 'resolved';
        ev.matchedDevice = match.deviceId;
        ev.resolvedAt = new Date().toISOString();
        this.store.upsertEvent(ev);
        reconciledIds.push(ev.id);
      }
    }
    return reconciledIds;
  }

  armPendingConfirmation(eventId, delayMs) {
    if (this.pendingTimers.has(eventId)) {
      clearTimeout(this.pendingTimers.get(eventId));
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(eventId);
      this.confirmPendingEvent(eventId).catch((err) => {
        console.error('[engine] Failed confirming pending event:', err.message);
      });
    }, delayMs);
    timer.unref?.();
    this.pendingTimers.set(eventId, timer);
  }

  async confirmPendingEvent(eventId) {
    const ev = this.store.getEventById(eventId);
    if (!ev || ev.status !== 'pending') return null;

    // One final check in case a heartbeat landed just before timer fired
    const match = this.store.findCoveringActivity(
      ev.windowStartMs,
      ev.windowEndMs,
      this.config.leaseTtlSeconds * 1000,
      this.config.settlementGraceSeconds * 1000,
    );
    if (match) {
      ev.kind = match.replayed ? 'self_use_delayed' : 'self_use';
      ev.status = 'resolved';
      ev.matchedDevice = match.deviceId;
      ev.resolvedAt = new Date().toISOString();
      this.store.upsertEvent(ev);
      return ev;
    }

    // Confirmed external family-group consumption -> fire global alert!
    ev.kind = 'external_confirmed';
    ev.status = 'confirmed';
    ev.alerted = true;
    ev.resolvedAt = new Date().toISOString();

    const timeStr = new Date(ev.ts).toLocaleString('zh-CN', { hour12: false });
    const title = '🚨 AGY 额度异常告警：确认家庭组他人消耗！';
    const body = `${ev.summary}\n掉额时间：${timeStr}\n判定结果：已过 ${this.config.pendingConfirmSeconds}s 弱网确认窗，无随身工作机活跃认领`;

    ev.alertResults = await this.dispatchAlertsFn(this.config.notifications, {
      title,
      body,
      event: ev,
    });
    this.store.upsertEvent(ev);
    return ev;
  }

  async checkNow({ trigger = 'manual', injectedSnapshot = null } = {}) {
    if (this.checking) {
      return { skipped: true, reason: 'check_in_progress' };
    }
    this.checking = true;
    try {
      const prev = this.store.getLatestSnapshot();
      const snapshot = injectedSnapshot || await this.fetchSnapshotFn({
        agyPath: this.config.agyPath,
        demoSource: this.demoSource,
        homeDir: this.homeDir,
      });

      this.lastCheckedAt = snapshot.ts;
      this.lastError = null;
      this.store.addSnapshot(snapshot);

      const stale = isSnapshotStale(prev, snapshot, this.config.pollIntervalSeconds);
      if (stale) {
        // Fresh baseline after offline gap or mode switch: seed low-water-marks from current snapshot
        this.cycleLowWaterMarks.clear();
        for (const item of snapshot.items || []) {
          this.cycleLowWaterMarks.set(item.key, { minRemaining: item.remaining, resetAt: item.resetAt || null });
        }
      }
      const drops = stale
        ? []
        : computeQuotaDrops(prev, snapshot, this.config.dropThresholdPercent, this.cycleLowWaterMarks);

      let recordedEvent = null;
      if (drops.length > 0) {
        const prevMs = prev.tsMs ?? new Date(prev.ts).getTime();
        const currMs = snapshot.tsMs ?? new Date(snapshot.ts).getTime();
        const summary = formatDropSummary(drops);
        const maxDropPct = Math.max(...drops.map((d) => d.delta));
        const armed = Boolean(this.config.armed);
        const timeStr = new Date(snapshot.ts).toLocaleString('zh-CN', { hour12: false });

        if (armed) {
          // Armed mode bypasses pending confirmation and alerts immediately
          recordedEvent = {
            id: crypto.randomUUID(),
            ts: snapshot.ts,
            tsMs: currMs,
            windowStartMs: prevMs,
            windowEndMs: currMs,
            kind: 'armed_drop',
            status: 'confirmed',
            armed: true,
            summary,
            maxDropPct,
            drops,
            matchedDevice: null,
            alerted: true,
            alertResults: [],
            resolvedAt: new Date().toISOString(),
          };
          const title = '🛡️ AGY 离机锁定告警：额度正在被消耗！';
          const body = `${summary}\n时间：${timeStr}\n状态：离机布防已锁定（立即触发全局警报）`;
          recordedEvent.alertResults = await this.dispatchAlertsFn(this.config.notifications, {
            title,
            body,
            event: recordedEvent,
          });
          this.store.upsertEvent(recordedEvent);
        } else {
          const match = this.store.findCoveringActivity(
            prevMs,
            currMs,
            this.config.leaseTtlSeconds * 1000,
            this.config.settlementGraceSeconds * 1000,
          );

          if (match) {
            recordedEvent = {
              id: crypto.randomUUID(),
              ts: snapshot.ts,
              tsMs: currMs,
              windowStartMs: prevMs,
              windowEndMs: currMs,
              kind: match.replayed ? 'self_use_delayed' : 'self_use',
              status: 'resolved',
              armed: false,
              summary,
              maxDropPct,
              drops,
              matchedDevice: match.deviceId,
              alerted: false,
              alertResults: [],
              resolvedAt: new Date().toISOString(),
            };
            this.store.upsertEvent(recordedEvent);
          } else if (this.config.pendingConfirmSeconds > 0) {
            recordedEvent = {
              id: crypto.randomUUID(),
              ts: snapshot.ts,
              tsMs: currMs,
              windowStartMs: prevMs,
              windowEndMs: currMs,
              kind: 'pending_verify',
              status: 'pending',
              armed: false,
              summary,
              maxDropPct,
              drops,
              matchedDevice: null,
              alerted: false,
              alertResults: [],
              resolvedAt: null,
            };
            this.store.upsertEvent(recordedEvent);
            this.armPendingConfirmation(recordedEvent.id, this.config.pendingConfirmSeconds * 1000);
          } else {
            recordedEvent = {
              id: crypto.randomUUID(),
              ts: snapshot.ts,
              tsMs: currMs,
              windowStartMs: prevMs,
              windowEndMs: currMs,
              kind: 'external_confirmed',
              status: 'confirmed',
              armed: false,
              summary,
              maxDropPct,
              drops,
              matchedDevice: null,
              alerted: true,
              alertResults: [],
              resolvedAt: new Date().toISOString(),
            };
            const title = '🚨 AGY 额度异常告警：疑似家庭组成员消耗！';
            const body = `${summary}\n时间：${timeStr}\n判定结果：无随身工作机活跃心跳`;
            recordedEvent.alertResults = await this.dispatchAlertsFn(this.config.notifications, {
              title,
              body,
              event: recordedEvent,
            });
            this.store.upsertEvent(recordedEvent);
          }
        }
      }

      return {
        ok: true,
        trigger,
        staleBaseline: stale,
        snapshot,
        drops,
        event: recordedEvent,
      };
    } catch (err) {
      this.lastError = err.message;
      console.error('[sentinel] Check failed:', err.message);
      return { ok: false, error: err.message };
    } finally {
      this.checking = false;
    }
  }

  async sendTestAlert() {
    const timeStr = new Date().toLocaleString('zh-CN', { hour12: false });
    const results = await this.dispatchAlertsFn(this.config.notifications, {
      title: '🔔 AGY Quota Sentinel 全局警报验证',
      body: `如果你看到了这个置顶弹窗/系统通知并听到提示音，说明单机全局警报通道工作正常！\n验证时间：${timeStr}`,
      event: { kind: 'test', ts: new Date().toISOString(), drops: [] },
    });
    return { ok: true, results };
  }

  getStatus({ includeSecrets = true } = {}) {
    const now = Date.now();
    const safeConfig = includeSecrets
      ? this.config
      : { ...this.config, apiToken: `${this.config.apiToken.slice(0, 8)}...` };

    return {
      demo: Boolean(this.demoSource),
      checking: this.checking,
      armed: this.config.armed,
      lastCheckedAt: this.lastCheckedAt,
      nextCheckAt: this.nextCheckAt,
      lastError: this.lastError,
      latestSnapshot: this.store.getLatestSnapshot(),
      devices: this.store.getDevicesStatus(
        now,
        this.config.leaseTtlSeconds * 1000,
        this.config.settlementGraceSeconds * 1000,
      ),
      pendingEvents: this.store.getPendingEvents(),
      ledger24h: this.store.getLedgerSummary(24, now),
      ledger7d: this.store.getLedgerSummary(168, now),
      config: safeConfig,
    };
  }
}
