'use strict';

/**
 * M8 step 1 regression tests for nodejs-debug-agent (docs/design/m8-rules.md, S1/S2/R).
 *
 * Item numbers follow the plan's "调研得出、尚未复核的条目" list for Node:
 *   1a  blocking: get_installed_packages scans node_modules synchronously
 *   1b  blocking: get_runtime_version require()s packages into the host process
 *       and reads package.json files synchronously
 *   1c  blocking: get_fd_info runs `ulimit` through execSync
 *   1d  blocking: the runtime-switch poller reads the switch file synchronously every second
 *   2   WebSocket echo after registerWSServer - does not hold (hardening.test.js covers it)
 *   3   four framework adapters - conclusion only (report)
 *   R   redactor speed on long strings (rule R)
 *
 * Run: node test/m8-step1.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const { registry } = require('../src');
const runtimeSwitch = require('../src/runtime-switch');
const { redactValue } = require('../src/redactor');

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

/** Counts synchronous fs calls made through the shared fs module while `fn` runs. */
async function countSyncFsCalls(fn) {
  const names = ['readdirSync', 'readFileSync', 'existsSync', 'statSync', 'lstatSync', 'accessSync', 'openSync'];
  const originals = {};
  const calls = [];
  for (const name of names) {
    originals[name] = fs[name];
    fs[name] = function (...args) {
      calls.push(name);
      return originals[name].apply(this, args);
    };
  }
  try {
    const result = await fn();
    return { result, calls };
  } finally {
    for (const name of names) fs[name] = originals[name];
  }
}

function tempFile(content) {
  const file = path.join(os.tmpdir(), `m8-step1-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(file, content);
  return { file, remove: () => { try { fs.rmSync(file); } catch (e) {} } };
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M8 step 1 tests\n');

  // ==================== Item 1: blocking calls ====================

  await test('M8 item 1a: get_installed_packages scans node_modules without synchronous fs calls on the event loop', async () => {
    const { result, calls } = await countSyncFsCalls(() => registry.execute('get_installed_packages', {}));
    assert.deepStrictEqual(calls, [], `synchronous fs calls during get_installed_packages: ${calls.join(', ')}`);
    assert.strictEqual(typeof result.total, 'number');
    assert.ok(Array.isArray(result.packages), 'packages must stay an array');
    assert.ok(result.total > 0, 'no packages found in node_modules');
    assert.ok(result.packages.length <= result.total);
    for (const p of result.packages.slice(0, 5)) {
      assert.strictEqual(typeof p.name, 'string');
      assert.ok('version' in p, `${p.name} has no version key`);
    }
    // The prefix filter and the sort stay as they were.
    const filtered = await registry.execute('get_installed_packages', { prefix: 'express' });
    assert.ok(filtered.packages.length >= 1, 'express should be installed (dev dependency)');
    assert.ok(filtered.packages.every((p) => p.name.toLowerCase().includes('express')));
    const names = result.packages.map((p) => p.name);
    assert.deepStrictEqual(names, [...names].sort((a, b) => a.localeCompare(b)), 'packages must stay sorted by name');
  });

  await test('M8 item 1b: get_runtime_version neither loads packages into the process nor reads package.json synchronously', async () => {
    const cacheBefore = Object.keys(require.cache).length;
    const { result, calls } = await countSyncFsCalls(() => registry.execute('get_runtime_version', {}));
    const cacheAfter = Object.keys(require.cache).length;
    assert.strictEqual(cacheAfter, cacheBefore,
      `get_runtime_version loaded ${cacheAfter - cacheBefore} modules into the host process`);
    assert.deepStrictEqual(calls, [], `synchronous fs calls during get_runtime_version: ${calls.join(', ')}`);
    assert.strictEqual(typeof result.package_count, 'number');
    assert.ok(result.packages && typeof result.packages === 'object');

    // A package the host has really loaded is still reported as loaded, with its version,
    // without the tool loading anything new.
    require('express');
    const expressBefore = Object.keys(require.cache).length;
    const res2 = await registry.execute('get_runtime_version', { packages: 'express,koa' });
    assert.strictEqual(Object.keys(require.cache).length, expressBefore, 'the tool loaded modules while inspecting');
    assert.strictEqual(res2.packages.express.loaded_in_memory, true, 'express is loaded by this test');
    assert.strictEqual(typeof res2.packages.express.installed, 'string');
    assert.strictEqual(res2.packages.koa.loaded_in_memory, false, 'koa is not loaded by this test');
  });

  await test('M8 item 1c: get_fd_info reads the open-files limits without a synchronous child process', async () => {
    const childProcess = require('child_process');
    const original = childProcess.execSync;
    let execSyncCalls = 0;
    childProcess.execSync = function (...args) {
      execSyncCalls++;
      return original.apply(this, args);
    };
    try {
      const res = await registry.execute('get_fd_info', {});
      assert.strictEqual(execSyncCalls, 0, 'get_fd_info ran execSync');
      if (process.platform === 'linux' || process.platform === 'darwin') {
        assert.strictEqual(typeof res.soft_limit, 'number', `soft_limit should be a number, got ${JSON.stringify(res.soft_limit)}`);
        // "unlimited" was and is reported as null (not a finite number).
        assert.ok(res.hard_limit === null || typeof res.hard_limit === 'number', `hard_limit should be a number or null, got ${JSON.stringify(res.hard_limit)}`);
        if (res.hard_limit !== null) assert.ok(res.hard_limit >= res.soft_limit, 'hard limit below soft limit');
      }
    } finally {
      childProcess.execSync = original;
    }
  });

  await test('M8 item 1d: the runtime-switch poller reads the switch file without a synchronous read on the event loop', async () => {
    const tmp = tempFile('false\n');
    runtimeSwitch.resetForTest(false);
    try {
      // The initial state is read once at mount time (unchanged, one-shot).
      runtimeSwitch.configureRuntimeSwitch({ runtimeToggle: true, enabledFile: tmp.file });
      assert.strictEqual(runtimeSwitch.isEnabled(), false, 'switch file "false" must close the gate at mount');

      fs.writeFileSync(tmp.file, 'true\n');
      const { calls } = await countSyncFsCalls(async () => {
        await runtimeSwitch.pollSwitchFile();
      });
      assert.deepStrictEqual(calls, [], `synchronous fs calls during pollSwitchFile: ${calls.join(', ')}`);
      assert.strictEqual(runtimeSwitch.isEnabled(), true, 'switch file "true" did not open the gate');

      // Bad content and a missing file still keep the last state.
      fs.writeFileSync(tmp.file, 'maybe\n');
      await runtimeSwitch.pollSwitchFile();
      assert.strictEqual(runtimeSwitch.isEnabled(), true, 'unparsable content changed the state');
      fs.rmSync(tmp.file);
      await runtimeSwitch.pollSwitchFile();
      assert.strictEqual(runtimeSwitch.isEnabled(), true, 'a removed file changed the state');
      fs.writeFileSync(tmp.file, 'off\n');
      await runtimeSwitch.pollSwitchFile();
      assert.strictEqual(runtimeSwitch.isEnabled(), false, 'switch file "off" did not close the gate');
      // pollSwitchFile is awaitable (a Promise), so callers can rely on the read having landed.
      const again = runtimeSwitch.pollSwitchFile();
      assert.ok(again && typeof again.then === 'function', 'pollSwitchFile must return a Promise');
      await again;
    } finally {
      runtimeSwitch.resetForTest(false);
      tmp.remove();
    }
  });

  // ==================== R: redactor speed on long strings ====================

  await test('M8 R: redaction of long strings stays within the bar (every case <= 200 ms, L2 <= 5 x L1)', async () => {
    const rows = [];
    for (let i = 0; i < 2000; i++) rows.push({ id: i, p: 'x'.repeat(100) });
    const cases = {
      L1: { pad: 'x'.repeat(15000) },
      L2: { pad: 'x'.repeat(50000) },
      L3: { pad: 'eyJhbGciOiJIUzI1NiJ9.' + 'AbCdEfGh12'.repeat(1500) + '.' + 'Zx9Yy8Xx7Ww6'.repeat(12) },
      A: rows,
    };
    const times = {};
    for (const [name, input] of Object.entries(cases)) {
      redactValue(input); // warm-up
      const runs = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        redactValue(input);
        runs.push(performance.now() - start);
      }
      runs.sort((a, b) => a - b);
      times[name] = +runs[Math.floor(runs.length / 2)].toFixed(2); // median of 5
    }
    for (const [name, ms] of Object.entries(times)) {
      assert.ok(ms <= 200, `${name} took ${ms} ms (bar: 200 ms)`);
    }
    const ratio = times.L2 / times.L1;
    assert.ok(ratio <= 5, `L2 took ${ratio.toFixed(2)} x L1 (${times.L2} ms vs ${times.L1} ms; bar: 5 x)`);
    console.log(`    L1 ${times.L1} ms, L2 ${times.L2} ms, L3 ${times.L3} ms, A ${times.A} ms, L2/L1 ${ratio.toFixed(2)}`);
  });

  await test('M8 R: URL userinfo redaction keeps its mask on every edge case after the linear rewrite', () => {
    const R = '[REDACTED]';
    const cases = [
      ['postgres://user:pass@host:5432/db', `postgres://${R}@host:5432/db`],
      ['https://alice:secret@example.com/x?y=1', `https://${R}@example.com/x?y=1`],
      ['redis://:pwd@h', `redis://${R}@h`],
      ['mongodb+srv://a:b@c', `mongodb+srv://${R}@c`],
      ['ftp://user:pw@h', `ftp://${R}@h`],
      ['1abcd://u:p@h', `1abcd://${R}@h`],
      ['a://u:p@h b://v:q@i', `a://${R}@h b://${R}@i`],
      ['a1+b-c.d://u:p@h', `a1+b-c.d://${R}@h`],
      ['see http://u:p@a and https://v:q@b end', `see http://${R}@a and https://${R}@b end`],
      ['amqp://user:pa%ss@h/v', `amqp://${R}@h/v`],
      // No userinfo: untouched.
      ['http://host/noauth', 'http://host/noauth'],
      ['a://u@h', 'a://u@h'],
      ['a:/u:p@h', 'a:/u:p@h'],
      ['://u:p@h', '://u:p@h'],
      // A scheme longer than any bound still redacts (no length cap introduced).
      ['x'.repeat(200) + '://u:p@h', 'x'.repeat(200) + `://${R}@h`],
      ['http://' + 'u'.repeat(3000) + ':p@h', `http://${R}@h`],
    ];
    for (const [input, expected] of cases) {
      assert.strictEqual(redactValue(input), expected, input.slice(0, 60));
    }
    // Long strings with no userinfo stay verbatim (identity preserved).
    const plain = 'x'.repeat(50000);
    assert.strictEqual(redactValue(plain), plain);
  });

  // ==================== Item 4 (leader's addition): injected signal parameters in tool schemas ====================

  await test('M8 item 4: the 13 affected tools carry neither signal, parentSignal nor _args, and keep every real parameter', async () => {
    // Real parameter tables as shipped minus the injected names (pinned from v0.15.0's schemas).
    const expected = {
      get_bull_queue_stats: [['queue_name'], []],
      get_bull_queues: [[], []],
      get_event_loop_blocked: [['duration'], []],
      get_health_detail: [['component_name'], ['component_name']],
      get_health_status: [[], []],
      get_migration_history: [[], []],
      get_migration_status: [[], []],
      get_pending_migrations: [[], []],
      get_redis_db_size: [['client_name'], []],
      get_redis_info: [['client_name', 'section'], []],
      get_redis_latency: [['client_name', 'samples'], []],
      test_endpoint: [['method', 'path', 'headers', 'body'], ['path']],
      batch_test_endpoints: [['tests'], ['tests']],
    };
    const injected = ['signal', 'parentSignal', '_args'];
    const schemas = registry.allSchemas();
    for (const [name, [props, required]] of Object.entries(expected)) {
      const schema = schemas.find((s) => s.function.name === name);
      assert.ok(schema, `${name} is not offered`);
      const { properties, required: req } = schema.function.parameters;
      for (const bad of injected) {
        assert.ok(!(bad in properties), `${name}: "${bad}" is exposed as a model parameter`);
        assert.ok(!req.includes(bad), `${name}: "${bad}" is required from the model`);
      }
      assert.deepStrictEqual(Object.keys(properties).sort(), [...props].sort(), `${name}: property set changed`);
      assert.deepStrictEqual([...req].sort(), [...required].sort(), `${name}: required set changed`);
    }
  });

  await test('M8 item 4: no offered tool exposes an injected handler parameter (signal, parentSignal, _args)', () => {
    const offenders = [];
    for (const schema of registry.allSchemas()) {
      const { properties, required } = schema.function.parameters;
      for (const bad of ['signal', 'parentSignal', '_args']) {
        if (bad in properties || required.includes(bad)) offenders.push(`${schema.function.name}:${bad}`);
      }
    }
    assert.deepStrictEqual(offenders, [], `injected parameters offered to the model: ${offenders.join(', ')}`);
  });

  await test('M8 item 4 (rule): only the first handler parameter\'s destructuring becomes model parameters', () => {
    const { ToolDefinition } = require('../src/tool-registry');
    const cases = [
      // [handler, declared params, expected properties, expected required]
      [({ a, b = 1 }, injected, extra) => {}, {}, ['a', 'b'], ['a']],
      [(args, injected) => {}, {}, [], []],
      [(_args, signal) => {}, {}, [], []],
      [(ctx) => {}, {}, [], []],
      [({ 'x-y': z, ...rest }, s) => {}, {}, ['x-y'], ['x-y']],
      [({ a = { b: 1, c: 2 } }, s) => {}, {}, ['a'], []],
      [({ limit = 10, min_duration_ms } = {}, s) => {}, {}, ['limit', 'min_duration_ms'], ['min_duration_ms']],
      [(x = foo(1, 2), s) => {}, {}, [], []],
      [function named({ q }, signal) {}, { q: { type: 'string', required: false } }, ['q'], []],
      [({ q }, signal) => {}, { q: { type: 'integer', description: 'declared' } }, ['q'], ['q']],
    ];
    const registered = [];
    try {
      cases.forEach(([func, params], i) => {
        const name = `m8_item4_probe_${i}`;
        registry.register(new ToolDefinition(name, 'probe', func, params));
        registered.push(name);
      });
      cases.forEach(([func, params, wantProps, wantRequired], i) => {
        const schema = registry.get(`m8_item4_probe_${i}`).schema();
        assert.deepStrictEqual(Object.keys(schema.function.parameters.properties).sort(), [...wantProps].sort(), `case ${i}: properties`);
        assert.deepStrictEqual([...schema.function.parameters.required].sort(), [...wantRequired].sort(), `case ${i}: required`);
      });
    } finally {
      for (const name of registered) registry.tools.delete(name);
    }
  });

  // ==================== Item 5 (leader's addition): multi-byte characters cut across TCP writes ====================

  const http = require('http');
  const { LLMClient } = require('../src/llm-client');

  /** Serves `writes` (Buffers) in order with a pause between them, so each arrives as its own 'data' event. */
  function startSplitServer(writes, { status = 200, type = 'text/event-stream' } = {}) {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(status, { 'Content-Type': type });
          writes.reduce(
            (p, chunk) => p.then(() => new Promise((r) => setTimeout(r, 20))).then(() => { res.write(chunk); }),
            Promise.resolve(),
          ).then(() => res.end());
        });
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
  }

  const sse = (delta, finish = undefined) => `data: ${JSON.stringify({
    id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm',
    choices: [{ index: 0, delta, finish_reason: finish === undefined ? null : finish }],
  })}\n\n`;

  await test('M8 item 5: a data line cut inside a multi-byte character decodes to the original text (streaming path)', async () => {
    const text = 'before-\u20ac-after \u4e2d\u6587 \u2713';
    const tail = 'tail-\u4e2d';
    const line1 = Buffer.from(sse({ role: 'assistant', content: text }), 'utf8');
    const line2 = Buffer.from(sse({ content: tail }, 'stop'), 'utf8');
    const done = Buffer.from('data: [DONE]\n\n', 'utf8');
    // Cuts: one byte into the euro sign (E2 82 AC), one byte into 中 (E4 B8 AD), and inside "[DONE]".
    const cut1 = line1.indexOf(0xe2) + 1;
    const cut2 = line2.indexOf(0xe4) + 1;
    const cut3 = done.indexOf(Buffer.from('[DO')) + 3;
    assert.ok(cut1 > 0 && cut2 > 0 && cut3 > 0, 'test fixture must contain the multi-byte characters');
    const { server, port } = await startSplitServer([
      line1.subarray(0, cut1), line1.subarray(cut1),
      line2.subarray(0, cut2), line2.subarray(cut2),
      done.subarray(0, cut3), done.subarray(cut3),
    ]);
    try {
      const client = new LLMClient({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', timeoutSeconds: 10, maxRetries: 0 });
      const out = await new Promise((resolve, reject) => {
        const content = [];
        client.chatCompletionStreamRaw({ messages: [] }, {
          onContent: (c) => content.push(c),
          onComplete: (calls, finish) => resolve({ content: content.join(''), calls, finish }),
          onError: (e) => reject(e),
        });
      });
      assert.ok(!out.content.includes('\uFFFD'), `replacement character in decoded content: ${JSON.stringify(out.content)}`);
      assert.ok(Buffer.compare(Buffer.from(out.content, 'utf8'), Buffer.from(text + tail, 'utf8')) === 0,
        `decoded content differs: ${JSON.stringify(out.content)}`);
      assert.strictEqual(out.finish, 'stop');
      assert.deepStrictEqual(out.calls, []);
    } finally {
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  await test('M8 item 5: a JSON response cut inside a multi-byte character parses to the original text (non-streaming path)', async () => {
    const text = '\u6458\u8981-\u20ac-\u5b8c\u6210';
    const body = Buffer.from(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), 'utf8');
    const cut = body.indexOf(0xe2) + 1;
    const { server, port } = await startSplitServer([body.subarray(0, cut), body.subarray(cut)], { type: 'application/json' });
    try {
      const client = new LLMClient({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', timeoutSeconds: 10, maxRetries: 0 });
      const parsed = await client.chatCompletion({ messages: [] });
      assert.strictEqual(parsed.choices[0].message.content, text);
    } finally {
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  await test('M8 item 5: an error body cut inside a multi-byte character reaches the error message intact', async () => {
    const text = '\u9519\u8bef-\u20ac';
    const body = Buffer.from(text, 'utf8');
    const cut = body.indexOf(0xe2) + 1;
    const { server, port } = await startSplitServer([body.subarray(0, cut), body.subarray(cut)], { status: 400, type: 'text/plain' });
    try {
      const client = new LLMClient({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', timeoutSeconds: 10, maxRetries: 0 });
      const err = await client.chatCompletion({ messages: [] }).then(() => null, (e) => e);
      assert.ok(err, 'a 400 answer must reject');
      assert.ok(err.message.includes(text), `error message lost the text: ${err.message}`);
      assert.ok(!err.message.includes('\uFFFD'), `replacement character in error message: ${err.message}`);
    } finally {
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  // ==================== Item 6 (leader's addition): PEM lazy regex is quadratic ====================

  const { redactString } = require('../src/redactor');
  const PEM_R = '[REDACTED]';
  const pemBegin = (kind = '') => `-----BEGIN ${kind}PRIVATE KEY-----`;
  const pemEnd = (kind = '') => `-----END ${kind}PRIVATE KEY-----`;

  function medianMs(fn, runs = 5) {
    fn(); // warm-up (discarded)
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      fn();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  }

  await test('M8 item 6: a flood of PEM BEGIN headers (2,000 lines, ~256,000 chars) is masked within 200 ms and at most triples when doubled', () => {
    const flood = (lines) => (pemBegin() + 'x'.repeat(100) + '\n').repeat(lines);
    const small = flood(2000);
    const large = flood(4000);
    assert.ok(small.length > 250000 && large.length > 500000, `fixture sizes: ${small.length}, ${large.length}`);
    // No END anywhere: the whole text is masked (bare and as a field of a JSON tool result).
    assert.strictEqual(redactString(small), PEM_R);
    const wrapped = JSON.stringify({ log: small, lines: 2000 });
    assert.deepStrictEqual(JSON.parse(redactValue(wrapped)), { log: PEM_R, lines: 2000 });

    const tSmall = medianMs(() => redactString(small));
    const tLarge = medianMs(() => redactString(large));
    console.log(`    BEGIN flood: ${small.length} chars ${tSmall.toFixed(2)} ms, ${large.length} chars ${tLarge.toFixed(2)} ms, ratio ${(tLarge / tSmall).toFixed(2)}`);
    assert.ok(tSmall <= 200, `2000 lines took ${tSmall.toFixed(1)} ms (bar: 200 ms)`);
    assert.ok(tLarge <= 3 * tSmall, `doubling the flood took ${tLarge.toFixed(1)} ms vs ${tSmall.toFixed(1)} ms (bar: 3x)`);
  });

  await test('M8 item 6: PEM masking keeps the result of the two regexes it replaces (handcrafted cases and 4,000 seeded random strings)', () => {
    // The two substitutions the redactor used before M8: complete blocks first (each BEGIN
    // takes the nearest END after it), then every BEGIN left without an END hides the rest.
    const HEADER = '[A-Z0-9 ]*';
    const ORACLE_BLOCK = new RegExp(`-----BEGIN ${HEADER}PRIVATE KEY-----[\\s\\S]*?-----END ${HEADER}PRIVATE KEY-----`, 'g');
    const ORACLE_TRUNCATED = new RegExp(`-----BEGIN ${HEADER}PRIVATE KEY-----[\\s\\S]*`, 'g');
    const oracle = (text) => text.replace(ORACLE_BLOCK, PEM_R).replace(ORACLE_TRUNCATED, PEM_R);

    const begin = pemBegin('RSA ');
    const end = pemEnd('RSA ');
    const handcrafted = [
      `pre ${begin}\nMIIB\n${end} post`,
      `${begin}\nA\n${end}\n${begin}\nB\n${end}`,
      `pre ${begin}\nMIIB`, // truncated: no END follows
      `${begin}\nA\n${begin}\nB\n${end}`, // the first BEGIN takes the (only) END
      `${begin}\nA\n${begin}\nB`, // first BEGIN has no END: everything after it is masked
      `${end}\n${begin}\nA\n${end}`,
      `${end} only`,
      `${pemBegin('ENCRYPTED ')}\nA\n${pemEnd('ENCRYPTED ')}`,
      pemBegin().slice(0, -1), // one dash short: not a header
      begin, // header at the very end
      '',
      'no key here',
      `pre ${pemBegin('OPENSSH ')}\nA\n${pemEnd()} post`, // the END label may differ from the BEGIN label
    ];
    for (const text of handcrafted) {
      assert.strictEqual(redactString(text), oracle(text), JSON.stringify(text));
      assert.strictEqual(redactValue(text), oracle(text), JSON.stringify(text));
    }

    // Seeded PRNG so every run sees the same corpus (mulberry32, seed 20261214 like the Python test).
    const tokens = [
      pemBegin(), pemBegin('RSA '), pemBegin('EC '), pemBegin('OPENSSH '),
      pemEnd(), pemEnd('RSA '), pemEnd('EC '),
      '-----BEGIN ', ' PRIVATE KEY-----', '-----END ', '----', ' ', '\n', 'abc', 'MIIBVAIBADANBg', PEM_R,
    ];
    let seed = 20261214;
    const rnd = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let k = 0; k < 4000; k++) {
      const count = Math.floor(rnd() * 11);
      let text = '';
      for (let i = 0; i < count; i++) text += tokens[Math.floor(rnd() * tokens.length)];
      assert.strictEqual(redactString(text), oracle(text), JSON.stringify(text));
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
