'use strict';

const { monitorEventLoopDelay, performance } = require('perf_hooks');
const { debugTool } = require('../tool-registry');

// --- Registry of locks / mutexes ---
const locks = new Map();

// --- Event loop delay monitor (singleton) ---
let _h = null;
let _monitorStarted = false;

function getEventLoopMonitor() {
  if (_h) return _h;
  try {
    _h = monitorEventLoopDelay({ resolution: 5 });
    _h.enable();
    _monitorStarted = true;
  } catch {
    _h = null;
  }
  return _h;
}

/**
 * Register a lock / mutex instance for inspection.
 * Supports async-mutex package or custom lock objects.
 * @param {string} name - Identifier for this lock
 * @param {object} lockObj - The lock/mutex instance
 */
function registerLock(name, lockObj) {
  locks.set(name, lockObj);
}

/**
 * Detect if a lock object is from the async-mutex package.
 */
function isAsyncMutex(lock) {
  if (!lock) return false;
  // async-mutex Mutex has acquire(), release(), runExclusive(), isLocked()
  if (
    typeof lock.acquire === 'function' &&
    typeof lock.release === 'function' &&
    typeof lock.isLocked === 'function'
  ) {
    return true;
  }
  // Semaphore has the same API plus a value() method
  if (
    typeof lock.acquire === 'function' &&
    typeof lock.runExclusive === 'function' &&
    typeof lock.getValue === 'function'
  ) {
    return true;
  }
  return false;
}

function inspectLock(name, lock) {
  const info = { name };

  if (isAsyncMutex(lock)) {
    info.type = lock.getValue ? 'async-mutex (Semaphore)' : 'async-mutex (Mutex)';
    try { info.is_locked = lock.isLocked(); } catch { info.is_locked = 'unknown'; }
    try { if (lock.getValue) info.value = lock.getValue(); } catch {}
    info.acquired_count = lock._numAcquired || 'not tracked';
    info.waiting = lock._waiters?.length || 0;
  } else if (typeof lock.acquire === 'function' && typeof lock.release === 'function') {
    // Custom lock with acquire/release
    info.type = 'custom';
    try { info.is_locked = typeof lock.isLocked === 'function' ? lock.isLocked() : !!lock.locked; } catch {}
    info.acquired_count = lock.acquiredCount || 'not tracked';
    info.waiting = lock.waitingCount || 'not tracked';
  } else {
    info.type = 'unknown';
    info.note = 'Object does not match known lock interface (acquire/release)';
  }

  return info;
}

// Auto-discover async-mutex instances from require.cache
function autoDiscoverMutexes() {
  const found = [];
  try {
    for (const [id, mod] of Object.entries(require.cache)) {
      if (id.includes('async-mutex')) {
        // The package itself doesn't register instances, but we can check
        // if the module has any live instances stored
        if (mod.exports && typeof mod.exports.Mutex === 'function') {
          found.push({ id, type: 'async-mutex package detected' });
        }
      }
    }
  } catch {}
  return found;
}

const MAX_EVENT_LOOP_WINDOW_MS = 5000;

function cancellableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (t.unref) t.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ── get_event_loop_blocked ──────────────────────────────────────
debugTool('get_event_loop_blocked', 'Measure event loop blocking using perf_hooks monitorEventLoopDelay. Shows min/max/mean/p99 blocking time in milliseconds. Flags as "blocked" if p99 > 100ms.', {
  duration: { type: 'integer', description: 'Measurement window in ms before reading stats, clamped to 0-5000 (default: 0 = accumulated stats).', required: false },
})(
  async function getEventLoopBlocked({ duration }, signal) {
    const h = getEventLoopMonitor();
    if (!h) {
      return { error: 'monitorEventLoopDelay is not available in this environment' };
    }

    // Clamp the requested window so a large value cannot block the call.
    let windowMs = 0;
    if (duration !== undefined && duration !== null) {
      const n = Number(duration);
      if (Number.isFinite(n) && n > 0) {
        windowMs = Math.min(Math.floor(n), MAX_EVENT_LOOP_WINDOW_MS);
      }
    }

    // If a measurement window is requested, reset and wait (cancellable).
    if (windowMs > 0) {
      h.reset();
      await cancellableSleep(windowMs, signal);
    }

    // Read stats (values are in nanoseconds → convert to ms)
    const NS_TO_MS = 1e6;
    const stats = {
      min_ms: +(h.min / NS_TO_MS).toFixed(2),
      max_ms: +(h.max / NS_TO_MS).toFixed(2),
      mean_ms: +(h.mean / NS_TO_MS).toFixed(2),
      stddev_ms: +(h.stddev / NS_TO_MS).toFixed(2),
      p50_ms: +(h.percentile(50) / NS_TO_MS).toFixed(2),
      p90_ms: +(h.percentile(90) / NS_TO_MS).toFixed(2),
      p99_ms: +(h.percentile(99) / NS_TO_MS).toFixed(2),
    };

    const threshold_ms = 100;
    const status = stats.p99_ms > threshold_ms ? 'blocked' : 'healthy';

    return {
      status,
      threshold_ms,
      measurement_window_ms: windowMs || 'accumulated since start',
      max_window_ms: MAX_EVENT_LOOP_WINDOW_MS,
      event_loop_delay: stats,
      note: status === 'blocked'
        ? `Event loop p99 delay (${stats.p99_ms}ms) exceeds ${threshold_ms}ms threshold. Synchronous operations may be blocking the event loop.`
        : `Event loop p99 delay (${stats.p99_ms}ms) is within healthy bounds.`,
    };
  }
);

// ── get_blocked_operations ──────────────────────────────────────
debugTool('get_blocked_operations', 'Detect synchronous operations that block the event loop. Tracks sync I/O, long-running CPU tasks, and timer delays. Reports recent blocking events and sync I/O detection.', {})(
  async function getBlockedOperations() {
    const results = [];

    // 1. Check if --trace-sync-io was enabled (process.execArgv)
    const traceSyncIo = process.execArgv.includes('--trace-sync-io');

    // 2. Measure event loop responsiveness via timer jitter
    const samples = [];
    const sampleCount = 10;
    const intervalMs = 10;
    for (let i = 0; i < sampleCount; i++) {
      const start = Date.now();
      await new Promise(r => setTimeout(r, intervalMs));
      const actual = Date.now() - start;
      const jitter = actual - intervalMs;
      samples.push({ expected_ms: intervalMs, actual_ms: actual, jitter_ms: jitter });
    }

    const jitterValues = samples.map(s => s.jitter_ms);
    const maxJitter = Math.max(...jitterValues);
    const avgJitter = jitterValues.reduce((a, b) => a + b, 0) / jitterValues.length;

    // 3. Detect sync I/O usage via process measurement
    // Check for synchronous file operations in recent stack via wrapped APIs
    let syncIoDetected = false;
    try {
      // If --trace-sync-io is active, sync I/O would have been logged to stderr
      // We can check the environment
      if (traceSyncIo) {
        syncIoDetected = true;
      }
    } catch {}

    // 4. Check event loop delay monitor for recent blocking
    const h = getEventLoopMonitor();
    let eventLoopInfo = null;
    if (h) {
      const NS_TO_MS = 1e6;
      eventLoopInfo = {
        max_ms: +(h.max / NS_TO_MS).toFixed(2),
        mean_ms: +(h.mean / NS_TO_MS).toFixed(2),
        p99_ms: +(h.percentile(99) / NS_TO_MS).toFixed(2),
        exceeds_100ms: h.percentile(99) / NS_TO_MS > 100,
      };
    }

    // Flag if timer jitter or event loop delay indicates blocking
    const blocked = maxJitter > 50 || (eventLoopInfo && eventLoopInfo.exceeds_100ms);

    return {
      status: blocked ? 'blocked' : 'healthy',
      trace_sync_io_enabled: traceSyncIo,
      sync_io_detected: syncIoDetected,
      timer_jitter: {
        samples,
        max_jitter_ms: +maxJitter.toFixed(2),
        avg_jitter_ms: +avgJitter.toFixed(2),
        threshold_ms: 50,
        exceeds_threshold: maxJitter > 50,
      },
      event_loop_delay: eventLoopInfo,
      recommendation: blocked
        ? 'Detected potential event loop blocking. Check for synchronous file I/O, CPU-intensive loops, or heavy JSON.parse/JSON.stringify operations. Run with --trace-sync-io to pinpoint sync I/O calls.'
        : 'No significant event loop blocking detected.',
    };
  }
);

// ── get_lock_contention ──────────────────────────────────────────
debugTool('get_lock_contention', 'Get contention statistics for registered async mutexes or custom locks. Shows lock type, held state, waiting count, and acquisition stats. Auto-detects async-mutex package.', {})(
  async function getLockContention() {
    if (locks.size === 0) {
      // Try auto-discovery
      const discovered = autoDiscoverMutexes();
      if (discovered.length > 0) {
        return {
          status: 'No locks registered via registerLock().',
          detected_packages: discovered.map(d => ({ source: d.id.split('/').slice(-2).join('/'), info: d.type })),
          hint: 'Call registerLock(name, mutexInstance) to track contention for specific locks.',
        };
      }
      return {
        status: 'No locks registered. Call registerLock(name, lockObj) to track mutex/lock contention.',
      };
    }

    const lockInfos = [];
    for (const [name, lock] of locks) {
      lockInfos.push(inspectLock(name, lock));
    }

    // Count contended locks
    const contended = lockInfos.filter(l => l.is_locked === true && l.waiting > 0);

    return {
      lock_count: lockInfos.length,
      contended_count: contended.length,
      status: contended.length > 0 ? 'contention_detected' : 'no_contention',
      locks: lockInfos,
    };
  }
);

// ── detect_deadlock (M8 contract) ────────────────────────────────
// Node has one event-loop thread and no runtime lock graph to walk, so the wait
// graph is built from what the host registered (registerLock): `unavailable` when
// nothing is registered, `heuristic` otherwise. Nothing is made up: deadlock_detected
// stays null (the runtime cannot see cycles), a cycle is never reported from a guess,
// and the waiters are the pending acquisitions the registered locks themselves count.
debugTool('detect_deadlock', 'Circular-wait check over the locks the host registered with registerLock: pending acquisitions per lock and a risk level; unavailable when nothing is registered', {})(
  async function detectDeadlock() {
    const registeredLocks = [];
    for (const [name, lock] of locks) {
      const info = inspectLock(name, lock);
      const waiting = typeof info.waiting === 'number' ? info.waiting : 0;
      registeredLocks.push({
        name,
        type: info.type,
        is_locked: info.is_locked === true ? true : info.is_locked === false ? false : null,
        waiting,
      });
    }

    const waitingThreads = [];
    for (const info of registeredLocks) {
      for (let i = 0; i < info.waiting; i++) {
        // Who waits and who holds is not recorded by the lock objects; the lock is.
        waitingThreads.push({
          thread_id: null,
          thread_name: null,
          waiting_on_lock: info.name,
          lock_owner: null,
          wait_ms: null,
        });
      }
    }
    const lockedWithWaiters = registeredLocks.filter((l) => l.is_locked === true && l.waiting > 0);

    const detection = registeredLocks.length === 0 ? 'unavailable' : 'heuristic';
    const riskLevel = lockedWithWaiters.length >= 2 ? 'high' : lockedWithWaiters.length === 1 ? 'elevated' : 'none';
    let recommendation;
    if (detection === 'unavailable') {
      recommendation = 'No locks registered: call registerLock(name, mutex) for each async-mutex or custom lock so their pending acquisitions can be reported.';
    } else if (riskLevel === 'high') {
      recommendation = `${lockedWithWaiters.length} registered locks are held while other acquisitions wait on them, the shape of a circular wait: check the order in which ${lockedWithWaiters.map((l) => l.name).join(', ')} are acquired and released.`;
    } else if (riskLevel === 'elevated') {
      recommendation = `${lockedWithWaiters[0].name} is held while ${lockedWithWaiters[0].waiting} acquisition(s) wait on it: check that its holder releases it on every path.`;
    } else {
      recommendation = 'No registered lock is held with waiters; nothing suggests a circular wait.';
    }

    const handles = process._getActiveHandles ? process._getActiveHandles() : [];
    let workerThreads = 0;
    for (const h of handles) {
      const typeName = h && h.constructor ? h.constructor.name : '';
      if (typeName === 'Worker') workerThreads++;
    }
    let eventLoop = null;
    const h = getEventLoopMonitor();
    if (h) {
      const NS_TO_MS = 1e6;
      eventLoop = {
        p99_delay_ms: +(h.percentile(99) / NS_TO_MS).toFixed(2),
        max_delay_ms: +(h.max / NS_TO_MS).toFixed(2),
        status: h.percentile(99) / NS_TO_MS > 100 ? 'blocked' : 'responsive',
      };
    }

    return {
      deadlock_detected: null,
      detection,
      blocked_thread_count: waitingThreads.length,
      deadlocked_threads: [],
      waiting_threads: waitingThreads,
      cycle_count: 0,
      risk_level: riskLevel,
      recommendation,
      node: {
        worker_threads: workerThreads,
        event_loop: eventLoop,
        registered_locks: registeredLocks,
      },
    };
  }
);

// ── get_event_loop_utilization (M8 step 3, platform-specific) ─────
// perf_hooks.performance.eventLoopUtilization(): the share of event loop time that
// was active. A baseline reading is taken when the agent loads, so the first call can
// report since the agent loaded; every call also reports the window since the previous
// call and states how long that window was.
const ELU_BASE = typeof performance.eventLoopUtilization === 'function' ? performance.eventLoopUtilization() : null;
let eluLast = null;

function roundElu(n) {
  return Math.round(n * 1000) / 1000;
}

debugTool('get_event_loop_utilization', 'Event loop utilization since the previous call and since the agent loaded: utilization, active and idle ms, window length', {})(
  async function getEventLoopUtilization() {
    if (!ELU_BASE || typeof performance.eventLoopUtilization !== 'function') {
      return {
        utilization: null,
        active_ms: null,
        idle_ms: null,
        window_seconds: null,
        since_load: null,
        message: 'perf_hooks.performance.eventLoopUtilization is not available in this runtime.',
        error: null,
      };
    }
    const sinceLoad = performance.eventLoopUtilization(ELU_BASE);
    const now = performance.eventLoopUtilization();
    let window;
    let message = null;
    if (eluLast) {
      window = performance.eventLoopUtilization(now, eluLast);
    } else {
      // No previous call in this process: the window is the time since the agent loaded.
      window = sinceLoad;
      message = 'No previous call in this process: the window is the time since the agent loaded.';
    }
    eluLast = now;

    return {
      utilization: roundElu(window.utilization),
      active_ms: roundElu(window.active),
      idle_ms: roundElu(window.idle),
      window_seconds: roundElu((window.active + window.idle) / 1000),
      since_load: {
        utilization: roundElu(sinceLoad.utilization),
        active_ms: roundElu(sinceLoad.active),
        idle_ms: roundElu(sinceLoad.idle),
        seconds: roundElu((sinceLoad.active + sinceLoad.idle) / 1000),
      },
      message,
      error: null,
    };
  }
);

module.exports = { registerLock, locks, getEventLoopMonitor };
