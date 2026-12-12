'use strict';

const { debugTool } = require('../tool-registry');
const { redactString } = require('../redactor');

// In-memory ring buffer for HTTP request tracking
const MAX_REQUESTS = 500;
const buffer = [];

// Cumulative totals behind the flight recorder (get_metric_history /
// get_metric_trends): rates must not depend on the ring buffer's capacity, so
// every recorded request is counted here as well. Exported live, like
// activeRequests, so tests can isolate state.
const httpTotals = { count: 0, durationMs: 0, status5xx: 0, status4xx: 0 };

/**
 * Record an HTTP request. Call this from your middleware.
 */
function recordRequest(method, path, status, durationMs, client = '') {
  buffer.push({ timestamp: Date.now(), method, path, status, duration_ms: Math.round(durationMs * 100) / 100, client });
  if (buffer.length > MAX_REQUESTS) buffer.shift();

  httpTotals.count++;
  const ms = Number(durationMs);
  if (Number.isFinite(ms)) httpTotals.durationMs += ms;
  const code = Number(status);
  if (code >= 500) httpTotals.status5xx++;
  else if (code >= 400 && code < 500) httpTotals.status4xx++;
}

function getAll() {
  return buffer.map((r) => ({ ...r, path: redactString(r.path) }));
}

// In-flight requests between beginRequest() and the callback it returns.
// Exported live (like errorBuffer / pools elsewhere) so tests can isolate state.
const activeRequests = new Map();
let activeSeq = 0;

function activeSnapshot() {
  return Array.from(activeRequests.values());
}

/**
 * Register an in-flight HTTP request and get the callback to invoke when it
 * completes. The callback removes the request from the in-flight table and
 * records it (recordRequest) with its real duration; calling it more than
 * once is a no-op. Wrap your handlers with it:
 *
 *   const end = beginRequest(req.method, req.path, clientIP);
 *   res.on('finish', () => end(res.statusCode));
 *
 * @param {string} method
 * @param {string} path
 * @param {string} [client]
 * @returns {(status: number) => void}
 */
function beginRequest(method, path, client = '') {
  const rec = { id: ++activeSeq, method, path, client, started: Date.now() };
  activeRequests.set(rec.id, rec);
  let ended = false;
  return function end(status) {
    if (ended) return;
    ended = true;
    activeRequests.delete(rec.id);
    recordRequest(method, path, status, Date.now() - rec.started, client);
  };
}

// get_recent_requests
debugTool('get_recent_requests', 'Get recent HTTP requests from the in-memory ring buffer', {
  limit: { type: 'integer', description: 'Max results to return', required: false },
})(
  async function getRecentRequests({ limit }) {
    let reqs = getAll();
    if (limit) reqs = reqs.slice(-limit);
    return { total: buffer.length, requests: reqs.reverse() };
  }
);

// get_slow_requests
debugTool('get_slow_requests', 'Get slowest HTTP requests sorted by duration', {
  threshold_ms: { type: 'number', description: 'Minimum duration in ms', required: false },
})(
  async function getSlowRequests({ threshold_ms }) {
    let reqs = getAll();
    if (threshold_ms) reqs = reqs.filter(r => r.duration_ms >= threshold_ms);
    reqs.sort((a, b) => b.duration_ms - a.duration_ms);
    return { count: reqs.length, requests: reqs.slice(0, 20) };
  }
);

// get_active_requests - in-flight requests registered with beginRequest().
// NOTE: the libuv request list lives in active-handles.js under
// get_libuv_active_requests (the names used to collide).
debugTool('get_active_requests', 'HTTP requests in flight right now, oldest first, with age; only requests wrapped with beginRequest are tracked. Long-lived entries point at stuck handlers or slow downstream calls', {
  limit: { type: 'integer', description: 'Max requests to return (default 20)', required: false },
  min_duration_ms: { type: 'number', description: 'Only requests in flight for at least this long', required: false },
})(
  async function getActiveRequests({ limit, min_duration_ms } = {}) {
    let max = 20;
    const n = Number(limit);
    if (Number.isFinite(n) && n > 0) max = Math.floor(n);
    let minMs = 0;
    const m = Number(min_duration_ms);
    if (Number.isFinite(m) && m > 0) minMs = m;

    const now = Date.now();
    const snapshot = activeSnapshot();
    const total = snapshot.length;
    let oldest = 0;
    let stuck = 0;
    const entries = [];
    for (const r of snapshot) {
      const age = now - r.started;
      if (age > oldest) oldest = age;
      if (age > 30000) stuck++;
      if (age >= minMs) {
        entries.push({ method: r.method, path: redactString(r.path), client: r.client, age_ms: age, started_at: new Date(r.started).toISOString() });
      }
    }
    // Oldest first
    entries.sort((a, b) => b.age_ms - a.age_ms);

    const warnings = [];
    if (stuck > 0) warnings.push(`${stuck} request(s) in flight for more than 30 s`);

    return {
      total,
      oldest_age_ms: oldest,
      requests: entries.slice(0, max),
      tracking_hint: 'in-flight tracking needs handlers wrapped with beginRequest(method, path, client) from this package',
      warnings,
    };
  }
);

// get_error_requests
debugTool('get_error_requests', 'Get all error requests (4xx/5xx status codes)', {})(
  async function getErrorRequests() {
    const reqs = getAll().filter(r => r.status >= 400);
    reqs.sort((a, b) => b.duration_ms - a.duration_ms);
    return { count: reqs.length, requests: reqs };
  }
);

// get_request_stats
debugTool('get_request_stats', 'Get HTTP request statistics: count, P50/P95/P99 latency, error rate', {})(
  async function getRequestStats() {
    const reqs = getAll();
    if (reqs.length === 0) return { message: 'No requests recorded yet' };

    const durations = reqs.map(r => r.duration_ms).sort((a, b) => a - b);
    const n = durations.length;
    const pct = p => durations[Math.min(Math.ceil(p * n) - 1, n - 1)];
    const errors = reqs.filter(r => r.status >= 400).length;

    const byPath = {};
    for (const r of reqs) byPath[r.path] = (byPath[r.path] || 0) + 1;

    return {
      total_requests: n,
      error_count: errors,
      error_rate: `${(errors / n * 100).toFixed(1)}%`,
      latency_ms: {
        min: durations[0],
        p50: pct(0.5),
        p95: pct(0.95),
        p99: pct(0.99),
        max: durations[n - 1],
      },
      top_paths: Object.entries(byPath).sort((a, b) => b[1] - a[1]).slice(0, 10).reduce((o, [k, v]) => ({ ...o, [k]: v }), {}),
    };
  }
);

module.exports = { recordRequest, beginRequest, getAll, activeRequests, httpTotals };
