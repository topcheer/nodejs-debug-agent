'use strict';

/**
 * Flight recorder tests (round-3 contract): get_metric_history and
 * get_metric_trends are called through the REGISTRY path (registry.execute,
 * the way the engine does) on a synthetic clock, so nothing depends on wall
 * time. The sampler rules (first start wins, immediate first sample, dropped
 * failing samples, unref'd timer) and the cumulative counters are covered too.
 *
 * Hand-rolled assert harness like the other suites, no dependencies, no LLM.
 * Run: node test/metric-history.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const { registry, AgentConfig, SystemPromptBuilder, recordRequest, beginRequest } = require('../src');
const fr = require('../src/inspectors/metric-history');
const { httpTotals, activeRequests } = require('../src/inspectors/http-tracker');
const { captureError, errorTotals } = require('../src/inspectors/error-tracking');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

const BASE = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-08T12:00:00Z

/** A sample at the i-th tick of a 10 s cadence with the given fields. */
function at(i, fields) {
  return { ts: BASE + i * 10000, ...fields };
}

const clockAt = (i) => () => at(i, {}).ts;

/** Runs a tool through the registry and fails on an `error` result. */
async function tool(name, args) {
  const res = await registry.execute(name, args);
  assert.ok(res && typeof res === 'object' && !Array.isArray(res), `${name} returned ${typeof res}`);
  if (res.error !== undefined && res.error !== null) {
    assert.fail(`${name} returned error ${JSON.stringify(res.error)}`);
  }
  return res;
}

function pointValues(res) {
  assert.ok(Array.isArray(res.points), `points = ${typeof res.points}`);
  return res.points;
}

function wantNumber(what, got, want) {
  assert.ok(typeof got === 'number' && Math.abs(got - want) <= 1e-3, `${what} = ${got}, want ${want}`);
}

function withEnv(key, value, fn) {
  const saved = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  const restore = () => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

async function main() {
  console.log('\n  Flight recorder tests (metric history and trends)\n');

  await test('get_metric_history: gauge window, downsampling, rising trend and summary numbers', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < 120; i++) fr.recordSample(at(i, { rss_bytes: 100 + i }));
    fr.setClock(clockAt(120));

    const res = await tool('get_metric_history', { metric: 'rss_bytes', last_minutes: 10, max_points: 30 });
    // The window covers the last 10 of the 20 minutes: samples 60..119.
    assert.strictEqual(res.sample_count, 60, `sample_count = ${res.sample_count}`);
    assert.strictEqual(res.total_samples, 120, `total_samples = ${res.total_samples}`);
    const pts = pointValues(res);
    assert.strictEqual(pts.length, 30, `got ${pts.length} points, want 30`);
    assert.ok(pts[0][0] < pts[pts.length - 1][0] && pts[0][1] < pts[pts.length - 1][1], `points not oldest-first and increasing: ${JSON.stringify(pts[0])} ... ${JSON.stringify(pts[pts.length - 1])}`);
    assert.strictEqual(res.summary.trend, 'rising', `trend = ${res.summary.trend}`);
    // First third of the window averages 169.5, last third 209.5: +23.6%.
    wantNumber('change_percent', res.summary.change_percent, 23.5988);
    wantNumber('summary.first', res.summary.first, 160);
    wantNumber('summary.last', res.summary.last, 219);
    wantNumber('summary.min', res.summary.min, 160);
    wantNumber('summary.max', res.summary.max, 219);
    wantNumber('window_minutes', res.window_minutes, 10);
    wantNumber('retention_minutes', res.retention_minutes, 120);
    assert.strictEqual(res.sampling_interval_seconds, 10);
    assert.strictEqual(res.available, true);
    assert.strictEqual(res.unit, 'bytes');
    assert.strictEqual(res.kind, 'gauge');
    assert.strictEqual(res.metric, 'rss_bytes');
    assert.ok(typeof res.description === 'string' && res.description.length > 0);
    assert.strictEqual(res.latest_sample_age_seconds, 10); // clock at tick 120, last sample at tick 119
    assert.strictEqual(res.note, undefined, `unexpected note: ${res.note}`);
  });

  await test('get_metric_history: interval metrics derive from the cumulative counters (null latency without requests)', async () => {
    fr.resetForTest(10);
    const counts = [0, 6, 6, 18];
    const durations = [0, 600, 600, 5400];
    const e5 = [0, 1, 1, 1];
    const e4 = [0, 2, 2, 4];
    const errs = [0, 0, 5, 5];
    for (let i = 0; i < counts.length; i++) {
      fr.recordSample(at(i, { request_count: counts[i], request_ms_total: durations[i], response_5xx: e5[i], response_4xx: e4[i], error_count: errs[i] }));
    }
    fr.setClock(clockAt(3));

    const cases = {
      request_rate: [0.6, 0, 1.2],
      request_latency_ms: [100, null, 400], // no request completed in the second interval
      response_5xx_rate: [0.1, 0, 0],
      response_4xx_rate: [0.2, 0, 0.2],
      error_rate: [0, 0.5, 0],
    };
    for (const [metric, want] of Object.entries(cases)) {
      const res = await tool('get_metric_history', { metric });
      const pts = pointValues(res);
      assert.strictEqual(pts.length, want.length, `${metric}: ${pts.length} points, want ${want.length} (the first sample has no predecessor)`);
      for (let i = 0; i < want.length; i++) {
        if (want[i] === null) {
          assert.strictEqual(pts[i][1], null, `${metric}[${i}] = ${pts[i][1]}, want null`);
          continue;
        }
        wantNumber(`${metric}[${i}]`, pts[i][1], want[i]);
      }
      assert.strictEqual(res.kind, 'per_interval', `${metric} kind = ${res.kind}`);
      assert.strictEqual(pts[0][0], at(1, {}).ts, `${metric}: first point must be the second sample`);
    }
    // A counter that never moves reports a zero rate, not a gap (the 5xx total
    // stayed at 1 over the last two intervals; the 12 s window covers them).
    const flat = await tool('get_metric_history', { metric: 'response_5xx_rate', last_minutes: 0.2 });
    assert.strictEqual(pointValues(flat).length, 2);
    pointValues(flat).forEach((p) => wantNumber('flat response_5xx_rate', p[1], 0));
  });

  await test('get_metric_history: downsampling keeps a null bucket at its first timestamp; summary is computed before downsampling', async () => {
    fr.resetForTest(10);
    const values = [1, 2, 3, 4, null, null, null, null, 9, 10];
    for (let i = 0; i < values.length; i++) {
      fr.recordSample(at(i, values[i] === null ? {} : { rss_bytes: values[i] }));
    }
    fr.setClock(clockAt(9));
    const res = await tool('get_metric_history', { metric: 'rss_bytes', max_points: 5 });
    const pts = pointValues(res);
    assert.strictEqual(pts.length, 5, `got ${pts.length} points, want 5 buckets`);
    assert.deepStrictEqual(pts.map((p) => p[1]), [1.5, 3.5, null, null, 9.5]);
    assert.deepStrictEqual(pts.map((p) => p[0] - BASE), [0, 20000, 40000, 60000, 80000]);
    assert.strictEqual(res.sample_count, 10);
    wantNumber('summary.first', res.summary.first, 1);
    wantNumber('summary.last', res.summary.last, 10);
    wantNumber('summary.avg', res.summary.avg, 4.8333);
    assert.strictEqual(res.summary.trend, 'rising');
  });

  await test('trend rule: both zero is flat with change 0; leaving zero is rising without a change percent', async () => {
    fr.resetForTest(10);
    [0, 0, 0, 0, 0, 0].forEach((v, i) => fr.recordSample(at(i, { active_requests: v, heap_used_bytes: v })));
    [0, 0, 0, 5, 5, 5].forEach((v, i) => fr.recordSample(at(i + 6, { active_requests: 0, heap_used_bytes: v })));
    fr.setClock(clockAt(11));
    const flat = await tool('get_metric_history', { metric: 'active_requests', last_minutes: 1 });
    assert.deepStrictEqual(flat.summary, { first: 0, last: 0, min: 0, max: 0, avg: 0, change_percent: 0, trend: 'flat' });
    const rising = await tool('get_metric_history', { metric: 'heap_used_bytes', last_minutes: 1 });
    assert.strictEqual(rising.summary.trend, 'rising');
    assert.strictEqual(rising.summary.change_percent, null);
    assert.strictEqual(rising.summary.note, 'was zero at the start of the window');
    // Two values compare the first with the last value directly (k = 0).
    fr.resetForTest(10);
    fr.recordSample(at(0, { rss_bytes: 100 }));
    fr.recordSample(at(1, { rss_bytes: 90 }));
    fr.setClock(clockAt(1));
    const falling = await tool('get_metric_history', { metric: 'rss_bytes' });
    assert.strictEqual(falling.summary.trend, 'falling');
    wantNumber('change_percent', falling.summary.change_percent, -10);
  });

  await test('get_metric_history: metric is required; unknown metrics name the alternatives', async () => {
    fr.resetForTest(10);
    const missing = await registry.execute('get_metric_history', {});
    assert.ok(String(missing.error).includes('metric is required') && String(missing.error).includes('rss_bytes'), missing.error);
    const unknown = await registry.execute('get_metric_history', { metric: 'nope' });
    assert.ok(String(unknown.error).includes('unknown metric "nope"') && String(unknown.error).includes('gc_pause_ms'), unknown.error);
    const names = fr.metricNames();
    for (const n of ['rss_bytes', 'heap_used_bytes', 'cpu_percent', 'thread_count', 'open_fds', 'active_requests', 'request_rate',
      'request_latency_ms', 'response_5xx_rate', 'response_4xx_rate', 'error_rate', 'gc_pause_ms', 'gc_count', 'event_loop_lag_ms', 'active_handles']) {
      assert.ok(names.includes(n), `metric ${n} missing from the offered names`);
    }
  });

  await test('before the first sample both tools answer with the plain no-samples message', async () => {
    fr.resetForTest(10);
    const res = await tool('get_metric_history', { metric: 'heap_used_bytes' });
    assert.ok(String(res.message).includes('No metric samples yet'), res.message);
    assert.deepStrictEqual(pointValues(res), []);
    assert.strictEqual(res.sample_count, 0);
    assert.strictEqual(res.summary.trend, 'unknown');
    const trends = await tool('get_metric_trends', {});
    assert.ok(String(trends.message).includes('No metric samples yet'), trends.message);
    assert.deepStrictEqual(trends.trends, []);
    assert.strictEqual(trends.sample_count, 0);
  });

  await test('disabled recorder (interval 0): both tools name the variable', async () => {
    fr.resetForTest(0);
    for (const [name, args] of [['get_metric_history', { metric: 'rss_bytes' }], ['get_metric_trends', {}]]) {
      const res = await registry.execute(name, args);
      assert.ok(String(res.error).includes('DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0'), `${name}: ${res.error}`);
      assert.strictEqual(res.sampling_interval_seconds, 0);
      assert.strictEqual(res.retention_minutes, 0);
    }
  });

  await test('a metric the runtime cannot measure reports available: false', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < 3; i++) fr.recordSample(at(i, { heap_used_bytes: 1 }));
    const res = await tool('get_metric_history', { metric: 'rss_bytes' });
    assert.strictEqual(res.available, false);
    assert.ok(String(res.message).includes('not available'), res.message);
    // Like the Go reference the points keep their place on the time axis, as nulls.
    assert.deepStrictEqual(pointValues(res).map((p) => p[1]), [null, null, null]);
    assert.strictEqual(res.summary.trend, 'unknown');
  });

  await test('get_metric_trends: most changed first, unavailable_metrics, sample_count, threshold and the short-window note', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < 6; i++) fr.recordSample(at(i, { rss_bytes: 100 + 20 * i, heap_used_bytes: 50 }));
    fr.setClock(clockAt(5));

    const res = await tool('get_metric_trends', {});
    assert.strictEqual(res.trends.length, 2, `got ${res.trends.length} trends: ${JSON.stringify(res.trends)}`);
    const top = res.trends[0];
    assert.ok(top.metric === 'rss_bytes' && top.trend === 'rising', JSON.stringify(top));
    // First third of the window averages 110, last third 190: +72.7%.
    wantNumber('rss change_percent', top.change_percent, 72.7273);
    wantNumber('rss current', top.current, 200);
    assert.strictEqual(top.kind, 'gauge');
    assert.strictEqual(top.unit, 'bytes');
    const calm = res.trends[1];
    assert.ok(calm.metric === 'heap_used_bytes' && calm.trend === 'flat', JSON.stringify(calm));
    wantNumber('heap change_percent', calm.change_percent, 0);
    const unavailable = (res.unavailable_metrics || []).join(' ');
    for (const n of ['thread_count', 'open_fds', 'cpu_percent', 'request_rate', 'event_loop_lag_ms', 'active_handles']) {
      assert.ok(unavailable.includes(n), `unavailable_metrics = ${unavailable}, want it to list ${n}`);
    }
    assert.strictEqual(res.sample_count, 6);
    assert.strictEqual(res.total_samples, 6);
    assert.strictEqual(res.trend_threshold_percent, 10);
    assert.strictEqual(res.window_minutes, 10);
    assert.strictEqual(res.retention_minutes, 120);
    assert.strictEqual(res.latest_sample_age_seconds, 0);
    // 50 s after the first sample the start-up warning applies (it joins any other note).
    assert.ok(String(res.note).includes('history covers only 50 s since the agent was mounted'), res.note);

    // A window that only covers the last two samples says so instead of
    // presenting a two-point trend as a finding.
    const short = await tool('get_metric_trends', { last_minutes: 0.25 });
    assert.ok(String(short.note).includes('only 2 sample(s)'), short.note);
    assert.strictEqual(short.sample_count, 2);
    assert.strictEqual(short.window_minutes, 0.25);
  });

  await test('a metric without a value in the window is listed as unknown and sorted last', async () => {
    fr.resetForTest(10);
    // cpu_percent is measurable (cpu_seconds_total is there) but only has a value
    // in the sample outside the 12 s window: an unknown row, sorted last.
    fr.recordSample(at(0, { rss_bytes: 10, cpu_seconds_total: 1, cpu_percent: 50 }));
    fr.recordSample(at(1, { rss_bytes: 20, cpu_seconds_total: 2 }));
    fr.recordSample(at(2, { rss_bytes: 30, cpu_seconds_total: 3 }));
    fr.setClock(clockAt(2));
    const res = await tool('get_metric_trends', { last_minutes: 0.2 });
    const row = res.trends.find((r) => r.metric === 'cpu_percent');
    assert.ok(row, `cpu_percent row missing: ${JSON.stringify(res.trends)}`);
    assert.strictEqual(row.trend, 'unknown');
    assert.strictEqual(row.change_percent, undefined);
    assert.strictEqual(row.current, undefined);
    assert.strictEqual(res.trends[res.trends.length - 1].metric, 'cpu_percent', 'an unknown row must sort last');
    assert.strictEqual(res.trends[0].metric, 'rss_bytes');
    assert.ok(!res.unavailable_metrics.includes('cpu_percent'), 'cpu_percent is measurable and must not be listed as unavailable');
  });

  await test('start-up warning for the first two minutes, in both tools, then gone', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < 6; i++) fr.recordSample(at(i, { heap_used_bytes: i }));
    fr.setClock(clockAt(5)); // 50 s after mount
    for (const name of ['get_metric_history', 'get_metric_trends']) {
      const res = await tool(name, { metric: 'heap_used_bytes' });
      assert.ok(String(res.note).includes('history covers only 50 s since the agent was mounted'), `${name} note = ${res.note}`);
      assert.ok(String(res.note).includes('only 6 sample(s)') === false, `${name}: six samples are not a short window: ${res.note}`);
    }
    // Once the buffer reaches back beyond two minutes the warning disappears.
    fr.setClock(() => at(5, {}).ts + 120 * 1000);
    const res = await tool('get_metric_trends', {});
    assert.strictEqual(res.sample_count, 6);
    assert.strictEqual(res.note, undefined, `note = ${res.note}`);
    // And a window without any value says so (history only).
    const empty = await tool('get_metric_history', { metric: 'heap_used_bytes', last_minutes: 1 });
    assert.deepStrictEqual(pointValues(empty), []);
    assert.ok(String(empty.note).includes('no value in the window: '), empty.note);
    assert.strictEqual(empty.available, true);
  });

  await test('the ring keeps the last 720 samples; windows beyond the retention are clamped', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < fr.HISTORY_CAPACITY + 10; i++) fr.recordSample(at(i, { heap_used_bytes: i }));
    const { samples, interval } = fr.historySnapshot();
    assert.strictEqual(samples.length, fr.HISTORY_CAPACITY);
    assert.strictEqual(interval, 10);
    assert.strictEqual(samples[0].ts, at(10, {}).ts);
    assert.strictEqual(samples[samples.length - 1].ts, at(fr.HISTORY_CAPACITY + 9, {}).ts);
    fr.setClock(clockAt(fr.HISTORY_CAPACITY + 9));
    const res = await tool('get_metric_history', { metric: 'heap_used_bytes', last_minutes: 100000 });
    wantNumber('window_minutes', res.window_minutes, 120);
    assert.strictEqual(res.sample_count, fr.HISTORY_CAPACITY);
    assert.strictEqual(pointValues(res).length, 60, 'default max_points');
    // With a one-hour interval the retention is 12 h but the window is capped at 24 h... (1440 min).
    fr.resetForTest(3600);
    const capped = await tool('get_metric_trends', { last_minutes: 5000 });
    assert.strictEqual(capped.window_minutes, 1440);
    assert.strictEqual(capped.retention_minutes, 43200);
  });

  await test('max_points is capped at 300 and accepts a string argument', async () => {
    fr.resetForTest(10);
    for (let i = 0; i < 400; i++) fr.recordSample(at(i, { heap_used_bytes: i }));
    fr.setClock(clockAt(399));
    const res = await tool('get_metric_history', { metric: 'heap_used_bytes', last_minutes: 120, max_points: 5000 });
    assert.strictEqual(pointValues(res).length, 300);
    const str = await tool('get_metric_history', { metric: 'heap_used_bytes', last_minutes: '120', max_points: '100' });
    assert.strictEqual(pointValues(str).length, 100);
  });

  await test('a failing collector drops its sample and the loop continues', async () => {
    fr.resetForTest(10);
    fr.setCollector(() => { throw new Error('collector exploded'); });
    fr.sampleMetrics();
    assert.strictEqual(fr.historySnapshot().samples.length, 0, 'a throwing collector recorded a sample');
    fr.setCollector(() => at(0, { heap_used_bytes: 1 }));
    fr.sampleMetrics();
    assert.strictEqual(fr.historySnapshot().samples.length, 1, 'the loop did not continue after a dropped sample');
    fr.setCollector(null);
  });

  await test('interval normalisation: 0 disables, anything else outside 1..3600 falls back to 10', async () => {
    const cases = [[0, 0], [-5, 10], [5, 5], [5000, 10], [3600, 3600], [3601, 10], ['0', 0], ['7', 7], ['abc', 10], [undefined, 10], [null, 10], ['', 10], [true, 10], [NaN, 10]];
    for (const [input, want] of cases) {
      assert.strictEqual(fr.normalizeInterval(input), want, `normalizeInterval(${input})`);
    }
  });

  await test('config: DEBUG_AGENT_METRICS_INTERVAL_SECONDS is read like the other settings', () => {
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', undefined, () => {
      assert.strictEqual(new AgentConfig().metricsIntervalSeconds, 10, 'default');
    });
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '0', () => {
      assert.strictEqual(new AgentConfig().metricsIntervalSeconds, 0, 'explicit 0 honoured');
    });
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '30', () => {
      assert.strictEqual(AgentConfig.fromEnv().metricsIntervalSeconds, 30);
      assert.strictEqual(new AgentConfig({ metricsIntervalSeconds: 0 }).metricsIntervalSeconds, 0, 'explicit option wins over env');
    });
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', 'bogus', () => {
      assert.strictEqual(new AgentConfig().metricsIntervalSeconds, 10, 'invalid falls back to the default');
    });
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '-5', () => {
      assert.strictEqual(new AgentConfig().metricsIntervalSeconds, 10, 'negative falls back to the default');
    });
    withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '5000', () => {
      const cfg = new AgentConfig();
      assert.strictEqual(cfg.metricsIntervalSeconds, 5000, 'the raw value is kept by the config');
      assert.strictEqual(fr.normalizeInterval(cfg.metricsIntervalSeconds), 10, 'the recorder clamps it to the default');
    });
  });

  await test('first start wins, the first sample is immediate, and a disabled recorder never arms a timer', () => {
    fr.markNotStarted();
    try {
      fr.startMetricSampler(3600);
      // Synchronous: the first sample exists right after start, before any tick.
      const snap = fr.historySnapshot();
      assert.strictEqual(snap.samples.length, 1, `samples right after start = ${snap.samples.length}`);
      assert.strictEqual(snap.interval, 3600);
      assert.ok(fr.samplerStarted() && fr.samplerRunning(), 'sampler not running after start');
      assert.ok(typeof snap.samples[0].heap_used_bytes === 'number', `real collector recorded no heap value: ${JSON.stringify(snap.samples[0])}`);
      assert.ok(typeof snap.samples[0].rss_bytes === 'number', 'rss missing from the real sample');
      fr.startMetricSampler(1); // ignored: the first start wins
      assert.strictEqual(fr.historySnapshot().interval, 3600, 'a later start changed the interval');
      assert.strictEqual(fr.historySnapshot().samples.length, 1, 'a later start took another sample');
    } finally {
      fr.markNotStarted();
    }
    fr.startMetricSampler(0);
    assert.ok(fr.samplerStarted(), 'the disabled recorder counts as started (so nothing starts it lazily)');
    assert.strictEqual(fr.historySnapshot().interval, 0);
    assert.strictEqual(fr.samplerRunning(), false, 'the disabled recorder armed a timer');
    assert.strictEqual(fr.historySnapshot().samples.length, 0);
  });

  await test('registry without a mount: the tools start the recorder lazily with the environment interval (unless disabled)', async () => {
    fr.markNotStarted();
    await withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '0', async () => {
      const res = await registry.execute('get_metric_trends', {});
      assert.ok(String(res.error).includes('DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0'), res.error);
      assert.ok(fr.samplerStarted() && !fr.samplerRunning(), 'disabled recorder must not arm a timer');
    });
    fr.markNotStarted();
    try {
      await withEnv('DEBUG_AGENT_METRICS_INTERVAL_SECONDS', '7', async () => {
        const res = await tool('get_metric_trends', {});
        assert.ok(res.total_samples >= 1, 'the lazy start took no sample');
        assert.strictEqual(res.sampling_interval_seconds, 7);
        assert.ok(fr.samplerRunning(), 'lazy start did not arm the timer');
      });
    } finally {
      fr.resetForTest(10); // stop the real timer
    }
  });

  await test('the recorder never keeps the process alive (unref\'d timer, child process exits by itself)', async () => {
    const script = path.join(__dirname, '..', 'src', 'index.js');
    const code = `
      const { registry } = require(${JSON.stringify(script)});
      registry.execute('get_metric_trends', {}).then((res) => {
        if (res.error) { console.error(res.error); process.exit(2); }
        console.log('samples=' + res.total_samples + ' interval=' + res.sampling_interval_seconds);
      }); // no process.exit: an unref'd timer lets the process end on its own`;
    const child = spawn(process.execPath, ['-e', code], {
      env: { ...process.env, DEBUG_AGENT_METRICS_INTERVAL_SECONDS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exitCode = await new Promise((resolve, reject) => {
      const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error("the child process stayed alive: the sampler timer is not unref'd")); }, 10000);
      child.on('exit', (code2) => { clearTimeout(killer); resolve(code2); });
    });
    assert.strictEqual(exitCode, 0, `child exit ${exitCode}: ${out}`);
    assert.ok(/samples=1 interval=1/.test(out), out);
  });

  await test('counters: the HTTP tracker and the error recorder advance by the expected deltas', async () => {
    fr.markNotStarted();
    try {
      fr.startMetricSampler(3600); // real collector with its observers
      fr.clearSamples(); // drop the immediate first sample: this test feeds the buffer itself
      const T0 = BASE;
      fr.setClock(() => T0);
      const activeBefore = activeRequests.size;
      const before = fr.collectMetricSample();
      recordRequest('GET', '/ok', 200, 5, 'c');
      recordRequest('GET', '/boom', 500, 25, 'c');
      recordRequest('GET', '/nf', 404, 1, 'c');
      captureError(new Error('captured'), 'manual');
      const end = beginRequest('GET', '/slow', 'c');
      assert.strictEqual(activeRequests.size, activeBefore + 1, 'the in-flight request is not registered');
      const inFlight = fr.collectMetricSample();
      end(200);
      end(500); // a second call is a no-op
      assert.strictEqual(activeRequests.size, activeBefore, 'the ended request is still in flight');
      fr.setClock(() => T0 + 10000);
      const after = fr.collectMetricSample();

      wantNumber('request count delta', inFlight.request_count - before.request_count, 3);
      wantNumber('5xx delta', inFlight.response_5xx - before.response_5xx, 1);
      wantNumber('4xx delta', inFlight.response_4xx - before.response_4xx, 1);
      wantNumber('duration delta', inFlight.request_ms_total - before.request_ms_total, 31);
      wantNumber('error delta', inFlight.error_count - before.error_count, 1);
      wantNumber('active delta while in flight', inFlight.active_requests - before.active_requests, 1);
      wantNumber('request count delta after end', after.request_count - before.request_count, 4);
      wantNumber('5xx delta after end', after.response_5xx - before.response_5xx, 1);
      wantNumber('4xx delta after end', after.response_4xx - before.response_4xx, 1);
      assert.ok(after.request_ms_total - before.request_ms_total >= 31, 'the ended request added no duration');
      assert.deepStrictEqual([httpTotals.count, httpTotals.durationMs, httpTotals.status5xx, httpTotals.status4xx].map((v) => typeof v), ['number', 'number', 'number', 'number']);
      assert.strictEqual(typeof errorTotals.count, 'number');

      for (const key of ['heap_used_bytes', 'rss_bytes', 'gc_count', 'active_handles', 'cpu_seconds_total']) {
        assert.ok(typeof after[key] === 'number', `${key} missing from the real sample: ${JSON.stringify(after)}`);
      }
      wantNumber('cpu_percent', after.cpu_percent, Math.max(0, after.cpu_percent));
      assert.ok(after.cpu_percent >= 0, `cpu_percent = ${after.cpu_percent}`);
      assert.ok(after.gc_count >= before.gc_count, 'gc_count went backwards');
      assert.ok(after.active_requests >= 0);
      // The real sample feeds the tools like a synthetic one.
      fr.recordSample(before);
      fr.recordSample(after);
      const res = await tool('get_metric_history', { metric: 'request_rate' });
      assert.strictEqual(pointValues(res).length, 1);
      wantNumber('request_rate from real counters', pointValues(res)[0][1], 0.4);
      const trends = await tool('get_metric_trends', { last_minutes: 1 });
      const row = trends.trends.find((r) => r.metric === 'error_rate');
      assert.ok(row, `error_rate row missing: ${JSON.stringify(trends.trends)}`);
      wantNumber('error_rate current', row.current, 0.1);
    } finally {
      fr.resetForTest(10);
      fr.setClock(null);
    }
  });

  await test('open_fds: /proc/self/fd on Linux, /dev/fd on macOS, null on Windows; thread_count off Linux stays null', () => {
    const fs = require('fs');
    // process.platform is non-writable but configurable: swap it like the other suites swap env.
    const saved = Object.getOwnPropertyDescriptor(process, 'platform');
    const withPlatform = (platform, fn) => {
      Object.defineProperty(process, 'platform', { ...saved, value: platform });
      try {
        return fn();
      } finally {
        Object.defineProperty(process, 'platform', saved);
      }
    };
    assert.strictEqual(process.platform, saved.value);
    for (const [platform, dir] of [['linux', '/proc/self/fd'], ['darwin', '/dev/fd']]) {
      withPlatform(platform, () => {
        const sample = fr.collectMetricSample();
        if (fs.existsSync(dir)) {
          assert.ok(Number.isInteger(sample.open_fds) && sample.open_fds > 0, `${platform}: open_fds = ${sample.open_fds}, want a positive count from ${dir}`);
          assert.strictEqual(sample.open_fds, fs.readdirSync(dir).length);
        } else {
          assert.strictEqual(sample.open_fds, undefined, `${platform}: ${dir} missing, want no value`);
        }
      });
    }
    withPlatform('win32', () => {
      const sample = fr.collectMetricSample();
      assert.strictEqual(sample.open_fds, undefined, 'win32 must report no open_fds');
      assert.strictEqual(sample.thread_count, undefined, 'win32 must report no thread_count');
    });
    withPlatform('darwin', () => {
      const sample = fr.collectMetricSample();
      assert.strictEqual(sample.thread_count, undefined, 'macOS must report no thread_count (no cheap API)');
    });
    // The collector never throws when the directory is unreadable.
    withPlatform('linux', () => {
      const realReaddir = fs.readdirSync;
      fs.readdirSync = () => { throw new Error('permission denied'); };
      try {
        assert.strictEqual(fr.collectMetricSample().open_fds, undefined);
      } finally {
        fs.readdirSync = realReaddir;
      }
    });
  });

  await test('both tools are read-only, offered to the model, categorised as Metrics and documented for it', () => {
    const offered = new Set(registry.allSchemas().map((s) => s.function.name));
    for (const name of ['get_metric_history', 'get_metric_trends']) {
      const toolDef = registry.get(name);
      assert.ok(toolDef, `${name} missing`);
      assert.strictEqual(toolDef.mutating, false, `${name} must be read-only`);
      assert.ok(offered.has(name), `${name} is not offered to the model`);
      const schema = toolDef.schema();
      assert.ok(schema.function.description.length > 50);
      const builder = new SystemPromptBuilder(registry);
      assert.strictEqual(builder._extractCategory(name), 'Metrics', `${name} category`);
      const props = schema.function.parameters.properties;
      for (const p of ['last_minutes']) {
        assert.strictEqual(props[p].type, 'number', `${name}.${p} type`);
      }
    }
    const history = registry.get('get_metric_history').schema().function.parameters;
    assert.deepStrictEqual(history.required, ['metric']);
    assert.strictEqual(history.properties.metric.type, 'string');
    assert.strictEqual(history.properties.max_points.type, 'integer');
    assert.deepStrictEqual(registry.get('get_metric_trends').schema().function.parameters.required, []);
  });

  // Leave production-like state behind: stopped, nothing armed.
  fr.resetForTest(10);
  fr.setClock(null);
  fr.setCollector(null);

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
