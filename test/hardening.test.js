'use strict';

/**
 * Production-hardening tests for nodejs-debug-agent.
 *
 * Mirrors go-debug-agent's middleware_test.go / engine_test.go /
 * chat_session_test.go / tool_registry_test.go. Every HTTP check runs through
 * createHttpHandler with a real node:http server (no extra deps) and never
 * touches an LLM — short-circuit paths (auth, 413, 400, 429) answer first.
 *
 * Run: node test/hardening.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');
const {
  AgentConfig, DebugEngine, ChatSession, ToolDefinition, ToolRegistry,
  createHttpHandler, createExpressRouter,
} = require('../src');
const { RequestGuard, RateLimiter, clientIP } = require('../src/middleware');
const { render } = require('../src/web/chat-page');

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

// hardeningConfig builds a deterministic config (no env) with tiny limits so
// the hardening paths can be exercised without touching an LLM.
function hardeningConfig(mut) {
  const cfg = new AgentConfig({
    enabled: true,
    apiKey: '',
    maxBodyBytes: 64,
    rateLimitPerMinute: 0,
    maxSessions: 0,
    sessionTtlSeconds: 0,
    maxHistoryMessages: 0,
    llm: { apiKey: 'test-key', maxToolRounds: 1 },
  });
  if (mut) mut(cfg);
  return cfg;
}

// ---------- HTTP harness ----------

const servers = new Set();

function startServer(cfg) {
  const handler = createHttpHandler(cfg);
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await handler(req, res);
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    } catch (e) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }
  });
  servers.add(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        async close() {
          servers.delete(server);
          server.closeAllConnections && server.closeAllConnections();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function request(srv, { method = 'GET', path = '/agent/api/health', body, headers = {} } = {}) {
  const { port } = srv.server.address();
  // Like fetch(), a string body is sent with Content-Length (not chunked).
  const sendHeaders = typeof body === 'string'
    ? { 'Content-Length': Buffer.byteLength(body), ...headers }
    : headers;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: sendHeaders },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withServer(cfg, fn) {
  const srv = await startServer(cfg);
  try {
    return await fn(srv);
  } finally {
    await srv.close();
  }
}

// Optional end-to-end coverage through the Express router (express is an
// optional peer dependency; the block is skipped when it is not installed).
let expressAvailable = true;
try {
  require('express');
} catch (e) {
  expressAvailable = false;
}

async function withExpress(buildApp, fn) {
  const express = require('express');
  const app = buildApp(express);
  const server = http.createServer(app);
  servers.add(server);
  const srv = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      async close() {
        servers.delete(server);
        server.closeAllConnections && server.closeAllConnections();
        await new Promise((r) => server.close(r));
      },
    }));
  });
  try {
    return await fn(srv);
  } finally {
    await srv.close();
  }
}

async function main() {
  console.log('\n  Running nodejs-debug-agent hardening tests\n');

  // ==================== Config ====================
  test('AgentConfig has the documented hardening defaults', () => {
    const saved = {
      apiKey: process.env.DEBUG_AGENT_API_KEY,
      max: process.env.DEBUG_AGENT_MAX_HISTORY,
      rate: process.env.DEBUG_AGENT_RATE_LIMIT,
    };
    delete process.env.DEBUG_AGENT_API_KEY;
    delete process.env.DEBUG_AGENT_MAX_HISTORY;
    delete process.env.DEBUG_AGENT_RATE_LIMIT;
    try {
      const cfg = new AgentConfig();
      assert.strictEqual(cfg.enabled, true);
      assert.strictEqual(cfg.apiKey, '');
      assert.strictEqual(cfg.corsOrigin, '*');
      assert.strictEqual(cfg.maxSessions, 200);
      assert.strictEqual(cfg.sessionTtlSeconds, 3600);
      assert.strictEqual(cfg.maxHistoryMessages, 100);
      assert.strictEqual(cfg.maxBodyBytes, 1048576);
      assert.strictEqual(cfg.rateLimitPerMinute, 60);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  test('AgentConfig reads hardening settings from env (explicit 0 honoured)', () => {
    const env = {
      DEBUG_AGENT_ENABLED: 'false',
      DEBUG_AGENT_API_KEY: 'env-secret',
      DEBUG_AGENT_CORS_ORIGIN: 'https://ops.example.com',
      DEBUG_AGENT_MAX_SESSIONS: '5',
      DEBUG_AGENT_SESSION_TTL_SECONDS: '0',
      DEBUG_AGENT_MAX_HISTORY: 'bogus', // invalid → default
      DEBUG_AGENT_MAX_BODY_BYTES: '-1', // negative → default
      DEBUG_AGENT_RATE_LIMIT: '3',
    };
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      process.env[k] = env[k];
    }
    try {
      const cfg = AgentConfig.fromEnv();
      assert.strictEqual(cfg.enabled, false);
      assert.strictEqual(cfg.apiKey, 'env-secret');
      assert.strictEqual(cfg.corsOrigin, 'https://ops.example.com');
      assert.strictEqual(cfg.maxSessions, 5);
      assert.strictEqual(cfg.sessionTtlSeconds, 0);
      assert.strictEqual(cfg.maxHistoryMessages, 100);
      assert.strictEqual(cfg.maxBodyBytes, 1048576);
      assert.strictEqual(cfg.rateLimitPerMinute, 3);
    } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test('apiKey is never serialized', () => {
    const cfg = hardeningConfig((c) => (c.apiKey = 'secret'));
    const json = JSON.stringify(cfg);
    assert.ok(!json.includes('secret'), 'apiKey leaked through JSON.stringify');
    assert.ok(!Object.prototype.hasOwnProperty.call(JSON.parse(json), 'apiKey'), 'apiKey key present in JSON output');
    assert.ok(!JSON.stringify(cfg.toJSON()).includes('secret'));
    assert.ok(!Object.keys(cfg).includes('apiKey'), 'apiKey is enumerable');
    assert.deepStrictEqual({ ...cfg }.apiKey, undefined);
    assert.strictEqual(cfg.apiKey, 'secret');
  });

  // ==================== Disabled ====================
  await asyncTest('disabled agent: routes are not mounted (404)', async () => {
    await withServer(hardeningConfig((c) => (c.enabled = false)), async (srv) => {
      for (const p of ['/agent', '/agent/', '/agent/api/health', '/agent/api/tools']) {
        const res = await request(srv, { path: p });
        assert.strictEqual(res.status, 404, `GET ${p} with agent disabled`);
      }
      const post = await request(srv, { method: 'POST', path: '/agent/api/chat', body: '{"message":"hi"}' });
      assert.strictEqual(post.status, 404);
      // The raw handler reports "not handled" so the host answers.
      const handler = createHttpHandler({ enabled: false });
      assert.strictEqual(await handler({ url: '/agent', method: 'GET', headers: {}, socket: {} }, {}), false);
    });
  });

  test('disabled agent: Express router / Fastify plugin / Koa middleware mount nothing', () => {
    const router = createExpressRouter({ enabled: false });
    assert.strictEqual(router.stack.length, 0, 'express router has layers');
    const plugin = require('../src/middleware').createFastifyPlugin({ enabled: false });
    assert.strictEqual(plugin.length, 0, 'fastify plugin still registers routes');
    const koa = require('../src/middleware').createKoaMiddleware({ enabled: false });
    let called = false;
    koa({}, async () => (called = true)).then(() => assert.ok(called, 'koa did not fall through'));
  });

  // ==================== Auth ====================
  await asyncTest('auth: 401 for missing or wrong key (UI and api)', async () => {
    await withServer(hardeningConfig((c) => (c.apiKey = 'secret')), async (srv) => {
      const checks = [
        { method: 'GET', path: '/agent' },
        { method: 'GET', path: '/agent/' },
        { method: 'GET', path: '/agent/api/health' },
        { method: 'GET', path: '/agent/api/tools' },
        { method: 'POST', path: '/agent/api/clear', body: '{"sessionId":"x"}' },
        { method: 'POST', path: '/agent/api/chat', body: '{"message":"hi"}' },
        { method: 'GET', path: '/agent/api/health', headers: { Authorization: 'Bearer wrong' } },
        { method: 'GET', path: '/agent/api/health', headers: { 'X-API-Key': 'wrong' } },
        { method: 'GET', path: '/agent/api/health', headers: { Authorization: 'Basic secret' } },
        { method: 'GET', path: '/agent/api/health?api_key=wrong' },
        { method: 'GET', path: '/agent/api/health', headers: { Authorization: 'Bearer ' } },
      ];
      for (const tc of checks) {
        const res = await request(srv, tc);
        assert.strictEqual(res.status, 401, `${tc.method} ${tc.path} (${JSON.stringify(tc.headers)})`);
        assert.deepStrictEqual(JSON.parse(res.body), { error: 'unauthorized' });
      }
    });
  });

  await asyncTest('auth: 200 via Bearer / X-API-Key / query (UI and api)', async () => {
    await withServer(hardeningConfig((c) => (c.apiKey = 'secret')), async (srv) => {
      const checks = [
        { path: '/agent/api/health', headers: { Authorization: 'Bearer secret' } },
        { path: '/agent/api/health', headers: { 'X-API-Key': 'secret' } },
        { path: '/agent/api/health?api_key=secret' },
        { path: '/agent?api_key=secret' },
      ];
      for (const tc of checks) {
        const res = await request(srv, tc);
        assert.strictEqual(res.status, 200, `GET ${tc.path} (${JSON.stringify(tc.headers)})`);
      }
      // Clear works end-to-end with the key (no LLM involved).
      const clear = await request(srv, {
        method: 'POST', path: '/agent/api/clear',
        body: '{"sessionId":"x"}', headers: { 'X-API-Key': 'secret' },
      });
      assert.strictEqual(clear.status, 200);
      assert.deepStrictEqual(JSON.parse(clear.body), { status: 'cleared' });
    });
  });

  await asyncTest('auth: empty key means no auth', async () => {
    await withServer(hardeningConfig(), async (srv) => {
      const res = await request(srv, { path: '/agent/api/health' });
      assert.strictEqual(res.status, 200);
      const ui = await request(srv, { path: '/agent' });
      assert.strictEqual(ui.status, 200);
    });
  });

  test('auth: key compare is constant-time on equal-length buffers', () => {
    const guard = new RequestGuard(hardeningConfig((c) => (c.apiKey = 'secret')));
    const view = (headers, url = '/agent/api/health') => ({ method: 'GET', url, headers, remoteAddress: '' });
    assert.ok(guard.authorized(view({ 'x-api-key': 'secret' })));
    assert.ok(!guard.authorized(view({ 'x-api-key': 'secreT' })));
    assert.ok(!guard.authorized(view({ 'x-api-key': 'secrets' })));
    assert.ok(!guard.authorized(view({}, '/agent/api/health?api_key=wrong&x=1')));
    assert.ok(guard.authorized(view({}, '/agent/api/health?api_key=secret&x=1')));
    // X-API-Key wins over Authorization.
    assert.ok(!guard.authorized(view({ 'x-api-key': 'wrong', authorization: 'Bearer secret' })));
  });

  // ==================== CORS ====================
  await asyncTest('CORS: wildcard without auth keeps legacy behaviour', async () => {
    await withServer(hardeningConfig(), async (srv) => {
      const res = await request(srv, { path: '/agent/api/health' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers['access-control-allow-origin'], '*');
      assert.strictEqual(res.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
      assert.ok(res.headers['access-control-allow-headers'].includes('X-API-Key'));
      assert.strictEqual(res.headers.vary, undefined);
    });
  });

  await asyncTest('CORS: wildcard is dropped once auth is enabled (same-origin only)', async () => {
    await withServer(hardeningConfig((c) => (c.apiKey = 'secret')), async (srv) => {
      const res = await request(srv, { path: '/agent/api/health', headers: { 'X-API-Key': 'secret' } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
      assert.strictEqual(res.headers['access-control-allow-methods'], undefined);
      assert.strictEqual(res.headers['access-control-allow-headers'], undefined);
    });
  });

  await asyncTest('CORS: explicit origin is echoed with Vary and X-API-Key allowed', async () => {
    await withServer(hardeningConfig((c) => {
      c.apiKey = 'secret';
      c.corsOrigin = 'https://ops.example.com';
    }), async (srv) => {
      const res = await request(srv, { path: '/agent/api/health', headers: { 'X-API-Key': 'secret' } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers['access-control-allow-origin'], 'https://ops.example.com');
      assert.ok(String(res.headers.vary).includes('Origin'));
      assert.ok(res.headers['access-control-allow-headers'].includes('X-API-Key'));
    });
  });

  await asyncTest('CORS: preflight needs no credentials (204)', async () => {
    await withServer(hardeningConfig((c) => (c.apiKey = 'secret')), async (srv) => {
      const res = await request(srv, {
        method: 'OPTIONS', path: '/agent/api/chat',
        headers: { Origin: 'https://ops.example.com', 'Access-Control-Request-Method': 'POST' },
      });
      assert.strictEqual(res.status, 204);
      assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
      const preflight = await request(srv, {
        method: 'OPTIONS', path: '/agent/api/chat',
        headers: { Origin: 'https://ops.example.com', 'Access-Control-Request-Method': 'POST' },
      });
      assert.strictEqual(preflight.status, 204, 'second OPTIONS');
    });
  });

  // ==================== Body limits ====================
  await asyncTest('413: oversized POST bodies are rejected (chat and clear)', async () => {
    await withServer(hardeningConfig(), async (srv) => { // maxBodyBytes = 64
      const big = '{"sessionId":"' + 'x'.repeat(200) + '"}';
      for (const p of ['/agent/api/clear', '/agent/api/chat']) {
        const res = await request(srv, { method: 'POST', path: p, body: big });
        assert.strictEqual(res.status, 413, `POST ${p} oversized`);
        assert.deepStrictEqual(JSON.parse(res.body), { error: 'request body too large' });
      }
    });
  });

  await asyncTest('413: chunked body without Content-Length is byte-limited while reading', async () => {
    await withServer(hardeningConfig(), async (srv) => {
      const { port } = srv.server.address();
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/agent/api/clear' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        // Chunked transfer: no Content-Length, streamed in pieces.
        req.write('{"sessionId":"');
        for (let i = 0; i < 20; i++) req.write('xxxxxxxxxxxx');
        req.end('"}');
      });
      assert.strictEqual(status, 413);
    });
  });

  await asyncTest('400: malformed JSON is rejected', async () => {
    await withServer(hardeningConfig(), async (srv) => {
      for (const bad of ['{not json', '', 'null', '[1,2]', '"str"']) {
        const res = await request(srv, { method: 'POST', path: '/agent/api/clear', body: bad });
        assert.strictEqual(res.status, 400, `body ${JSON.stringify(bad)}`);
        assert.deepStrictEqual(JSON.parse(res.body), { error: 'invalid JSON body' });
      }
    });
  });

  await asyncTest('405: POST-only endpoints reject other methods', async () => {
    await withServer(hardeningConfig(), async (srv) => {
      for (const p of ['/agent/api/chat', '/agent/api/clear']) {
        const res = await request(srv, { method: 'GET', path: p });
        assert.strictEqual(res.status, 405, `GET ${p}`);
      }
    });
  });

  await asyncTest('0 disables the body limit', async () => {
    await withServer(hardeningConfig((c) => (c.maxBodyBytes = 0)), async (srv) => {
      const res = await request(srv, { method: 'POST', path: '/agent/api/clear', body: '{"sessionId":"' + 'x'.repeat(5000) + '"}' });
      assert.strictEqual(res.status, 200);
    });
  });

  // ==================== Rate limit ====================
  await asyncTest('429: POST /api/chat is limited per client IP; other IPs unaffected', async () => {
    await withServer(hardeningConfig((c) => (c.rateLimitPerMinute = 2)), async (srv) => {
      const big = '{"sessionId":"' + 'x'.repeat(200) + '"}'; // 413, but still counted
      const want = [413, 413, 429];
      for (let i = 0; i < want.length; i++) {
        const res = await request(srv, { method: 'POST', path: '/agent/api/chat', body: big });
        assert.strictEqual(res.status, want[i], `request ${i + 1}`);
      }
      const limited = await request(srv, { method: 'POST', path: '/agent/api/chat', body: '{}' });
      assert.strictEqual(limited.status, 429);
      assert.deepStrictEqual(JSON.parse(limited.body), { error: 'rate limit exceeded, retry later' });
      // A different client IP has its own budget.
      const other = await request(srv, {
        method: 'POST', path: '/agent/api/chat', body: big, headers: { 'X-Forwarded-For': '203.0.113.9' },
      });
      assert.notStrictEqual(other.status, 429, 'other IP got 429, want its own budget');
      // Only /api/chat is limited: clear is unaffected.
      const clear = await request(srv, { method: 'POST', path: '/agent/api/clear', body: '{}' });
      assert.strictEqual(clear.status, 200);
    });
  });

  test('rate limiter: fixed 1-minute window and table reset above 10000 entries', () => {
    const limiter = new RateLimiter(2);
    assert.ok(limiter.allow('a'));
    assert.ok(limiter.allow('a'));
    assert.ok(!limiter.allow('a'));
    assert.ok(!limiter.allow('a'));
    assert.ok(limiter.allow('b'), 'other IP has its own budget');
    // Slide the window start back → budget is renewed.
    limiter.hits.get('a').start = Date.now() - 61000;
    assert.ok(limiter.allow('a'), 'window did not reset after a minute');
    assert.strictEqual(new RateLimiter(0).allow('a'), true, '0 must mean unlimited');
    for (let i = 0; i < 10001; i++) limiter.hits.set('ip-' + i, { start: Date.now(), count: 1 });
    assert.ok(limiter.hits.size > 10000);
    limiter.allow('zzz');
    assert.ok(limiter.hits.size <= 2, 'table was not reset');
  });

  test('clientIP ignores port and honours X-Forwarded-For', () => {
    assert.strictEqual(clientIP({ headers: {}, remoteAddress: '198.51.100.7' }), '198.51.100.7');
    assert.strictEqual(clientIP({ headers: {}, remoteAddress: '198.51.100.7:4444' }), '198.51.100.7');
    assert.strictEqual(clientIP({ headers: {}, remoteAddress: '[2001:db8::1]:4444' }), '2001:db8::1');
    assert.strictEqual(clientIP({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, remoteAddress: '198.51.100.7' }), '203.0.113.5');
  });

  // ==================== Chat UI ====================
  test('chat UI reads api_key from location.search and sends it as Bearer', () => {
    const html = render('/agent');
    assert.ok(html.includes("new URLSearchParams(location.search).get('api_key')"));
    assert.ok(html.includes("h['Authorization'] = 'Bearer ' + AGENT_KEY"));
    const fetches = html.match(/fetch\(BASE_PATH \+ '\/api\/(chat|clear)', \{[\s\S]*?headers: agentHeaders\(\)/g) || [];
    assert.strictEqual(fetches.length, 2, 'both fetches must use agentHeaders()');
  });

  // ==================== History trimming ====================
  const roles = (msgs) => msgs.map((m) => m.role[0]).join('');

  test('history trim cuts at a user boundary', () => {
    const s = new ChatSession('t', { maxHistory: 4 });
    // user, assistant(tool_calls), tool, user, assistant, tool
    const msgs = [
      { role: 'user' },
      { role: 'assistant', tool_calls: [{ id: '1' }] },
      { role: 'tool' },
      { role: 'user' },
      { role: 'assistant' },
      { role: 'tool' },
    ];
    for (const m of msgs) s.addMessage(m);
    assert.strictEqual(roles(s.messages), 'uat', 'never starting with a tool result');
    assert.strictEqual(s.messages[0].role, 'user');
  });

  test('history trim keeps everything when there is no safe cut', () => {
    const s = new ChatSession('t', { maxHistory: 2 });
    for (const m of [{ role: 'assistant' }, { role: 'tool' }, { role: 'assistant' }, { role: 'tool' }]) {
      s.addMessage(m);
    }
    assert.strictEqual(s.messages.length, 4, 'no user boundary to cut at');
  });

  test('history is unlimited when maxHistory is 0', () => {
    const s = new ChatSession('t', { maxHistory: 0 });
    for (let i = 0; i < 250; i++) s.addMessage({ role: 'user' });
    assert.strictEqual(s.messages.length, 250);
  });

  test('ChatSession defaults to 100 stored messages', () => {
    assert.strictEqual(new ChatSession('t').maxHistory, 100);
    const s = new ChatSession('t');
    for (let i = 0; i < 120; i++) s.addMessage({ role: 'user', content: 'm' + i });
    assert.strictEqual(s.messages.length, 100);
    assert.strictEqual(s.messages[0].content, 'm20');
  });

  // ==================== Sessions ====================
  test('session cap evicts the least-recently-active session', () => {
    const e = new DebugEngine(hardeningConfig((c) => (c.maxSessions = 2)));
    const s1 = e._getOrCreateSession('s1');
    s1.lastActiveAt = Date.now() - 3600 * 1000; // make s1 the oldest
    e._getOrCreateSession('s2');
    e._getOrCreateSession('s3');
    assert.strictEqual(e.sessions.size, 2);
    assert.ok(!e.sessions.has('s1'), 'least-recently-active session s1 was not evicted');
    for (const id of ['s2', 's3']) assert.ok(e.sessions.has(id), `session ${id} missing after eviction`);
  });

  test('session cap is unlimited when 0', () => {
    const e = new DebugEngine(hardeningConfig((c) => (c.maxSessions = 0)));
    for (const id of ['a', 'b', 'c', 'd', 'e']) e._getOrCreateSession(id);
    assert.strictEqual(e.sessions.size, 5);
  });

  test('session TTL starts a fresh history after idle', () => {
    const e = new DebugEngine(hardeningConfig((c) => (c.sessionTtlSeconds = 1)));
    const s = e._getOrCreateSession('t');
    s.addMessage({ role: 'user', content: 'old' });
    s.lastActiveAt = Date.now() - 2000;
    const fresh = e._getOrCreateSession('t');
    assert.notStrictEqual(fresh, s, 'expired session was reused');
    assert.strictEqual(fresh.messages.length, 0);
    // Within the TTL the same session is returned.
    assert.strictEqual(e._getOrCreateSession('t'), fresh, 'live session was replaced');
  });

  test('session TTL is disabled when 0', () => {
    const e = new DebugEngine(hardeningConfig((c) => (c.sessionTtlSeconds = 0)));
    const s = e._getOrCreateSession('t');
    s.lastActiveAt = Date.now() - 48 * 3600 * 1000;
    assert.strictEqual(e._getOrCreateSession('t'), s, 'session replaced although TTL is disabled');
  });

  test('session inherits maxHistory from config', () => {
    const e = new DebugEngine(hardeningConfig((c) => (c.maxHistoryMessages = 7)));
    assert.strictEqual(e._getOrCreateSession('h').maxHistory, 7);
  });

  // ==================== Tool registry ====================
  // Both are async: they must go through asyncTest. They used to be handed to
  // the synchronous test(), which never awaited them, so a failure turned into
  // an unhandled rejection that nobody saw.
  await asyncTest('a throwing tool yields {error} instead of crashing the loop', async () => {
    const reg = new ToolRegistry();
    reg.register(new ToolDefinition('test_panic_tool', 'always panics', async () => { throw new Error('boom'); }));
    const res = await reg.execute('test_panic_tool', {});
    assert.deepStrictEqual(res, { error: 'boom' });
    const sync = new ToolRegistry();
    sync.register(new ToolDefinition('test_sync_throw', 'sync throw', () => { throw new Error('sync boom'); }));
    assert.deepStrictEqual(await sync.execute('test_sync_throw', {}), { error: 'sync boom' });
  });

  await asyncTest('unknown tool returns {error}', async () => {
    const reg = new ToolRegistry();
    const res = await reg.execute('no_such_tool_exists', {});
    assert.ok(String(res.error).includes('Unknown tool'));
  });

  test('CI registry-count check: at least 20 built-in tools', () => {
    require('../src/inspectors');
    const { registry } = require('../src/tool-registry');
    assert.ok(registry.tools.size >= 20, `registered tools = ${registry.tools.size}`);
  });

  // ==================== Express router (end-to-end) ====================
  await asyncTest('Express router: disabled → 404 (nothing mounted)', async () => {
    if (!expressAvailable) return console.log('    (skipped: express not installed)');
    await withExpress((express) => {
      const app = express();
      app.use(express.json());
      app.use(createExpressRouter({ enabled: false }));
      return app;
    }, async (srv) => {
      for (const p of ['/agent', '/agent/api/health']) {
        assert.strictEqual((await request(srv, { path: p })).status, 404, `GET ${p}`);
      }
    });
  });

  await asyncTest('Express router: auth, 413, 400 and 429 are enforced by the shared guard', async () => {
    if (!expressAvailable) return console.log('    (skipped: express not installed)');
    const cfg = hardeningConfig((c) => {
      c.apiKey = 'secret';
      c.rateLimitPerMinute = 2;
    });
    await withExpress((express) => {
      const app = express();
      app.use(express.json({ limit: '10mb' })); // host limit above ours so the router's 413 is what fires
      app.use(createExpressRouter(cfg));
      return app;
    }, async (srv) => {
      const unauthorized = await request(srv, { path: '/agent/api/health' });
      assert.strictEqual(unauthorized.status, 401);
      assert.deepStrictEqual(JSON.parse(unauthorized.body), { error: 'unauthorized' });
      const ok = await request(srv, { path: '/agent/api/health', headers: { Authorization: 'Bearer secret' } });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.headers['access-control-allow-origin'], undefined, 'wildcard must be dropped with auth');
      const preflight = await request(srv, { method: 'OPTIONS', path: '/agent/api/chat' });
      assert.strictEqual(preflight.status, 204);
      const ui = await request(srv, { path: '/agent?api_key=secret' });
      assert.strictEqual(ui.status, 200);
      assert.ok(ui.body.includes("get('api_key')"));

      const big = '{"sessionId":"' + 'x'.repeat(200) + '"}';
      // The host parses JSON only for application/json requests (as the UI sends).
      const jsonKey = { 'X-API-Key': 'secret', 'Content-Type': 'application/json' };
      const tooLarge = await request(srv, { method: 'POST', path: '/agent/api/clear', body: big, headers: jsonKey });
      assert.strictEqual(tooLarge.status, 413);
      assert.deepStrictEqual(JSON.parse(tooLarge.body), { error: 'request body too large' });
      const wrongMethod = await request(srv, { path: '/agent/api/chat', headers: jsonKey });
      assert.strictEqual(wrongMethod.status, 405);

      // /api/chat: 413 bodies still count against the per-IP budget.
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await request(srv, { method: 'POST', path: '/agent/api/chat', body: big, headers: jsonKey })).status);
      }
      assert.deepStrictEqual(statuses, [413, 413, 429]);
    });

    // Without a host JSON parser the router answers 400 instead of crashing.
    await withExpress((express) => {
      const app = express();
      app.use(createExpressRouter(hardeningConfig()));
      return app;
    }, async (srv) => {
      const res = await request(srv, { method: 'POST', path: '/agent/api/clear', body: '{not json', headers: { 'Content-Type': 'application/json' } });
      assert.strictEqual(res.status, 400);
      assert.deepStrictEqual(JSON.parse(res.body), { error: 'invalid JSON body' });
    });
  });

  // --- Summary ---
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
