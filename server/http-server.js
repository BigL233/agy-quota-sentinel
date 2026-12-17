import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSessionTtlMs, parseCookies, verifyPassword } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');
const SESSION_COOKIE_NAME = 'ags_session';

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      if (!contentType.toLowerCase().includes('application/json')) {
        return reject(Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 }));
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function makeCookieHeader(token, maxAgeSeconds) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function resolveAuthenticatedUser(req, store) {
  // 1. Check Bearer API Token (laptop Hook probe / VS Code extension / programmatic scripts)
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    const user = store.getUserByApiToken(token);
    if (user) return { user, authType: 'bearer' };
    return { user: null, authType: 'invalid_bearer' };
  }

  // 2. Check Browser Session Cookie (Web UI)
  const cookies = parseCookies(req.headers.cookie);
  const sessToken = cookies[SESSION_COOKIE_NAME];
  if (sessToken) {
    const user = store.getUserBySession(sessToken);
    if (user) return { user, authType: 'session', sessionToken: sessToken };
  }

  return { user: null, authType: 'none' };
}

export function createSentinelServer({ manager, store, host = '127.0.0.1', port = 8788 }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
    const pathname = url.pathname;

    try {
      // Serve single-page web application
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/login')) {
        const html = fs.readFileSync(PUBLIC_HTML, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'agy-quota-sentinel',
          version: '3.0.0',
          multiUser: true,
          demo: Boolean(manager.demo),
          serverTimeMs: Date.now(),
        });
        return;
      }

      // ==================== Authentication Routes ====================

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const user = store.getUserByUsername(username);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          sendJson(res, 401, { error: '用户名或密码错误' });
          return;
        }
        const session = store.createSession(user.id);
        const maxAge = Math.floor(getSessionTtlMs() / 1000);
        sendJson(
          res,
          200,
          { ok: true, user: manager.getSafeUser(user) },
          { 'Set-Cookie': makeCookieHeader(session.token, maxAge) },
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies[SESSION_COOKIE_NAME]) {
          store.deleteSession(cookies[SESSION_COOKIE_NAME]);
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': makeCookieHeader('', 0) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const { user } = resolveAuthenticatedUser(req, store);
        if (!user) {
          sendJson(res, 200, { authenticated: false, user: null });
          return;
        }
        sendJson(res, 200, { authenticated: true, user: manager.getSafeUser(user) });
        return;
      }

      // ==================== Authenticated Per-User Routes ====================

      const { user, authType } = resolveAuthenticatedUser(req, store);
      if (!user) {
        sendJson(res, 401, { error: '未登录或凭据无效，请先登录账号' });
        return;
      }

      // CSRF protection for cookie-authenticated state-changing requests
      if (authType === 'session' && (req.method === 'POST' || req.method === 'DELETE' || req.method === 'PUT')) {
        if (req.headers['x-agy-sentinel'] !== '1') {
          sendJson(res, 403, { error: 'Forbidden: missing X-AGY-Sentinel security header' });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/password') {
        const body = await readJsonBody(req);
        if (!verifyPassword(String(body.currentPassword || ''), user.passwordHash)) {
          sendJson(res, 400, { error: '当前密码不正确' });
          return;
        }
        store.updateUserPassword(user.id, String(body.newPassword || ''));
        sendJson(res, 200, { ok: true });
        return;
      }

      const engine = manager.getEngine(user.id);
      const userStore = store.forUser(user.id);

      if (req.method === 'GET' && pathname === '/api/status') {
        const st = engine.getStatus({ includeSecrets: true });
        sendJson(res, 200, {
          ...st,
          user: manager.getSafeUser(store.getUserById(user.id)),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/summary') {
        const st = engine.getStatus({ includeSecrets: false });
        sendJson(res, 200, {
          ok: true,
          user: { username: user.username, displayName: user.displayName, role: user.role },
          demo: st.demo,
          armed: st.armed,
          lastCheckedAt: st.lastCheckedAt,
          lastError: st.lastError,
          items: st.latestSnapshot?.items || [],
          precision: st.latestSnapshot?.precision || 'float',
          devices: st.devices,
          pendingCount: st.pendingEvents.length,
          ledger24h: st.ledger24h,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/history') {
        sendJson(res, 200, {
          snapshots: userStore.getRecentSnapshots(200),
          events: userStore.getRecentEvents(100),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/heartbeat') {
        const body = await readJsonBody(req);
        const events = Array.isArray(body.events) ? body.events : [body];
        const result = engine.ingestHeartbeats(events, { sentAtMs: body.sentAtMs });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/check') {
        const result = await engine.checkNow({ trigger: 'manual' });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/arm') {
        const body = await readJsonBody(req);
        const cfg = engine.setArmed(Boolean(body.armed));
        sendJson(res, 200, { ok: true, armed: cfg.armed });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const safeUpdate = { ...body };
        delete safeUpdate.agyPath;
        delete safeUpdate.host;
        delete safeUpdate.port;
        delete safeUpdate.apiToken;
        const cfg = engine.updateConfig(safeUpdate);
        sendJson(res, 200, { ok: true, config: cfg });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-alert') {
        const result = await engine.sendTestAlert();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/events/clear') {
        userStore.clearEvents();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/demo/simulate-drop') {
        if (!engine.demoSource) {
          sendJson(res, 400, { error: 'Demo simulator is only available in --demo mode' });
          return;
        }
        const body = await readJsonBody(req);
        const poolKey = body.poolKey || 'Gemini::5h';
        const deltaPct = Number(body.deltaPct) || 0.85;
        engine.demoSource.applyDrop(poolKey, deltaPct);
        const result = await engine.checkNow({ trigger: 'demo-drop' });
        sendJson(res, 200, result);
        return;
      }

      // ==================== Self-Service AGY Account Binding ====================

      if (req.method === 'GET' && pathname === '/api/agy/status') {
        const status = await manager.refreshAgyStatus(user.id);
        sendJson(res, 200, { ok: true, ...status, agyAccount: store.getUserById(user.id)?.agyAccount || null });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agy/login/start') {
        const started = await manager.startAgyLogin(user.id);
        sendJson(res, 200, { ok: true, ...started });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agy/login/complete') {
        const body = await readJsonBody(req);
        const result = await manager.completeAgyLogin(user.id, body.code);
        sendJson(res, 200, { ok: true, ...result, agyAccount: store.getUserById(user.id)?.agyAccount || null });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agy/logout') {
        const result = await manager.logoutAgy(user.id);
        sendJson(res, 200, result);
        return;
      }

      // ==================== Admin-Only Account Management ====================

      if (pathname.startsWith('/api/admin/')) {
        if (user.role !== 'admin') {
          sendJson(res, 403, { error: '仅管理员可执行此操作' });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/users') {
          sendJson(res, 200, { ok: true, users: manager.listUsersForAdmin() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/users') {
          const body = await readJsonBody(req);
          const created = manager.createMember({
            username: body.username,
            password: body.password,
            displayName: body.displayName,
            role: body.role === 'admin' ? 'admin' : 'member',
          });
          sendJson(res, 201, { ok: true, user: manager.getSafeUser(created) });
          return;
        }

        const deleteMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
        if (req.method === 'DELETE' && deleteMatch) {
          const targetId = decodeURIComponent(deleteMatch[1]);
          manager.deleteMember(targetId, user.id);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const code = Number.isInteger(err.statusCode) ? err.statusCode : 400;
      sendJson(res, code, { error: err.message });
    }
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve({ host, port });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
