'use strict';

/**
 * M8 step 3 tests for nodejs-debug-agent (docs/design/m8-rules.md, K11: every rule of step 2).
 *
 * get_alloc_profile and get_warnings follow their contracts (docs/design/probes/m8/contracts.json,
 * step 3); get_event_loop_utilization is the platform-specific tool of the plan. With the default
 * arguments every common key is present; a measuring tool says what it measured and since when, and
 * never leaves a sampler on.
 *
 * Run: node test/m8-step3.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { registry } = require('../src');
const contractsPath = process.env.M8_CONTRACTS
  || path.resolve(__dirname, '..', '..', 'docs', 'design', 'probes', 'm8', 'contracts.json');
const contracts = fs.existsSync(contractsPath) ? JSON.parse(fs.readFileSync(contractsPath, 'utf8')) : {};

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

function commonKeys(tool, pinned) {
  const c = contracts[tool];
  if (c && Array.isArray(c.common)) return c.common;
  return pinned;
}

function assertKeys(result, keys, tool) {
  assert.ok(result && typeof result === 'object' && !Array.isArray(result), `${tool}: result is not an object`);
  const absent = keys.filter((k) => !(k in result));
  assert.deepStrictEqual(absent, [], `${tool}: common keys absent: ${absent.join(', ')}`);
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Allocates in a named function while running, so a sampler sees it as a site. */
function startAllocWorkload() {
  let running = true;
  const keep = [];
  const workload = function m8AllocWorkload() {
    const batch = [];
    for (let i = 0; i < 20000; i++) batch.push({ i, s: 'x' + i });
    keep.push(batch);
    if (keep.length > 30) keep.shift();
  };
  const timer = setInterval(workload, 5);
  return async () => { running = false; clearInterval(timer); await new Promise((r) => setTimeout(r, 20)); };
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M8 step 3 tests\n');
  const through = (name, args) => registry.execute(name, args || {});

  // ==================== get_alloc_profile (new, contract) ====================

  const ALLOC_KEYS = ['available', 'window_seconds', 'since', 'total_bytes', 'sampled', 'sites', 'truncated', 'message', 'error'];

  await test('M8 step 3 get_alloc_profile: a one-second window reports the allocating function as a site with the contract keys, and leaves no sampler on', async () => {
    const stop = startAllocWorkload();
    const alloc = require('../src/inspectors/alloc-profile');
    try {
      const t0 = Date.now();
      const res = await through('get_alloc_profile', { duration_seconds: 1 });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 900 && elapsed < 4000, `the window took ${elapsed} ms`);
      assertKeys(res, commonKeys('get_alloc_profile', ALLOC_KEYS), 'get_alloc_profile');
      assert.strictEqual(res.available, true);
      assert.strictEqual(res.window_seconds, 1);
      assert.ok(RFC3339.test(res.since), `since is not RFC 3339: ${res.since}`);
      assert.strictEqual(typeof res.total_bytes, 'number');
      assert.ok(res.total_bytes > 0, 'the workload allocated during the window');
      assert.strictEqual(res.sampled, true);
      assert.strictEqual(typeof res.truncated, 'boolean');
      assert.strictEqual(res.message, null);
      assert.strictEqual(res.error, null);
      assert.ok(Array.isArray(res.sites) && res.sites.length >= 1);
      for (let i = 1; i < res.sites.length; i++) assert.ok(res.sites[i - 1].bytes >= res.sites[i].bytes, 'sites are most bytes first');
      for (const s of res.sites) {
        for (const k of ['function', 'file', 'line', 'bytes', 'count']) assert.ok(k in s, `site misses ${k}`);
        assert.ok(s.function === null || typeof s.function === 'string');
        assert.ok(s.file === null || typeof s.file === 'string');
        assert.ok(s.line === null || typeof s.line === 'number');
        assert.strictEqual(typeof s.bytes, 'number');
        assert.ok(s.count === null || typeof s.count === 'number');
      }
      assert.ok(res.sites.some((s) => s.function === 'm8AllocWorkload'), 'the allocating function is among the sites');
      assert.ok(res.node && typeof res.node.sampling_interval_bytes === 'number', 'node.sampling_interval_bytes');
      assert.strictEqual(alloc.isSampling(), false, 'the sampler is off after the call');
    } finally {
      await stop();
    }
  });

  await test('M8 step 3 get_alloc_profile: limit truncates the site list; the schema lists only the two parameters', async () => {
    const stop = startAllocWorkload();
    try {
      const res = await through('get_alloc_profile', { duration_seconds: 1, limit: 1 });
      assert.strictEqual(res.sites.length, 1);
      assert.strictEqual(res.truncated, true, 'more sites exist than limit returned');
      const schema = registry.allSchemas().find((s) => s.function.name === 'get_alloc_profile');
      assert.ok(schema, 'get_alloc_profile is not offered');
      assert.deepStrictEqual(Object.keys(schema.function.parameters.properties).sort(), ['duration_seconds', 'limit']);
      assert.deepStrictEqual(schema.function.parameters.required, []);
      assert.strictEqual(registry.get('get_alloc_profile').effectiveTimeoutSeconds(), 35, 'a window of up to 30 s needs the 35 s timeout of the contract');
    } finally {
      await stop();
    }
  });

  await test('M8 step 3 get_alloc_profile: one profile at a time - a running CPU profile makes it unavailable with a message, and a running window makes start_cpu_profile answer already_running', async () => {
    const alloc = require('../src/inspectors/alloc-profile');
    const started = await through('start_cpu_profile', { duration_seconds: 5 });
    assert.strictEqual(started.status, 'started');
    try {
      const blocked = await through('get_alloc_profile', { duration_seconds: 1 });
      assertKeys(blocked, ALLOC_KEYS, 'get_alloc_profile (CPU profile running)');
      assert.strictEqual(blocked.available, false);
      assert.strictEqual(blocked.error, null, 'not an error: an explanation');
      assert.ok(/stop_cpu_profile|CPU/.test(blocked.message), blocked.message);
      assert.deepStrictEqual(blocked.sites, []);
      assert.strictEqual(alloc.isSampling(), false);
    } finally {
      const stop = await through('stop_cpu_profile');
      assert.strictEqual(stop.status, 'stopped');
    }

    // The other way round: an allocation window is running, the CPU profile answers already_running.
    const window = through('get_alloc_profile', { duration_seconds: 2 });
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(alloc.isSampling(), true, 'the window is open');
    try {
      const cpu = await through('start_cpu_profile', { duration_seconds: 3 });
      assert.strictEqual(cpu.status, 'already_running');
      assert.ok(/allocation/i.test(cpu.message), cpu.message);
      assert.strictEqual(cpu.error, null);
      const again = await through('get_alloc_profile', { duration_seconds: 1 });
      assert.strictEqual(again.available, false);
      assert.ok(/window/i.test(again.message), again.message);
    } finally {
      const res = await window;
      assert.strictEqual(res.available, true);
    }
    assert.strictEqual(alloc.isSampling(), false);
    // Nothing is left on: a CPU profile starts normally afterwards.
    const after = await through('start_cpu_profile', { duration_seconds: 2 });
    assert.strictEqual(after.status, 'started');
    await through('stop_cpu_profile');
  });

  // ==================== get_warnings (new, contract) ====================

  const WARNING_KEYS = ['count', 'total_captured', 'warnings', 'filters'];

  await test('M8 step 3 get_warnings: a deprecation warning really emitted is captured with file, line and timestamp; default arguments return every common key', async () => {
    const marker = `m8 deprecation ${Date.now()}`;
    function m8EmitSite() {
      process.emitWarning(marker, 'DeprecationWarning', 'M8PROBE1');
    }
    m8EmitSite();
    process.emitWarning(`${marker} experimental`, 'ExperimentalWarning');
    await new Promise((r) => setTimeout(r, 30));

    const res = await through('get_warnings');
    assertKeys(res, commonKeys('get_warnings', WARNING_KEYS), 'get_warnings');
    assert.strictEqual(typeof res.count, 'number');
    assert.strictEqual(typeof res.total_captured, 'number');
    assert.strictEqual(res.total_captured, res.count, 'no limit or category: everything in the buffer is returned');
    assert.ok(Array.isArray(res.warnings));
    assert.strictEqual(res.filters, null, 'Node has no warning filter list');
    const mine = res.warnings.filter((w) => w.message === marker);
    assert.strictEqual(mine.length, 1, 'the deprecation warning is in the buffer');
    const w = mine[0];
    for (const k of ['message', 'category', 'file', 'line', 'timestamp']) assert.ok(k in w, `warning misses ${k}`);
    assert.strictEqual(w.category, 'DeprecationWarning');
    assert.ok(RFC3339.test(w.timestamp));
    assert.strictEqual(w.file, __filename, 'file comes from the warning stack');
    assert.strictEqual(typeof w.line, 'number');
    assert.ok(w.line > 0);
    const idx = res.warnings.indexOf(w);
    const expIdx = res.warnings.findIndex((x) => x.message === `${marker} experimental`);
    assert.ok(idx < expIdx, 'newest last');
    assert.ok(res.node && typeof res.node.kinds === 'object');
    assert.ok(res.node.kinds.DeprecationWarning >= 1);
    assert.ok(res.node.kinds.ExperimentalWarning >= 1);
    assert.strictEqual(res.node.buffer_capacity, 200);
    assert.deepStrictEqual(Object.keys(res.node.settings).sort(), ['noDeprecation', 'throwDeprecation', 'traceDeprecation']);
    for (const v of Object.values(res.node.settings)) assert.strictEqual(typeof v, 'boolean');
  });

  await test('M8 step 3 get_warnings: limit keeps the newest ones, category filters by substring regardless of case, long messages are cut to 2000 characters', async () => {
    const marker = `m8 limit ${Date.now()}`;
    for (let i = 0; i < 5; i++) process.emitWarning(`${marker} ${i}`, 'M8LimitCategory');
    process.emitWarning(`${marker} ${'x'.repeat(5000)}`, 'M8LimitCategory');
    await new Promise((r) => setTimeout(r, 30));

    const all = await through('get_warnings', { category: 'm8limitcategory' });
    assert.strictEqual(all.count, 6, 'category is a case-insensitive substring match');
    assert.ok(all.warnings.every((w) => w.category === 'M8LimitCategory'));
    assert.strictEqual(all.warnings[all.warnings.length - 1].message.length, 2000, 'a message is cut to 2000 characters');
    assert.ok(all.total_captured >= 6, 'total_captured counts the whole buffer before the filters');

    const newest = await through('get_warnings', { category: 'M8LimitCategory', limit: 2 });
    assert.strictEqual(newest.count, 2);
    assert.ok(newest.warnings[0].message.endsWith(' 4'), 'the newest ones are kept');
    assert.ok(newest.warnings[1].message.startsWith(`${marker} xxxx`));

    const capped = await through('get_warnings', { limit: 5000 });
    assert.ok(capped.count <= 200, 'limit clamps to 200');

    const none = await through('get_warnings', { category: 'm8-no-such-category' });
    assert.deepStrictEqual(none.warnings, []);
    assert.strictEqual(none.count, 0);

    const schema = registry.allSchemas().find((s) => s.function.name === 'get_warnings');
    assert.deepStrictEqual(Object.keys(schema.function.parameters.properties).sort(), ['category', 'limit']);
    assert.deepStrictEqual(schema.function.parameters.required, []);
  });

  await test('M8 step 3 get_warnings: the buffer is a 200-entry ring and the listener never throws on a malformed warning', async () => {
    // A malformed warning: no message, no stack. The listener must not throw.
    const malformed = new Error('');
    delete malformed.stack;
    let threw = null;
    try { process.emitWarning(malformed, 'M8Malformed'); } catch (e) { threw = e; }
    assert.strictEqual(threw, null, 'emitting a malformed warning did not throw');
    for (let i = 0; i < 230; i++) process.emitWarning(`m8 ring ${i}`, 'M8Ring');
    await new Promise((r) => setTimeout(r, 50));
    const res = await through('get_warnings', { category: 'M8Ring' });
    assert.ok(res.total_captured <= 200, `the buffer holds at most 200 entries (got ${res.total_captured})`);
    assert.ok(res.warnings.length <= 200);
    assert.ok(res.warnings.length > 0 && res.warnings.some((w) => w.message === 'm8 ring 229'), 'the newest are kept');
    assert.ok(!res.warnings.some((w) => w.message === 'm8 ring 0'), 'the oldest were evicted');
    const bad = await through('get_warnings', { category: 'M8Malformed' });
    assert.ok(bad.warnings.length <= 1, 'the malformed warning did not break the listener');
  });

  // ==================== get_event_loop_utilization (new, platform-specific) ====================

  const ELU_KEYS = ['utilization', 'active_ms', 'idle_ms', 'window_seconds', 'since_load', 'message', 'error'];

  await test('M8 step 3 get_event_loop_utilization: the first call reports since the agent loaded and says so; the sums add up to the window', async () => {
    const res = await through('get_event_loop_utilization');
    assertKeys(res, ELU_KEYS, 'get_event_loop_utilization');
    for (const v of [res.utilization, res.active_ms, res.idle_ms, res.window_seconds]) assert.strictEqual(typeof v, 'number', `not a number: ${v}`);
    assert.ok(res.utilization >= 0 && res.utilization <= 1);
    assert.ok(Math.abs(res.active_ms + res.idle_ms - res.window_seconds * 1000) < 50, 'active + idle is the window');
    const sl = res.since_load;
    for (const k of ['utilization', 'active_ms', 'idle_ms', 'seconds']) assert.ok(k in sl, `since_load misses ${k}`);
    assert.ok(sl.utilization >= 0 && sl.utilization <= 1);
    assert.ok(sl.seconds > 0 && sl.seconds < 3600, `since_load.seconds=${sl.seconds}`);
    assert.ok(Math.abs(sl.active_ms + sl.idle_ms - sl.seconds * 1000) < 50, 'since_load sums add up');
    assert.strictEqual(res.error, null);
    // The first call in this process has no previous call: the window is since the agent loaded, and the message says so.
    assert.ok(typeof res.message === 'string' && /since the agent loaded/i.test(res.message), `first call message: ${res.message}`);
    assert.ok(Math.abs(res.window_seconds - res.since_load.seconds) < 0.05, 'the first window is the time since the agent loaded');
    const schema = registry.allSchemas().find((s) => s.function.name === 'get_event_loop_utilization');
    assert.deepStrictEqual(schema.function.parameters.properties, {});
    assert.deepStrictEqual(schema.function.parameters.required, []);
    assert.strictEqual(registry.get('get_event_loop_utilization').mutating, false);
  });

  await test('M8 step 3 get_event_loop_utilization: a window with a busy loop is reported as busy, an idle window as idle', async () => {
    await through('get_event_loop_utilization');
    const burn = 250;
    const end = Date.now() + burn;
    while (Date.now() < end) { /* busy: the loop is active */ }
    const busy = await through('get_event_loop_utilization');
    assert.ok(busy.utilization > 0.8, `a busy window reported utilization ${busy.utilization}`);
    assert.ok(busy.window_seconds >= burn / 1000 - 0.05 && busy.window_seconds < 5, `window ${busy.window_seconds} s`);
    assert.ok(busy.active_ms >= burn - 50, `active ${busy.active_ms} ms`);
    assert.strictEqual(busy.message, null);

    await new Promise((r) => setTimeout(r, 300));
    const idle = await through('get_event_loop_utilization');
    assert.ok(idle.utilization < 0.5, `an idle window reported utilization ${idle.utilization}`);
    assert.ok(idle.idle_ms >= 200, `idle ${idle.idle_ms} ms`);
    assert.ok(idle.since_load.seconds >= busy.since_load.seconds, 'since the agent loaded keeps growing');
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
