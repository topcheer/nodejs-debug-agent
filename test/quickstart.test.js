'use strict';

/**
 * Quick-start regression tests for nodejs-debug-agent.
 *
 * Every case here reproduces a defect found by following the README in empty
 * projects with a real browser:
 *   - the served chat page was dead (inline script had a SyntaxError)
 *   - identifiers such as get_build_info were rendered as emphasis
 *   - SSE frames were not terminated by a blank line (a browser shows nothing)
 *   - the first content event was the literal text "null"
 *   - Fastify served the UI as text/plain and 404 on /agent/
 *   - Koa's one-line integration could not chat without a body parser
 *   - requiring the package swallowed uncaught errors (process stayed alive)
 *   - ToolRegistry / ToolDefinition were declared in index.d.ts but not exported
 *
 * No real LLM: chat runs against a local stub server. Framework tests need the
 * dev dependencies (express, fastify, koa); CI installs them.
 *
 * Run: node test/quickstart.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const {
  AgentConfig, ToolRegistry, ToolDefinition,
  createExpressRouter, createFastifyPlugin, createKoaMiddleware,
} = require('../src');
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

const servers = new Set();

function listen(server) {
  servers.add(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        async close() {
          servers.delete(server);
          server.closeAllConnections && server.closeAllConnections();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function request(port, { method = 'GET', path: p = '/', body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---------- local stub for an OpenAI-compatible streaming endpoint ----------

// Turn 1 (no tool result yet): a tool_call for a tool taken from the request.
// Turn 2: the final text. The first delta carries content: null like real
// providers do when a tool call starts.
function startLlmStub() {
  const log = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const messages = payload.messages || [];
      const hasToolResult = messages.some((m) => m.role === 'tool');
      const tools = (payload.tools || []).map((t) => t.function && t.function.name).filter(Boolean);
      const tool = tools.find((n) => /build_info/.test(n)) || tools[0];
      log.push({ hasToolResult, tool, model: payload.model });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({
        id: 'stub', object: 'chat.completion.chunk', created: 1, model: 'stub',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`);
      if (hasToolResult) {
        send({ role: 'assistant', content: 'stub-ok: used ' + tool });
        send({}, 'stop');
      } else {
        send({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: tool, arguments: '' } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] });
        send({}, 'tool_calls');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return listen(server).then((srv) => ({ ...srv, log }));
}

// Splits a text/event-stream body the strict way: a frame ends at a blank line.
function parseFrames(raw) {
  return raw.split('\n\n').map((f) => f.trim()).filter(Boolean).map((frame) => {
    const event = (frame.match(/^event: (.*)$/m) || [])[1] || '';
    const data = (frame.match(/^data: (.*)$/m) || [])[1] || '';
    return { event, data };
  });
}

function agentConfig(port) {
  return new AgentConfig({
    apiKey: '',
    rateLimitPerMinute: 0,
    llm: { apiKey: 'stub-key', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'stub-model', maxToolRounds: 3, maxRetries: 0 },
  });
}

const CHAT_BODY = JSON.stringify({ message: 'What is the build info of this process?' });

async function main() {
  console.log('\n  Running nodejs-debug-agent quick-start tests\n');

  // ==================== Chat page ====================
  const html = render('/agent');
  // Built from a string: a regex *literal* containing "</script>" followed by
  // " || " trips the lexer on Node 26 ("Invalid regular expression: missing /").
  const script = (html.match(new RegExp('<script>([\\s\\S]*?)</script>')) || [])[1] || '';

  test('the inline script of the served chat page compiles', () => {
    assert.ok(script.length > 1000, 'inline script missing');
    assert.doesNotThrow(() => new vm.Script(script), 'served script has a syntax error');
  });

  const page = { BT: String.fromCharCode(96) };
  vm.createContext(page);
  vm.runInContext(script.match(/function escapeHtml\(text\) \{[\s\S]*?\n\}/)[0], page);
  vm.runInContext(script.match(/function renderInline\(text\) \{[\s\S]*?\n  return t;\n\}/)[0], page);

  test('identifiers with underscores are not rendered as emphasis', () => {
    assert.strictEqual(page.renderInline('used get_build_info (mock)'), 'used get_build_info (mock)');
    assert.strictEqual(page.renderInline('heap_used=1, gc_count=2'), 'heap_used=1, gc_count=2');
    assert.strictEqual(page.renderInline('MAX_SIZE=10'), 'MAX_SIZE=10');
  });

  test('dunder names stay whole and ordinary markdown still works', () => {
    assert.strictEqual(page.renderInline('see __init__.py'), 'see <code>__init__</code>.py');
    assert.strictEqual(page.renderInline('this is _italic_'), 'this is <em>italic</em>');
    assert.strictEqual(page.renderInline('**bold** and *em*'), '<strong>bold</strong> and <em>em</em>');
    assert.strictEqual(page.renderInline('`get_build_info`'), '<code>get_build_info</code>');
  });

  // ==================== SSE through the real path ====================
  const stub = await startLlmStub();
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use(createExpressRouter(agentConfig(stub.port)));
  const expressSrv = await listen(http.createServer(app));

  await asyncTest('every SSE frame ends with a blank line and parses strictly', async () => {
    const res = await request(expressSrv.port, { method: 'POST', path: '/agent/api/chat', body: CHAT_BODY,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(CHAT_BODY) } });
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['content-type'].startsWith('text/event-stream'));
    const frames = parseFrames(res.body);
    const events = frames.map((f) => f.event);
    assert.deepStrictEqual(events, ['tool_start', 'tool_result', 'content', 'done']);
    assert.strictEqual(frames[0].data, 'get_build_info');
    assert.ok(frames[1].data.startsWith('get_build_info: {'), 'tool result should carry real data');
    assert.strictEqual(JSON.parse(frames[2].data), 'stub-ok: used get_build_info');
    // The stub sends content: null first; it must not reach the client.
    assert.ok(!res.body.includes('data: null'), 'null content was forwarded');
    assert.strictEqual(stub.log.length, 2, 'expected one tool-call turn and one final turn');
    assert.strictEqual(stub.log[0].model, 'stub-model');
  });

  await asyncTest('the Express UI answers with and without the trailing slash', async () => {
    for (const p of ['/agent', '/agent/']) {
      const res = await request(expressSrv.port, { path: p });
      assert.strictEqual(res.status, 200, p);
      assert.ok(res.headers['content-type'].startsWith('text/html'), p);
    }
  });
  await expressSrv.close();

  // ==================== Fastify ====================
  await asyncTest('Fastify: the UI is text/html on /agent and /agent/, chat streams', async () => {
    const fastify = require('fastify')();
    await fastify.register(createFastifyPlugin(agentConfig(stub.port)));
    for (const url of ['/agent', '/agent/']) {
      const res = await fastify.inject({ method: 'GET', url });
      assert.strictEqual(res.statusCode, 200, url);
      assert.ok(String(res.headers['content-type']).startsWith('text/html'), `${url}: ${res.headers['content-type']}`);
      assert.ok(res.body.includes('<!DOCTYPE html>'));
    }
    const chat = await fastify.inject({ method: 'POST', url: '/agent/api/chat', payload: { message: 'hi' } });
    assert.strictEqual(chat.statusCode, 200);
    assert.deepStrictEqual(parseFrames(chat.body).map((f) => f.event), ['tool_start', 'tool_result', 'content', 'done']);
    await fastify.close();
  });

  // ==================== Koa ====================
  await asyncTest('Koa: the one-line integration chats without a body parser', async () => {
    const koa = require('koa');
    const app = new koa();
    app.use(createKoaMiddleware(agentConfig(stub.port)));
    const srv = await listen(http.createServer(app.callback()));

    for (const p of ['/agent', '/agent/']) {
      const res = await request(srv.port, { path: p });
      assert.strictEqual(res.status, 200, p);
      assert.ok(res.headers['content-type'].startsWith('text/html'), p);
    }
    const chat = await request(srv.port, { method: 'POST', path: '/agent/api/chat', body: CHAT_BODY,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(CHAT_BODY) } });
    assert.strictEqual(chat.status, 200, chat.body);
    assert.deepStrictEqual(parseFrames(chat.body).map((f) => f.event), ['tool_start', 'tool_result', 'content', 'done']);

    const bad = await request(srv.port, { method: 'POST', path: '/agent/api/chat', body: 'not json',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '8' } });
    assert.strictEqual(bad.status, 400);
    await srv.close();
  });
  await stub.close();

  // ==================== The page's own SSE parser ====================
  // Runs the real sendMessage() taken from the served page against a simulated
  // network stream. chunkSize splits the bytes arbitrarily, so frames arrive in
  // pieces or several at a time. This is where the dead UI was hiding: a syntax
  // error in this script and a parser that only dispatched on blank lines.
  function runPageParser(rawStream, chunkSize) {
    const fn = script.match(/async function sendMessage\(\) \{[\s\S]*?\n\}/)[0];
    const calls = [];
    const encoder = new TextEncoder();
    const ctx = {
      TextDecoder, JSON, AbortController,
      input: { value: 'What is the build info?', style: {}, focus: () => {} },
      sendBtn: {},
      sessionId: 'session-test', isStreaming: false, currentAbortController: null, BASE_PATH: '/agent',
      setSendState: () => {},
      agentHeaders: () => ({}),
      addUserMessage: (t) => calls.push(['user', t]),
      startAgentStreaming: () => calls.push(['stream-start']),
      resetToolBadges: () => {},
      addToolBadge: (n) => { calls.push(['tool_start', n]); return { name: n }; },
      completeToolBadge: (_badge, n, ok) => calls.push(['tool_result', n, ok]),
      appendContentChunk: (c) => calls.push(['content', c]),
      finalizeAgentContent: () => calls.push(['finalize']),
      addError: (m) => calls.push(['error', m]),
      addSystemNotice: (m) => calls.push(['notice', m]),
      fetch: async () => ({
        ok: true,
        body: {
          getReader: () => {
            let offset = 0;
            return {
              read: async () => {
                if (offset >= rawStream.length) return { done: true };
                const value = encoder.encode(rawStream.slice(offset, offset + chunkSize));
                offset += chunkSize;
                return { done: false, value };
              },
            };
          },
        },
      }),
    };
    vm.createContext(ctx);
    vm.runInContext(fn + '\nthis.__send = sendMessage;', ctx);
    return ctx.__send().then(() => calls);
  }

  const FRAMES = [
    ['tool_start', 'get_build_info'],
    ['tool_result', 'get_build_info: {"ok":true}'],
    ['content', '"hello "'],
    ['content', '"world"'],
    ['done', ''],
  ];
  const withBlankLines = FRAMES.map(([e, d]) => `event: ${e}\ndata: ${d}\n\n`).join('');
  const withoutBlankLines = FRAMES.map(([e, d]) => `event: ${e}\ndata: ${d}\n`).join('');
  const EXPECTED_CALLS = [
    ['user', 'What is the build info?'],
    ['stream-start'],
    ['tool_start', 'get_build_info'],
    ['tool_result', 'get_build_info', true],
    ['content', 'hello '],
    ['content', 'world'],
    ['finalize'],
  ];

  for (const [label, stream, size] of [
    ['spec-compliant frames, one byte per read', withBlankLines, 1],
    ['spec-compliant frames, 7 bytes per read', withBlankLines, 7],
    ['frames without the blank line, whole stream at once', withoutBlankLines, 100000],
    ['frames without the blank line, one byte per read', withoutBlankLines, 1],
  ]) {
    await asyncTest(`page parser renders the stream: ${label}`, async () => {
      assert.deepStrictEqual(await runPageParser(stream, size), EXPECTED_CALLS);
    });
  }

  await asyncTest('page parser flushes the pending event when the stream ends without a blank line', async () => {
    const calls = await runPageParser('event: content\ndata: "tail"', 3);
    assert.deepStrictEqual(calls.filter((c) => c[0] === 'content'), [['content', 'tail']]);
    assert.deepStrictEqual(calls.filter((c) => c[0] === 'error'), []);
  });

  await asyncTest('page parser surfaces an error event', async () => {
    const calls = await runPageParser('event: error\ndata: LLM API error: 401\n\n', 5);
    assert.deepStrictEqual(calls.filter((c) => c[0] === 'error'), [['error', 'LLM API error: 401']]);
  });

  // ==================== Public exports ====================
  test('ToolRegistry and ToolDefinition are exported at runtime (as declared in index.d.ts)', () => {
    assert.strictEqual(typeof ToolRegistry, 'function');
    assert.strictEqual(typeof ToolDefinition, 'function');
    const reg = new ToolRegistry();
    reg.register(new ToolDefinition('stub_tool', 'returns ok', async () => ({ ok: 1 })));
    return reg.execute('stub_tool', {}).then((r) => assert.deepStrictEqual(r, { ok: 1 }));
  });

  // ==================== Error tracking keeps Node's crash semantics ====================
  const srcIndex = path.resolve(__dirname, '..', 'src', 'index.js');
  const cases = [
    {
      name: 'an unhandled rejection without an application handler still crashes the process',
      code: `require(${JSON.stringify(srcIndex)}); Promise.reject(new Error('boom-rejection')); setTimeout(() => console.log('STILL ALIVE'), 300);`,
      check: (r) => { assert.notStrictEqual(r.status, 0, 'process stayed alive'); assert.ok(String(r.stderr).includes('boom-rejection')); },
    },
    {
      name: 'an uncaught exception still crashes the process',
      code: `require(${JSON.stringify(srcIndex)}); setTimeout(() => { throw new Error('boom-uncaught'); }, 50); setTimeout(() => console.log('STILL ALIVE'), 400);`,
      check: (r) => { assert.notStrictEqual(r.status, 0, 'process stayed alive'); assert.ok(String(r.stderr).includes('boom-uncaught')); },
    },
    {
      name: 'an application unhandledRejection handler stays in charge',
      code: `require(${JSON.stringify(srcIndex)}); process.on('unhandledRejection', (e) => console.log('APP HANDLER ' + e.message)); Promise.reject(new Error('boom-app')); setTimeout(() => console.log('STILL ALIVE BY APP CHOICE'), 300);`,
      check: (r) => { assert.strictEqual(r.status, 0, String(r.stderr)); assert.ok(String(r.stdout).includes('APP HANDLER boom-app')); assert.ok(String(r.stdout).includes('STILL ALIVE BY APP CHOICE')); },
    },
  ];
  for (const c of cases) {
    await asyncTest(c.name, async () => {
      const r = spawnSync(process.execPath, ['-e', c.code], { encoding: 'utf8', timeout: 20000 });
      assert.ok(!r.error, String(r.error));
      c.check(r);
    });
  }

  // --- Summary ---
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error('Test runner error:', e);
  for (const s of servers) s.close();
  process.exit(1);
});
