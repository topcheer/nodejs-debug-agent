'use strict';

/**
 * M8 step 2 tests for nodejs-debug-agent (docs/design/m8-rules.md, K1-K10).
 *
 * Every contracted tool, called with its default arguments and nothing registered in the
 * process, must return every common key of its contract (an empty list, null, and a
 * message). The tests here pin that for each tool this step adds or reworks, plus the
 * behaviour the contract describes. Keys per docs/design/probes/m8/contracts.json.
 *
 * Run: node test/m8-step2.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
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

/** The common keys of a contract (from contracts.json when present, else the pinned list). */
function commonKeys(tool, pinned) {
  const c = contracts[tool];
  if (c && Array.isArray(c.common)) return c.common;
  return pinned;
}

/** Asserts every key is present at the top level of a tool result. */
function assertKeys(result, keys, tool) {
  assert.ok(result && typeof result === 'object' && !Array.isArray(result), `${tool}: result is not an object`);
  const absent = keys.filter((k) => !(k in result));
  assert.deepStrictEqual(absent, [], `${tool}: common keys absent: ${absent.join(', ')}`);
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

async function main() {
  console.log('\n  Running nodejs-debug-agent M8 step 2 tests\n');
  const through = (name, args) => registry.execute(name, args || {});

  // ==================== get_gc_stats (new) ====================

  await test('M8 step 2 get_gc_stats: default arguments return every common key plus the node key', async () => {
    const res = await through('get_gc_stats');
    assertKeys(res, commonKeys('get_gc_stats', ['collection_count', 'generation_counts', 'pause_total_ms', 'heap_size_bytes', 'last_gc', 'error']), 'get_gc_stats');
    assert.strictEqual(typeof res.collection_count, 'number');
    assert.ok(res.collection_count >= 0);
    assert.ok(res.generation_counts && typeof res.generation_counts === 'object', 'generation_counts must be an object');
    assert.strictEqual(typeof res.pause_total_ms, 'number');
    assert.ok(res.heap_size_bytes > 0);
    assert.strictEqual(res.last_gc, null, 'Node has no end time of a collection: null');
    assert.strictEqual(res.error, null);
    assert.ok(res.node && typeof res.node === 'object', 'node platform key');
    assert.ok(RFC3339.test(res.node.observed_since), 'node.observed_since must be RFC 3339');
    assert.ok(res.node.by_kind && typeof res.node.by_kind === 'object');
  });

  await test('M8 step 2 get_gc_stats: collections are counted since the agent attached its observer, by GC kind', async () => {
    const before = await through('get_gc_stats');
    for (let i = 0; i < 6; i++) {
      const keep = [];
      for (let j = 0; j < 150000; j++) keep.push({ j, s: 'x' + j });
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 150));
    const after = await through('get_gc_stats');
    assert.ok(after.collection_count > before.collection_count,
      `count did not grow: ${before.collection_count} -> ${after.collection_count}`);
    assert.ok(after.pause_total_ms >= before.pause_total_ms);
    const kinds = Object.values(after.generation_counts);
    assert.ok(kinds.reduce((a, b) => a + b, 0) === after.collection_count, 'generation_counts must sum to collection_count');
    for (const [kind, stat] of Object.entries(after.node.by_kind)) {
      assert.strictEqual(stat.count, after.generation_counts[kind], `by_kind.${kind}.count`);
      assert.ok(stat.pause_ms >= 0);
    }
  });

  // ==================== detect_deadlock (new) ====================

  const { registerLock, locks } = require('../src/inspectors/locks');

  /** Looks like an async-mutex Mutex to the inspector: acquire/release/isLocked and a _waiters list. */
  function fakeMutex({ locked = true, waiters = 0 } = {}) {
    return {
      _waiters: Array.from({ length: waiters }, (_, i) => ({ resolve: () => {}, i })),
      async acquire() {},
      release() {},
      runExclusive(fn) { return fn(); },
      isLocked() { return locked; },
    };
  }

  await test('M8 step 2 detect_deadlock: default arguments with nothing registered return every common key and detection unavailable', async () => {
    const saved = new Map(locks);
    locks.clear();
    try {
      const res = await through('detect_deadlock');
      assertKeys(res, commonKeys('detect_deadlock', ['deadlock_detected', 'detection', 'blocked_thread_count', 'deadlocked_threads', 'waiting_threads', 'cycle_count', 'risk_level', 'recommendation']), 'detect_deadlock');
      assert.strictEqual(res.detection, 'unavailable');
      assert.strictEqual(res.deadlock_detected, null, 'Node cannot walk async continuations: null, never a made-up false');
      assert.strictEqual(res.blocked_thread_count, 0);
      assert.deepStrictEqual(res.deadlocked_threads, []);
      assert.deepStrictEqual(res.waiting_threads, []);
      assert.strictEqual(res.cycle_count, 0);
      assert.strictEqual(res.risk_level, 'none');
      assert.strictEqual(typeof res.recommendation, 'string');
      assert.ok(/registerLock/.test(res.recommendation), 'the recommendation says how to register locks');
      assert.ok(res.node && typeof res.node === 'object');
      assert.ok(typeof res.node.worker_threads === 'number');
      assert.ok(res.node.event_loop && typeof res.node.event_loop === 'object');
      assert.deepStrictEqual(res.node.registered_locks, []);
    } finally {
      for (const [k, v] of saved) locks.set(k, v);
    }
  });

  await test('M8 step 2 detect_deadlock: registered locks give the heuristic wait list and the risk level; no cycle is invented', async () => {
    const saved = new Map(locks);
    locks.clear();
    try {
      registerLock('m8_dd_a', fakeMutex({ locked: true, waiters: 2 }));
      registerLock('m8_dd_b', fakeMutex({ locked: false, waiters: 0 }));
      const res = await through('detect_deadlock');
      assert.strictEqual(res.detection, 'heuristic');
      assert.strictEqual(res.deadlock_detected, null, 'no runtime lock graph in Node: null');
      assert.strictEqual(res.cycle_count, 0, 'the heuristic found no cycle');
      assert.deepStrictEqual(res.deadlocked_threads, []);
      assert.strictEqual(res.blocked_thread_count, 2);
      assert.strictEqual(res.waiting_threads.length, 2);
      for (const w of res.waiting_threads) {
        assert.strictEqual(w.waiting_on_lock, 'm8_dd_a');
        assert.ok('thread_id' in w && 'thread_name' in w && 'lock_owner' in w && 'wait_ms' in w);
      }
      assert.strictEqual(res.risk_level, 'elevated', 'one locked lock with waiters');
      assert.deepStrictEqual(res.node.registered_locks.map((l) => [l.name, l.is_locked, l.waiting]), [['m8_dd_a', true, 2], ['m8_dd_b', false, 0]]);

      registerLock('m8_dd_c', fakeMutex({ locked: true, waiters: 1 }));
      const two = await through('detect_deadlock');
      assert.strictEqual(two.risk_level, 'high', 'two locked locks with waiters at once: the shape of a cycle');
      assert.strictEqual(two.blocked_thread_count, 3);
    } finally {
      locks.clear();
      for (const [k, v] of saved) locks.set(k, v);
    }
  });

  // ==================== get_thread_summary (new) ====================

  await test('M8 step 2 get_thread_summary: default arguments return every common key, with null where Node cannot supply', async () => {
    const res = await through('get_thread_summary');
    assertKeys(res, commonKeys('get_thread_summary', ['total_threads', 'threads', 'threads_truncated', 'thread_states', 'daemon_threads', 'peak_threads']), 'get_thread_summary');
    assert.strictEqual(res.thread_states, null, 'Node has no thread states');
    assert.strictEqual(res.daemon_threads, null);
    assert.strictEqual(res.peak_threads, null);
    if (process.platform === 'linux') assert.strictEqual(typeof res.total_threads, 'number');
    else assert.strictEqual(res.total_threads, null, 'no cheap OS thread count outside Linux');
    assert.ok(Array.isArray(res.threads) && res.threads.length >= 1);
    const main = res.threads.find((t) => t.kind === 'main');
    assert.ok(main, 'the main thread is listed');
    assert.strictEqual(main.id, require('worker_threads').threadId);
    assert.ok('name' in main && 'state' in main && 'daemon' in main);
    assert.strictEqual(typeof res.threads_truncated, 'number');
    assert.ok(res.node && typeof res.node === 'object');
    assert.strictEqual(res.node.is_main_thread, true);
    assert.strictEqual(typeof res.node.thread_id, 'number');
    assert.strictEqual(typeof res.node.worker_threads_count, 'number');
    assert.ok(Array.isArray(res.node.worker_threads));
    assert.strictEqual(typeof res.node.cluster_workers_count, 'number');
    assert.strictEqual(typeof res.node.libuv_threadpool_size.size, 'number');
    assert.strictEqual(typeof res.node.libuv_threadpool_size.configured, 'boolean');
    assert.ok(typeof res.node.active_requests === 'object' && res.node.active_requests !== null);
    assert.strictEqual(typeof res.node.active_handles, 'number');
    assert.strictEqual(typeof res.node.cpu_count, 'number');
    if (process.platform !== 'linux') assert.strictEqual(res.node.os_threads, null);
  });

  await test('M8 step 2 get_thread_summary: a real worker_threads Worker is listed with kind worker', async () => {
    const { Worker } = require('worker_threads');
    const worker = new Worker('setInterval(() => {}, 1000);', { eval: true });
    try {
      let res;
      for (let i = 0; i < 100; i++) {
        res = await through('get_thread_summary');
        if (res.node.worker_threads_count >= 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(res.node.worker_threads_count >= 1, 'the worker was not seen through the active handles');
      const listed = res.threads.filter((t) => t.kind === 'worker');
      assert.strictEqual(listed.length, res.node.worker_threads_count);
      assert.strictEqual(listed[0].id, worker.threadId);
      assert.strictEqual(listed[0].state, null);
    } finally {
      await worker.terminate();
    }
  });

  // ==================== get_cors_config (new) ====================

  const security = require('../src/inspectors/security');
  const { expressApps } = require('../src/inspectors/express');
  const { AgentConfig } = require('../src');

  const CORS_KEYS = ['detected', 'source', 'origins', 'allow_all_origins', 'methods', 'headers', 'expose_headers', 'allow_credentials', 'max_age', 'message'];

  await test('M8 step 2 get_cors_config: default arguments return every common key; with nothing from the host the keys describe the agent\'s own policy and the message says how to register', async () => {
    const res = await through('get_cors_config');
    assertKeys(res, commonKeys('get_cors_config', CORS_KEYS), 'get_cors_config');
    const cfg = new AgentConfig();
    assert.strictEqual(res.detected, true, 'the agent\'s own policy is always in effect');
    assert.strictEqual(res.source, 'debug-agent');
    assert.deepStrictEqual(res.origins, [cfg.corsOrigin]);
    assert.strictEqual(res.allow_all_origins, cfg.corsOrigin === '*' && !cfg.apiKey);
    assert.deepStrictEqual(res.methods, ['GET', 'POST', 'OPTIONS']);
    assert.deepStrictEqual(res.headers, ['Content-Type', 'Authorization', 'X-API-Key']);
    assert.strictEqual(res.expose_headers, null);
    assert.strictEqual(res.allow_credentials, false);
    assert.strictEqual(res.max_age, null);
    assert.ok(typeof res.message === 'string' && /registerExpressApp/.test(res.message) && /registerCorsConfig/.test(res.message), res.message);
    assert.ok(res.node && res.node.agent_cors && typeof res.node.agent_cors === 'object');
    assert.deepStrictEqual(res.node.agent_cors.headers_emitted, res.allow_all_origins ? ['Access-Control-Allow-Origin', 'Access-Control-Allow-Methods', 'Access-Control-Allow-Headers'] : []);
    assert.ok(Array.isArray(res.node.host_policies));
  });

  await test('M8 step 2 get_cors_config: a policy registered with registerCorsConfig becomes the reported policy', async () => {
    assert.strictEqual(typeof security.registerCorsConfig, 'function', 'registerCorsConfig is exported from the security inspector');
    security.registerCorsConfig('m8_cors_api', {
      origins: ['https://app.example', 'https://admin.example'],
      methods: ['get', 'post'],
      headers: ['X-Request-Id'],
      expose_headers: ['X-Total-Count'],
      allow_credentials: true,
      max_age: 600,
    });
    try {
      const res = await through('get_cors_config');
      assertKeys(res, CORS_KEYS, 'get_cors_config');
      assert.strictEqual(res.detected, true);
      assert.strictEqual(res.source, 'registered');
      assert.deepStrictEqual(res.origins, ['https://app.example', 'https://admin.example']);
      assert.strictEqual(res.allow_all_origins, false);
      assert.deepStrictEqual(res.methods, ['GET', 'POST']);
      assert.deepStrictEqual(res.headers, ['X-Request-Id']);
      assert.deepStrictEqual(res.expose_headers, ['X-Total-Count']);
      assert.strictEqual(res.allow_credentials, true);
      assert.strictEqual(res.max_age, 600);
      assert.strictEqual(res.message, null);
      assert.deepStrictEqual(res.node.host_policies.map((p) => p.name), ['m8_cors_api']);
      // Exported next to registerAuthConfig / registerSessionStore / registerApiKey
      // (the security inspector module), like its siblings; the package root is unchanged.
      assert.strictEqual(security.registerCorsConfig, require('../src/inspectors/security').registerCorsConfig);
    } finally {
      security.corsConfigs.delete('m8_cors_api');
    }
  });

  await test('M8 step 2 get_cors_config: a cors middleware in a registered Express app is recognised by name; its options are not exposed', async () => {
    const corsHandler = function () {};
    Object.defineProperty(corsHandler, 'name', { value: 'cors' });
    const fakeApp = { _router: { stack: [{ handle: corsHandler }] } };
    expressApps.set('m8_cors_app', fakeApp);
    try {
      const res = await through('get_cors_config');
      assert.strictEqual(res.detected, true);
      assert.strictEqual(res.source, 'cors');
      assert.strictEqual(res.origins, null);
      assert.ok(/cors middleware/.test(res.message) && /does not expose/.test(res.message), res.message);
      assert.deepStrictEqual(res.node.cors_middleware_in_apps, ['m8_cors_app']);
    } finally {
      expressApps.delete('m8_cors_app');
    }
  });

  await test('M8 step 2 get_cors_config: get_auth_config no longer reports x-powered-by as a CORS configuration', async () => {
    const res = await through('get_auth_config');
    const text = JSON.stringify(res);
    assert.ok(!text.includes('express-cors'), 'the misleading express-cors entry is gone');
    assert.ok(!text.includes('powered_by'), 'x-powered-by is not CORS');
    const tool = registry.get('get_auth_config');
    assert.ok(!/CORS/i.test(tool.description), 'the description no longer promises CORS config');
  });

  // ==================== Step 2: existing tools add the common keys ====================

  // ---------- detect_pool_leaks + get_pool_wait_stats (pool.js) ----------
  const { registerPool, pools } = require('../src/inspectors/pool');

  function fakePgPool(overrides = {}) {
    return {
      totalCount: 10,
      idleCount: 0,
      waitingCount: 7,
      options: { max: 10, idleTimeoutMillis: 1000 },
      async connect() { return { release() {} }; },
      ...overrides,
    };
  }

  await test('M8 step 2 detect_pool_leaks: default arguments with no pool return every common key; the threshold is echoed; a registered pool gets the contract entry', async () => {
    const saved = new Map(pools);
    pools.clear();
    try {
      const res = await through('detect_pool_leaks');
      assertKeys(res, commonKeys('detect_pool_leaks', ['leak_detected', 'threshold_seconds', 'pools', 'message']), 'detect_pool_leaks');
      assert.strictEqual(res.leak_detected, false);
      assert.strictEqual(res.threshold_seconds, 30);
      assert.deepStrictEqual(res.pools, []);
      assert.ok(typeof res.message === 'string' && /registerPool/.test(res.message), res.message);
      assert.strictEqual(typeof res.status, 'string', 'the status key stays');
      assert.strictEqual(res.pool_count, 0);
      assert.strictEqual(res.pools_checked, 0);
      assert.strictEqual(res.total_issues, 0);

      const custom = await through('detect_pool_leaks', { threshold_seconds: 45 });
      assert.strictEqual(custom.threshold_seconds, 45);

      registerPool('m8_leak_pool', fakePgPool());
      const withPool = await through('detect_pool_leaks');
      assert.strictEqual(withPool.leak_detected, true);
      assert.strictEqual(withPool.message, null);
      assert.strictEqual(withPool.pools.length, 1);
      const entry = withPool.pools[0];
      for (const k of ['name', 'leak_detected', 'risk_level', 'issues', 'long_held_connections', 'stats']) {
        assert.ok(k in entry, `pools[0] misses ${k}`);
      }
      assert.strictEqual(entry.name, 'm8_leak_pool');
      assert.strictEqual(entry.leak_detected, true);
      assert.ok(['none', 'low', 'elevated', 'high'].includes(entry.risk_level));
      assert.strictEqual(entry.long_held_connections, null, 'Node has no checkout-time instrumentation');
      assert.deepStrictEqual(Object.keys(entry.stats).sort(), ['active', 'idle', 'max', 'total', 'waiting']);
      assert.ok(Array.isArray(entry.issues) && entry.issues.every((i) => 'type' in i && 'severity' in i && 'message' in i));
      assert.strictEqual(typeof entry.type, 'string', 'existing keys stay');
      assert.strictEqual(typeof entry.issue_count, 'number');
      assert.strictEqual(typeof entry.status, 'string');
    } finally {
      pools.clear();
      for (const [k, v] of saved) pools.set(k, v);
    }
  });

  await test('M8 step 2 get_pool_wait_stats: default arguments with no pool return every common key; a registered pool gets the contract entry', async () => {
    const saved = new Map(pools);
    pools.clear();
    try {
      const res = await through('get_pool_wait_stats');
      assertKeys(res, commonKeys('get_pool_wait_stats', ['pool_count', 'pools', 'message']), 'get_pool_wait_stats');
      assert.strictEqual(res.pool_count, 0);
      assert.deepStrictEqual(res.pools, []);
      assert.ok(typeof res.message === 'string' && /registerPool/.test(res.message), res.message);
      assert.strictEqual(typeof res.status, 'string', 'the status key stays');

      registerPool('m8_wait_pool', fakePgPool());
      const withPool = await through('get_pool_wait_stats');
      assert.strictEqual(withPool.pool_count, 1);
      assert.strictEqual(withPool.message, null);
      const entry = withPool.pools[0];
      for (const k of ['name', 'sample_count', 'wait_count', 'avg_wait_ms', 'min_wait_ms', 'max_wait_ms', 'p95_wait_ms', 'timeout_count', 'threads_waiting', 'estimated', 'message']) {
        assert.ok(k in entry, `pools[0] misses ${k}`);
      }
      assert.strictEqual(entry.sample_count, 1, 'one live acquire was measured');
      assert.strictEqual(entry.wait_count, 1);
      assert.strictEqual(typeof entry.avg_wait_ms, 'number');
      assert.strictEqual(entry.p95_wait_ms, null, 'null under 20 samples');
      assert.strictEqual(entry.threads_waiting, 7, 'the queue length the pool reports');
      assert.strictEqual(entry.estimated, false);
      assert.strictEqual(entry.message, null);
      for (const k of ['current_acquire_ms', 'total_acquires', 'p50_wait_ms', 'p90_wait_ms', 'p99_wait_ms', 'pool_state']) {
        assert.ok(k in entry, `existing per-pool key ${k} stays`);
      }
    } finally {
      pools.clear();
      for (const [k, v] of saved) pools.set(k, v);
    }
  });

  // ---------- get_active_sessions (security.js) ----------
  const { registerSessionStore, sessionStores } = require('../src/inspectors/security');

  await test('M8 step 2 get_active_sessions: no store returns every common key; a registered store gets name, active_count and sessions', async () => {
    const saved = new Map(sessionStores);
    sessionStores.clear();
    try {
      const res = await through('get_active_sessions');
      assertKeys(res, commonKeys('get_active_sessions', ['total_sessions', 'stores', 'message']), 'get_active_sessions');
      assert.strictEqual(res.total_sessions, 0);
      assert.deepStrictEqual(res.stores, []);
      assert.ok(typeof res.message === 'string' && /registerSessionStore/.test(res.message), res.message);
      assert.strictEqual(typeof res.status, 'string', 'the status key stays');

      registerSessionStore('m8_store', { sessions: { sid_a: { user: { id: 1 }, cookie: { expires: '2030-01-01T00:00:00.000Z' } } } });
      const withStore = await through('get_active_sessions');
      assert.strictEqual(withStore.total_sessions, 1);
      assert.strictEqual(withStore.message, null);
      assert.strictEqual(withStore.stores.length, 1);
      const entry = withStore.stores[0];
      assert.strictEqual(entry.name, 'm8_store');
      assert.strictEqual(entry.store, 'm8_store', 'the store key stays');
      assert.strictEqual(entry.active_count, 1);
      assert.strictEqual(entry.session_count, 1, 'the session_count key stays');
      assert.ok(Array.isArray(entry.sessions) && entry.sessions.length === 1);
      assert.strictEqual(entry.sessions[0].session_id.length, 8, 'session ids stay hashed');
      assert.ok('error' in entry);
      const missing = await through('get_active_sessions', { store_name: 'm8_no_such_store' });
      assert.ok(/m8_no_such_store/.test(missing.message) && /m8_store/.test(missing.message), missing.message);
    } finally {
      sessionStores.clear();
      for (const [k, v] of saved) sessionStores.set(k, v);
    }
  });

  // ---------- get_redis_latency (redis.js) ----------
  const { registerRedisClient, redisClients } = require('../src/inspectors/redis');

  function fakeIoredis() {
    return { constructor: { name: 'Redis' }, async ping() { return 'PONG'; } };
  }

  await test('M8 step 2 get_redis_latency: no client returns every common key; a registered client is measured per client with the existing top-level keys kept', async () => {
    const saved = new Map(redisClients);
    redisClients.clear();
    try {
      const res = await through('get_redis_latency');
      assertKeys(res, commonKeys('get_redis_latency', ['client_count', 'clients', 'message']), 'get_redis_latency');
      assert.strictEqual(res.client_count, 0);
      assert.deepStrictEqual(res.clients, []);
      assert.ok(typeof res.message === 'string' && /registerRedisClient/.test(res.message), res.message);
      assert.strictEqual(typeof res.error, 'string', 'the error key stays with nothing registered');

      registerRedisClient('m8_redis', fakeIoredis());
      registerRedisClient('m8_redis_b', fakeIoredis());
      const withClients = await through('get_redis_latency', { samples: 3 });
      assert.strictEqual(withClients.client_count, 2);
      assert.strictEqual(withClients.clients.length, 2, 'every registered client is measured when client_name is omitted');
      assert.strictEqual(withClients.message, null);
      for (const c of withClients.clients) {
        for (const k of ['name', 'samples', 'successful_pings', 'failed_pings', 'min_ms', 'avg_ms', 'max_ms', 'error', 'budget_exceeded']) {
          assert.ok(k in c, `clients[] misses ${k}`);
        }
        assert.strictEqual(c.samples, 3);
        assert.strictEqual(c.successful_pings, 3);
        assert.strictEqual(c.failed_pings, 0);
        assert.strictEqual(c.error, null);
        assert.strictEqual(c.budget_exceeded, false);
        assert.strictEqual(typeof c.min_ms, 'number');
        assert.ok(c.min_ms <= c.avg_ms && c.avg_ms <= c.max_ms);
      }
      for (const k of ['client', 'samples', 'min_ms', 'avg_ms', 'max_ms', 'p50_ms']) {
        assert.ok(k in withClients, `existing top-level key ${k} stays`);
      }
      const one = await through('get_redis_latency', { client_name: 'm8_redis_b', samples: 2 });
      assert.strictEqual(one.client_count, 2, 'client_count counts the registered clients');
      assert.deepStrictEqual(one.clients.map((c) => c.name), ['m8_redis_b']);
      assert.strictEqual(one.client, 'm8_redis_b');
      const missing = await through('get_redis_latency', { client_name: 'm8_no_such_client' });
      assert.ok(/m8_no_such_client/.test(missing.message), missing.message);
      assert.strictEqual(typeof missing.error, 'string', 'the error key stays for an unknown client');
    } finally {
      redisClients.clear();
      for (const [k, v] of saved) redisClients.set(k, v);
    }
  });

  // ---------- get_job_history (scheduler.js) ----------
  const { registerScheduledJob, recordJobExecution, scheduledJobs, jobHistory } = require('../src/inspectors/scheduler');

  await test('M8 step 2 get_job_history: no history returns every common key; a job with runs gets the contract entry, newest first and capped by limit', async () => {
    const savedJobs = new Map(scheduledJobs);
    const savedHistory = new Map(jobHistory);
    scheduledJobs.clear();
    jobHistory.clear();
    try {
      const res = await through('get_job_history');
      assertKeys(res, commonKeys('get_job_history', ['job_count', 'jobs', 'available', 'message']), 'get_job_history');
      assert.strictEqual(res.job_count, 0);
      assert.deepStrictEqual(res.jobs, []);
      assert.strictEqual(res.available, null, 'no job_name was asked for');
      assert.ok(typeof res.message === 'string' && /registerScheduledJob/.test(res.message), res.message);
      assert.strictEqual(typeof res.status, 'string', 'the status key stays');

      registerScheduledJob('m8_job', '*/5 * * * *');
      recordJobExecution('m8_job', 'success', 120, undefined);
      recordJobExecution('m8_job', 'failed', 300, 'boom');
      recordJobExecution('m8_job', 'success', 60, undefined);

      const all = await through('get_job_history');
      assert.strictEqual(all.job_count, 1);
      assert.strictEqual(all.message, null);
      const entry = all.jobs[0];
      for (const k of ['job_name', 'total_runs', 'successful', 'failed', 'avg_duration_ms', 'last_run', 'last_status', 'last_error', 'history']) {
        assert.ok(k in entry, `jobs[0] misses ${k}`);
      }
      assert.strictEqual(entry.job_name, 'm8_job');
      assert.strictEqual(entry.total_runs, 3);
      assert.strictEqual(entry.successful, 2);
      assert.strictEqual(entry.failed, 1);
      assert.strictEqual(entry.avg_duration_ms, 160);
      assert.ok(RFC3339.test(entry.last_run));
      assert.strictEqual(entry.last_status, 'success');
      assert.strictEqual(entry.last_error, null);
      assert.strictEqual(entry.history.length, 3);
      assert.deepStrictEqual(entry.history.map((h) => h.status), ['success', 'failed', 'success'], 'newest first');
      for (const h of entry.history) {
        for (const k of ['started_at', 'duration_ms', 'status', 'error']) assert.ok(k in h, `history entry misses ${k}`);
        assert.ok(RFC3339.test(h.started_at));
        assert.ok('time' in h, 'the time key stays per entry');
      }
      assert.strictEqual(typeof entry.entry_count, 'number', 'entry_count stays');

      const one = await through('get_job_history', { job_name: 'm8_job', limit: 1 });
      assert.strictEqual(one.jobs[0].history.length, 1, 'limit caps the history entries');
      assert.strictEqual(one.jobs[0].history[0].status, 'success');
      assert.strictEqual(one.entry_count, 3, 'the raw history and entry_count stay for the named job');

      const missing = await through('get_job_history', { job_name: 'm8_no_such_job' });
      assert.ok(typeof missing.error === 'string' && Array.isArray(missing.registered_jobs), 'error and registered_jobs stay');
      assert.deepStrictEqual(missing.available, ['m8_job']);
      assert.strictEqual(missing.job_count, 0);
      assert.ok(/m8_no_such_job/.test(missing.message), missing.message);
    } finally {
      scheduledJobs.clear();
      jobHistory.clear();
      for (const [k, v] of savedJobs) scheduledJobs.set(k, v);
      for (const [k, v] of savedHistory) jobHistory.set(k, v);
    }
  });

  // ---------- get_health_detail (health.js) ----------
  const { registerHealthCheck, healthChecks } = require('../src/inspectors/health');

  await test('M8 step 2 get_health_detail: the sample arguments (unknown check) return every common key; a registered check is run with the contract keys and the old keys kept', async () => {
    const saved = new Map(healthChecks);
    healthChecks.clear();
    try {
      const res = await through('get_health_detail', { component_name: 'm8-no-such-check' });
      assertKeys(res, commonKeys('get_health_detail', ['name', 'status', 'latency_ms', 'details', 'available', 'error', 'timestamp']), 'get_health_detail');
      assert.strictEqual(res.name, 'm8-no-such-check');
      assert.strictEqual(res.status, null);
      assert.strictEqual(res.latency_ms, null);
      assert.strictEqual(res.details, null);
      assert.deepStrictEqual(res.available, []);
      assert.strictEqual(typeof res.error, 'string');
      assert.strictEqual(res.timestamp, null);
      assert.ok(Array.isArray(res.registered_checks), 'registered_checks stays');

      const missingArg = await through('get_health_detail');
      assertKeys(missingArg, ['name', 'status', 'latency_ms', 'details', 'available', 'error', 'timestamp'], 'get_health_detail (no argument)');
      assert.strictEqual(typeof missingArg.error, 'string');

      registerHealthCheck('m8_db', async () => ({ status: 'up', detail: { connections: 3 } }));
      registerHealthCheck('m8_degraded', async () => ({ status: 'degraded' }));
      registerHealthCheck('m8_text', async () => ({ status: 'slow-ish' }));
      registerHealthCheck('m8_down', async () => { throw new Error('refused'); });

      const up = await through('get_health_detail', { component_name: 'm8_db' });
      assert.strictEqual(up.name, 'm8_db');
      assert.strictEqual(up.status, 'UP');
      assert.strictEqual(typeof up.latency_ms, 'number');
      assert.deepStrictEqual(up.details, { connections: 3 });
      assert.strictEqual(up.available, null);
      assert.strictEqual(up.error, null);
      assert.ok(RFC3339.test(up.timestamp));
      assert.strictEqual(up.component, 'm8_db', 'component stays');
      assert.strictEqual(up.response_time_ms, up.latency_ms, 'response_time_ms stays');
      assert.deepStrictEqual(up.detail, { connections: 3 }, 'detail stays');

      const degraded = await through('get_health_detail', { component_name: 'm8_degraded' });
      assert.strictEqual(degraded.status, 'DEGRADED');
      const text = await through('get_health_detail', { component_name: 'm8_text' });
      assert.strictEqual(text.status, null, 'a status text that is none of UP/DOWN/DEGRADED is not forced into one');
      assert.strictEqual(text.node && text.node.raw_status, 'slow-ish', 'the text stays under the platform key');
      const down = await through('get_health_detail', { component_name: 'm8_down' });
      assert.strictEqual(down.status, 'DOWN');
      assert.strictEqual(typeof down.error, 'string');
      assert.strictEqual(down.details, null);
    } finally {
      healthChecks.clear();
      for (const [k, v] of saved) healthChecks.set(k, v);
    }
  });

  // ---------- get_config_sources (config.js) ----------
  const { registerConfig, setConfigSources, configs, configSources } = require('../src/inspectors/config');

  await test('M8 step 2 get_config_sources: nothing registered returns every common key; a config with provenance is reported under configs with the old keys kept', async () => {
    const savedCfg = new Map(configs);
    const savedSrc = new Map(configSources);
    configs.clear();
    configSources.clear();
    try {
      const res = await through('get_config_sources');
      assertKeys(res, commonKeys('get_config_sources', ['count', 'configs', 'config_name', 'hint', 'message']), 'get_config_sources');
      assert.strictEqual(res.count, 0);
      assert.deepStrictEqual(res.configs, {});
      assert.strictEqual(res.config_name, null);
      assert.ok(typeof res.message === 'string' && /setConfigSources|registerConfig/.test(res.message), res.message);
      assert.strictEqual(typeof res.hint, 'string', 'hint stays');

      registerConfig('m8_cfg', { port: 8080, host: 'localhost' });
      setConfigSources('m8_cfg', { port: 'env', host: 'default' });

      const withCfg = await through('get_config_sources');
      assert.strictEqual(withCfg.count, 1);
      assert.deepStrictEqual(withCfg.configs, { m8_cfg: { port: 'env', host: 'default' } });
      assert.strictEqual(withCfg.message, null);
      assert.strictEqual(withCfg.registered_source_count, 1, 'registered_source_count stays');
      assert.deepStrictEqual(withCfg.registered_sources, { m8_cfg: { port: 'env', host: 'default' } }, 'registered_sources stays');
      assert.ok('inferred_from_env' in withCfg, 'inferred_from_env stays');

      const one = await through('get_config_sources', { config_name: 'm8_cfg' });
      assert.strictEqual(one.config_name, 'm8_cfg');
      assert.strictEqual(one.count, 1);
      assert.deepStrictEqual(one.configs, { m8_cfg: { port: 'env', host: 'default' } });
      assert.deepStrictEqual(one.sources, { port: 'env', host: 'default' }, 'sources stays');
      assert.strictEqual(one.hint, null);
      assert.strictEqual(one.message, null);

      const missing = await through('get_config_sources', { config_name: 'm8_no_such_cfg' });
      assert.strictEqual(typeof missing.status, 'string', 'status stays');
      assert.strictEqual(missing.count, 0);
      assert.deepStrictEqual(missing.configs, {});
      assert.ok(typeof missing.message === 'string' && /setConfigSources|registerConfig/.test(missing.message), missing.message);
      assert.ok(Array.isArray(missing.registered_configs), 'registered_configs stays');
    } finally {
      configs.clear();
      configSources.clear();
      for (const [k, v] of savedCfg) configs.set(k, v);
      for (const [k, v] of savedSrc) configSources.set(k, v);
    }
  });

  // ---------- get_routes (framework.js) ----------
  await test('M8 step 2 get_routes: every route carries its framework, registered Express apps are walked, another framework answers with a message', async () => {
    const routeLayer = { route: { path: '/m8_route_x', methods: { get: true, post: true } } };
    const corsHandler = function () {};
    Object.defineProperty(corsHandler, 'name', { value: 'm8_mw' });
    const fakeApp = { _router: { stack: [corsHandler ? { handle: corsHandler } : null, routeLayer].filter(Boolean) } };
    expressApps.set('m8_routes_app', fakeApp);
    try {
      const res = await through('get_routes');
      assertKeys(res, commonKeys('get_routes', ['framework', 'route_count', 'routes', 'message']), 'get_routes');
      if (res.error) {
        // Express not installed in this tree: the shape is still complete.
        assert.strictEqual(res.framework, null);
        assert.strictEqual(res.route_count, 0);
        assert.deepStrictEqual(res.routes, []);
        assert.ok(typeof res.message === 'string');
      } else {
        assert.strictEqual(res.framework, 'express');
        assert.strictEqual(res.route_count, res.routes.length);
        assert.strictEqual(res.message, null);
        const mine = res.routes.find((r) => r.path === '/m8_route_x');
        assert.ok(mine, 'the registered Express app was not walked');
        assert.strictEqual(mine.framework, 'express');
        assert.deepStrictEqual(mine.methods.sort(), ['GET', 'POST']);
        assert.strictEqual(typeof mine.name, 'string');
      }
      const other = await through('get_routes', { framework: 'fastify' });
      assertKeys(other, ['framework', 'route_count', 'routes', 'message'], 'get_routes (fastify)');
      assert.strictEqual(other.route_count, 0);
      assert.ok(/fastify/.test(other.message), other.message);
    } finally {
      expressApps.delete('m8_routes_app');
    }
  });

  // ---------- get_log_buffer (logging.js) ----------
  await test('M8 step 2 get_log_buffer: filters as applied, RFC 3339 timestamps, source and exception per entry, limit default 20', async () => {
    console.warn('m8 log marker warn');
    console.error('m8 log marker error');
    try { throw new Error('m8 boom'); } catch (e) { console.error('m8 log marker with exception', e); }
    await new Promise((r) => setTimeout(r, 20));

    const res = await through('get_log_buffer', { contains: 'm8 log marker', limit: 10 });
    assertKeys(res, commonKeys('get_log_buffer', ['total', 'returned', 'entries', 'filters']), 'get_log_buffer');
    assert.strictEqual(typeof res.total, 'number');
    assert.ok(res.total >= 3);
    assert.strictEqual(res.total_captured, res.total, 'total_captured stays');
    assert.ok(res.returned >= 3 && res.returned <= 10);
    assert.deepStrictEqual(res.filters, { level: null, source: null, contains: 'm8 log marker', since_seconds: null, limit: 10 });
    for (const e of res.entries) {
      for (const k of ['timestamp', 'level', 'source', 'message', 'exception']) assert.ok(k in e, `entry misses ${k}`);
      assert.ok(RFC3339.test(e.timestamp), `timestamp not RFC 3339: ${e.timestamp}`);
      assert.strictEqual(e.source, null);
      assert.ok(typeof e.timestamp_ms === 'number', 'the epoch stays available');
    }
    const withExc = res.entries.find((e) => e.message.includes('with exception'));
    assert.ok(withExc && typeof withExc.exception === 'string' && /m8 boom/.test(withExc.exception), 'the Error argument becomes exception');

    const warnOnly = await through('get_log_buffer', { contains: 'm8 log marker', level: 'warn', limit: 10 });
    assert.ok(warnOnly.entries.every((e) => e.level === 'warn' || e.level === 'error' || e.level === 'fatal'), 'level is the lowest level returned');
    assert.ok(warnOnly.entries.some((e) => e.level === 'warn'));

    const none = await through('get_log_buffer', { contains: 'm8-log-marker-not-present' });
    assert.strictEqual(none.returned, 0);
    assert.deepStrictEqual(none.entries, []);

    const recent = await through('get_log_buffer', { contains: 'm8 log marker', since_seconds: 60, limit: 10 });
    assert.ok(recent.returned >= 3);
    const stale = await through('get_log_buffer', { contains: 'm8 log marker', since_seconds: 0, limit: 10 });
    assert.strictEqual(stale.returned, 0, 'nothing is newer than 0 seconds');

    const bySource = await through('get_log_buffer', { source: 'm8_no_such_logger' });
    assert.strictEqual(bySource.returned, 0, 'a source filter only keeps entries of that logger');

    const capped = await through('get_log_buffer', { limit: 5000, contains: 'm8 log marker' });
    assert.strictEqual(capped.filters.limit, 200, 'limit clamps to 200');
    const def = await through('get_log_buffer', { contains: 'm8 log marker' });
    assert.strictEqual(def.filters.limit, 20, 'the default limit is 20 (contract correction: 20 keeps a typical answer inside the M6 budget)');
    assert.ok(def.returned <= 20, 'the default answer holds at most 20 entries');
  });

  // ==================== Step 3: CPU profile family rework ====================

  const CPU_START_KEYS = ['status', 'active', 'duration_seconds', 'started_at', 'message', 'error'];
  const CPU_STOP_KEYS = ['status', 'elapsed_seconds', 'total_samples', 'top_functions'];
  const CPU_TOP_KEYS = ['count', 'sort_by', 'functions'];
  const CPU_ENTRY_KEYS = ['function', 'file', 'line', 'self_ms', 'total_ms', 'samples', 'calls'];

  await test('M8 step 3 CPU: stop_cpu_profile and get_top_functions with no profile answer every common key and keep the error key', async () => {
    const stop = await through('stop_cpu_profile');
    assertKeys(stop, commonKeys('stop_cpu_profile', CPU_STOP_KEYS), 'stop_cpu_profile');
    assert.strictEqual(stop.status, 'not_running');
    assert.strictEqual(stop.elapsed_seconds, null);
    assert.strictEqual(stop.total_samples, null);
    assert.strictEqual(stop.top_functions, null);
    assert.ok(typeof stop.error === 'string', 'the error key stays when there is no profile');
    assert.strictEqual(stop.total_nodes, 0, 'total_nodes stays');
    assert.strictEqual(stop.profiled_functions, 0, 'profiled_functions stays');
    assert.ok(typeof stop.message === 'string' && /start_cpu_profile/.test(stop.message), stop.message);

    const top = await through('get_top_functions');
    assertKeys(top, commonKeys('get_top_functions', CPU_TOP_KEYS), 'get_top_functions');
    assert.strictEqual(top.count, 0);
    assert.strictEqual(top.sort_by, null);
    assert.strictEqual(top.functions, null);
    assert.ok(typeof top.error === 'string', 'the error key stays when there is no profile');
    assert.strictEqual(top.total_functions, 0, 'total_functions stays');
    assert.strictEqual(top.returned, 0, 'returned stays');
  });

  await test('M8 step 3 CPU: start_cpu_profile returns at once with the contract keys; a second call says already_running', async () => {
    const t0 = Date.now();
    const res = await through('start_cpu_profile', { duration_seconds: 3 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `start_cpu_profile blocked for ${elapsed} ms`);
    assertKeys(res, commonKeys('start_cpu_profile', CPU_START_KEYS), 'start_cpu_profile');
    assert.strictEqual(res.status, 'started');
    assert.strictEqual(res.active, true);
    assert.strictEqual(res.duration_seconds, 3);
    assert.ok(RFC3339.test(res.started_at));
    assert.ok(typeof res.message === 'string' && /stop_cpu_profile/.test(res.message), res.message);
    assert.strictEqual(res.error, null);
    assert.strictEqual(typeof res.profile_id, 'string', 'profile_id stays');
    assert.strictEqual(res.sampling_interval_us, 100, 'sampling_interval_us stays');
    assert.strictEqual(res.node.profile_id, res.profile_id);
    assert.strictEqual(res.node.sampling_interval_us, 100);
    assert.ok(res.node.coverage && typeof res.node.coverage === 'object');
    assert.strictEqual(res.node.coverage.main_thread, true);
    assert.ok(/worker/i.test(res.node.coverage.note), 'the note says what is not sampled');

    try {
      const again = await through('start_cpu_profile');
      assert.strictEqual(again.status, 'already_running');
      assert.strictEqual(again.active, true);
      assert.strictEqual(again.started_at, res.started_at, 'the duration in effect is that of the running profile');
      assert.strictEqual(again.duration_seconds, 3);
      assert.strictEqual(again.error, null);
      assert.strictEqual(again.profile_id, res.profile_id);
    } finally {
      const stop = await through('stop_cpu_profile');
      assert.strictEqual(stop.status, 'stopped');
      assertKeys(stop, CPU_STOP_KEYS, 'stop_cpu_profile (stopped)');
      assert.strictEqual(typeof stop.elapsed_seconds, 'number');
      assert.ok(stop.elapsed_seconds >= 0 && stop.elapsed_seconds < 3);
      assert.strictEqual(typeof stop.total_samples, 'number');
      assert.ok(Array.isArray(stop.top_functions));
      assert.strictEqual(typeof stop.total_nodes, 'number');
      assert.strictEqual(typeof stop.profiled_functions, 'number');
      assert.ok('message' in stop && 'error' in stop);
    }
  });

  await test('M8 step 3 CPU: the background profile samples the main thread and finishes on its own; stop then says completed; get_top_functions sorts as asked', async () => {
    let running = true;
    const workload = function m8Workload() {
      const start = Date.now();
      while (running && Date.now() - start < 30) {
        let acc = 0;
        for (let i = 0; i < 200000; i++) acc += i % 7;
        if (acc < 0) console.log(acc);
      }
    };
    const timer = setInterval(workload, 5);
    try {
      const started = await through('start_cpu_profile', { duration_seconds: 1 });
      assert.strictEqual(started.status, 'started');
      // Let the profile finish by itself (1 s), then read it.
      await new Promise((r) => setTimeout(r, 1500));
      const completed = await through('stop_cpu_profile');
      assert.strictEqual(completed.status, 'completed');
      assertKeys(completed, CPU_STOP_KEYS, 'stop_cpu_profile (completed)');
      assert.ok(completed.elapsed_seconds >= 0.9 && completed.elapsed_seconds < 3, `elapsed ${completed.elapsed_seconds}`);
      assert.ok(completed.total_samples > 0, 'the profile holds samples');
      assert.ok(completed.top_functions.length > 0);
      for (const f of completed.top_functions) {
        for (const k of CPU_ENTRY_KEYS) assert.ok(k in f, `top_functions entry misses ${k}`);
        assert.strictEqual(typeof f.function, 'string');
        assert.ok(f.file === null || typeof f.file === 'string');
        assert.ok(f.line === null || typeof f.line === 'number');
        assert.ok(typeof f.self_ms === 'number' && typeof f.total_ms === 'number');
        assert.ok(f.self_ms <= f.total_ms + 1e-6);
        assert.ok(f.samples === null || typeof f.samples === 'number');
        assert.strictEqual(f.calls, null, 'a V8 CPU profile counts no calls');
      }
      const names = completed.top_functions.map((f) => f.function);
      assert.ok(completed.profiled_functions > 0 && names.length <= 20);

      const bySelf = await through('get_top_functions', { sort_by: 'self', limit: 5 });
      assertKeys(bySelf, CPU_TOP_KEYS, 'get_top_functions');
      assert.strictEqual(bySelf.count, bySelf.functions.length);
      assert.ok(bySelf.count <= 5);
      assert.strictEqual(bySelf.sort_by, 'self');
      for (let i = 1; i < bySelf.functions.length; i++) assert.ok(bySelf.functions[i - 1].self_ms >= bySelf.functions[i].self_ms);
      assert.strictEqual(typeof bySelf.total_functions, 'number', 'total_functions stays');
      assert.strictEqual(bySelf.returned, bySelf.count, 'returned stays');

      const byTotal = await through('get_top_functions', { sort_by: 'total', limit: 5 });
      assert.strictEqual(byTotal.sort_by, 'total');
      for (let i = 1; i < byTotal.functions.length; i++) assert.ok(byTotal.functions[i - 1].total_ms >= byTotal.functions[i].total_ms);

      const alias = await through('get_top_functions', { sort_by: 'selfTime' });
      assert.strictEqual(alias.sort_by, 'self', 'the old camelCase sort names are accepted and echoed in the contract spelling');

      const capped = await through('get_top_functions', { limit: 5000 });
      assert.ok(capped.count <= 200, 'limit clamps to 200');
      const bad = await through('get_top_functions', { sort_by: 'nope' });
      assert.ok(typeof bad.error === 'string' && bad.count === 0 && bad.functions === null && typeof bad.message === 'string');
      assert.ok(/m8Workload/.test(JSON.stringify((await through('get_top_functions', { sort_by: 'total', limit: 200 })).functions)), 'the workload that ran during the profile is in it');
    } finally {
      running = false;
      clearInterval(timer);
    }
  });

  // ==================== Follow-up (leader's ruling 2): get_worker_threads on Node 26 ====================

  await test('M8 step 2 follow-up get_worker_threads: a real worker_threads Worker is listed although it is not in the active handles', async () => {
    const { Worker } = require('worker_threads');
    const worker = new Worker('setInterval(() => {}, 1000);', { eval: true });
    try {
      const inHandles = (process._getActiveHandles ? process._getActiveHandles() : [])
        .some((h) => h && h.constructor && h.constructor.name === 'Worker');
      let res;
      for (let i = 0; i < 100; i++) {
        res = await through('get_worker_threads');
        if (res.active_workers >= 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(typeof res.active_workers, 'number');
      assert.ok(res.active_workers >= 1, `the live Worker was not listed (in active handles: ${inHandles})`);
      const listed = res.worker_threads.find((w) => w.thread_id === worker.threadId);
      assert.ok(listed, `thread ${worker.threadId} missing from worker_threads`);
      assert.strictEqual(listed.type, 'Worker');
      assert.ok('resource_limits' in listed);
      assert.ok(Array.isArray(res.message_ports), 'the message port scan stays');
    } finally {
      await worker.terminate();
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
