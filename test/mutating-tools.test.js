'use strict';

/**
 * Defense wave 2: mutating-tools gate (default OFF), endpoint-target SSRF
 * guard and the unauthenticated startup warning.
 *
 * Mirrors go-debug-agent/mutating_tools_test.go. No dependencies, no LLM:
 * every HTTP check runs against throwaway loopback servers.
 *
 * Run: npm test
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

// ---------- Capture stderr/stdout BEFORE the agent is loaded ----------
// inspectors/logging.js wraps console.error / console.log when the module
// loads and keeps a reference to whatever function was installed at that
// time, so the capture has to be in place first.
const realError = console.error;
const realLog = console.log;
const stderrLines = [];
const stdoutLines = [];
const WARNING_MARKER = '[debug-agent] WARNING';
console.error = function (...args) {
  const line = args.map(String).join(' ');
  stderrLines.push(line);
  if (!line.includes(WARNING_MARKER)) realError.apply(console, args);
};
console.log = function (...args) {
  stdoutLines.push(args.map(String).join(' '));
  realLog.apply(console, args);
};

// Deterministic environment for this process.
const ENV_KEYS = [
  'DEBUG_AGENT_API_KEY',
  'DEBUG_AGENT_ALLOW_MUTATING_TOOLS',
  'DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS',
];
const savedEnv = {};
for (const k of ENV_KEYS) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}

const {
  AgentConfig, DebugEngine, registry, createHttpHandler, debugMutatingTool,
  setAllowMutatingTools, mutatingToolsAllowed, isSafeHttpMethod,
} = require('../src');
const { registerLogger } = require('../src/inspectors/logging');
const { registerCache } = require('../src/inspectors/cache');
const { setBaseUrl, getBaseUrl, resolveEndpointTarget } = require('../src/inspectors/endpoint-test');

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

// A deterministic config (no env). An API key is set by default so building
// engines in the gate tests does not consume the once-per-process warning.
function cfg(mut) {
  const c = new AgentConfig({
    enabled: true,
    apiKey: 'test-key',
    maxSessions: 0,
    sessionTtlSeconds: 0,
    maxHistoryMessages: 0,
    llm: { apiKey: 'test-key', maxToolRounds: 1 },
  });
  if (mut) mut(c);
  return c;
}

// register_health_check joined the list in round 2: it adds a runtime check that
// every later get_health_status call executes (same gate as Go's register_logger).
const MUTATING_BUILTINS = ['set_log_level', 'clear_cache', 'trigger_gc', 'register_health_check'];

function schemaNames(schemas) {
  return new Set(schemas.map(s => s.function.name));
}

function warningLines() {
  return stderrLines.filter(l => l.includes(WARNING_MARKER));
}

// ---------- Throwaway "host app" for endpoint testing ----------
function startApp() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        seen,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => {
          server.closeAllConnections && server.closeAllConnections();
          server.close(r);
        }),
      });
    });
  });
}

// ---------- Agent HTTP handler harness (for /api/tools) ----------
function getTools(cfgObj) {
  const handler = createHttpHandler(cfgObj);
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not found"}');
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const headers = cfgObj.apiKey ? { Authorization: `Bearer ${cfgObj.apiKey}` } : {};
      http.get({ host: '127.0.0.1', port, path: '/agent/api/tools', headers }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => (data += c));
        res.on('end', () => {
          server.closeAllConnections && server.closeAllConnections();
          server.close();
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (e) {
            reject(new Error(`non-JSON /api/tools response: ${data}`));
          }
        });
      }).on('error', reject);
    });
  });
}

async function main() {
  console.log('\n  Running nodejs-debug-agent mutating-tools / SSRF / warning tests\n');

  // The registry starts with mutating tools off (nothing enabled it yet).
  test('registry starts with mutating tools off', () => {
    assert.strictEqual(mutatingToolsAllowed(), false);
    assert.strictEqual(registry.mutatingToolsAllowed(), false);
  });

  // ==================== Startup warning ====================
  // Must run before any engine without an API key is built in this process.
  test('startup warning: not printed with an API key', () => {
    new DebugEngine(cfg());
    assert.strictEqual(warningLines().length, 0, 'warning emitted although an API key is configured');
  });

  test('startup warning: printed exactly once without a key, single line, stderr only', () => {
    new DebugEngine(cfg(c => { c.apiKey = ''; }));
    const lines = warningLines();
    assert.strictEqual(lines.length, 1, `want 1 warning line, got ${lines.length}`);
    assert.ok(lines[0].includes('DEBUG_AGENT_API_KEY'), 'warning must name DEBUG_AGENT_API_KEY');
    assert.ok(lines[0].includes('unauthenticated'), 'warning must say unauthenticated');
    assert.ok(lines[0].startsWith(WARNING_MARKER), 'warning must carry the [debug-agent] prefix');
    assert.ok(!lines[0].includes('\n'), 'warning must be a single line');
    assert.ok(!stdoutLines.some(l => l.includes(WARNING_MARKER)), 'warning must never go to stdout');

    new DebugEngine(cfg(c => { c.apiKey = ''; }));
    new DebugEngine(cfg(c => { c.apiKey = ''; }));
    assert.strictEqual(warningLines().length, 1, 'warning must be emitted once per process');
  });

  await asyncTest('startup warning: real process prints it once on stderr, never stdout', async () => {
    const script = [
      "const { AgentConfig, DebugEngine } = require('./src');",
      "new DebugEngine(new AgentConfig());",
      "new DebugEngine(new AgentConfig());",
    ].join(' ');
    const run = (apiKey) => spawnSync(process.execPath, ['-e', script], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DEBUG_AGENT_API_KEY: apiKey },
      encoding: 'utf8',
    });
    const count = (s) => (s.match(/\[debug-agent\] WARNING/g) || []).length;

    const open = run('');
    assert.strictEqual(open.status, 0, `child exited ${open.status}: ${open.stderr}`);
    assert.strictEqual(count(open.stderr), 1, `stderr:\n${open.stderr}`);
    assert.strictEqual(count(open.stdout), 0, `warning leaked to stdout:\n${open.stdout}`);

    const keyed = run('some-key');
    assert.strictEqual(keyed.status, 0, `child exited ${keyed.status}: ${keyed.stderr}`);
    assert.strictEqual(count(keyed.stderr), 0, `warning printed with a key:\n${keyed.stderr}`);
  });

  // ==================== Mutating tools: default OFF ====================
  await asyncTest('mutating tools are hidden from the LLM and refused by default', async () => {
    setAllowMutatingTools(false);
    const names = schemaNames(registry.allSchemas());
    for (const n of MUTATING_BUILTINS) {
      assert.ok(!names.has(n), `mutating tool ${n} is exposed to the LLM while mutating tools are off`);
      const res = await registry.execute(n, {});
      assert.ok(typeof res.error === 'string' && res.error.includes('disabled'),
        `execute(${n}) error = ${JSON.stringify(res.error)}, want it to say the tool is disabled`);
      assert.ok(res.error.includes('DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true'),
        `execute(${n}) error should tell how to opt in: ${res.error}`);
    }
    // Read-only tools remain available.
    for (const n of ['get_heap_stats', 'get_cache_stats', 'get_log_level', 'test_endpoint', 'batch_test_endpoints']) {
      assert.ok(names.has(n), `read-only tool ${n} disappeared from schemas`);
    }
    assert.strictEqual(registry.get('get_heap_stats').mutating, false);
  });

  test('CI registry-count check: at least 20 built-in tools, names() still lists everything', () => {
    assert.ok(registry.tools.size >= 20, `registered tools = ${registry.tools.size}`);
    assert.strictEqual(registry.names().length, registry.tools.size);
    for (const n of MUTATING_BUILTINS) {
      assert.ok(registry.get(n).mutating === true, `${n} should be flagged mutating`);
      assert.ok(registry.names().includes(n), `names() must still list ${n}`);
    }
  });

  await asyncTest('debugMutatingTool: custom mutating tool is gated the same way', async () => {
    debugMutatingTool('wave2_custom_mutating', 'Test tool that changes state', {})(
      async function wave2Custom() { return { changed: true }; });
    try {
      setAllowMutatingTools(false);
      assert.ok(!schemaNames(registry.allSchemas()).has('wave2_custom_mutating'));
      const refused = await registry.execute('wave2_custom_mutating', {});
      assert.ok(refused.error.includes('disabled'), JSON.stringify(refused));

      setAllowMutatingTools(true);
      assert.ok(schemaNames(registry.allSchemas()).has('wave2_custom_mutating'));
      assert.deepStrictEqual(await registry.execute('wave2_custom_mutating', {}), { changed: true });
    } finally {
      setAllowMutatingTools(false);
    }
  });

  test('isSafeHTTPMethod: GET/HEAD/OPTIONS (and empty) are safe, everything else is not', () => {
    for (const m of ['', 'GET', 'get', 'HEAD', 'OPTIONS']) {
      assert.strictEqual(isSafeHttpMethod(m), true, `isSafeHTTPMethod(${JSON.stringify(m)}) = false, want true`);
    }
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE', 'CONNECT']) {
      assert.strictEqual(isSafeHttpMethod(m), false, `isSafeHTTPMethod(${JSON.stringify(m)}) = true, want false`);
    }
  });

  test('env flag: DEBUG_AGENT_ALLOW_MUTATING_TOOLS defaults to false, option wins over env', () => {
    delete process.env.DEBUG_AGENT_ALLOW_MUTATING_TOOLS;
    assert.strictEqual(new AgentConfig().allowMutatingTools, false, 'default should be false');
    assert.strictEqual(new AgentConfig({ allowMutatingTools: true }).allowMutatingTools, true);

    process.env.DEBUG_AGENT_ALLOW_MUTATING_TOOLS = 'true';
    assert.strictEqual(new AgentConfig().allowMutatingTools, true, 'DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true not honoured');
    assert.strictEqual(new AgentConfig({ allowMutatingTools: false }).allowMutatingTools, false, 'explicit option should win');

    process.env.DEBUG_AGENT_ALLOW_MUTATING_TOOLS = 'false';
    assert.strictEqual(new AgentConfig().allowMutatingTools, false);

    process.env.DEBUG_AGENT_ALLOW_MUTATING_TOOLS = 'bogus';
    assert.strictEqual(new AgentConfig().allowMutatingTools, false, 'unparseable value should fall back to the default');
    delete process.env.DEBUG_AGENT_ALLOW_MUTATING_TOOLS;
  });

  test('DebugEngine applies the mutating flag from config (and the tool schemas follow)', () => {
    const off = new DebugEngine(cfg());
    assert.strictEqual(mutatingToolsAllowed(), false, 'engine with allowMutatingTools=false left mutating tools on');
    const offNames = schemaNames(off.tools.allSchemas());
    for (const n of MUTATING_BUILTINS) {
      assert.ok(!offNames.has(n), `tool schemas advertise ${n} while mutating tools are off`);
      assert.ok(!off.systemPrompt.includes(n), `system prompt advertises ${n} while mutating tools are off`);
    }
    assert.ok(offNames.has('get_heap_stats'));
    assert.ok(!off.systemPrompt.includes('get_heap_stats'));

    const on = new DebugEngine(cfg(c => { c.allowMutatingTools = true; }));
    assert.strictEqual(mutatingToolsAllowed(), true, 'engine with allowMutatingTools=true did not enable mutating tools');
    const onNames = schemaNames(on.tools.allSchemas());
    assert.ok(onNames.has('set_log_level'), 'tool schemas lack set_log_level after opt-in');
    assert.ok(!on.systemPrompt.includes('set_log_level'), 'system prompt should not duplicate tool names');

    setAllowMutatingTools(false);
  });

  await asyncTest('/api/tools reflects the gate (omitted by default, listed when enabled)', async () => {
    setAllowMutatingTools(false);
    const off = await getTools(cfg());
    assert.strictEqual(off.status, 200, `status ${off.status}`);
    let names = schemaNames(off.body.tools);
    for (const n of MUTATING_BUILTINS) {
      assert.ok(!names.has(n), `/api/tools exposes ${n} by default`);
    }
    assert.ok(names.has('get_heap_stats'));

    // The middleware shares one engine per process, so opt-in via a second
    // config cannot be exercised in-process; check that the endpoint reads
    // the live flag, then prove config -> engine -> HTTP in a child process.
    setAllowMutatingTools(true);
    const on = await getTools(cfg());
    names = schemaNames(on.body.tools);
    for (const n of MUTATING_BUILTINS) {
      assert.ok(names.has(n), `/api/tools lacks ${n} while mutating tools are enabled`);
    }
    setAllowMutatingTools(false);
    const again = await getTools(cfg());
    assert.ok(!schemaNames(again.body.tools).has('set_log_level'), 'gate did not close again');
  });

  await asyncTest('/api/tools honours DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true end-to-end (child process)', async () => {
    const script = [
      "const http = require('http');",
      "const { AgentConfig, createHttpHandler } = require('./src');",
      "const handler = createHttpHandler(new AgentConfig());",
      "const server = http.createServer((req, res) => handler(req, res).then(ok => {",
      "  if (!ok && !res.writableEnded) { res.writeHead(404); res.end(); }",
      "}));",
      "server.listen(0, '127.0.0.1', () => {",
      "  const { port } = server.address();",
      "  http.get({ host: '127.0.0.1', port, path: '/agent/api/tools' }, (r) => {",
      "    let d = ''; r.setEncoding('utf8'); r.on('data', c => (d += c));",
      "    r.on('end', () => { console.log(JSON.stringify(JSON.parse(d).tools.map(t => t.function.name))); server.close(); });",
      "  });",
      "});",
    ].join(' ');
    const run = (env) => {
      const child = spawnSync(process.execPath, ['-e', script], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, DEBUG_AGENT_API_KEY: '', ...env },
        encoding: 'utf8',
      });
      assert.strictEqual(child.status, 0, `child exited ${child.status}: ${child.stderr}`);
      return new Set(JSON.parse(child.stdout.trim().split('\n').pop()));
    };

    const off = run({});
    for (const n of MUTATING_BUILTINS) {
      assert.ok(!off.has(n), `/api/tools exposes ${n} by default`);
    }
    assert.ok(off.has('get_heap_stats'));

    const on = run({ DEBUG_AGENT_ALLOW_MUTATING_TOOLS: 'true' });
    for (const n of MUTATING_BUILTINS) {
      assert.ok(on.has(n), `/api/tools lacks ${n} with DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true`);
    }
  });

  // ==================== Mutating tools: opt-in ====================
  await asyncTest('opt-in: mutating tools appear and set_log_level / clear_cache succeed', async () => {
    registerLogger('wave2_logger', { level: 'info', transports: [] });
    const cache = new Map([['k', 'v']]);
    registerCache('wave2_cache', cache);
    try {
      setAllowMutatingTools(true);
      const names = schemaNames(registry.allSchemas());
      for (const n of MUTATING_BUILTINS) {
        assert.ok(names.has(n), `mutating tool ${n} missing after opt-in`);
      }
      const leveled = await registry.execute('set_log_level', { logger_name: 'wave2_logger', level: 'debug' });
      assert.strictEqual(leveled.success, true, JSON.stringify(leveled));
      assert.strictEqual(leveled.level, 'debug');

      const cleared = await registry.execute('clear_cache', { cache_name: 'wave2_cache' });
      assert.strictEqual(cleared.success, true, JSON.stringify(cleared));
      assert.strictEqual(cache.size, 0);

      const gc = await registry.execute('trigger_gc', {});
      assert.ok(!gc.error || !gc.error.includes('disabled'), JSON.stringify(gc));
    } finally {
      setAllowMutatingTools(false);
    }
  });

  // ==================== Endpoint testing ====================
  const app = await startApp();
  setBaseUrl(app.url);

  await asyncTest('endpoint testing: unsafe methods are refused by default (single + batch), safe ones work', async () => {
    setAllowMutatingTools(false);
    app.seen.length = 0;

    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await registry.execute('test_endpoint', { method: m, path: '/api/orders/1' });
      assert.ok(res.error && res.error.includes('disabled'), `${m} was not refused: ${JSON.stringify(res)}`);
      assert.ok(!res.status, `${m} should not have reached the app`);
    }

    const batch = await registry.execute('batch_test_endpoints', {
      tests: [
        { method: 'POST', path: '/api/orders', body: '{}' },
        { method: 'DELETE', path: '/api/orders/1' },
        { path: '/y' },
      ],
    });
    assert.strictEqual(batch.total, 3);
    assert.strictEqual(batch.failed, 2);
    assert.strictEqual(batch.passed, 1);
    assert.ok(batch.results[0].error.includes('disabled'), JSON.stringify(batch.results[0]));
    assert.strictEqual(batch.results[0].passed, false);
    assert.strictEqual(batch.results[0].index, 0);
    assert.ok(batch.results[1].error.includes('disabled'), JSON.stringify(batch.results[1]));
    assert.strictEqual(batch.results[2].status, 200, 'remaining entries must continue');
    assert.strictEqual(batch.results[2].passed, true);
    assert.deepStrictEqual(app.seen, ['GET /y'], `refused requests reached the app: ${app.seen}`);

    // Safe methods still work, including the empty (= GET) default.
    const get = await registry.execute('test_endpoint', { method: 'GET', path: '/x' });
    assert.ok(!get.error && get.status === 200, JSON.stringify(get));
    assert.strictEqual(get.url, `${app.url}/x`);
    const dflt = await registry.execute('test_endpoint', { path: '/x' });
    assert.strictEqual(dflt.method, 'GET');
    assert.strictEqual(dflt.status, 200);
    for (const m of ['HEAD', 'OPTIONS']) {
      const res = await registry.execute('test_endpoint', { method: m, path: '/x' });
      assert.strictEqual(res.status, 200, `${m}: ${JSON.stringify(res)}`);
    }
    assert.deepStrictEqual(app.seen, ['GET /y', 'GET /x', 'GET /x', 'HEAD /x', 'OPTIONS /x']);
  });

  await asyncTest('endpoint testing: unsafe methods are allowed after opt-in', async () => {
    app.seen.length = 0;
    try {
      setAllowMutatingTools(true);
      const res = await registry.execute('test_endpoint', { method: 'POST', path: '/x', body: '{}' });
      assert.ok(!res.error, JSON.stringify(res));
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.method, 'POST');
      const batch = await registry.execute('batch_test_endpoints', {
        tests: [{ method: 'PUT', path: '/x', body: '{}' }],
      });
      assert.strictEqual(batch.passed, 1, JSON.stringify(batch));
      assert.deepStrictEqual(app.seen, ['POST /x', 'PUT /x']);
    } finally {
      setAllowMutatingTools(false);
    }
  });

  // ==================== SSRF guard ====================
  const REJECTED = 'endpoint target rejected';

  test('SSRF: only http/https to loopback or allowlisted hosts is accepted; relative paths unchanged', () => {
    delete process.env.DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS;
    const base = getBaseUrl();

    // Valid relative paths keep working; malformed ones without a leading slash fail URL validation.
    assert.deepStrictEqual(resolveEndpointTarget('/api/health'), { url: `${base}/api/health` });
    assert.ok(resolveEndpointTarget('api/health').error, 'concatenating without leading slash onto port produces an invalid URL');
    assert.deepStrictEqual(resolveEndpointTarget('/x?y=http://evil.com'), { url: `${base}/x?y=http://evil.com` });

    // Loopback absolute URLs are accepted.
    for (const ok of [
      'http://localhost:3000/x',
      'http://127.0.0.1:8080/admin',
      'http://127.5.4.3/',
      'https://[::1]:8443/x',
      'HTTP://LOCALHOST/x',
    ]) {
      const t = resolveEndpointTarget(ok);
      assert.ok(!t.error && t.url, `${ok} should be accepted, got ${JSON.stringify(t)}`);
    }

    // Everything else is rejected before any request is made.
    for (const bad of [
      'http://169.254.169.254/latest/meta-data', // cloud metadata
      'http://10.0.0.5/',                         // internal network
      'http://0.0.0.0/',
      'http://localhost.evil.com/x',              // suffix trick
      'http://127.0.0.1.evil.com/x',
      'http://[::1].evil.com/x',
      'http:169.254.169.254/latest',              // scheme without "//"
      'file:///etc/passwd',
      'ftp://localhost/x',
      'ftps://127.0.0.1/x',
      'httpx://localhost/x',
      'gopher://127.0.0.1/',
      'javascript:alert(1)',
    ]) {
      const t = resolveEndpointTarget(bad);
      assert.ok(t.error && t.error.includes(REJECTED), `${bad} should be rejected, got ${JSON.stringify(t)}`);
    }
  });

  test('SSRF: DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS is an exact, case-insensitive host allowlist', () => {
    process.env.DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS = 'api.example.test, Internal.Service ';

    for (const ok of [
      'http://api.example.test/v1',
      'https://API.EXAMPLE.TEST:8443/v1',
      'http://internal.service/x',
      'http://api.example.test:8080/x', // port is not part of the match
      'http://localhost:3000/x',        // loopback still allowed
    ]) {
      assert.ok(!resolveEndpointTarget(ok).error, `${ok} should be accepted with the allowlist`);
    }
    for (const bad of [
      'http://sub.api.example.test/x',  // exact host match only
      'http://api.example.test.evil.com/',
      'http://notlisted.example/x',
      'ftp://api.example.test/x',       // scheme is still enforced
    ]) {
      assert.ok(resolveEndpointTarget(bad).error, `${bad} should be rejected with the allowlist`);
    }

    delete process.env.DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS;
    assert.ok(resolveEndpointTarget('http://api.example.test/v1').error, 'allowlist should not stick after the env is unset');
  });

  await asyncTest('SSRF: tools reject off-loopback targets (single + batch) and accept loopback ones', async () => {
    app.seen.length = 0;

    const single = await registry.execute('test_endpoint', { path: 'http://169.254.169.254/latest/meta-data' });
    assert.ok(single.error && single.error.includes(REJECTED), JSON.stringify(single));

    const batch = await registry.execute('batch_test_endpoints', {
      tests: [
        { path: 'http://169.254.169.254/latest/meta-data' },
        { path: 'file:///etc/passwd' },
        { path: `${app.url}/loopback` },
      ],
    });
    assert.ok(batch.results[0].error.includes(REJECTED), JSON.stringify(batch.results[0]));
    assert.strictEqual(batch.results[0].passed, false);
    assert.ok(batch.results[1].error.includes(REJECTED), JSON.stringify(batch.results[1]));
    assert.strictEqual(batch.results[2].status, 200, JSON.stringify(batch.results[2]));
    assert.deepStrictEqual(app.seen, ['GET /loopback'], `rejected targets reached the network: ${app.seen}`);

    const viaAbs = await registry.execute('test_endpoint', { path: `${app.url}/x` });
    assert.strictEqual(viaAbs.status, 200, JSON.stringify(viaAbs));
  });

  test('SSRF: relative-looking paths that hijack the host after concatenation are rejected', () => {
    delete process.env.DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS;
    const savedBase = getBaseUrl();
    try {
      setBaseUrl('http://localhost:3000');
      for (const tricky of [
        'x@evil.com/',
        '@evil.com/secret',
        '@169.254.169.254/latest/meta-data',
        '.evil.com/x',
      ]) {
        const t = resolveEndpointTarget(tricky);
        assert.ok(t.error && t.error.includes(REJECTED), `${tricky} should be rejected, got ${JSON.stringify(t)}`);
      }

      // Scheme-less base URL without port could be turned into localhost.evil.com
      setBaseUrl('http://localhost');
      const dotBypass = resolveEndpointTarget('.evil.com/x');
      assert.ok(dotBypass.error && dotBypass.error.includes(REJECTED), `.evil.com/x should be rejected, got ${JSON.stringify(dotBypass)}`);

      // Relative path with non-loopback base URL is also validated against the same rule
      setBaseUrl('http://evil.com:3000');
      const nonLoopbackBase = resolveEndpointTarget('/api/health');
      assert.ok(nonLoopbackBase.error && nonLoopbackBase.error.includes(REJECTED),
        `non-loopback base should be rejected, got ${JSON.stringify(nonLoopbackBase)}`);
    } finally {
      setBaseUrl(savedBase);
    }
  });

  await asyncTest('SSRF: test_endpoint and batch_test_endpoints reject userinfo relative-path bypass', async () => {
    const single = await registry.execute('test_endpoint', { path: 'x@evil.com/' });
    assert.ok(single.error && single.error.includes(REJECTED), JSON.stringify(single));

    const batch = await registry.execute('batch_test_endpoints', {
      tests: [
        { path: 'x@evil.com/' },
        { path: '@169.254.169.254/latest/meta-data' },
      ],
    });
    assert.strictEqual(batch.failed, 2);
    assert.ok(batch.results[0].error.includes(REJECTED), JSON.stringify(batch.results[0]));
    assert.ok(batch.results[1].error.includes(REJECTED), JSON.stringify(batch.results[1]));
  });

  await asyncTest('SSRF: test_endpoint and batch_test_endpoints do not auto-follow redirects', async () => {
    let targetHits = 0;
    const targetSrv = http.createServer((req, res) => {
      targetHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secret: 'reached-redirect-target' }));
    });
    await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
    const targetPort = targetSrv.address().port;

    const redirSrv = http.createServer((req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/secret` });
      res.end('moved');
    });
    await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
    const redirPort = redirSrv.address().port;

    try {
      const single = await registry.execute('test_endpoint', {
        path: `http://127.0.0.1:${redirPort}/start`,
      });
      assert.strictEqual(single.status, 302, `expected 302 without following redirect, got ${JSON.stringify(single)}`);
      assert.strictEqual(single.headers.location, `http://127.0.0.1:${targetPort}/secret`);
      assert.strictEqual(targetHits, 0, 'redirect target must not be fetched automatically');

      const batch = await registry.execute('batch_test_endpoints', {
        tests: [{ path: `http://127.0.0.1:${redirPort}/start`, expected_status: 302 }],
      });
      assert.strictEqual(batch.passed, 1, JSON.stringify(batch));
      assert.strictEqual(batch.results[0].status, 302);
      assert.strictEqual(targetHits, 0, 'batch redirect target must not be fetched automatically');
    } finally {
      targetSrv.closeAllConnections && targetSrv.closeAllConnections();
      redirSrv.closeAllConnections && redirSrv.closeAllConnections();
      await new Promise((r) => targetSrv.close(r));
      await new Promise((r) => redirSrv.close(r));
    }
  });

  await asyncTest('endpoint testing: test_endpoint and batch_test_endpoints enforce a request timeout', async () => {
    const endpointMod = require('../src/inspectors/endpoint-test');
    assert.ok(endpointMod._sources && typeof endpointMod._sources.timeoutMs === 'number' && endpointMod._sources.timeoutMs > 0,
      'endpoint-test must configure a positive default timeoutMs');

    const prevTimeout = endpointMod._sources.timeoutMs;
    endpointMod._sources.timeoutMs = 150;

    const slowSrv = http.createServer((req, res) => {
      // Intentionally never respond within timeout
    });
    await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));
    const slowPort = slowSrv.address().port;

    try {
      const single = await registry.execute('test_endpoint', {
        path: `http://127.0.0.1:${slowPort}/hang`,
      });
      assert.ok(single.error && /timed out/i.test(single.error),
        `expected timeout error from test_endpoint, got ${JSON.stringify(single)}`);

      const batch = await registry.execute('batch_test_endpoints', {
        tests: [{ path: `http://127.0.0.1:${slowPort}/hang` }],
      });
      assert.strictEqual(batch.failed, 1);
      assert.ok(batch.results[0].error && /timed out/i.test(batch.results[0].error),
        `expected timeout error from batch_test_endpoints, got ${JSON.stringify(batch.results[0])}`);
    } finally {
      endpointMod._sources.timeoutMs = prevTimeout;
      slowSrv.closeAllConnections && slowSrv.closeAllConnections();
      await new Promise((r) => slowSrv.close(r));
    }
  });

  await app.close();

  // ---------- Summary ----------
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setAllowMutatingTools(false);
  await new Promise(r => setTimeout(r, 50));
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error('Test runner error:', e);
  process.exit(1);
});
