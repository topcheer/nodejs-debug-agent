'use strict';

const inspector = require('inspector');
const { debugToolWithTimeout } = require('../tool-registry');

// ── get_alloc_profile (M8 step 3 contract) ─────────────────────────
// Where the process allocates: a real time window. The call starts V8's sampling
// heap profiler (HeapProfiler.startSampling) on its own inspector session, waits
// duration_seconds, stops it (HeapProfiler.stopSampling) and disconnects: nothing
// stays on after the call, on any thread, and nothing runs before the first call.
// The sampler sees one allocation in many and scales up, so the figures are
// estimates (sampled: true). One profile at a time: while a CPU profile runs the
// tool answers available: false and says why, and the CPU profile answers
// already_running while a window is open.
const DEFAULT_SAMPLING_INTERVAL_BYTES = 64 * 1024;
const DEFAULT_WINDOW_SECONDS = 5;
const MIN_WINDOW_SECONDS = 1;
const MAX_WINDOW_SECONDS = 30;
const TIMEOUT_SECONDS = 35; // the contract: 30 s of window plus the stop and the aggregation

// The open window, if any: { startedAt, durationSeconds }
let window_ = null;

function isSampling() {
  return window_ !== null;
}

function post(session, method, params) {
  return new Promise((resolve, reject) => {
    session.post(method, params || {}, (err, result) => {
      if (err) reject(err); else resolve(result);
    });
  });
}

/** Resolves after ms, or rejects as soon as the call is cancelled (the caller stops the sampler). */
function waitForWindow(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    function onAbort() { cleanup(); reject(signal.reason || new Error('cancelled')); }
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Aggregate the sampling profile: bytes and samples per allocation site (the frame that allocated). */
function aggregateSites(profile) {
  const sampleCounts = new Map();
  for (const sample of profile.samples || []) sampleCounts.set(sample.nodeId, (sampleCounts.get(sample.nodeId) || 0) + 1);
  const sites = new Map();
  let totalBytes = 0;
  (function walk(node) {
    const cf = node.callFrame || {};
    if (cf.functionName !== '(root)') {
      const key = `${cf.functionName || ''}|${cf.url || ''}|${cf.lineNumber}`;
      const site = sites.get(key) || { function: cf.functionName || null, file: cf.url || null, line: cf.lineNumber >= 0 ? cf.lineNumber + 1 : null, bytes: 0, count: 0 };
      site.bytes += node.selfSize || 0;
      site.count += sampleCounts.get(node.id) || 0;
      sites.set(key, site);
      totalBytes += node.selfSize || 0;
    }
    for (const child of node.children || []) walk(child);
  })(profile.head);
  return { sites: [...sites.values()].sort((a, b) => b.bytes - a.bytes || (a.function || '').localeCompare(b.function || '')), totalBytes, samples: (profile.samples || []).length };
}

function unavailable(message) {
  return {
    available: false,
    window_seconds: null,
    since: null,
    total_bytes: null,
    sampled: true,
    sites: [],
    truncated: false,
    message,
    error: null,
    node: { sampling_interval_bytes: DEFAULT_SAMPLING_INTERVAL_BYTES },
  };
}

debugToolWithTimeout('get_alloc_profile', 'Where the process allocates: sites (function, file, line) with the most bytes, sampled over duration_seconds (1-30, default 5), most first', {
  duration_seconds: { type: 'integer', description: 'Window in seconds (1 to 30, default 5).', required: false },
  limit: { type: 'integer', description: 'Sites to return at most (1 to 200, default 20).', required: false },
}, TIMEOUT_SECONDS)(
  async function getAllocProfile({ duration_seconds, limit }, signal) {
    let windowSeconds = Number(duration_seconds);
    if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) windowSeconds = DEFAULT_WINDOW_SECONDS;
    windowSeconds = Math.min(Math.max(Math.floor(windowSeconds), MIN_WINDOW_SECONDS), MAX_WINDOW_SECONDS);
    const asked = Number(limit);
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 200) : 20;

    const cpu = require('./cpu-profile');
    if (cpu.isProfiling()) {
      return unavailable('A CPU profile is running; one profile at a time. Call stop_cpu_profile (or wait for its duration_seconds) and call get_alloc_profile again.');
    }
    if (window_) {
      return unavailable(`An allocation sampling window started at ${window_.startedAt} is open for ${window_.durationSeconds} s; call get_alloc_profile again once it has ended.`);
    }

    const session = new inspector.Session();
    const since = new Date();
    try {
      session.connect();
      await post(session, 'HeapProfiler.enable');
      await post(session, 'HeapProfiler.startSampling', { samplingInterval: DEFAULT_SAMPLING_INTERVAL_BYTES });
    } catch (e) {
      try { session.disconnect(); } catch (_) {}
      return unavailable(`The sampling heap profiler of this process could not be started: ${e.message}`);
    }
    window_ = { startedAt: since.toISOString(), durationSeconds: windowSeconds };

    try {
      await waitForWindow(windowSeconds * 1000, signal);
      const result = await post(session, 'HeapProfiler.stopSampling');
      const agg = aggregateSites(result.profile || { head: { callFrame: {} }, samples: [] });
      const shown = agg.sites.slice(0, cap);
      return {
        available: true,
        window_seconds: windowSeconds,
        since: since.toISOString(),
        total_bytes: agg.totalBytes,
        sampled: true,
        sites: shown,
        truncated: agg.sites.length > shown.length,
        message: agg.totalBytes === 0
          ? `Nothing was allocated during the ${windowSeconds} s window that the sampler saw (one sample every ${DEFAULT_SAMPLING_INTERVAL_BYTES} bytes).`
          : null,
        error: null,
        node: {
          sampling_interval_bytes: DEFAULT_SAMPLING_INTERVAL_BYTES,
          allocations_sampled: agg.samples,
          distinct_sites: agg.sites.length,
        },
      };
    } catch (e) {
      // A cancelled or failed window: the sampler is stopped in finally; say what happened.
      return { ...unavailable(`The ${windowSeconds} s window did not complete: ${e.message}`), since: since.toISOString(), error: signal && signal.aborted ? null : String(e.message) };
    } finally {
      // Nothing stays on: the sampling profiler is stopped and the session closed.
      try { await post(session, 'HeapProfiler.stopSampling'); } catch (_) {}
      try { session.disconnect(); } catch (_) {}
      window_ = null;
    }
  }
);

module.exports = { isSampling };
