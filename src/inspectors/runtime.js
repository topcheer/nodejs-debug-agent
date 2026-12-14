'use strict';

const v8 = require('v8');
const os = require('os');
const { debugTool, debugMutatingTool } = require('../tool-registry');

// get_heap_stats
debugTool('get_heap_stats', 'Get V8 heap statistics: total, used, free space', {})(
  async function getHeapStats() {
    const stats = v8.getHeapStatistics();
    return {
      total_heap_size_mb: (stats.total_heap_size / 1024 / 1024).toFixed(2),
      used_heap_size_mb: (stats.used_heap_size / 1024 / 1024).toFixed(2),
      heap_size_limit_mb: (stats.heap_size_limit / 1024 / 1024).toFixed(2),
      free_heap_mb: (stats.total_heap_size - stats.used_heap_size) / 1024 / 1024,
      malloced_memory_mb: (stats.malloced_memory / 1024 / 1024).toFixed(2),
      number_of_native_contexts: stats.number_of_native_contexts,
    };
  }
);

const GC_COOLDOWN_MS = 10000;
const _sources = {
  cooldownUntilMs: 0,
};

// ── GC statistics (M8 contract get_gc_stats) ─────────────────────
// The observer is attached when the agent loads, so the counts start there and
// `node.observed_since` says when. perf_hooks gives one entry per collection with
// its kind (minor, major, incremental, weakcb) and its duration in milliseconds.
const GC_KINDS = { 1: 'minor', 4: 'major', 8: 'incremental', 16: 'weakcb' };
const gcStats = {
  observedSince: new Date().toISOString(),
  observerAttached: false,
  total: 0,
  pauseMs: 0,
  byKind: {},
};

function gcKindOf(entry) {
  const kind = entry.detail && typeof entry.detail.kind === 'number' ? entry.detail.kind : entry.kind;
  return GC_KINDS[kind] || 'other';
}

(function attachGcObserver() {
  try {
    const { PerformanceObserver } = require('perf_hooks');
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'gc') continue;
        const kind = gcKindOf(entry);
        gcStats.total++;
        gcStats.pauseMs += entry.duration;
        const bucket = gcStats.byKind[kind] || (gcStats.byKind[kind] = { count: 0, pauseMs: 0 });
        bucket.count++;
        bucket.pauseMs += entry.duration;
      }
    });
    observer.observe({ entryTypes: ['gc'] });
    gcStats.observerAttached = true;
  } catch (e) {
    // No GC entries in this runtime: the tool says so and reports zeros.
  }
})();

const round3 = (n) => Math.round(n * 1000) / 1000;

debugTool('get_gc_stats', 'Garbage collector statistics since the agent loaded: collections and pause time in total and per GC kind, and the live heap size', {})(
  async function getGcStats() {
    const byKind = {};
    for (const kind of Object.keys(gcStats.byKind).sort()) {
      byKind[kind] = { count: gcStats.byKind[kind].count, pause_ms: round3(gcStats.byKind[kind].pauseMs) };
    }
    return {
      collection_count: gcStats.total,
      generation_counts: Object.fromEntries(Object.keys(byKind).map((k) => [k, byKind[k].count])),
      pause_total_ms: round3(gcStats.pauseMs),
      heap_size_bytes: v8.getHeapStatistics().used_heap_size,
      last_gc: null,
      error: null,
      node: {
        observed_since: gcStats.observedSince,
        observer_attached: gcStats.observerAttached,
        by_kind: byKind,
      },
    };
  }
);

// trigger_gc (mutating: forces a GC in the host process; 10 s cooldown)
debugMutatingTool('trigger_gc', 'Trigger garbage collection and show before/after comparison (10 s cooldown between calls)', {})(
  async function triggerGc() {
    const now = Date.now();
    if (now < _sources.cooldownUntilMs) {
      const waitSec = Math.ceil((_sources.cooldownUntilMs - now) / 1000);
      return { error: `trigger_gc is on cooldown (10 seconds between runs; retry in ${waitSec} s)` };
    }
    _sources.cooldownUntilMs = now + GC_COOLDOWN_MS;
    const before = v8.getHeapStatistics().used_heap_size;
    if (global.gc) {
      global.gc();
    } else {
      return { error: 'Run with --expose-gc to enable manual GC' };
    }
    const after = v8.getHeapStatistics().used_heap_size;
    return {
      used_before_mb: (before / 1024 / 1024).toFixed(2),
      used_after_mb: (after / 1024 / 1024).toFixed(2),
      freed_mb: ((before - after) / 1024 / 1024).toFixed(2),
    };
  }
);

// get_system_info
debugTool('get_system_info', 'Get system info: CPUs, load average, uptime', {})(
  async function getSystemInfo() {
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      cpu_count: os.cpus().length,
      cpu_model: os.cpus()[0]?.model || 'unknown',
      total_memory_gb: (os.totalmem() / 1024 / 1024 / 1024).toFixed(2),
      free_memory_gb: (os.freemem() / 1024 / 1024 / 1024).toFixed(2),
      load_average: os.loadavg(),
      system_uptime: os.uptime(),
    };
  }
);

// get_v8_flags
debugTool('get_v8_flags', 'Get V8 engine flags and Harmony features status', {
  prefix: { type: 'string', description: 'Filter flags by prefix', required: false },
})(
  async function getV8Flags({ prefix }) {
    const flags = process.execArgv;
    const info = {
      v8_version: process.versions.v8,
      exec_argv: flags,
      harmony_flags: flags.filter(f => f.includes('harmony')),
    };
    if (prefix) {
      info.filtered = flags.filter(f => f.includes(prefix));
    }
    return info;
  }
);

module.exports = { _sources };
