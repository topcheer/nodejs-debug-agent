'use strict';

/**
 * Registry-path smoke test (round-2 contract, part A0 - every port has one).
 *
 * The other suites call tool functions directly. This one walks the path the
 * LLM engine uses - registry.allSchemas() -> registry.execute(name, args) with
 * String-keyed arguments parsed from JSON - and executes EVERY offered
 * (non-mutating) tool with empty arguments `{}`. No tool may throw or return
 * an exception-style error: a tool that needs a dependency or an argument must
 * answer with a plain validation / "not available" message, never raw
 * exception text. Mutating tools are refused by the registry, not executed.
 *
 * Hand-rolled assert harness, no dependencies, no LLM. Run: npm test
 */

const assert = require('assert');
const { registry, setAllowMutatingTools } = require('../src');

let passed = 0;
let failed = 0;

function report(ok, name, e) {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

// Run one test and count it before the next starts.
async function test(name, fn) {
  try {
    await fn();
    report(true, name);
  } catch (e) {
    report(false, name, e);
  }
}

/**
 * Run one tool exactly once through registry.execute() (the engine path) and
 * report whether its body threw: the registry turns a throw into
 * { error: e.message }, which would otherwise hide the crash.
 */
async function executeThroughRegistry(name, args) {
  const tool = registry.get(name);
  const original = tool.func;
  const outcome = { result: undefined, thrown: null };
  tool.func = function (...fnArgs) {
    let out;
    try {
      out = original.apply(this, fnArgs);
    } catch (e) {
      outcome.thrown = e;
      throw e;
    }
    return Promise.resolve(out).catch((e) => {
      outcome.thrown = e;
      throw e;
    });
  };
  try {
    outcome.result = await withTimeout(registry.execute(name, args), PER_TOOL_TIMEOUT_MS, name);
  } finally {
    tool.func = original;
  }
  return outcome;
}

// A tool result must be an object or array (both JSON-serialize for the LLM);
// null, undefined and scalars are not usable results.
function isResultShape(result) {
  return result !== null && typeof result === 'object';
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms} ms`)), ms);
  });
  Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------- contract A0: forbidden / allowlisted error values ----------

// Forbidden substrings in an error value (case-insensitive).
const FORBIDDEN_ERROR_SUBSTRINGS = [
  'ToolParam', 'unhashable', 'unexpected return', 'LocalJumpError', 'nil pointer',
  'null reference', 'Object reference not set', 'IndexOutOfRange', 'KeyError',
  'AttributeError', 'TypeError', 'ValueError', 'ArgumentNull', 'InvalidCast',
  'StackTrace', 'Exception', 'undefined local variable', 'NoMethodError', 'NameError', 'panic',
  // The Node registry reports a thrown error through `e.message`, which drops
  // the "TypeError:" / "ReferenceError:" prefix - match the message bodies too.
  'Cannot read properties of', 'Cannot convert', 'Cannot destructure',
  'is not a function', 'is not defined', 'is not iterable', 'Unexpected token',
  'argument must be of type',
];

// Allowlisted: tools that answer `error` with {} arguments in a fresh process.
// Every message is a plain validation or dependency message. A tool that starts
// erroring must be added here consciously (and keep its message plain); any
// other erroring tool fails the suite.
const EXPECTED_ERROR_TOOLS = new Set([
  'get_redis_info', 'get_redis_latency', 'get_redis_db_size',
  'get_express_routes', 'get_express_middleware', 'get_fastify_routes', 'get_fastify_plugins',
  'get_mongoose_models', 'get_mongoose_connections', 'get_bull_queue_stats',
  'get_cache_keys', 'get_health_detail', 'evaluate_flag', 'test_endpoint', 'batch_test_endpoints',
  'compare_heap_snapshots', 'get_leak_candidates', 'compare_snapshots',
  // In sorted order get_top_functions runs before start_cpu_profile / stop_cpu_profile:
  // plain 'No CPU profile available. Run start_cpu_profile then stop_cpu_profile first.'
  'get_top_functions',
  // Flight recorder: 'metric is required; one of: ...' for get_metric_history; both tools answer
  // 'metric history is disabled: DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0' when the env disables it.
  'get_metric_history', 'get_metric_trends',
]);

// Baseline before this round: 104 registered / 101 offered; +2 network tools (round 2),
// +2 flight-recorder tools (round 3). Pin floors so a new tool is covered
// automatically and an accidentally gated or removed one is noticed.
const MIN_REGISTERED_TOOLS = 108;
const MIN_OFFERED_TOOLS = 104;
const MUTATING_BUILTINS = ['trigger_gc', 'set_log_level', 'clear_cache', 'register_health_check'];
const PER_TOOL_TIMEOUT_MS = 10000;

async function main() {
  console.log('\n  Registry-path smoke test\n');
  setAllowMutatingTools(false);

  await test('registry counts: >= 108 registered, >= 104 offered while mutating tools are off', () => {
    const registered = registry.names();
    const offered = registry.allSchemas().map((s) => s.function.name);
    assert.ok(registered.length >= MIN_REGISTERED_TOOLS, `registered tools = ${registered.length}, want >= ${MIN_REGISTERED_TOOLS}`);
    assert.ok(offered.length >= MIN_OFFERED_TOOLS, `offered tools = ${offered.length}, want >= ${MIN_OFFERED_TOOLS}`);
    assert.strictEqual(new Set(registered).size, registered.length, 'tool names must be unique');
    const mutating = registered.filter((n) => registry.get(n).mutating);
    assert.deepStrictEqual(mutating.sort(), [...MUTATING_BUILTINS].sort(), 'mutating tool set changed');
    assert.strictEqual(offered.length, registered.length - mutating.length, 'offered = registered minus mutating');
    for (const n of mutating) {
      assert.ok(!offered.includes(n), `mutating tool ${n} is offered to the LLM while the gate is closed`);
    }
  });

  await test('register_health_check is gated (mutating): hidden by default, refused with the opt-in hint', async () => {
    const tool = registry.get('register_health_check');
    assert.ok(tool, 'register_health_check missing');
    assert.strictEqual(tool.mutating, true, 'register_health_check changes runtime state and must be flagged mutating');
    assert.ok(!registry.allSchemas().some((s) => s.function.name === 'register_health_check'));
    const refused = await registry.execute('register_health_check', { name: 'smoke-check' });
    assert.ok(typeof refused.error === 'string' && refused.error.includes('disabled'), JSON.stringify(refused));
    assert.ok(refused.error.includes('DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true'), refused.error);
    // The read-only health tools stay offered.
    for (const n of ['get_health_status', 'get_health_detail']) {
      assert.strictEqual(registry.get(n).mutating, false, `${n} must stay read-only`);
    }
  });

  await test('every offered tool answers {} through the registry with a plain result (no exception-style error)', async () => {
    const offered = registry.allSchemas().map((s) => s.function.name);
    // Same as engine.js: `args = JSON.parse(tc.function.arguments || '{}')` - a
    // plain object with String keys and no prototype tricks.
    const emptyArgs = JSON.parse('{}');
    assert.deepStrictEqual(emptyArgs, {});
    assert.strictEqual(Object.getPrototypeOf(emptyArgs), Object.prototype);

    const plainErrors = [];
    for (const name of offered) {
      const tool = registry.get(name);
      assert.ok(tool, `${name} is offered but not registered`);
      assert.strictEqual(tool.mutating, false, `${name} is offered but flagged mutating`);

      // The path the engine uses, exactly once per tool (some tools are stateful,
      // e.g. start_cpu_profile). Throws are detected by the spy above.
      const { result, thrown } = await executeThroughRegistry(name, emptyArgs);
      if (thrown) {
        assert.fail(`${name} threw with {} args instead of returning a plain result: ` +
          `${thrown.constructor.name}: ${thrown.message}`);
      }
      assert.ok(isResultShape(result),
        `${name} returned ${result === null ? 'null' : typeof result} through registry.execute`);
      // `error: null` (the contract's "no error") is as good as an absent key.
      if (result.error === undefined || result.error === null) continue;

      assert.strictEqual(typeof result.error, 'string', `${name}: error is ${typeof result.error}`);
      assert.ok(result.error.trim().length > 0, `${name}: empty error string`);
      const lower = result.error.toLowerCase();
      for (const bad of FORBIDDEN_ERROR_SUBSTRINGS) {
        assert.ok(!lower.includes(bad.toLowerCase()), `${name}: exception-style error with {} args: ${result.error}`);
      }
      assert.ok(!lower.includes('undefined'), `${name}: error leaks "undefined" (missing-argument guard): ${result.error}`);
      assert.ok(EXPECTED_ERROR_TOOLS.has(name),
        `${name} returned an unexpected error with {} args (add it to EXPECTED_ERROR_TOOLS only if it is a plain ` +
        `validation/dependency message): ${result.error}`);
      plainErrors.push({ name, error: result.error });
    }

    // Audit evidence: N offered, M plain errors, 0 exception-style.
    console.log(`    ${offered.length} offered tools executed, ${plainErrors.length} plain errors, 0 exception-style`);
    for (const { name, error } of plainErrors) {
      console.log(`      - ${name}: ${error}`);
    }
  });

  await test('the new network tools are offered, read-only and succeed with {} args', async () => {
    for (const name of ['get_http_client_config', 'get_dns_info']) {
      const tool = registry.get(name);
      assert.ok(tool, `${name} missing`);
      assert.strictEqual(tool.mutating, false, `${name} must be read-only`);
      const schema = tool.schema();
      assert.strictEqual(schema.function.name, name);
      assert.ok(schema.function.description.length > 0);
      assert.deepStrictEqual(schema.function.parameters.required, [], `${name}: every parameter must be optional`);
      const res = await registry.execute(name, {});
      assert.ok(res.error === undefined || res.error === null, `${name}: ${JSON.stringify(res.error)}`);
      assert.ok(Array.isArray(res.warnings) && Array.isArray(res.notes), `${name}: warnings/notes must be arrays`);
    }
    assert.deepStrictEqual(registry.get('get_http_client_config').schema().function.parameters.properties, {});
    assert.ok('hostname' in registry.get('get_dns_info').schema().function.parameters.properties);
  });

  await test('the flight-recorder tools are offered, read-only and answer {} through the registry', async () => {
    for (const name of ['get_metric_trends', 'get_metric_history']) {
      const tool = registry.get(name);
      assert.ok(tool, `${name} missing`);
      assert.strictEqual(tool.mutating, false, `${name} must be read-only`);
      assert.ok(registry.allSchemas().some((s) => s.function.name === name), `${name} is not offered`);
    }
    // The registry-path sweep above may have started the recorder lazily (environment interval).
    const trends = await registry.execute('get_metric_trends', {});
    assert.ok(Array.isArray(trends.trends), JSON.stringify(trends).slice(0, 200));
    assert.ok(trends.error === undefined || String(trends.error).includes('DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0'), JSON.stringify(trends.error));
    const history = await registry.execute('get_metric_history', { metric: 'heap_used_bytes' });
    // With the recorder disabled in the environment the tool answers with the plain error instead.
    assert.ok(history.error !== undefined || (Array.isArray(history.points) && typeof history.available === 'boolean'), JSON.stringify(history).slice(0, 200));
  });

  // The sweep starts a CPU profiling session (start_cpu_profile auto-stops
  // after 10 s); stop it now so nothing keeps profiling while the process winds down.
  if (registry.get('stop_cpu_profile')) {
    try {
      await withTimeout(registry.execute('stop_cpu_profile', {}), PER_TOOL_TIMEOUT_MS, 'stop_cpu_profile');
    } catch (e) {
      // ignore - cleanup only
    }
  }

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
