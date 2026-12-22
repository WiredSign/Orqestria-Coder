// orqestria-application-metrics v1
// Copy into a persistent Node.js app and commit it with the application's source.
import { createHash, timingSafeEqual } from 'node:crypto';

const PATH = '/_orqestria/metrics';
const INTERVAL_MS = 55_000; // Leave room for ordinary timer scheduling below the 60-second protocol limit.
const MAX_WINDOW_MS = 60_000;
const validToken = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{32,512}$/.test(value);
const digest = (value) => createHash('sha256').update(value).digest();

export function createMetrics({ token = process.env.ORQESTRIA_METRICS_TOKEN, slowDatabaseMs = 500 } = {}) {
  const tokenHash = validToken(token) ? digest(token) : null;
  const slowThreshold = Number.isFinite(slowDatabaseMs) && slowDatabaseMs >= 0 ? slowDatabaseMs : 500;
  const release = (process.env.ORQESTRIA_RELEASE_ID || process.env.ORQESTRIA_RELEASE || '').slice(0, 200);
  let started = performance.now(), wallStarted = Date.now(), cpu = process.cpuUsage(), completedAt = 0, completedWall = 0;
  let httpEnabled = false, dbEnabled = false, closed = false;
  let http = { count: 0, errors: 0, durationMs: 0 }, db = { count: 0, durationMs: 0, slow: 0 };
  let json = null;

  function completeWindow() {
    const current = performance.now(), wall = Date.now(), elapsed = current - started;
    const currentCpu = process.cpuUsage();
    // Timers pause during sleep or a stalled event loop. Do not invent a continuous interval.
    if (elapsed >= 1 && elapsed <= MAX_WINDOW_MS && wall - wallStarted >= 1 && wall - wallStarted <= MAX_WINDOW_MS) {
      const data = {
        schema: 1, measuredAt: new Date().toISOString(), windowMs: elapsed,
        ...(httpEnabled ? { http } : {}), ...(dbEnabled ? { db } : {}),
        process: {
          cpuPercent: ((currentCpu.user - cpu.user) + (currentCpu.system - cpu.system)) / (elapsed * 10),
          memoryBytes: process.memoryUsage.rss(),
        },
        ...(release ? { release } : {}),
      };
      json = JSON.stringify(data);
      completedAt = current;
      completedWall = wall;
    } else { json = null; }
    http = { count: 0, errors: 0, durationMs: 0 };
    db = { count: 0, durationMs: 0, slow: 0 };
    started = current;
    wallStarted = wall;
    cpu = currentCpu;
  }
  const timer = setInterval(completeWindow, INTERVAL_MS);
  timer.unref();

  function handleMetrics(request, response) {
    if ((request.url || '').split('?')[0] !== PATH) return false;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET') { response.statusCode = 405; response.setHeader('Allow', 'GET'); response.end(); return true; }
    if (!tokenHash || closed) { response.statusCode = 503; response.end(); return true; }
    const authorization = request.headers.authorization;
    const supplied = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!validToken(supplied) || !timingSafeEqual(tokenHash, digest(supplied))) { response.statusCode = 401; response.end(); return true; }
    if (request.url.includes('?')) { response.statusCode = 400; response.end(); return true; }
    if (json === null || performance.now() - completedAt > MAX_WINDOW_MS || Date.now() - completedWall > MAX_WINDOW_MS || Date.now() < completedWall) { response.statusCode = 503; response.end(); return true; }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.statusCode = 200;
    response.end(json);
    return true;
  }

  function middleware(request, response, next) {
    // Safe even if the host app mounts middleware before its endpoint handler.
    if ((request.url || '').split('?')[0] === PATH || closed) { next(); return; }
    httpEnabled = true;
    const begin = performance.now();
    response.once('finish', () => {
      if (closed) return;
      http.count++;
      if (response.statusCode >= 500 && response.statusCode < 600) http.errors++;
      http.durationMs += Math.max(0, performance.now() - begin);
    });
    next();
  }

  function recordDatabase(durationMs) {
    if (closed || !Number.isFinite(durationMs) || durationMs < 0) return;
    dbEnabled = true;
    db.count++;
    db.durationMs += durationMs;
    if (durationMs >= slowThreshold) db.slow++;
  }

  async function measureDatabase(operation) {
    const begin = performance.now();
    try { return await operation(); }
    finally { recordDatabase(Math.max(0, performance.now() - begin)); }
  }

  return { handleMetrics, middleware, recordDatabase, measureDatabase, close() { closed = true; clearInterval(timer); json = null; } };
}
