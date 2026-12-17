import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');
const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function timingSafeMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLoopbackRemote(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isDirectLocalBrowser(req) {
  // Behind a reverse proxy (Cloudflare Tunnel / Tailscale Funnel), X-Forwarded-For / Cf-Connecting-Ip is present.
  const forwarded = Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['tailscale-user-login']);
  if (forwarded) return false;
  return isLoopbackRemote(req) && LOCAL_HOST_RE.test(String(req.headers.host || '').trim());
}

function hasValidBearer(req, expectedToken) {
  const auth = String(req.headers.authorization || '');
  if (!auth.toLowerCase().startsWith('bearer ')) return false;
  const token = auth.slice(7).trim();
  return timingSafeMatch(token, expectedToken);
}

function isValidLocalPost(req) {
  if (req.headers['x-agy-sentinel'] !== '1') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '::1') {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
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

export function createSentinelServer({ engine, store, host = '127.0.0.1', port = 8788 }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
    const pathname = url.pathname;
    const isLocal = isDirectLocalBrowser(req);
    const hasBearer = hasValidBearer(req, engine.config.apiToken);

    try {
      // Static HTML dashboard (if accessed remotely, the page asks for API token before fetching data)
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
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
          version: '2.0.0',
          demo: Boolean(engine.demoSource),
          serverTimeMs: Date.now(),
        });
        return;
      }

      // Authenticate all other /api/* routes:
      // - Remote requests (laptop/Tailscale/CF Tunnel) MUST present valid Bearer apiToken.
      // - Direct localhost requests are allowed for GET, and require X-AGY-Sentinel: 1 on POST (CSRF guard).
      if (pathname.startsWith('/api/')) {
        if (req.method === 'GET') {
          if (!hasBearer && !isLocal) {
            sendJson(res, 401, { error: 'Unauthorized: Bearer API token required for remote access' });
            return;
          }
        } else if (req.method === 'POST') {
          if (!hasBearer && !(isLocal && isValidLocalPost(req))) {
            sendJson(res, 403, { error: 'Forbidden: valid Bearer token or local X-AGY-Sentinel header required' });
            return;
          }
        }
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, engine.getStatus({ includeSecrets: isLocal || hasBearer }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/summary') {
        const st = engine.getStatus({ includeSecrets: false });
        sendJson(res, 200, {
          ok: true,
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
          snapshots: store.getRecentSnapshots(200),
          events: store.getRecentEvents(100),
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
        // Security: never allow tampering binary path, bind host, or port remotely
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
        store.clearEvents();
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

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const code = Number.isInteger(err.statusCode) ? err.statusCode : 500;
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
