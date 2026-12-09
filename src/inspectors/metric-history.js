'use strict';

/**
 * Flight recorder: metric history and trends.
 *
 * Every other inspector reports the present. This module samples a fixed set of
 * process metrics every DEBUG_AGENT_METRICS_INTERVAL_SECONDS seconds from the
 * moment the agent is mounted, keeps the last 720 samples in a bounded ring
 * buffer and serves them through get_metric_history and get_metric_trends, so
 * the model can answer "is it growing", "when did it start" and "is it getting
 * worse" instead of only "how is it right now".
 *
 * The recorder only observes: one unref'd timer (it never keeps the process
 * alive), a fixed-size buffer, no allocation proportional to the load of the
 * host, no child process on a timer, and a collector that throws has its
 * sample dropped instead of propagated. Metric names and their meaning are
 * shared verbatim with the other debug-agent ports; keep them aligned.
 */

const fs = require('fs');
const { PerformanceObserver, monitorEventLoopDelay } = require('perf_hooks');
const { debugTool } = require('../tool-registry');
const { allows: runtimeSwitchAllows } = require('../runtime-switch');
const { httpTotals, activeRequests } = require('./http-tracker');
const { errorTotals } = require('./error-tracking');

const METRICS_INTERVAL_ENV = 'DEBUG_AGENT_METRICS_INTERVAL_SECONDS';
const DEFAULT_METRICS_INTERVAL = 10;
const MAX_METRICS_INTERVAL = 3600;
const HISTORY_CAPACITY = 720; // samples kept (2 h at the default interval)
const HISTORY_DEFAULT_WINDOW_MIN = 10;
const HISTORY_MAX_WINDOW_MIN = 1440;
const HISTORY_DEFAULT_POINTS = 60;
const HISTORY_MAX_POINTS = 300;
const HISTORY_TREND_THRESHOLD_PCT = 10;
const HISTORY_YOUNG_SECONDS = 120; // below this age the buffer still reflects start-up
const LOOP_RESOLUTION_MS = 20; // monitorEventLoopDelay sampling rate

// ─── Sampler state ────────────────────────────────────────────────────────────
//
// One recorder per process. `started` is set by the first start (or by an
// explicit disable with interval 0) and never cleared in production: a later
// call with another interval changes nothing.

let ring = new Array(HISTORY_CAPACITY);
let ringLen = 0;
let ringNext = 0;
let interval = DEFAULT_METRICS_INTERVAL; // seconds between samples; 0 = disabled
let started = false;
let timer = null;

// Swapped by tests so the recorder and the tools run on a synthetic clock.
let clock = () => Date.now();
let collect = collectMetricSample;

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Maps the configured interval onto a sane value: 0 disables sampling, anything
 * else outside 1..3600 (or not a number) falls back to the default.
 */
function normalizeInterval(seconds) {
  // Only a real 0 disables: an unset or malformed value falls back to the default.
  if (seconds === undefined || seconds === null || seconds === '') return DEFAULT_METRICS_INTERVAL;
  const n = typeof seconds === 'number' ? seconds : Number(seconds);
  if (typeof seconds === 'boolean' || !Number.isFinite(n)) return DEFAULT_METRICS_INTERVAL;
  if (n === 0) return 0;
  if (n < 0 || n > MAX_METRICS_INTERVAL) return DEFAULT_METRICS_INTERVAL;
  return n;
}

/** The environment interval, parsed like AgentConfig's envInt. */
function envInterval() {
  const raw = process.env[METRICS_INTERVAL_ENV];
  if (raw === undefined || raw === '') return DEFAULT_METRICS_INTERVAL;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_METRICS_INTERVAL;
  return n;
}

/**
 * Begins sampling once per process. The first start wins: a later call with
 * another interval neither restarts the loop nor changes the reported cadence.
 * 0 disables the recorder (the tools then say so). The first sample is taken
 * immediately so there is data right after mount.
 */
function startMetricSampler(intervalSeconds) {
  const every = normalizeInterval(intervalSeconds);
  if (started) return;
  started = true;
  interval = every;
  if (every === 0) return;
  startObservers();
  sampleMetrics();
  timer = setInterval(sampleMetrics, every * 1000);
  // Observation only: the recorder must never keep the process alive.
  if (timer && typeof timer.unref === 'function') timer.unref();
}

/** Ends a running loop (used by tests; production never stops it). */
function stopMetricSampler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  stopObservers();
}

/** True when the recorder was started (or explicitly disabled). */
function samplerStarted() {
  return started;
}

/**
 * Covers callers that use the registry without mounting the agent (their own
 * loop calling registry.execute): the recorder starts lazily with the
 * environment interval. A process that disabled it stays disabled.
 */
function ensureStarted() {
  if (!started) startMetricSampler(envInterval());
}

/**
 * Takes one sample. A collector that throws has its sample dropped. While the
 * runtime switch is closed no sample is taken: the history is kept, not extended.
 */
function sampleMetrics() {
  if (!runtimeSwitchAllows()) return;
  try {
    recordSample(collect());
  } catch (e) {
    // The recorder must never change how the host application fails.
  }
}

function recordSample(s) {
  ring[ringNext] = s;
  ringNext = (ringNext + 1) % HISTORY_CAPACITY;
  if (ringLen < HISTORY_CAPACITY) ringLen++;
}

/** Copies the retained samples, oldest first, with the effective interval. */
function historySnapshot() {
  const samples = new Array(ringLen);
  const start = (ringNext - ringLen + HISTORY_CAPACITY) % HISTORY_CAPACITY;
  for (let i = 0; i < ringLen; i++) samples[i] = ring[(start + i) % HISTORY_CAPACITY];
  return { samples, interval };
}

// ─── Observers: GC cycles/pauses and event loop delay ────────────────────────

let gcObserver = null;
let loopHistogram = null;
const gcState = { available: false, cycles: 0, pauseMs: 0, durationsMissing: false };

function startObservers() {
  if (!gcObserver) {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          gcState.cycles++;
          // Runtimes without entry.duration report no pause series at all.
          if (isNum(entry.duration)) gcState.pauseMs += entry.duration;
          else gcState.durationsMissing = true;
        }
      });
      obs.observe({ entryTypes: ['gc'] });
      gcObserver = obs;
      gcState.available = true;
    } catch (e) {
      gcObserver = null;
      gcState.available = false;
    }
  }
  if (!loopHistogram && typeof monitorEventLoopDelay === 'function') {
    try {
      const h = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
      h.enable();
      loopHistogram = h;
    } catch (e) {
      loopHistogram = null;
    }
  }
}

function stopObservers() {
  if (gcObserver) {
    try { gcObserver.disconnect(); } catch (e) { /* already disconnected */ }
    gcObserver = null;
  }
  if (loopHistogram) {
    try { loopHistogram.disable(); } catch (e) { /* already disabled */ }
    loopHistogram = null;
  }
}

/**
 * Worst event loop delay since the previous read, in ms, then reset. The
 * histogram records the full time between two probe timers (>= resolution), so
 * the lateness is the recorded value minus the resolution. null before the
 * first probe fired.
 */
function eventLoopLagMs() {
  if (!loopHistogram) return null;
  try {
    const n = isNum(loopHistogram.count) ? loopHistogram.count : (loopHistogram.max > 0 ? 1 : 0);
    const lag = Math.max(0, loopHistogram.max / 1e6 - LOOP_RESOLUTION_MS);
    loopHistogram.reset();
    return n > 0 ? lag : null;
  } catch (e) {
    return null;
  }
}

// ─── Collector ────────────────────────────────────────────────────────────────

// Carries the previous sample's cumulative CPU time.
const collectorState = { valid: false, ts: 0, cpuSeconds: 0 };

function collectMetricSample() {
  const ts = clock();
  const s = { ts };
  try {
    const mem = process.memoryUsage();
    if (isNum(mem.rss)) s.rss_bytes = mem.rss;
    if (isNum(mem.heapUsed)) s.heap_used_bytes = mem.heapUsed;
  } catch (e) { /* not measurable */ }

  try {
    const cpu = process.cpuUsage();
    if (isNum(cpu.user) && isNum(cpu.system)) {
      const seconds = (cpu.user + cpu.system) / 1e6;
      s.cpu_seconds_total = seconds;
      if (collectorState.valid) {
        const secs = (ts - collectorState.ts) / 1000;
        if (secs > 0) s.cpu_percent = (Math.max(0, seconds - collectorState.cpuSeconds) / secs) * 100;
      }
      collectorState.valid = true;
      collectorState.ts = ts;
      collectorState.cpuSeconds = seconds;
    }
  } catch (e) { /* not measurable */ }

  const threads = osThreadCount();
  if (threads !== null) s.thread_count = threads;
  const fds = openFdCount();
  if (fds !== null) s.open_fds = fds;
  s.active_requests = activeRequests.size;

  if (gcState.available) {
    s.gc_count = gcState.cycles;
    if (!gcState.durationsMissing) s.gc_pause_ms_total = gcState.pauseMs;
  }

  // Cumulative counters: rates are derived per interval, never from buffers.
  s.request_count = httpTotals.count;
  s.request_ms_total = httpTotals.durationMs;
  s.response_5xx = httpTotals.status5xx;
  s.response_4xx = httpTotals.status4xx;
  s.error_count = errorTotals.count;

  try {
    if (typeof process._getActiveHandles === 'function') {
      s.active_handles = process._getActiveHandles().length;
    }
  } catch (e) { /* not measurable */ }
  const lag = eventLoopLagMs();
  if (lag !== null) s.event_loop_lag_ms = lag;
  return s;
}

/** OS threads through procfs (/proc/self/task); null off Linux. */
function osThreadCount() {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readdirSync('/proc/self/task').length;
  } catch (e) {
    return null;
  }
}

/**
 * Open file descriptors: /proc/self/fd on Linux, /dev/fd on macOS (both list
 * the calling process's descriptors); null elsewhere, never a child process.
 */
function openFdCount() {
  const dir = process.platform === 'linux' ? '/proc/self/fd' : process.platform === 'darwin' ? '/dev/fd' : null;
  if (dir === null) return null;
  try {
    return fs.readdirSync(dir).length;
  } catch (e) {
    return null;
  }
}

// ─── Metric definitions ───────────────────────────────────────────────────────
//
// The first thirteen names are the cross-port contract; entries after them are
// Node-specific. A nil value is one the runtime/platform cannot provide.

const sampled = (field) => (ss, i) => (isNum(ss[i][field]) ? ss[i][field] : null);
const present = (field) => (s) => isNum(s[field]);

/** Derives an interval value from two consecutive samples; the very first sample has no predecessor and therefore no value. */
function sincePrevious(f) {
  return (ss, i) => {
    if (i === 0) return null;
    return f(ss[i - 1], ss[i]);
  };
}

/** Turns a cumulative counter into a rate over the interval. */
function perSecond(field) {
  return (prev, cur) => {
    const a = prev[field];
    const b = cur[field];
    const secs = (cur.ts - prev.ts) / 1000;
    if (!isNum(a) || !isNum(b) || secs <= 0) return null;
    return Math.max(0, b - a) / secs;
  };
}

const METRIC_DEFS = [
  { name: 'rss_bytes', kind: 'gauge', unit: 'bytes',
    desc: 'Resident set size of the process (process.memoryUsage().rss)',
    present: present('rss_bytes'), at: sampled('rss_bytes') },
  { name: 'heap_used_bytes', kind: 'gauge', unit: 'bytes',
    desc: 'Bytes of allocated heap objects (process.memoryUsage().heapUsed)',
    present: present('heap_used_bytes'), at: sampled('heap_used_bytes') },
  { name: 'cpu_percent', kind: 'per_interval', unit: 'percent_of_one_core',
    desc: 'Process CPU time (user+system) over the interval as a percent of one core; 100 = one full core, can exceed 100',
    present: present('cpu_seconds_total'), at: sampled('cpu_percent') },
  { name: 'thread_count', kind: 'gauge', unit: 'count',
    desc: 'OS threads of the process (Linux procfs; null on other platforms)',
    present: present('thread_count'), at: sampled('thread_count') },
  { name: 'open_fds', kind: 'gauge', unit: 'count',
    desc: 'Open file descriptors (/proc/self/fd on Linux, /dev/fd on macOS; null on Windows)',
    present: present('open_fds'), at: sampled('open_fds') },
  { name: 'active_requests', kind: 'gauge', unit: 'count',
    desc: 'HTTP requests in flight at the sample; only requests wrapped with beginRequest are tracked',
    present: present('active_requests'), at: sampled('active_requests') },
  { name: 'request_rate', kind: 'per_interval', unit: 'per_second',
    desc: 'HTTP requests recorded by the tracker per second over the interval',
    present: present('request_count'),
    at: sincePrevious(perSecond('request_count')) },
  { name: 'request_latency_ms', kind: 'per_interval', unit: 'ms',
    desc: 'Average duration of the requests completed over the interval; null when no request completed',
    present: present('request_ms_total'),
    at: sincePrevious((prev, cur) => {
      const countA = prev.request_count;
      const countB = cur.request_count;
      if (!isNum(countA) || !isNum(countB) || !isNum(cur.request_ms_total) || !isNum(prev.request_ms_total)) return null;
      const n = countB - countA;
      if (n <= 0) return null;
      return (cur.request_ms_total - prev.request_ms_total) / n;
    }) },
  { name: 'response_5xx_rate', kind: 'per_interval', unit: 'per_second',
    desc: '5xx responses recorded by the tracker per second over the interval',
    present: present('response_5xx'),
    at: sincePrevious(perSecond('response_5xx')) },
  { name: 'response_4xx_rate', kind: 'per_interval', unit: 'per_second',
    desc: '4xx responses recorded by the tracker per second over the interval',
    present: present('response_4xx'),
    at: sincePrevious(perSecond('response_4xx')) },
  { name: 'error_rate', kind: 'per_interval', unit: 'per_second',
    desc: 'Errors and panics captured by the error recorder (uncaught exceptions, unhandled rejections, express error middleware) per second over the interval',
    present: present('error_count'),
    at: sincePrevious(perSecond('error_count')) },
  { name: 'gc_pause_ms', kind: 'per_interval', unit: 'ms',
    desc: 'Total GC pause time during the interval (PerformanceObserver gc entries; null when the runtime reports no duration)',
    present: present('gc_pause_ms_total'),
    at: sincePrevious((prev, cur) => {
      if (!isNum(prev.gc_pause_ms_total) || !isNum(cur.gc_pause_ms_total)) return null;
      return Math.max(0, cur.gc_pause_ms_total - prev.gc_pause_ms_total);
    }) },
  { name: 'gc_count', kind: 'gauge', unit: 'count',
    desc: 'GC cycles completed since the agent was mounted (cumulative)',
    present: present('gc_count'), at: sampled('gc_count') },
  // Node-specific extras.
  { name: 'event_loop_lag_ms', kind: 'gauge', unit: 'ms',
    desc: 'Worst event loop delay (timer lateness, perf_hooks.monitorEventLoopDelay) since the previous sample; one stall dominates the sample',
    present: present('event_loop_lag_ms'), at: sampled('event_loop_lag_ms') },
  { name: 'active_handles', kind: 'gauge', unit: 'count',
    desc: 'Active libuv handles (timers, sockets, servers) at the sample (process._getActiveHandles)',
    present: present('active_handles'), at: sampled('active_handles') },
];

function findMetricDef(name) {
  for (const def of METRIC_DEFS) {
    if (def.name === name) return def;
  }
  return null;
}

function metricNames() {
  return METRIC_DEFS.map((d) => d.name).join(', ');
}

// ─── Series helpers ───────────────────────────────────────────────────────────

function seriesOf(def, samples) {
  const pts = [];
  for (let i = 0; i < samples.length; i++) {
    // A per-interval metric has no value before the second sample; only a
    // platform gap leaves a null inside a series.
    if (i === 0 && def.kind === 'per_interval') continue;
    const v = def.at(samples, i);
    pts.push({ ts: samples[i].ts, v: isNum(v) ? v : null });
  }
  return pts;
}

function windowOf(pts, cutoff) {
  return pts.filter((p) => p.ts >= cutoff);
}

function valuesOf(pts) {
  const vals = [];
  for (const p of pts) {
    if (p.v !== null) vals.push(p.v);
  }
  return vals;
}

/**
 * Averages the points into at most maxPoints time buckets so the model never
 * receives more than a few hundred numbers. A bucket without any value keeps
 * its place on the time axis with a null.
 */
function downsample(pts, maxPoints) {
  if (pts.length <= maxPoints) return pts;
  const out = [];
  const t0 = pts[0].ts;
  const t1 = pts[pts.length - 1].ts;
  const span = t1 - t0 + 1;
  let i = 0;
  for (let b = 0; b < maxPoints && i < pts.length; b++) {
    const end = t0 + Math.trunc((span * (b + 1)) / maxPoints);
    const first = pts[i];
    let sum = 0;
    let n = 0;
    while (i < pts.length && pts[i].ts < end) {
      if (pts[i].v !== null) {
        sum += pts[i].v;
        n++;
      }
      i++;
    }
    out.push(n > 0 ? { ts: first.ts, v: sum / n } : { ts: first.ts, v: null });
  }
  return out;
}

function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}

function mean(vals) {
  if (vals.length === 0) return 0;
  let sum = 0;
  for (const v of vals) sum += v;
  return sum / vals.length;
}

/**
 * Describes a series. The trend compares the average of the first third of the
 * window with the average of the last third: "rising" or "falling" once they
 * differ by at least the threshold percent, "flat" otherwise, "unknown" without
 * any value. A metric that leaves zero is reported as rising without a change
 * percent.
 */
function summarize(vals) {
  const out = { trend: 'unknown' };
  const n = vals.length;
  if (n === 0) return out;
  let minV = vals[0];
  let maxV = vals[0];
  for (const v of vals) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  out.first = round4(vals[0]);
  out.last = round4(vals[n - 1]);
  out.min = round4(minV);
  out.max = round4(maxV);
  out.avg = round4(mean(vals));

  const k = Math.trunc(n / 3);
  let first = vals[0];
  let last = vals[n - 1];
  if (k > 0) {
    first = mean(vals.slice(0, k));
    last = mean(vals.slice(n - k));
  }
  if (first === 0 && last === 0) {
    out.change_percent = 0;
    out.trend = 'flat';
  } else if (first === 0) {
    out.change_percent = null;
    out.trend = 'rising';
    out.note = 'was zero at the start of the window';
  } else {
    const change = ((last - first) / Math.abs(first)) * 100;
    out.change_percent = round4(change);
    if (change >= HISTORY_TREND_THRESHOLD_PCT) out.trend = 'rising';
    else if (change <= -HISTORY_TREND_THRESHOLD_PCT) out.trend = 'falling';
    else out.trend = 'flat';
  }
  return out;
}

function argNumber(args, key) {
  const v = args ? args[key] : undefined;
  if (isNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const f = Number(v);
    if (Number.isFinite(f)) return f;
  }
  return null;
}

/** Resolves the requested window (minutes) against the retention. */
function historyWindow(args, every) {
  const retentionMin = (every * HISTORY_CAPACITY) / 60;
  let window = HISTORY_DEFAULT_WINDOW_MIN;
  const v = argNumber(args, 'last_minutes');
  if (v !== null && v > 0) window = v;
  if (window > HISTORY_MAX_WINDOW_MIN) window = HISTORY_MAX_WINDOW_MIN;
  if (window > retentionMin) window = retentionMin;
  return window;
}

function pointsJSON(pts) {
  return pts.map((p) => (p.v === null ? [p.ts, null] : [p.ts, round4(p.v)]));
}

/**
 * Warns while the buffer still starts at the agent's mount: module loading,
 * JIT and caches warming up dominate the first minutes.
 */
function youngHistoryNote(samples, now) {
  if (samples.length === 0) return '';
  const age = (now - samples[0].ts) / 1000;
  if (age >= HISTORY_YOUNG_SECONDS) return '';
  return `history covers only ${Math.round(age)} s since the agent was mounted: start-up effects can dominate trends`;
}

// ─── Tools ────────────────────────────────────────────────────────────────────

debugTool('get_metric_history',
  'Time series of one process metric sampled by the agent\'s flight recorder every DEBUG_AGENT_METRICS_INTERVAL_SECONDS (default 10 s, up to 2 h kept): ' +
    metricNames() + '. Returns points (oldest first, averaged when there are more than max_points) and a summary with a trend: rising/falling when the last third of the window differs from the first third by 10% or more. ' +
    'Use it to answer "is it growing", "when did it start" and "is it getting worse"; start with get_metric_trends to see which metric changed.',
  {
    metric: { type: 'string', description: 'Metric name: ' + metricNames(), required: true },
    last_minutes: { type: 'number', description: 'Window ending now, in minutes (default 10, capped at the retention)', required: false },
    max_points: { type: 'integer', description: 'Max points returned; older points are averaged into buckets (default 60, max 300)', required: false },
  })(
  async function getMetricHistory({ metric, last_minutes, max_points } = {}) {
    ensureStarted();
    const name = typeof metric === 'string' ? metric : '';
    if (!name) {
      return { error: 'metric is required; one of: ' + metricNames() };
    }
    const def = findMetricDef(name);
    if (!def) {
      return { error: `unknown metric "${name}"; one of: ${metricNames()}` };
    }
    const { samples, interval: every } = historySnapshot();
    const window = historyWindow({ last_minutes }, every);
    const base = {
      metric: def.name,
      kind: def.kind,
      unit: def.unit,
      description: def.desc,
      window_minutes: window,
      sampling_interval_seconds: every,
      retention_minutes: round4((every * HISTORY_CAPACITY) / 60),
      total_samples: samples.length,
    };
    if (every === 0) {
      base.error = 'metric history is disabled: DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0';
      return base;
    }
    if (samples.length === 0) {
      base.message = 'No metric samples yet: the flight recorder takes its first sample when the agent is mounted and then every sampling_interval_seconds.';
      base.sample_count = 0;
      base.points = [];
      base.summary = summarize([]);
      return base;
    }
    const now = clock();
    const cutoff = now - Math.trunc(window * 60000);
    const pts = windowOf(seriesOf(def, samples), cutoff);
    const vals = valuesOf(pts);
    let maxPoints = HISTORY_DEFAULT_POINTS;
    const mp = argNumber({ max_points }, 'max_points');
    if (mp !== null && mp >= 1) maxPoints = Math.min(mp, HISTORY_MAX_POINTS);

    base.sample_count = pts.length;
    base.latest_sample_age_seconds = round4((now - samples[samples.length - 1].ts) / 1000);
    base.points = pointsJSON(downsample(pts, maxPoints));
    base.summary = summarize(vals);

    let available = false;
    for (const s of samples) {
      if (def.present(s)) {
        available = true;
        break;
      }
    }
    base.available = available;
    const notes = [];
    if (!available) {
      base.message = def.name + ' is not available on this platform or runtime';
    } else if (vals.length === 0) {
      notes.push('no value in the window: ' + def.desc);
    } else if (vals.length < 3) {
      notes.push(`only ${vals.length} sample(s) in the window: trends become meaningful after a few minutes`);
    }
    const young = youngHistoryNote(samples, now);
    if (young) notes.push(young);
    if (notes.length > 0) base.note = notes.join('; ');
    return base;
  }
);

debugTool('get_metric_trends',
  'Trends of every sampled process metric over a window: current, min, max, average, change percent and trend (rising/falling at 10%, flat), most changed first. ' +
    'One call shows what is abnormal before drilling in with get_metric_history. Trends need a few minutes of samples after the agent was mounted.',
  {
    last_minutes: { type: 'number', description: 'Window ending now, in minutes (default 10, capped at the retention)', required: false },
  })(
  async function getMetricTrends({ last_minutes } = {}) {
    ensureStarted();
    const { samples, interval: every } = historySnapshot();
    const window = historyWindow({ last_minutes }, every);
    const out = {
      window_minutes: window,
      sampling_interval_seconds: every,
      retention_minutes: round4((every * HISTORY_CAPACITY) / 60),
      total_samples: samples.length,
      trend_threshold_percent: HISTORY_TREND_THRESHOLD_PCT,
      trends: [],
    };
    if (every === 0) {
      out.error = 'metric history is disabled: DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0';
      return out;
    }
    if (samples.length === 0) {
      out.message = 'No metric samples yet: the flight recorder takes its first sample when the agent is mounted and then every sampling_interval_seconds.';
      out.sample_count = 0;
      return out;
    }
    const now = clock();
    const cutoff = now - Math.trunc(window * 60000);
    let inWindow = 0;
    for (const s of samples) {
      if (s.ts >= cutoff) inWindow++;
    }
    out.sample_count = inWindow;
    out.latest_sample_age_seconds = round4((now - samples[samples.length - 1].ts) / 1000);

    const rows = [];
    const unavailable = [];
    const notes = [];
    for (const def of METRIC_DEFS) {
      let available = false;
      for (const s of samples) {
        if (def.present(s)) {
          available = true;
          break;
        }
      }
      if (!available) {
        unavailable.push(def.name);
        continue;
      }
      const vals = valuesOf(windowOf(seriesOf(def, samples), cutoff));
      const row = { metric: def.name, kind: def.kind, unit: def.unit, description: def.desc };
      if (vals.length > 0) row.current = round4(vals[vals.length - 1]);
      const sum = summarize(vals);
      for (const [k, v] of Object.entries(sum)) row[k] = v;
      rows.push({ key: sortKey(sum), name: def.name, row });
    }
    // Most changed first; a metric rising from zero counts as a 100% change.
    rows.sort((a, b) => {
      if (a.key !== b.key) return b.key - a.key;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    out.trends = rows.map((r) => r.row);
    if (unavailable.length > 0) out.unavailable_metrics = unavailable;
    if (inWindow < 3) {
      notes.push(`only ${inWindow} sample(s) in the window: trends become meaningful after a few minutes`);
    }
    const young = youngHistoryNote(samples, now);
    if (young) notes.push(young);
    if (notes.length > 0) out.note = notes.join('; ');
    return out;
  }
);

function sortKey(sum) {
  const change = sum.change_percent;
  if (isNum(change)) return Math.abs(change);
  if (sum.trend === 'rising') return 100; // left zero during the window
  return 0;
}

// ─── Test hooks ───────────────────────────────────────────────────────────────

/**
 * Detaches the real sampler, clears the buffer and lets tests drive the tools
 * with synthetic samples on a synthetic clock, so nothing depends on wall time.
 * The recorder counts as started so no test starts the real sampler lazily.
 */
function resetForTest(intervalSeconds) {
  stopMetricSampler();
  ring = new Array(HISTORY_CAPACITY);
  ringLen = 0;
  ringNext = 0;
  interval = normalizeInterval(intervalSeconds);
  started = true;
}

/** Marks the recorder as not started with an empty buffer (tests of the lazy start). */
function markNotStarted() {
  stopMetricSampler();
  ring = new Array(HISTORY_CAPACITY);
  ringLen = 0;
  ringNext = 0;
  started = false;
}

/** True while the sampling timer is armed (false when disabled or stopped). */
function samplerRunning() {
  return timer !== null;
}

/** Empties the buffer without touching the running sampler (tests of the real collector). */
function clearSamples() {
  ring = new Array(HISTORY_CAPACITY);
  ringLen = 0;
  ringNext = 0;
}

function setClock(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

function setCollector(fn) {
  collect = typeof fn === 'function' ? fn : collectMetricSample;
}

module.exports = {
  startMetricSampler,
  stopMetricSampler,
  samplerStarted,
  samplerRunning,
  collectMetricSample,
  normalizeInterval,
  metricNames,
  METRIC_DEFS,
  HISTORY_CAPACITY,
  // Test hooks
  resetForTest,
  markNotStarted,
  clearSamples,
  setClock,
  setCollector,
  recordSample,
  sampleMetrics,
  historySnapshot,
};
