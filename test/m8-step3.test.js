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

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
