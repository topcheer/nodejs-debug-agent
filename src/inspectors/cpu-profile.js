'use strict';

const inspector = require('inspector');
const { debugTool } = require('../tool-registry');

// --- CPU profiling state (M8 contracts: start_cpu_profile, stop_cpu_profile, get_top_functions) ---
// start_cpu_profile returns at once; the profile runs in the background for duration_seconds
// or until stop_cpu_profile. The in-process inspector session of the main thread has no
// Target domain, so worker_threads Workers (their own V8 isolate) cannot be sampled from
// here: node.coverage says so instead of pretending.
let profiling = null; // { session, profileId, startedAt, durationSeconds, samplingIntervalUs, timer, startedAtMs }
let lastProfile = null; // { functions, elapsedSeconds, totalSamples, totalNodes, finishedAt, autoStopped, samplingIntervalUs }
let profileCounter = 0;

const MIN_PROFILE_DURATION_SECONDS = 1;
const MAX_PROFILE_DURATION_SECONDS = 120;
const DEFAULT_PROFILE_DURATION_SECONDS = 10;
const DEFAULT_SAMPLING_INTERVAL_US = 100;

const round3 = (n) => Math.round(n * 1000) / 1000;

/** What this profile covers: the main thread, and why Workers are not in it. */
function coverage() {
  let workerCount = null;
  try {
    const cluster = require('./cluster');
    if (cluster && cluster.liveWorkers instanceof Set) workerCount = cluster.liveWorkers.size;
  } catch (e) {
    workerCount = null;
  }
  return {
    main_thread: true,
    worker_threads: workerCount,
    worker_threads_profiled: 0,
    note: 'Only the main thread is sampled: worker_threads Workers run in their own V8 isolate and the in-process inspector session has no Target domain to attach to them. A Worker that loads the agent itself is profiled by its own instance.',
  };
}

function clampDuration(value) {
  let duration = Number(value);
  if (!Number.isFinite(duration) || duration <= 0) duration = DEFAULT_PROFILE_DURATION_SECONDS;
  return Math.min(Math.max(Math.floor(duration), MIN_PROFILE_DURATION_SECONDS), MAX_PROFILE_DURATION_SECONDS);
}

function post(session, method, params) {
  return new Promise((resolve, reject) => {
    session.post(method, params || {}, (err, result) => {
      if (err) reject(err); else resolve(result);
    });
  });
}

/**
 * start_cpu_profile — start sampling the main thread and return at once (M8 contract).
 */
debugTool('start_cpu_profile', 'Start CPU sampling of the main thread in the background and return at once; it stops by itself after duration_seconds (1-120, default 10) or with stop_cpu_profile', {
  duration_seconds: { type: 'integer', description: 'Duration in seconds before the profile stops by itself, clamped to 1-120 (default 10).', required: false },
})(
  async function startCpuProfile({ duration_seconds }) {
    const duration = clampDuration(duration_seconds);

    // One profile at a time, in both directions: an allocation sampling window
    // (get_alloc_profile) is open, so this call reports it instead of starting.
    let alloc = null;
    try { alloc = require('./alloc-profile'); } catch (_) { /* not loaded: no allocation window can be open */ }
    if (!profiling && alloc && alloc.isSampling && alloc.isSampling()) {
      return {
        status: 'already_running',
        active: true,
        duration_seconds: duration,
        started_at: null,
        message: 'An allocation sampling window (get_alloc_profile) is open; one profile at a time. Call start_cpu_profile once it has ended.',
        error: null,
        profile_id: null,
        sampling_interval_us: DEFAULT_SAMPLING_INTERVAL_US,
        node: { profile_id: null, sampling_interval_us: DEFAULT_SAMPLING_INTERVAL_US, coverage: coverage() },
      };
    }

    if (profiling) {
      return {
        status: 'already_running',
        active: true,
        duration_seconds: profiling.durationSeconds,
        started_at: profiling.startedAt,
        message: `A CPU profile started at ${profiling.startedAt} is already running; it stops by itself after ${profiling.durationSeconds} s or with stop_cpu_profile.`,
        error: null,
        profile_id: profiling.profileId,
        sampling_interval_us: profiling.samplingIntervalUs,
        node: { profile_id: profiling.profileId, sampling_interval_us: profiling.samplingIntervalUs, coverage: coverage() },
      };
    }

    const samplingIntervalUs = DEFAULT_SAMPLING_INTERVAL_US;
    profileCounter++;
    const profileId = `cpu-${Date.now()}-${profileCounter}`;
    const session = new inspector.Session();

    try {
      session.connect();
      await post(session, 'Profiler.enable');
      await post(session, 'Profiler.setSamplingInterval', { interval: samplingIntervalUs });
      await post(session, 'Profiler.start');
    } catch (e) {
      try { session.disconnect(); } catch (_) {}
      return {
        status: 'error',
        active: false,
        duration_seconds: duration,
        started_at: null,
        message: null,
        error: `Failed to start profiling: ${e.message}`,
        profile_id: null,
        sampling_interval_us: samplingIntervalUs,
        node: { profile_id: null, sampling_interval_us: samplingIntervalUs, coverage: coverage() },
      };
    }

    const startedAtMs = Date.now();
    profiling = { session, profileId, startedAt: new Date(startedAtMs).toISOString(), startedAtMs, durationSeconds: duration, samplingIntervalUs, timer: null };

    // The profile runs in the background: it stops by itself after the duration.
    profiling.timer = setTimeout(() => {
      finishProfile(true).catch(() => {
        // Auto-stop failed: a later stop_cpu_profile reports it
      });
    }, duration * 1000);
    if (profiling.timer.unref) profiling.timer.unref();

    return {
      status: 'started',
      active: true,
      duration_seconds: duration,
      started_at: profiling.startedAt,
      message: `CPU profiling runs in the background and stops by itself in ${duration} s (or with stop_cpu_profile). Only the main thread is sampled; see node.coverage.`,
      error: null,
      profile_id: profileId,
      sampling_interval_us: samplingIntervalUs,
      node: { profile_id: profileId, sampling_interval_us: samplingIntervalUs, coverage: coverage() },
    };
  }
);

/**
 * Stop the running profile (or let the timer finish it) and keep the parsed result.
 */
async function finishProfile(autoStopped) {
  if (!profiling) return lastProfile;
  const current = profiling;
  profiling = null;
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  const elapsedSeconds = round3((Date.now() - current.startedAtMs) / 1000);
  let profile;
  try {
    const result = await post(current.session, 'Profiler.stop');
    profile = result && result.profile;
  } finally {
    try { current.session.disconnect(); } catch (_) {}
  }
  if (!profile) throw new Error('No profile data returned');
  const functions = parseProfile(profile);
  const totalSamples = (profile.samples || []).length;
  lastProfile = {
    profileId: current.profileId,
    functions,
    elapsedSeconds,
    totalSamples,
    totalNodes: (profile.nodes || []).length,
    finishedAt: new Date().toISOString(),
    autoStopped: !!autoStopped,
    samplingIntervalUs: current.samplingIntervalUs,
  };
  return lastProfile;
}

/**
 * Parse a V8 CPU profile into per-function rows (the contract's entry shape; V8's
 * camelCase fields stay next to it). self_ms / total_ms come from timeDeltas (microseconds).
 */
function parseProfile(profile) {
  const nodes = profile.nodes || [];
  const samples = profile.samples || [];
  const timeDeltas = profile.timeDeltas || [];

  const nodeMap = {};
  for (const node of nodes) nodeMap[node.id] = node;

  const hitCounts = {};
  for (const sample of samples) hitCounts[sample] = (hitCounts[sample] || 0) + 1;

  // Self time per node in microseconds (one delta per sample)
  const selfTimes = {};
  for (let i = 0; i < samples.length; i++) {
    selfTimes[samples[i]] = (selfTimes[samples[i]] || 0) + (timeDeltas[i] || 0);
  }

  const parentMap = {};
  for (const node of nodes) {
    if (node.children) for (const childId of node.children) parentMap[childId] = node.id;
  }

  // Total time per node: self plus every descendant (post-order)
  const totalTimes = {};
  const computed = {};
  function computeTotal(nodeId) {
    if (computed[nodeId]) return totalTimes[nodeId] || 0;
    computed[nodeId] = true;
    let total = selfTimes[nodeId] || 0;
    const node = nodeMap[nodeId];
    if (node && node.children) for (const childId of node.children) total += computeTotal(childId);
    totalTimes[nodeId] = total;
    return total;
  }
  for (const node of nodes) if (parentMap[node.id] === undefined) computeTotal(node.id);
  for (const node of nodes) if (!computed[node.id]) computeTotal(node.id);

  const functions = [];
  for (const node of nodes) {
    const cf = node.callFrame || {};
    const fnName = cf.functionName || '(anonymous)';
    if (fnName === '(root)' || fnName === '(idle)' || fnName === '(program)') continue;
    const selfUs = selfTimes[node.id] || 0;
    const totalUs = totalTimes[node.id] || 0;
    functions.push({
      function: fnName,
      file: cf.url || null,
      line: cf.lineNumber !== undefined && cf.lineNumber >= 0 ? cf.lineNumber + 1 : null,
      self_ms: round3(selfUs / 1000),
      total_ms: round3(totalUs / 1000),
      samples: hitCounts[node.id] || 0,
      calls: null, // a V8 CPU profile counts samples, not calls
      // V8's own fields, as before
      functionName: fnName,
      scriptId: cf.scriptId || '',
      url: cf.url || '',
      lineNumber: cf.lineNumber !== undefined ? cf.lineNumber : -1,
      selfTime: selfUs,
      totalTime: totalUs,
      hitCount: hitCounts[node.id] || 0,
    });
  }
  return functions;
}

function stopAnswer(status, stored, message, error) {
  return {
    status,
    elapsed_seconds: stored ? stored.elapsedSeconds : null,
    total_samples: stored ? stored.totalSamples : null,
    top_functions: stored ? [...stored.functions].sort((a, b) => b.self_ms - a.self_ms).slice(0, 20) : null,
    total_nodes: stored ? stored.totalNodes : 0,
    profiled_functions: stored ? stored.functions.length : 0,
    sampling_interval_us: stored ? stored.samplingIntervalUs : DEFAULT_SAMPLING_INTERVAL_US,
    message,
    error,
    node: {
      total_nodes: stored ? stored.totalNodes : 0,
      profiled_functions: stored ? stored.functions.length : 0,
      sampling_interval_us: stored ? stored.samplingIntervalUs : DEFAULT_SAMPLING_INTERVAL_US,
      coverage: coverage(),
    },
  };
}

/**
 * stop_cpu_profile — stop the running profile, or read the last finished one (M8 contract).
 */
debugTool('stop_cpu_profile', 'Stop the background CPU profile (or read the one that finished by itself) and return the top 20 functions by self time', {})(
  async function stopCpuProfile() {
    if (profiling) {
      try {
        const stored = await finishProfile(false);
        return stopAnswer('stopped', stored, null, null);
      } catch (e) {
        return { ...stopAnswer('error', null, null, `Failed to stop profiling: ${e.message}`), status: 'error' };
      }
    }
    if (lastProfile) {
      return stopAnswer('completed', lastProfile, `The profile ${lastProfile.profileId} finished ${lastProfile.autoStopped ? 'by itself' : 'by stop_cpu_profile'} at ${lastProfile.finishedAt}; its top functions are here and in get_top_functions.`, null);
    }
    return stopAnswer('not_running', null, 'No CPU profile is running and none has finished. Call start_cpu_profile first.', 'No active CPU profiling session. Call start_cpu_profile first.');
  }
);

const SORT_FIELDS = {
  self: 'self_ms', total: 'total_ms', samples: 'samples', calls: 'calls',
  // the camelCase names the tool accepted before the contract
  selfTime: 'self_ms', totalTime: 'total_ms', hitCount: 'samples',
};
const DEFAULT_SORT = 'total';

/**
 * get_top_functions — the top functions of the last CPU profile, sorted as asked (M8 contract).
 */
debugTool('get_top_functions', 'Top functions of the last CPU profile sorted by self, total, samples or calls (default total), at most limit (1-200, default 20)', {
  limit: { type: 'integer', description: 'Functions to return (1 to 200, default 20).', required: false },
  sort_by: { type: 'string', description: 'Sort: self, total, samples or calls (default total).', required: false },
})(
  async function getTopFunctions({ limit, sort_by }) {
    const asked = Number(limit);
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 200) : 20;
    const canonical = sort_by === undefined || sort_by === null || sort_by === '' ? DEFAULT_SORT : String(sort_by);
    const field = SORT_FIELDS[canonical];
    const echo = Object.keys(SORT_FIELDS).find((k) => SORT_FIELDS[k] === field && ['self', 'total', 'samples', 'calls'].includes(k));

    if (!lastProfile) {
      return {
        error: 'No CPU profile available. Run start_cpu_profile then stop_cpu_profile first.',
        count: 0,
        sort_by: null,
        functions: null,
        total_functions: 0,
        returned: 0,
        message: 'No CPU profile has been taken in this process. Call start_cpu_profile, then stop_cpu_profile (or wait for duration_seconds).',
      };
    }
    if (!field) {
      const valid = 'self, total, samples, calls';
      return {
        error: `Invalid sort_by '${canonical}'. Use: ${valid}`,
        count: 0,
        sort_by: null,
        functions: null,
        total_functions: lastProfile.functions.length,
        returned: 0,
        message: `sort_by must be one of ${valid}.`,
      };
    }

    // calls is null in a V8 CPU profile: such a sort falls back to samples
    const sortField = field === 'calls' ? 'samples' : field;
    const sorted = [...lastProfile.functions]
      .sort((a, b) => (b[sortField] || 0) - (a[sortField] || 0))
      .slice(0, cap);

    return {
      count: sorted.length,
      sort_by: echo,
      functions: sorted,
      total_functions: lastProfile.functions.length,
      returned: sorted.length,
      message: null,
    };
  }
);

module.exports = { _sources: {}, isProfiling: () => !!profiling };
