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
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {
  AgentConfig, DebugEngine, ChatSession, ToolDefinition, ToolRegistry,
  createHttpHandler, createExpressRouter, setEnabled, isEnabled,
} = require('../src');
const { RequestGuard, RateLimiter, clientIP } = require('../src/middleware');
const runtimeSwitch = require('../src/runtime-switch');
const recorder = require('../src/inspectors/metric-history');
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

  // ==================== Runtime switch ====================
  // Mirrors go-debug-agent's runtime_switch_test.go. The switch is process-wide:
  // every test starts from resetForTest(false) and ends there again.

  // The endpoints that must all disappear when the gate closes, with the status
  // each answers while the agent is open (hardeningConfig: no LLM is reached).
  const agentPaths = [
    { method: 'GET', path: '/agent', open: 200 },
    { method: 'GET', path: '/agent/', open: 200 },
    { method: 'GET', path: '/agent/api/health', open: 200 },
    { method: 'GET', path: '/agent/api/tools', open: 200 },
    { method: 'POST', path: '/agent/api/chat', body: '', open: 400 }, // empty body is rejected before the LLM is used
    { method: 'GET', path: '/agent/api/chat', open: 405 },
    { method: 'OPTIONS', path: '/agent/api/chat', open: 204 },
    { method: 'POST', path: '/agent/api/clear', body: '{}', headers: { 'Content-Type': 'application/json' }, open: 200 },
  ];
  const health = agentPaths[2];

  async function expectStatus(srv, p, want) {
    const res = await request(srv, { method: p.method, path: p.path, body: p.body, headers: p.headers });
    assert.strictEqual(res.status, want, `${p.method} ${p.path} = ${res.status}, want ${want}`);
    return res;
  }

  // Opts in, hands a hardening config to fn, and leaves the switch inert again.
  async function withSwitch(mut, fn) {
    runtimeSwitch.resetForTest(false);
    try {
      return await fn(hardeningConfig((c) => {
        c.runtimeToggle = true;
        if (mut) mut(c);
      }));
    } finally {
      runtimeSwitch.resetForTest(false);
    }
  }

  // The switch logs each state change; keep those lines out of the test output.
  async function quietly(fn) {
    const original = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = original;
    }
  }

  function tempSwitchFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-debug-agent-switch-'));
    return { dir, file: path.join(dir, 'enabled'), remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  test('AgentConfig: runtimeToggle is off by default and read from the environment', () => {
    const env = { DEBUG_AGENT_RUNTIME_TOGGLE: '1', DEBUG_AGENT_ENABLED_FILE: '/etc/myapp/debug-agent.enabled' };
    const saved = {};
    for (const k of Object.keys(env)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    try {
      const cfg = new AgentConfig();
      assert.strictEqual(cfg.runtimeToggle, false);
      assert.strictEqual(cfg.enabledFile, '');
      for (const k of Object.keys(env)) process.env[k] = env[k];
      const fromEnv = AgentConfig.fromEnv();
      assert.strictEqual(fromEnv.runtimeToggle, true);
      assert.strictEqual(fromEnv.enabledFile, '/etc/myapp/debug-agent.enabled');
      const opts = new AgentConfig({ runtimeToggle: false, enabledFile: '/opt/enabled' });
      assert.strictEqual(opts.runtimeToggle, false, 'explicit option wins over env');
      assert.strictEqual(opts.enabledFile, '/opt/enabled');
    } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  await asyncTest('runtime switch: without the opt-in setEnabled reports no effect and every endpoint answers as before', async () => {
    await quietly(async () => {
      runtimeSwitch.resetForTest(false);
      try {
        await withServer(hardeningConfig(), async (srv) => {
          assert.strictEqual(setEnabled(false), false, 'setEnabled reported an effect without runtimeToggle');
          assert.strictEqual(isEnabled(), true, 'agent switched off without the runtimeToggle opt-in');
          for (const p of agentPaths) await expectStatus(srv, p, p.open);
        });
      } finally {
        runtimeSwitch.resetForTest(false);
      }
    });
  });

  await asyncTest('runtime switch: setEnabled closes and opens every endpoint; a closed agent answers 404 where an open one answers 401', async () => {
    await quietly(async () => {
      // An API key is configured: open answers 401 without it, closed must answer 404.
      await withSwitch((c) => (c.apiKey = 'secret'), async (cfg) => {
        await withServer(cfg, async (srv) => {
          assert.strictEqual(isEnabled(), true);
          await expectStatus(srv, health, 401);

          assert.strictEqual(setEnabled(false), true, 'setEnabled(false) had no effect with runtimeToggle');
          assert.strictEqual(isEnabled(), false, 'isEnabled() true after setEnabled(false)');
          for (const p of agentPaths) {
            const res = await expectStatus(srv, p, 404);
            for (const h of Object.keys(res.headers)) {
              assert.ok(!h.startsWith('access-control-'), `${p.method} ${p.path}: CORS header ${h} on a closed agent`);
            }
            assert.ok(!res.body.includes('unauthorized'), `${p.method} ${p.path}: auth challenge on a closed agent`);
          }

          assert.strictEqual(setEnabled(true), true, 'setEnabled(true) had no effect');
          // An open agent with a key answers 401; only the preflight stays free of auth (204).
          for (const p of agentPaths) await expectStatus(srv, p, p.open === 204 ? 204 : 401);
          // Back to the previous statuses with the key.
          for (const p of agentPaths) {
            const res = await request(srv, { method: p.method, path: p.path, body: p.body, headers: { 'X-API-Key': 'secret', ...(p.headers || {}) } });
            assert.strictEqual(res.status, p.open, `${p.method} ${p.path} with the key after reopening = ${res.status}, want ${p.open}`);
          }
        });
      });
    });
  });

  await asyncTest('runtime switch: a hard-off agent (enabled=false) stays off although the file says true', async () => {
    await quietly(async () => {
      const tmp = tempSwitchFile();
      try {
        fs.writeFileSync(tmp.file, 'true\n');
        await withSwitch((c) => {
          c.enabled = false;
          c.enabledFile = tmp.file;
        }, async (cfg) => {
          await withServer(cfg, async (srv) => {
            for (const p of agentPaths) await expectStatus(srv, p, 404);
            assert.strictEqual(setEnabled(true), false, 'a hard-off agent could be switched on from inside the process');
            for (const p of agentPaths) await expectStatus(srv, p, 404);
          });
        });
      } finally {
        tmp.remove();
      }
    });
  });

  await asyncTest('runtime switch: the switch file is the source of truth (initial state, changes, bad content)', async () => {
    await quietly(async () => {
      const tmp = tempSwitchFile();
      const write = (content) => fs.writeFileSync(tmp.file, content);
      try {
        // The file decides the initial state: the agent starts closed.
        write('false\n');
        await withSwitch((c) => (c.enabledFile = tmp.file), async (cfg) => {
          await withServer(cfg, async (srv) => {
            assert.strictEqual(isEnabled(), false, 'agent started open although the switch file said false');
            await expectStatus(srv, health, 404);

            // A changed file opens it again.
            write('on');
            runtimeSwitch.pollSwitchFile();
            assert.strictEqual(isEnabled(), true, 'switch file "on" did not open the gate');
            await expectStatus(srv, health, 200);

            // A programmatic change sticks while the file content stays the same.
            setEnabled(false);
            runtimeSwitch.pollSwitchFile();
            assert.strictEqual(isEnabled(), false, 'an unchanged switch file overrode setEnabled(false)');
            await expectStatus(srv, health, 404);

            // Empty and unparsable files keep the last state (and its content).
            for (const content of ['', 'maybe', '  ', 'enabled maybe']) {
              write(content);
              runtimeSwitch.pollSwitchFile();
              assert.strictEqual(isEnabled(), false, `switch file ${JSON.stringify(content)} (state was closed) opened the gate`);
            }
            // A removed file keeps the last state.
            fs.rmSync(tmp.file);
            runtimeSwitch.pollSwitchFile();
            assert.strictEqual(isEnabled(), false, 'a removed switch file opened the gate');

            // Every spelling is accepted, trimmed and case-insensitive.
            for (const [content, want] of [['  TRUE \n', true], ['No', false], ['1', true], ['0', false], ['Disabled', false], ['YES', true]]) {
              write(content);
              runtimeSwitch.pollSwitchFile();
              assert.strictEqual(isEnabled(), want, `switch file ${JSON.stringify(content)}: isEnabled = ${isEnabled()}, want ${want}`);
            }
            await expectStatus(srv, health, 200);
          });
        });
      } finally {
        tmp.remove();
      }
    });
  });

  await asyncTest('runtime switch: no file at start-up means open; the poller notices a change within ~3 s', async () => {
    await quietly(async () => {
      const tmp = tempSwitchFile();
      try {
        // The operator asked for a toggle, not for "off": no file yet means open.
        await withSwitch((c) => (c.enabledFile = tmp.file), async (cfg) => {
          const srv = await startServer(cfg);
          try {
            assert.strictEqual(isEnabled(), true, 'agent started closed with a switch file that does not exist yet');
            await expectStatus(srv, health, 200);

            const waitFor = async (pred, what) => {
              const deadline = Date.now() + 3000;
              while (!pred()) {
                if (Date.now() > deadline) assert.fail(`the poller did not notice ${what} within 3 s`);
                await new Promise((r) => setTimeout(r, 20));
              }
            };
            fs.writeFileSync(tmp.file, 'off\n');
            await waitFor(() => !isEnabled(), 'the switch file turning the agent off');
            await expectStatus(srv, health, 404);

            fs.writeFileSync(tmp.file, 'yes\n');
            await waitFor(() => isEnabled(), 'the switch file turning the agent back on');
            await expectStatus(srv, health, 200);
          } finally {
            await srv.close();
          }
        });
      } finally {
        tmp.remove();
      }
    });
  });

  test('runtime switch: the flight recorder takes no sample while closed and resumes when open', () => {
    const original = console.error;
    console.error = () => {};
    const tmp = tempSwitchFile();
    runtimeSwitch.resetForTest(false);
    let calls = 0;
    try {
      recorder.markNotStarted();
      recorder.setCollector(() => {
        calls++;
        return { ts: calls };
      });

      // Mounted while the file says false: the recorder's "first sample at start" is skipped.
      // The engine is shared per process (already created by the tests above),
      // so replay what a mount does, in its order: configure, then the engine.
      fs.writeFileSync(tmp.file, 'false\n');
      const cfg = hardeningConfig((c) => {
        c.runtimeToggle = true;
        c.enabledFile = tmp.file;
      });
      runtimeSwitch.configureRuntimeSwitch(cfg);
      new DebugEngine(cfg);
      assert.strictEqual(isEnabled(), false, 'agent started open although the switch file said false');
      assert.strictEqual(recorder.samplerStarted(), true, 'the recorder was not started');
      recorder.sampleMetrics();
      recorder.sampleMetrics();
      assert.strictEqual(calls, 0, `the collector ran ${calls} time(s) while the switch was closed`);
      assert.strictEqual(recorder.historySnapshot().samples.length, 0, 'a sample was recorded while the switch was closed');

      assert.strictEqual(setEnabled(true), true);
      recorder.sampleMetrics();
      assert.strictEqual(calls, 1, `the collector ran ${calls} time(s) after the switch reopened, want 1`);

      // Pausing keeps the retained history for when the gate reopens.
      setEnabled(false);
      recorder.sampleMetrics();
      assert.strictEqual(recorder.historySnapshot().samples.length, 1, 'the retained history changed while closed');
      setEnabled(true);
      recorder.sampleMetrics();
      assert.strictEqual(recorder.historySnapshot().samples.length, 2, 'sampling did not resume after the switch reopened');
    } finally {
      recorder.setCollector(recorder.collectMetricSample);
      runtimeSwitch.resetForTest(false);
      tmp.remove();
      console.error = original;
    }
  });

  // --- The gate in every framework adapter: closed = the HOST answers the 404 ---

  let fastifyAvailable = true;
  try {
    require('fastify');
  } catch (e) {
    fastifyAvailable = false;
  }
  let koaAvailable = true;
  try {
    require('koa');
  } catch (e) {
    koaAvailable = false;
  }

  async function withKoa(buildApp, fn) {
    const Koa = require('koa');
    const server = http.createServer(buildApp(new Koa()).callback());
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

  async function withFastify(buildApp, fn) {
    const fastify = require('fastify');
    const app = fastify();
    buildApp(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      return await fn({ server: app.server });
    } finally {
      await app.close();
    }
  }

  const HOST_NOT_FOUND = { error: 'host not found' };
  const adapters = [
    {
      name: 'Express router',
      available: () => expressAvailable, missing: 'express',
      start: (cfg, fn) => withExpress((express) => {
        const app = express();
        app.use(express.json());
        app.use(createExpressRouter(cfg));
        // The host's own catch-all: what a closed agent must fall through to.
        app.use((req, res) => res.status(404).json(HOST_NOT_FOUND));
        return app;
      }, fn),
    },
    {
      name: 'Fastify plugin',
      available: () => fastifyAvailable, missing: 'fastify',
      start: (cfg, fn) => withFastify((app) => {
        app.register(require('../src/middleware').createFastifyPlugin(cfg));
        app.setNotFoundHandler((req, reply) => reply.code(404).send(HOST_NOT_FOUND));
      }, fn),
    },
    {
      name: 'Koa middleware',
      available: () => koaAvailable, missing: 'koa',
      start: (cfg, fn) => withKoa((app) => {
        app.use(require('../src/middleware').createKoaMiddleware(cfg));
        app.use(async (ctx) => {
          ctx.status = 404;
          ctx.body = HOST_NOT_FOUND;
        });
        return app;
      }, fn),
    },
  ];
  // /api/chat stays with the raw handler above: its POST needs the raw body
  // limit to answer 400 without an LLM (the adapters pre-parse through the
  // host), and Fastify answers GET/OPTIONS on a POST-only route from its
  // not-found handler before the plugin's hook runs - not an agent entry point.
  const adapterPaths = agentPaths.filter((p) => !p.path.endsWith('/chat'));

  for (const adapter of adapters) {
    await asyncTest(`runtime switch: ${adapter.name} falls through to the host's 404 while closed`, async () => {
      if (!adapter.available()) return console.log(`    (skipped: ${adapter.missing} not installed)`);
      await quietly(async () => {
        await withSwitch(null, (cfg) => adapter.start(cfg, async (srv) => {
          for (const p of adapterPaths) await expectStatus(srv, p, p.open);

          assert.strictEqual(setEnabled(false), true);
          for (const p of adapterPaths) {
            const res = await expectStatus(srv, p, 404);
            assert.deepStrictEqual(JSON.parse(res.body), HOST_NOT_FOUND, `${p.method} ${p.path} was not answered by the host`);
            for (const h of Object.keys(res.headers)) {
              assert.ok(!h.startsWith('access-control-'), `${p.method} ${p.path}: CORS header ${h} on a closed agent`);
            }
          }

          assert.strictEqual(setEnabled(true), true);
          for (const p of adapterPaths) await expectStatus(srv, p, p.open);
        }));
      });
    });
  }

  // --- Summary ---
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
