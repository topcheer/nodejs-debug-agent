'use strict';

/**
 * M5 tool timeout & concurrency tests for nodejs-debug-agent.
 *
 * Verifies:
 *  - Registry-wide timeout backstop: {"error": "tool '<name>' timed out after <N> seconds"}
 *    via DEBUG_AGENT_TOOL_TIMEOUT_SECONDS / AgentConfig.toolTimeoutSeconds, and per-tool
 *    timeoutSeconds overrides (take_heap_snapshot declares 120 s).
 *  - An AbortSignal is passed to tools; a tool that ignores it does not hold the answer and
 *    does not grow active handles; stuck workers are bounded with a clear rejection.
 *  - Contiguous read-only tool calls run concurrently (max 4) with results in call order;
 *    mutating calls stay serial.
 *  - In-tool timeouts & parameter caps: test_endpoint / batch_test_endpoints budgets,
 *    get_redis_latency sample cap, get_event_loop_blocked duration clamp, CPU profile
 *    duration clamp, trigger_gc cooldown, health-check and migration-callback timeouts.
 *
 * Run: node test/tool-timeout.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');

const pkg = require('../src');
const {
  AgentConfig, DebugEngine, ToolDefinition, registry, setAllowMutatingTools, debugTool,
} = pkg;
// M5 API under test: absent before the fix, so each test reports its own failure.
const setToolTimeout = typeof pkg.setToolTimeout === 'function' ? pkg.setToolTimeout : () => {};
const defaultToolTimeoutSeconds = typeof pkg.defaultToolTimeoutSeconds === 'function' ? pkg.defaultToolTimeoutSeconds : () => undefined;
const { registerRedisClient, redisClients } = require('../src/inspectors/redis');
const { registerBullQueue, bullQueues, _sources: bullSources } = require('../src/inspectors/bullmq');
const { registerHealthCheck, healthChecks } = require('../src/inspectors/health');
const { registerMigrationProvider, migrationProviders } = require('../src/inspectors/migrations');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

async function asyncTest(name, fn) {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEngine(extra = {}) {
  const opts = typeof extra === 'number' ? { toolTimeoutSeconds: extra } : extra;
  const cfg = new AgentConfig({
    enabled: true,
    apiKey: 'test-key',
    maxSessions: 0,
    sessionTtlSeconds: 0,
    maxHistoryMessages: 0,
    llm: { apiKey: 'test-key', maxToolRounds: 6 },
    ...opts,
  });
  const engine = new DebugEngine(cfg);
  return engine;
}

// Drives one chat turn whose single LLM round returns the given tool calls.
async function runEngineRound(engine, toolCalls, sessionId) {
  const captured = [];
  const events = { starts: [], results: [], completed: false, errors: [] };
  engine.llm.chatCompletionStreamRaw = (req, handler) => {
    captured.push(JSON.parse(JSON.stringify(req.messages)));
    setImmediate(() => {
      if (captured.length === 1) {
        handler.onComplete(toolCalls, 'tool_calls', null);
      } else {
        handler.onContent('done');
        handler.onComplete([], 'stop', null);
      }
    });
  };
  await engine.chat('run tools', sessionId, {
    onContent: () => {},
    onToolStart: (name) => { events.starts.push({ name, at: Date.now() }); },
    onToolResult: (name, str) => { events.results.push({ name, str, at: Date.now() }); },
    onContextCompressed: () => {},
    onComplete: () => { events.completed = true; },
    onError: (e) => { events.errors.push(e); },
  });
  return { captured, events };
}

function cleanupTools(names) {
  for (const n of names) registry.tools.delete(n);
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M5 tool timeout & concurrency tests\n');

  const baselineTimeout = typeof defaultToolTimeoutSeconds() === 'number' ? defaultToolTimeoutSeconds() : 30;

  // ==================== 1. Registry-wide timeout backstop ====================
  test('exports the M5 timeout API and the default backstop is 30 s', () => {
    assert.strictEqual(typeof setToolTimeout, 'function');
    assert.strictEqual(typeof defaultToolTimeoutSeconds, 'function');
    assert.strictEqual(baselineTimeout, 30);
    assert.strictEqual(typeof registry.executeWithSignal, 'function');
  });

  test('AgentConfig reads toolTimeoutSeconds from DEBUG_AGENT_TOOL_TIMEOUT_SECONDS and options', () => {
    const saved = process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS;
    try {
      delete process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS;
      assert.strictEqual(new AgentConfig().toolTimeoutSeconds, 30);
      process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS = '5';
      assert.strictEqual(AgentConfig.fromEnv().toolTimeoutSeconds, 5);
      // invalid values fall back to the default
      process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS = 'bogus';
      assert.strictEqual(AgentConfig.fromEnv().toolTimeoutSeconds, 30);
      process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS = '0';
      assert.strictEqual(AgentConfig.fromEnv().toolTimeoutSeconds, 30);
      assert.strictEqual(new AgentConfig({ toolTimeoutSeconds: 7 }).toolTimeoutSeconds, 7);
    } finally {
      if (saved === undefined) delete process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS;
      else process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS = saved;
    }
  });

  await asyncTest('a deliberately slow tool returns the timeout error and the turn is not held up', async () => {
    const slowName = 'm5_slow_tool';
    registry.register(new ToolDefinition(slowName, 'Never resolves (ignores the signal).', () => new Promise(() => {})));
    try {
      setToolTimeout(0.2);
      const started = Date.now();
      const res = await registry.execute(slowName, {});
      const elapsed = Date.now() - started;
      assert.deepStrictEqual(res, { error: "tool 'm5_slow_tool' timed out after 0.2 seconds" });
      assert.ok(elapsed < 2000, `registry.execute() was held for ${elapsed} ms`);
    } finally {
      setToolTimeout(baselineTimeout);
      cleanupTools([slowName]);
    }
  });

  await asyncTest('on registry deadline, a tool that resolves on AbortSignal still returns the standardized timeout error', async () => {
    const name = 'm5_signal_resolve_tool';
    let seenSignal = null;
    let aborted = false;
    registry.register(new ToolDefinition(name, 'Resolves when aborted.', (args, signal) => {
      seenSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve({ cancelled: true }); });
      });
    }));
    try {
      setToolTimeout(0.2);
      const res = await registry.execute(name, {});
      assert.ok(seenSignal && typeof seenSignal.addEventListener === 'function', 'tool did not receive an AbortSignal');
      assert.strictEqual(seenSignal.aborted, true);
      assert.strictEqual(aborted, true);
      assert.deepStrictEqual(res, { error: "tool 'm5_signal_resolve_tool' timed out after 0.2 seconds" });
    } finally {
      setToolTimeout(baselineTimeout);
      cleanupTools([name]);
    }
  });

  await asyncTest('on registry deadline, a tool that rejects on AbortSignal still returns the standardized timeout error', async () => {
    const name = 'm5_signal_reject_tool';
    let aborted = false;
    registry.register(new ToolDefinition(name, 'Rejects when aborted.', (args, signal) => {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
      });
    }));
    try {
      setToolTimeout(0.2);
      const res = await registry.execute(name, {});
      assert.strictEqual(aborted, true);
      assert.deepStrictEqual(res, { error: "tool 'm5_signal_reject_tool' timed out after 0.2 seconds" });
    } finally {
      setToolTimeout(baselineTimeout);
      cleanupTools([name]);
    }
  });

  await asyncTest('parent AbortSignal cancellation before deadline is not reported as a registry timeout', async () => {
    const name = 'm5_parent_abort_tool';
    registry.register(new ToolDefinition(name, 'Rejects on parent abort.', (args, signal) => {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('caller cancelled')));
      });
    }));
    try {
      setToolTimeout(5);
      const parent = new AbortController();
      setTimeout(() => parent.abort(new Error('stop')), 40);
      const res = await registry.executeWithSignal(name, {}, parent.signal);
      assert.deepStrictEqual(res, { error: 'caller cancelled' });
    } finally {
      setToolTimeout(baselineTimeout);
      cleanupTools([name]);
    }
  });

  await asyncTest('timed-out calls do not grow active handles and stuck workers are bounded with a clear rejection', async () => {
    const toolRegMod = require('../src/tool-registry');
    const prevGrace = toolRegMod._sources.stuckSlotGraceMs;
    const name = 'm5_stuck_tool';
    registry.register(new ToolDefinition(name, 'Ignores the signal forever.', () => new Promise(() => {})));
    try {
      const inflightBefore = registry.inflightToolWorkers();
      const handlesBefore = process._getActiveHandles().length;
      setToolTimeout(0.05);
      // Long enough to stay saturated through the burst, short enough to reclaim right after.
      toolRegMod._sources.stuckSlotGraceMs = 300;
      const results = await Promise.all(Array.from({ length: 40 }, () => registry.execute(name, {})));
      const handlesAfter = process._getActiveHandles().length;
      for (const r of results) {
        assert.ok(
          r.error === "tool 'm5_stuck_tool' timed out after 0.05 seconds" ||
          /rejected: too many timed-out tool calls still running/.test(r.error),
          `unexpected result: ${JSON.stringify(r)}`
        );
      }
      assert.ok(
        results.some((r) => /rejected: too many timed-out tool calls still running/.test(r.error)),
        'saturated worker pool never rejected'
      );
      assert.ok(handlesAfter <= handlesBefore + 5, `active handles grew from ${handlesBefore} to ${handlesAfter}`);
      // Wait for slot reclaim and confirm the burst's stuck slots are freed.
      await sleep(450);
      assert.ok(registry.inflightToolWorkers() <= inflightBefore,
        `reclaimed slots stayed above baseline (${registry.inflightToolWorkers()} > ${inflightBefore})`);
    } finally {
      toolRegMod._sources.stuckSlotGraceMs = prevGrace;
      setToolTimeout(baselineTimeout);
      cleanupTools([name]);
    }
  });

  test('a tool can declare its own limit: take_heap_snapshot uses 120 s', () => {
    const snap = registry.get('take_heap_snapshot');
    assert.ok(snap, 'take_heap_snapshot is not registered');
    assert.strictEqual(snap.timeoutSeconds, 120);
    // Other tools fall back to the registry default (timeoutSeconds = 0).
    assert.strictEqual(registry.get('get_uptime').timeoutSeconds, 0);
  });

  // ==================== 6. Concurrency ====================
  await asyncTest('6 read-only calls of equal delay finish concurrently with results in call order', async () => {
    const names = [];
    let inFlight = 0;
    let maxInFlight = 0;
    for (let i = 0; i < 6; i++) {
      const n = `m5_ro_${i}`;
      names.push(n);
      registry.register(new ToolDefinition(n, `Read-only ${i}.`, async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await sleep(250);
        inFlight--;
        return { idx: i };
      }));
    }
    try {
      const engine = makeEngine();
      const calls = names.map((n, i) => ({ id: `ro_${i}`, type: 'function', function: { name: n, arguments: '{}' } }));
      const started = Date.now();
      const { captured, events } = await runEngineRound(engine, calls, 'm5-ro-session');
      const elapsed = Date.now() - started;

      // Serial execution would take >= 1500 ms; concurrency (max 4) finishes in two waves (~500 ms).
      assert.ok(elapsed < 1100, `read-only calls ran serially (${elapsed} ms)`);
      assert.deepStrictEqual(events.starts.map((s) => s.name), names, 'onToolStart order changed');
      assert.deepStrictEqual(events.results.map((r) => r.name), names, 'result order does not match call order');
      const toolMsgs = captured[1].filter((m) => m.role === 'tool');
      assert.deepStrictEqual(toolMsgs.map((m) => m.tool_call_id), calls.map((c) => c.id));
      for (let i = 0; i < 6; i++) {
        assert.strictEqual(JSON.parse(events.results[i].str).idx, i);
      }
      assert.strictEqual(maxInFlight, 4, `expected max 4 concurrent read-only tools, observed ${maxInFlight}`);
    } finally {
      cleanupTools(names);
    }
  });

  await asyncTest('mutating calls stay serial and never overlap with each other', async () => {
    const roName = 'm5_mix_ro';
    const mutA = 'm5_mix_mut_a';
    const mutB = 'm5_mix_mut_b';
    registry.register(new ToolDefinition(roName, 'Read-only.', async () => { await sleep(150); return { ro: true }; }));
    let activeMutating = 0;
    let maxActiveMutating = 0;
    const order = [];
    const makeMut = (label) => async () => {
      activeMutating++;
      if (activeMutating > maxActiveMutating) maxActiveMutating = activeMutating;
      order.push(`start:${label}`);
      await sleep(150);
      order.push(`end:${label}`);
      activeMutating--;
      return { mutated: label };
    };
    registry.register(new ToolDefinition(mutA, 'Mutating A.', makeMut('A'), {}, true));
    registry.register(new ToolDefinition(mutB, 'Mutating B.', makeMut('B'), {}, true));

    try {
      const engine = makeEngine({ allowMutatingTools: true });
      const calls = [
        { id: 'm_a', type: 'function', function: { name: mutA, arguments: '{}' } },
        { id: 'm_b', type: 'function', function: { name: mutB, arguments: '{}' } },
        { id: 'r_1', type: 'function', function: { name: roName, arguments: '{}' } },
      ];
      const { events } = await runEngineRound(engine, calls, 'm5-mut-session');
      assert.strictEqual(maxActiveMutating, 1, `mutating calls overlapped (${maxActiveMutating})`);
      assert.deepStrictEqual(order, ['start:A', 'end:A', 'start:B', 'end:B'], 'mutating calls were not serial');
      assert.deepStrictEqual(events.results.map((r) => r.name), [mutA, mutB, roName]);
    } finally {
      setAllowMutatingTools(false);
      cleanupTools([roName, mutA, mutB]);
    }
  });

  await asyncTest('endpoint calls with a non-safe HTTP method are scheduled as serial (mutating) calls', async () => {
    assert.strictEqual(typeof registry.isToolCallMutating, 'function', 'registry.isToolCallMutating must exist');
    assert.strictEqual(registry.isToolCallMutating('get_uptime', {}), false);
    assert.strictEqual(registry.isToolCallMutating('test_endpoint', { method: 'GET', path: '/x' }), false);
    assert.strictEqual(registry.isToolCallMutating('test_endpoint', { method: 'POST', path: '/x' }), true);
    assert.strictEqual(registry.isToolCallMutating('batch_test_endpoints', {
      tests: [{ path: '/x' }, { method: 'DELETE', path: '/y' }],
    }), true);
    assert.strictEqual(registry.isToolCallMutating('batch_test_endpoints', { tests: [{ path: '/x' }] }), false);
    assert.strictEqual(registry.isToolCallMutating('trigger_gc', {}), true);
  });

  // ==================== 2 & 3. In-tool timeouts and parameter caps ====================
  await asyncTest('batch_test_endpoints caps the number of tests and the total budget', async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, 80);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      // More than the cap: the extra entries are refused without a request.
      const tests = Array.from({ length: 30 }, (_, i) => ({ path: `http://127.0.0.1:${port}/t${i}` }));
      const res = await registry.execute('batch_test_endpoints', { tests });
      assert.strictEqual(res.total, tests.length);
      const refused = res.results.filter((r) => r.error && /batch limit/i.test(r.error));
      assert.strictEqual(refused.length, 10, `expected 10 refused entries, got ${refused.length}: ${JSON.stringify(res.results.slice(19, 22))}`);
      assert.ok(hits <= 20, `batch cap did not stop requests (${hits} hits)`);
      assert.ok(typeof res.max_tests === 'number' && res.max_tests === 20);

      // Total budget: slow responses exhaust the budget and the rest are skipped.
      const epMod = require('../src/inspectors/endpoint-test');
      const prevBudget = epMod._sources.batchBudgetMs;
      epMod._sources.batchBudgetMs = 400;
      hits = 0;
      try {
        const many = Array.from({ length: 20 }, (_, i) => ({ path: `http://127.0.0.1:${port}/slow${i}` }));
        const started = Date.now();
        const budgetRes = await registry.execute('batch_test_endpoints', { tests: many });
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 4000, `batch budget not enforced (${elapsed} ms)`);
        const budgetHits = budgetRes.results.filter((r) => r.error && /budget/i.test(r.error));
        assert.ok(budgetHits.length > 0, 'total budget never cut the batch short');
        assert.ok(hits < 20, `every slow test still ran (${hits} hits)`);
      } finally {
        epMod._sources.batchBudgetMs = prevBudget;
      }
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });

  await asyncTest('get_redis_latency clamps samples to 1-50 and stops at the total budget', async () => {
    const calls = { ping: 0 };
    const fakeClient = {
      constructor: { name: 'FakeRedis' },
      ping: async () => { calls.ping++; await sleep(60); return 'PONG'; },
    };
    registerRedisClient('m5_fake_redis', fakeClient);
    try {
      const res = await registry.execute('get_redis_latency', { client_name: 'm5_fake_redis', samples: 500 });
      assert.strictEqual(typeof res.samples, 'number');
      assert.ok(res.samples <= 50, `samples not clamped (${res.samples})`);
      assert.ok(res.samples >= 1);
      assert.ok(calls.ping <= 50, `PING issued ${calls.ping} times`);
    } finally {
      redisClients.delete('m5_fake_redis');
    }

    // A hung PING must not hold the tool: it returns a timeout error quickly.
    calls.ping = 0;
    const hung = { constructor: { name: 'FakeRedis' }, ping: () => new Promise(() => {}) };
    registerRedisClient('m5_hung_redis', hung);
    try {
      const started = Date.now();
      const res = await registry.execute('get_redis_latency', { client_name: 'm5_hung_redis', samples: 3 });
      const elapsed = Date.now() - started;
      assert.ok(res.error, 'hung PING produced no error');
      assert.ok(elapsed < 3000, `hung PING held the tool for ${elapsed} ms`);
    } finally {
      redisClients.delete('m5_hung_redis');
    }
  });

  await asyncTest('get_event_loop_blocked clamps the measurement window (duration) to the documented range', async () => {
    const started = Date.now();
    const res = await registry.execute('get_event_loop_blocked', { duration: 10 * 60 * 1000 });
    const elapsed = Date.now() - started;
    assert.ok(!res.error, JSON.stringify(res));
    assert.ok(elapsed < 6000, `duration was not clamped (${elapsed} ms)`);
    assert.strictEqual(res.measurement_window_ms <= 5000, true, `window not clamped: ${res.measurement_window_ms}`);
    assert.strictEqual(res.max_window_ms, 5000);
  });

  await asyncTest('start_cpu_profile clamps duration_seconds to 1-120 and stop_cpu_profile ends it', async () => {
    try {
      const res = await registry.execute('start_cpu_profile', { duration_seconds: 100000 });
      assert.ok(!res.error, JSON.stringify(res));
      assert.strictEqual(res.duration_seconds, 120);
      const stop = await registry.execute('stop_cpu_profile', {});
      assert.ok(stop.status === 'stopped' || stop.error, JSON.stringify(stop));
    } finally {
      await registry.execute('stop_cpu_profile', {}).catch(() => {});
    }
  });

  await asyncTest('trigger_gc has a cooldown and take_heap_snapshot keeps its count cap', async () => {
    setAllowMutatingTools(true);
    try {
      const first = await registry.execute('trigger_gc', {});
      assert.ok(!first.error || !/cooldown/.test(first.error), JSON.stringify(first));
      const second = await registry.execute('trigger_gc', {});
      assert.ok(second.error && /cooldown/i.test(second.error), `second trigger_gc was not cooled down: ${JSON.stringify(second)}`);
      assert.ok(/10/.test(String(second.error)) || /seconds/.test(String(second.error)), `cooldown message lacks the interval: ${JSON.stringify(second)}`);
    } finally {
      setAllowMutatingTools(false);
      // Clear the cooldown state for later suites
      const runtime = require('../src/inspectors/runtime');
      if (runtime._sources && typeof runtime._sources.cooldownUntilMs === 'number') runtime._sources.cooldownUntilMs = 0;
      await sleep(20);
    }
  });

  // ==================== 4. Health checks and host callbacks ====================
  await asyncTest('health checks run with a timeout: a hanging check reports DOWN instead of hanging', async () => {
    registerHealthCheck('m5_hanging_check', () => new Promise(() => {}));
    try {
      const started = Date.now();
      const res = await registry.execute('get_health_status', {});
      const elapsed = Date.now() - started;
      const comp = res.components.find((c) => c.name === 'm5_hanging_check');
      assert.ok(comp, 'hanging check missing from result');
      assert.strictEqual(comp.status, 'DOWN');
      assert.ok(/timed out/i.test(comp.error), `expected a timeout error, got ${JSON.stringify(comp)}`);
      assert.strictEqual(res.overall_status, 'DOWN');
      assert.ok(elapsed < 8000, `health status was held for ${elapsed} ms`);
    } finally {
      healthChecks.delete('m5_hanging_check');
    }
  });

  await asyncTest('migration provider callbacks run with a timeout: a hanging provider reports an error', async () => {
    registerMigrationProvider('m5_hanging_migration', {
      current: () => new Promise(() => {}),
      pending: () => new Promise(() => {}),
      history: () => new Promise(() => {}),
    });
    try {
      const started = Date.now();
      const res = await registry.execute('get_migration_status', {});
      const elapsed = Date.now() - started;
      const prov = res.providers.find((p) => p.name === 'm5_hanging_migration');
      assert.ok(prov, 'hanging provider missing from result');
      assert.ok(prov.error && /timed out/i.test(prov.error), `expected a timeout error, got ${JSON.stringify(prov)}`);
      assert.ok(elapsed < 8000, `migration status was held for ${elapsed} ms`);
    } finally {
      migrationProviders.delete('m5_hanging_migration');
    }
  });

  await asyncTest('BullMQ queue calls run with a timeout: a hanging queue reports an error', async () => {
    const prevTimeout = bullSources.callTimeoutMs;
    bullSources.callTimeoutMs = 150;
    registerBullQueue('m5_hung_queue', {
      name: 'm5_hung_queue',
      getJobCounts: () => new Promise(() => {}),
      getMetrics: () => new Promise(() => {}),
    });
    try {
      const res = await registry.execute('get_bull_queues', {});
      const entry = res.queues.find((q) => q.name === 'm5_hung_queue');
      assert.ok(entry && entry.error && /timed out/i.test(entry.error),
        `expected timeout error for hanging queue, got ${JSON.stringify(entry)}`);
    } finally {
      bullSources.callTimeoutMs = prevTimeout;
      bullQueues.delete('m5_hung_queue');
    }
  });

  await asyncTest('debugTool handlers receive an AbortSignal as their second argument', async () => {
    let signalSeen;
    debugTool('m5_signal_decorator_tool', 'Receives a signal.', {})(async (args, signal) => {
      signalSeen = signal;
      return { ok: true };
    });
    try {
      await registry.execute('m5_signal_decorator_tool', {});
      assert.ok(signalSeen && typeof signalSeen.addEventListener === 'function', 'no AbortSignal passed');
    } finally {
      cleanupTools(['m5_signal_decorator_tool']);
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
