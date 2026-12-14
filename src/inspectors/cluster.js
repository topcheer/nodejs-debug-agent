'use strict';

const { debugTool } = require('../tool-registry');

// ── get_cluster_info ──────────────────────────────────────────────
debugTool('get_cluster_info', 'Get Node.js cluster module information: isMaster/isPrimary, worker count, worker IDs, and per-worker status', {})(
  async function getClusterInfo() {
    let cluster;
    try { cluster = require('cluster'); } catch { return { error: 'cluster module not available' }; }

    const info = {
      is_master: cluster.isMaster,
      is_primary: cluster.isPrimary !== undefined ? cluster.isPrimary : cluster.isMaster,
      is_worker: cluster.isWorker,
      scheduling_policy: cluster.schedulingPolicy || 'unknown',
    };

    // List workers
    const workers = Object.entries(cluster.workers || {}).map(([id, worker]) => {
      const w = {
        id: Number(id),
        pid: worker.process?.pid,
        is_connected: worker.isConnected(),
        is_dead: worker.isDead(),
        suicide: worker.suicide,
      };

      // Worker process details
      if (worker.process) {
        w.process = {
          pid: worker.process.pid,
          killed: worker.process.killed,
          exit_code: worker.process.exitCode,
        };
      }

      return w;
    });

    info.worker_count = workers.length;
    info.worker_ids = workers.map(w => w.id);
    info.workers = workers;

    // Primary-specific info
    if (cluster.isPrimary) {
      info.settings = cluster.settings || {};
      info.setup_primary = typeof cluster.setupPrimary === 'function';
    }

    return info;
  }
);

// ── get_worker_threads ────────────────────────────────────────────
debugTool('get_worker_threads', 'List Node.js worker_threads status: active worker threads, their thread IDs, resource limits, and message ports', {})(
  async function getWorkerThreads() {
    let workerThreads;
    try {
      workerThreads = require('worker_threads');
    } catch {
      return { error: 'worker_threads not available in this environment' };
    }

    const info = {
      is_main_thread: workerThreads.isMainThread,
      thread_id: workerThreads.threadId,
      worker_threads: [],
    };

    // If we're in the main thread, try to discover active workers
    // Node.js doesn't have a global registry of worker_threads, so we scan active handles
    // (older Node lists Worker instances there) and add the Workers recorded through the
    // worker_threads diagnostics channel (liveWorkers below): current Node no longer
    // lists Worker instances among the active handles.
    const handles = process._getActiveHandles ? process._getActiveHandles() : [];
    const messagePorts = [];
    const workerInstances = [];
    const seenThreadIds = new Set();

    for (const handle of handles) {
      const typeName = handle.constructor?.name || '';

      // MessagePort instances indicate worker thread communication
      if (typeName === 'MessagePort' || (handle.constructor && handle.constructor.name === 'MessagePort')) {
        messagePorts.push({
          type: 'MessagePort',
          has_started: handle._started || false,
          closed: handle._closed || false,
        });
      }

      // Worker instances
      if (typeName === 'Worker' || (handle.constructor && handle.constructor.name === 'Worker')) {
        if (seenThreadIds.has(handle.threadId)) continue;
        seenThreadIds.add(handle.threadId);
        workerInstances.push({
          type: 'Worker',
          thread_id: handle.threadId,
          resource_limits: handle.resourceLimits || null,
        });
      }
    }

    for (const worker of liveWorkers) {
      if (seenThreadIds.has(worker.threadId)) continue;
      seenThreadIds.add(worker.threadId);
      workerInstances.push({
        type: 'Worker',
        thread_id: worker.threadId,
        resource_limits: worker.resourceLimits || null,
      });
    }
    workerInstances.sort((a, b) => a.thread_id - b.thread_id);

    // Also check active requests for any pending worker operations
    const requests = process._getActiveRequests ? process._getActiveRequests() : [];

    info.active_message_ports = messagePorts.length;
    info.active_workers = workerInstances.length;
    info.worker_threads = workerInstances;
    info.message_ports = messagePorts;

    // Resource limits of the current thread (if available)
    if (workerThreads.resourceLimits) {
      info.current_resource_limits = formatResourceLimits(workerThreads.resourceLimits);
    }

    // Parent port info (only in worker threads)
    if (!workerThreads.isMainThread) {
      info.parent_port = workerThreads.parentPort ? {
        type: 'MessagePort',
        closed: workerThreads.parentPort._closed || false,
      } : null;
    }

    return info;
  }
);

function formatResourceLimits(limits) {
  if (!limits) return null;
  const toMB = v => v != null ? (v / 1024 / 1024).toFixed(2) : undefined;
  return {
    max_old_generation_size_mb: toMB(limits.maxOldGenerationSizeMb),
    max_young_generation_size_mb: toMB(limits.maxYoungGenerationSizeMb),
    code_range_size_mb: toMB(limits.codeRangeSizeMb),
    stack_size_mb: toMB(limits.stackSizeMb),
  };
}

// ── get_thread_summary (M8 contract) ────────────────────────────
// The threads the runtime can see: the main thread, worker_threads Workers and
// cluster workers (through the active handles). Node has no thread states, no
// daemon flag and no peak count, and no cheap OS thread count outside Linux
// (/proc/self/status): those common keys are null, never dropped.
const THREADS_LIMIT = 100;

function osThreadCount() {
  if (process.platform !== 'linux') return null;
  try {
    const status = require('fs').readFileSync('/proc/self/status', 'utf8');
    const m = /^Threads:\s*(\d+)$/m.exec(status);
    return m ? Number(m[1]) : null;
  } catch (e) {
    return null;
  }
}

// Worker instances are not in process._getActiveHandles() on current Node, so the
// worker_threads diagnostics channel (published with { worker } when a Worker is
// created) records them; they leave on 'exit'. Workers created before the agent
// loaded are not seen, and node.worker_tracking says so.
const liveWorkers = new Set();
(function trackWorkers() {
  try {
    const dc = require('diagnostics_channel');
    dc.subscribe('worker_threads', ({ worker }) => {
      if (!worker || typeof worker.on !== 'function') return;
      liveWorkers.add(worker);
      worker.on('exit', () => liveWorkers.delete(worker));
    });
  } catch (e) {
    // No diagnostics channel: only what the active handles list is reported.
  }
})();

function activeWorkerThreads() {
  const byId = new Map();
  for (const worker of liveWorkers) {
    byId.set(worker.threadId, { thread_id: worker.threadId });
  }
  const handles = process._getActiveHandles ? process._getActiveHandles() : [];
  for (const handle of handles) {
    if (handle && handle.constructor && handle.constructor.name === 'Worker' && !byId.has(handle.threadId)) {
      byId.set(handle.threadId, { thread_id: handle.threadId });
    }
  }
  return [...byId.values()].sort((a, b) => a.thread_id - b.thread_id);
}

function activeClusterWorkers() {
  let cluster;
  try { cluster = require('cluster'); } catch (e) { return []; }
  return Object.values(cluster.workers || {}).map((w) => ({ id: w.id, pid: w.process && w.process.pid }));
}

debugTool('get_thread_summary', 'Threads of the process: OS thread count (Linux), the main thread, worker_threads Workers and cluster workers with their ids; no states in Node', {})(
  async function getThreadSummary() {
    const workerThreads = require('worker_threads');
    const osThreads = osThreadCount();
    const workers = activeWorkerThreads();
    const clusterWorkers = activeClusterWorkers();

    const all = [
      { name: 'main', id: workerThreads.threadId, state: null, daemon: null, kind: 'main' },
      ...workers.map((w) => ({ name: null, id: w.thread_id, state: null, daemon: null, kind: 'worker' })),
      ...clusterWorkers.map((w) => ({ name: null, id: w.id, state: null, daemon: null, kind: 'cluster_worker', pid: w.pid })),
    ];
    const threads = all.slice(0, THREADS_LIMIT);

    const activeRequests = {};
    const requests = process._getActiveRequests ? process._getActiveRequests() : [];
    for (const r of requests) {
      const type = r && r.constructor ? r.constructor.name : 'unknown';
      activeRequests[type] = (activeRequests[type] || 0) + 1;
    }
    const handles = process._getActiveHandles ? process._getActiveHandles() : [];

    const threadpoolConfigured = process.env.UV_THREADPOOL_SIZE !== undefined && process.env.UV_THREADPOOL_SIZE !== '';
    const threadpoolSize = threadpoolConfigured ? (parseInt(process.env.UV_THREADPOOL_SIZE, 10) || 4) : 4;

    return {
      total_threads: osThreads,
      threads,
      threads_truncated: all.length - threads.length,
      thread_states: null,
      daemon_threads: null,
      peak_threads: null,
      node: {
        is_main_thread: workerThreads.isMainThread,
        thread_id: workerThreads.threadId,
        worker_threads_count: workers.length,
        worker_threads: workers,
        worker_tracking: 'worker_threads diagnostics channel (workers created after the agent loaded) plus the active handles',
        cluster_workers_count: clusterWorkers.length,
        libuv_threadpool_size: { size: threadpoolSize, configured: threadpoolConfigured },
        active_requests: activeRequests,
        active_handles: handles.length,
        cpu_count: require('os').availableParallelism ? require('os').availableParallelism() : require('os').cpus().length,
        os_threads: osThreads,
      },
    };
  }
);

module.exports = { liveWorkers };
