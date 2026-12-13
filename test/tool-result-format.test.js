'use strict';

/**
 * M6 tool result formatting tests for nodejs-debug-agent.
 *
 * Verifies the budgeted, shape-aware tool result formatter that replaced the
 * old hard cut (resultStr.slice(0, 12000)):
 *  - Budget: DEBUG_AGENT_TOOL_RESULT_MAX_CHARS / toolResultMaxChars, default
 *    12000, clamped to 1000..100000, invalid values (floats included) -> 12000.
 *  - Within budget: the exact JSON.stringify string, untouched, no extra keys.
 *  - Shape rules: arrays > 50 keep 20/10/5/2 with <field>_truncated, strings
 *    > 2000 get "… [truncated, total N chars]", level 7+ -> [object, depth limit].
 *  - Top-level shapes (object / array / string), key collisions, fallback.
 *  - Multibyte safety (CJK, surrogate pairs), no mutation of the tool's result.
 *  - Engine wiring: the mutating, single read-only and concurrent read-only
 *    paths all go through the formatter (no half JSON documents).
 *
 * Run: node test/tool-result-format.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');

const {
  AgentConfig, DebugEngine, ToolDefinition, registry, setAllowMutatingTools,
  parseToolResultBudget, formatToolResult, DEFAULT_TOOL_RESULT_MAX_CHARS,
} = require('../src');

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

const SUFFIX_MARK = '[truncated, total';
const DEPTH_MARK = '[object, depth limit]';

const rows = (count, payload, extra) => Array.from({ length: count }, (_, i) => {
  const item = { id: i, p: 'x'.repeat(payload) };
  if (extra) Object.assign(item, extra(i));
  return item;
});

/** Drive one engine round whose single LLM reply returns the given tool calls. */
async function runEngineRound(engine, toolCalls, sessionId) {
  const captured = [];
  const results = [];
  let round = 0;
  engine.llm.chatCompletionStreamRaw = (req, handler) => {
    captured.push(JSON.parse(JSON.stringify(req.messages)));
    setImmediate(() => {
      if (round++ === 0) handler.onComplete(toolCalls, 'tool_calls', null);
      else { handler.onContent('done'); handler.onComplete([], 'stop', null); }
    });
  };
  await engine.chat('run tools', sessionId, {
    onContent: () => {},
    onToolStart: () => {},
    onToolResult: (name, str) => { results.push({ name, str }); },
    onContextCompressed: () => {},
    onComplete: () => {},
    onError: (e) => { throw new Error(`unexpected engine error: ${e}`); },
  });
  return { captured, results };
}

function makeEngine(extra = {}) {
  return new DebugEngine(new AgentConfig({
    enabled: true,
    apiKey: 'test-key',
    maxSessions: 0,
    sessionTtlSeconds: 0,
    maxHistoryMessages: 0,
    llm: { apiKey: 'test-key', maxToolRounds: 4 },
    ...extra,
  }));
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M6 tool result formatting tests\n');

  // ==================== Budget parsing ====================
  test('budget: default is 12000 and the exports exist', () => {
    assert.strictEqual(DEFAULT_TOOL_RESULT_MAX_CHARS, 12000);
    assert.strictEqual(typeof parseToolResultBudget, 'function');
    assert.strictEqual(typeof formatToolResult, 'function');
  });

  test('budget: environment parsing (100, 0, 999999, "abc", "1500.7", unset, empty)', () => {
    assert.strictEqual(parseToolResultBudget(undefined), 12000, 'unset');
    assert.strictEqual(parseToolResultBudget(null), 12000, 'null');
    assert.strictEqual(parseToolResultBudget(''), 12000, 'empty');
    assert.strictEqual(parseToolResultBudget('   '), 12000, 'blank');
    assert.strictEqual(parseToolResultBudget('abc'), 12000, 'not a number');
    assert.strictEqual(parseToolResultBudget('1500.7'), 12000, 'float is invalid');
    assert.strictEqual(parseToolResultBudget('1200.0'), 12000, 'float with .0 is still invalid');
    assert.strictEqual(parseToolResultBudget('100'), 1000, 'low clamps to 1000');
    assert.strictEqual(parseToolResultBudget('0'), 1000, 'zero clamps to 1000');
    assert.strictEqual(parseToolResultBudget('-5'), 1000, 'negative clamps to 1000');
    assert.strictEqual(parseToolResultBudget('999999'), 100000, 'high clamps to 100000');
    assert.strictEqual(parseToolResultBudget('1000'), 1000, 'lower bound kept');
    assert.strictEqual(parseToolResultBudget('100000'), 100000, 'upper bound kept');
    assert.strictEqual(parseToolResultBudget('1500'), 1500, 'in range kept');
    assert.strictEqual(parseToolResultBudget(1500), 1500, 'number in range kept');
  });

  test("budget (leader's ruling): exactly an optional + or - then ASCII digits, with NO trimming", () => {
    // Whitespace is not trimmed: these are not integers.
    assert.strictEqual(parseToolResultBudget(' 500 '), 12000, 'surrounding spaces');
    assert.strictEqual(parseToolResultBudget('500 '), 12000, 'trailing space');
    assert.strictEqual(parseToolResultBudget(' 500'), 12000, 'leading space');
    assert.strictEqual(parseToolResultBudget('\t500\n'), 12000, 'tabs and newlines');
    // Other non-integer spellings.
    assert.strictEqual(parseToolResultBudget('1_000'), 12000, 'digit separator');
    assert.strictEqual(parseToolResultBudget('1.0'), 12000, 'trailing .0');
    assert.strictEqual(parseToolResultBudget('1e3'), 12000, 'exponent');
    assert.strictEqual(parseToolResultBudget('\uff11\uff12\uff13\uff14'), 12000, 'full-width digits');
    assert.strictEqual(parseToolResultBudget('\u0661\u0662\u0663'), 12000, 'Arabic-Indic digits');
    assert.strictEqual(parseToolResultBudget('++500'), 12000, 'double sign');
    assert.strictEqual(parseToolResultBudget(''), 12000, 'empty');
    // A leading + and leading zeros are still the integer.
    assert.strictEqual(parseToolResultBudget('+500'), 1000, '+500 is 500 (clamped to 1000)');
    assert.strictEqual(parseToolResultBudget('0500'), 1000, '0500 is 500 (clamped to 1000)');
    assert.strictEqual(parseToolResultBudget('+100000'), 100000, '+100000 is in range');
    assert.strictEqual(parseToolResultBudget('-0'), 1000, 'negative zero clamps to 1000');
  });

  test("top-level string (leader's ruling): if the {result, truncated} wrapper does not fit, use the fallback - never the bare trimmed string", () => {
    // A 50000-character string: the wrapper is ~2062 characters, so it fits 12000...
    const fits = JSON.parse(formatToolResult('x'.repeat(50000), 12000));
    assert.deepStrictEqual(Object.keys(fits).sort(), ['result', 'truncated']);
    // ...but with a smaller budget than the wrapper it must fall back.
    for (const budget of [1000, 1500, 2000]) {
      const out = formatToolResult('x'.repeat(50000), budget);
      assert.ok(out.length <= budget, `budget ${budget}: ${out.length} chars`);
      const parsed = JSON.parse(out);
      assert.deepStrictEqual(Object.keys(parsed).sort(), ['chars', 'error', 'preview'], `budget ${budget} must use the fallback`);
      assert.strictEqual(parsed.error, 'result too large');
      assert.strictEqual(parsed.chars, 50002, 'the original serialized length (quotes included)');
      // The bare trimmed string must never be returned.
      assert.ok(!out.startsWith('"'), 'the bare trimmed string was returned instead of the fallback');
    }
  });

  test("fallback (leader's ruling): when escaping expands the preview past the budget, halve it and rebuild until it fits", () => {
    // Values full of characters JSON escapes (quote, newline, tab each become 2 chars).
    const tricky = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [
      `k${i}`,
      '"'.repeat(20) + '\n'.repeat(20) + '\t'.repeat(20),
    ]));
    for (const budget of [1000, 1200, 1500]) {
      const out = formatToolResult(tricky, budget);
      assert.ok(out.length <= budget, `budget ${budget}: fallback is ${out.length} chars`);
      const parsed = JSON.parse(out);
      assert.deepStrictEqual(Object.keys(parsed).sort(), ['chars', 'error', 'preview']);
      assert.strictEqual(parsed.error, 'result too large');
      assert.ok(parsed.preview.endsWith('\u2026'), 'preview keeps its ellipsis');
      assert.ok(parsed.preview.length > 0, 'preview was halved away to nothing');
    }
  });

  test("key collisions (leader's ruling): rule 13 is order-independent - the formatter's values win whatever the key order", () => {
    // The tool's own keys come AFTER the arrays here (the reverse of the earlier test).
    const value = {
      rows: rows(100, 200),
      truncated: false,
      rows_truncated: 'stale',
    };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.truncated, true, 'top-level flag must win');
    assert.strictEqual(out.rows_truncated, 80, 'the omitted count must win over the stale value');
    assert.strictEqual(out.rows.length, 20);

    // And with the colliding keys first.
    const reversed = { truncated: 'nope', rows_truncated: -1, rows: rows(100, 200) };
    const out2 = JSON.parse(formatToolResult(reversed, 12000));
    assert.strictEqual(out2.truncated, true);
    assert.strictEqual(out2.rows_truncated, 80);
  });

  test('budget: AgentConfig reads toolResultMaxChars from env and options', () => {
    const saved = process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
    try {
      delete process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
      assert.strictEqual(new AgentConfig().toolResultMaxChars, 12000);
      process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = '1500';
      assert.strictEqual(AgentConfig.fromEnv().toolResultMaxChars, 1500);
      process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = 'abc';
      assert.strictEqual(AgentConfig.fromEnv().toolResultMaxChars, 12000);
      process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = '999999';
      assert.strictEqual(AgentConfig.fromEnv().toolResultMaxChars, 100000);
      assert.strictEqual(new AgentConfig({ toolResultMaxChars: 900 }).toolResultMaxChars, 1000);
      assert.strictEqual(new AgentConfig({ toolResultMaxChars: 2000 }).toolResultMaxChars, 2000);
    } finally {
      if (saved === undefined) delete process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
      else process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = saved;
    }
  });

  // ==================== Within budget: untouched ====================
  test('within budget: returned byte-identical to JSON.stringify, no keys added (small, 60 items, top-level list)', () => {
    const small = { status: 'ok', items: Array.from({ length: 30 }, (_, i) => i), nested: { a: 1, b: [true, null, 'x'], c: { d: '汉字😀' } } };
    assert.strictEqual(formatToolResult(small, 12000), JSON.stringify(small));

    const sixty = { items: Array.from({ length: 60 }, (_, i) => `item-${String(i).padStart(3, '0')}`) };
    assert.strictEqual(formatToolResult(sixty, 12000), JSON.stringify(sixty));
    assert.strictEqual(JSON.parse(formatToolResult(sixty, 12000)).items.length, 60, '60 short items must all stay');

    const list = Array.from({ length: 10 }, (_, i) => ({ n: i }));
    const out = formatToolResult(list, 12000);
    assert.strictEqual(out, JSON.stringify(list));
    assert.ok(Array.isArray(JSON.parse(out)), 'top-level list within budget stays a list');
  });

  test('within budget: existing "truncated" key is kept as-is when nothing is trimmed', () => {
    const value = { truncated: true, rows: rows(10, 20) };
    assert.strictEqual(formatToolResult(value, 12000), JSON.stringify(value));
  });

  test('within budget: CJK counts as characters, not bytes (4000 CJK chars stay complete)', () => {
    const value = { '日志': '汉字'.repeat(2000) };
    const out = formatToolResult(value, 12000);
    assert.strictEqual(out, JSON.stringify(value));
    assert.strictEqual(JSON.parse(out)['日志'].length, 4000);
    assert.ok(!out.includes('\\u'), 'non-ASCII must not be escaped');
  });

  // ==================== Shape trimming ====================
  test('array of 100 -> keep 20 + rows_truncated = 80 + top-level truncated flag', () => {
    const value = { rows: rows(100, 200, (i) => ({ name: `row-${String(i).padStart(3, '0')}` })) };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.rows.length, 20);
    assert.strictEqual(out.rows_truncated, 80);
    assert.strictEqual(out.truncated, true);
    assert.deepStrictEqual(Object.keys(out).sort(), ['rows', 'rows_truncated', 'truncated']);
  });

  test('nested arrays: field arrays get <field>_truncated at every level; array inside an array becomes items/items_truncated', () => {
    const nested = { a: { b: Array.from({ length: 60 }, () => ({ c: 'z'.repeat(50) })) }, pad: 'p'.repeat(13000) };
    const out = JSON.parse(formatToolResult(nested, 12000));
    assert.strictEqual(out.a.b.length, 20);
    assert.strictEqual(out.a.b_truncated, 40);
    assert.strictEqual(out.truncated, true);
    const padSuffix = '… [truncated, total 13000 chars]';
    assert.ok(out.pad.includes(SUFFIX_MARK), 'long sibling string is trimmed in the same round');
    assert.ok(out.pad.endsWith(padSuffix), 'the exact suffix with the original character count');
    assert.strictEqual(out.pad, 'p'.repeat(2000) + padSuffix);
    assert.strictEqual(out.pad.length, 2000 + padSuffix.length);

    const arrInArr = { outer: [rows(70, 100), rows(70, 100)], meta: 'm' };
    const out2 = JSON.parse(formatToolResult(arrInArr, 12000));
    assert.strictEqual(out2.outer[0].items.length, 20);
    assert.strictEqual(out2.outer[0].items_truncated, 50);
    assert.strictEqual(out2.outer[1].items_truncated, 50);
    assert.strictEqual(out2.meta, 'm');
  });

  test('string values longer than 2000 keep 2000 chars + "… [truncated, total N chars]"; keys are never trimmed', () => {
    const value = { t1: 'a'.repeat(5000), t2: 'b'.repeat(5000), t3: 'c'.repeat(5000) };
    const out = JSON.parse(formatToolResult(value, 12000));
    const suffix = '… [truncated, total 5000 chars]';
    assert.strictEqual(out.t1, 'a'.repeat(2000) + suffix);
    assert.strictEqual(out.t2, 'b'.repeat(2000) + suffix);
    assert.strictEqual(out.t3, 'c'.repeat(2000) + suffix);
    assert.strictEqual(out.t1.length, 2031, '2000 characters plus the 31-character suffix');
    assert.strictEqual(out.truncated, true);
    assert.deepStrictEqual(Object.keys(out).sort(), ['t1', 't2', 't3', 'truncated'], 'keys are never trimmed');
  });

  test('depth: the container at level 7 becomes [object, depth limit] and level 6 is kept', () => {
    // Top-level object is level 1: l1=2, l2=3, l3=4, l4=5, l5=6, l6=7 (replaced).
    const value = { l1: { l2: { l3: { l4: { l5: { l6: { l7: { deep: true }, keep6: 'yes' } } } } } }, pad: 'p'.repeat(15000) };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.l1.l2.l3.l4.l5.l6, DEPTH_MARK, 'the level-7 container is replaced');
    assert.strictEqual(out.l1.l2.l3.l4.l5.l6.keep6, undefined, 'nothing below the mark survives');
    assert.strictEqual(out.l1.l2.l3.l4.l5.l6.l7, undefined);
    assert.strictEqual(out.truncated, true);
    // Level 6 is kept as a container (top-level object is level 1: a=2, b=3, c=4, d=5, e=6).
    const six = { a: { b: { c: { d: { e: { keep: 'yes' } } } } }, pad: 'p'.repeat(15000) };
    const out6 = JSON.parse(formatToolResult(six, 12000));
    assert.strictEqual(out6.a.b.c.d.e.keep, 'yes');
    // The container at level 7 is replaced (a=2 ... f=7).
    const seven = { a: { b: { c: { d: { e: { f: { g: 'gone' } } } } } }, pad: 'p'.repeat(15000) };
    const out7 = JSON.parse(formatToolResult(seven, 12000));
    assert.strictEqual(out7.a.b.c.d.e.f, DEPTH_MARK);
  });

  test('rounds 20 -> 10 -> 5 -> 2 each start from the ORIGINAL result (not an earlier round)', () => {
    const k10 = { rows: rows(100, 1000) };
    const o10 = JSON.parse(formatToolResult(k10, 12000));
    assert.strictEqual(o10.rows.length, 10, 'keep 20 does not fit, keep 10 does');
    assert.strictEqual(o10.rows_truncated, 90);
    assert.strictEqual(o10.rows[0].p.length, 1000, 'rows are whole, not string-trimmed');

    const k5 = { rows: rows(100, 2000) };
    const o5 = JSON.parse(formatToolResult(k5, 12000));
    assert.strictEqual(o5.rows.length, 5, 'keep 10 does not fit, keep 5 does');
    assert.strictEqual(o5.rows_truncated, 95);
    assert.strictEqual(o5.rows[0].p.length, 2000, 'a 2000-char string is not over the limit and stays whole');

    const k2 = { rows: rows(100, 2000, () => ({ b: 'y'.repeat(700) })) };
    const o2 = JSON.parse(formatToolResult(k2, 12000));
    assert.strictEqual(o2.rows.length, 2, 'keep 5 does not fit, keep 2 does');
    assert.strictEqual(o2.rows_truncated, 98);
  });

  // ==================== Top-level shapes ====================
  test('top-level array with omitted items -> {"items": [...], "items_truncated": N, "truncated": true}', () => {
    const value = Array.from({ length: 100 }, (_, i) => ({ n: i, p: 'y'.repeat(200) }));
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.deepStrictEqual(Object.keys(out).sort(), ['items', 'items_truncated', 'truncated']);
    assert.strictEqual(out.items.length, 20);
    assert.strictEqual(out.items_truncated, 80);
    assert.strictEqual(out.truncated, true);
  });

  test('top-level array with no items omitted but trimmed strings -> items + truncated (no items_truncated)', () => {
    const value = Array.from({ length: 5 }, () => 's'.repeat(3000));
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.deepStrictEqual(Object.keys(out).sort(), ['items', 'truncated']);
    assert.strictEqual(out.items.length, 5);
    assert.strictEqual(out.truncated, true);
  });

  test('top-level string -> {"result": "first 2000 chars… [truncated, total N chars]", "truncated": true}', () => {
    const out = JSON.parse(formatToolResult('x'.repeat(50000), 12000));
    assert.deepStrictEqual(Object.keys(out).sort(), ['result', 'truncated']);
    assert.strictEqual(out.result, `${'x'.repeat(2000)}… [truncated, total 50000 chars]`);
    assert.strictEqual(out.truncated, true);
  });

  test('top-level number, boolean and null are left alone', () => {
    for (const v of [42, 3.5, true, false, null]) {
      assert.strictEqual(formatToolResult(v, 1000), JSON.stringify(v));
    }
  });

  test('key collisions: the formatter value wins after trimming', () => {
    const value = { truncated: false, rows: rows(100, 200), rows_truncated: 'stale' };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.truncated, true);
    assert.strictEqual(out.rows_truncated, 80);
  });

  // ==================== Fallback ====================
  test('fallback: {"error": "result too large", "chars": N, "preview": ...} is valid JSON and within budget', () => {
    const wide = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`k${String(i).padStart(4, '0')}`, 'v'.repeat(10)]));
    const plain = JSON.stringify(wide);
    const out = JSON.parse(formatToolResult(wide, 12000));
    assert.deepStrictEqual(Object.keys(out).sort(), ['chars', 'error', 'preview']);
    assert.strictEqual(out.error, 'result too large');
    assert.strictEqual(out.chars, plain.length);
    assert.strictEqual(out.preview, plain.slice(0, 2000) + '…');
    assert.ok(JSON.stringify(out).length <= 12000, 'fallback object must be within budget');

    const out1000 = JSON.parse(formatToolResult(wide, 1000));
    assert.strictEqual(out1000.preview, plain.slice(0, 600) + '…', 'budget 1000 -> preview of budget - 400 chars');
    assert.ok(JSON.stringify(out1000).length <= 1000, 'fallback object must be within a 1000 budget');
  });

  // ==================== Multibyte safety ====================
  test('CJK string values keep the first 2000 characters', () => {
    const value = { '日志': '汉字'.repeat(3000), '配置': '中文'.repeat(3000), '说明': '文本'.repeat(3000) };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out['日志'], `${'汉字'.repeat(1000)}… [truncated, total 6000 chars]`);
    assert.strictEqual(out['配置'], `${'中文'.repeat(1000)}… [truncated, total 6000 chars]`);
  });

  test('surrogate pair at the cut point is never split (position 2000 is a low surrogate -> cut one earlier)', () => {
    const value = { a: `${'x'.repeat(1999)}😀${'y'.repeat(3000)}`, b: 'z'.repeat(9000) };
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.a, `${'x'.repeat(1999)}… [truncated, total 5001 chars]`);
    assert.ok(!/[\uD800-\uDFFF]/.test(out.a), 'no lone surrogate');
    assert.strictEqual(out.a.length, 1999 + '… [truncated, total 5001 chars]'.length);
    assert.doesNotThrow(() => JSON.parse(formatToolResult(value, 12000)), 'output must parse as JSON');
  });

  // ==================== Immutability & numbers ====================
  test('the tool result object is never mutated and numbers keep their exact digits', () => {
    const value = { rows: rows(60, 10), pad: 'p'.repeat(5000), big: 123456789012345678, ratio: 0.1 + 0.2 };
    const snapshot = JSON.stringify(value);
    formatToolResult(value, 12000);
    assert.strictEqual(JSON.stringify(value), snapshot, 'input was mutated');
    const out = JSON.parse(formatToolResult(value, 12000));
    assert.strictEqual(out.big, 123456789012345678);
    assert.strictEqual(out.ratio, 0.1 + 0.2);
  });

  // ==================== Engine wiring: all three paths ====================
  const hugeResult = () => ({ rows: rows(100, 400), pad: 'p'.repeat(15000) });

  await asyncTest('engine: mutating path produces an in-budget, valid, truncated tool message', async () => {
    const name = 'm6_mutating_huge';
    registry.register(new ToolDefinition(name, 'Huge mutating result.', async () => hugeResult(), {}, true));
    try {
      setAllowMutatingTools(true);
      const engine = makeEngine({ allowMutatingTools: true, toolResultMaxChars: 12000 });
      const { captured, results } = await runEngineRound(
        engine,
        [{ id: 'm_1', type: 'function', function: { name, arguments: '{}' } }],
        'm6-mut-session'
      );
      const msg = captured[1].find((m) => m.role === 'tool');
      assert.ok(msg, 'tool message missing');
      assert.ok(msg.content.length <= 12000, `mutating path over budget: ${msg.content.length}`);
      const parsed = JSON.parse(msg.content);
      assert.strictEqual(parsed.truncated, true);
      assert.strictEqual(parsed.rows.length, 20);
      assert.strictEqual(results[0].str.length, msg.content.length, 'onToolResult must carry the same formatted string');
    } finally {
      setAllowMutatingTools(false);
      registry.tools.delete(name);
    }
  });

  await asyncTest('engine: single read-only path produces an in-budget, valid, truncated tool message', async () => {
    const name = 'm6_single_huge';
    registry.register(new ToolDefinition(name, 'Huge read-only result.', async () => hugeResult()));
    try {
      const engine = makeEngine({ toolResultMaxChars: 12000 });
      const { captured } = await runEngineRound(
        engine,
        [{ id: 's_1', type: 'function', function: { name, arguments: '{}' } }],
        'm6-single-session'
      );
      const msg = captured[1].find((m) => m.role === 'tool');
      assert.ok(msg.content.length <= 12000, `single read-only path over budget: ${msg.content.length}`);
      const parsed = JSON.parse(msg.content);
      assert.strictEqual(parsed.truncated, true);
    } finally {
      registry.tools.delete(name);
    }
  });

  await asyncTest('engine: concurrent read-only batch (M5) produces in-budget, valid, truncated messages in call order', async () => {
    const names = ['m6_ro_a', 'm6_ro_b', 'm6_ro_c', 'm6_ro_d', 'm6_ro_e', 'm6_ro_f'];
    for (const [i, n] of names.entries()) {
      registry.register(new ToolDefinition(n, `Huge read-only ${i}.`, async () => ({ ...hugeResult(), idx: i })));
    }
    try {
      const engine = makeEngine({ toolResultMaxChars: 12000 });
      const calls = names.map((n, i) => ({ id: `ro_${i}`, type: 'function', function: { name: n, arguments: '{}' } }));
      const { captured } = await runEngineRound(engine, calls, 'm6-ro-session');
      const msgs = captured[1].filter((m) => m.role === 'tool');
      assert.strictEqual(msgs.length, 6);
      assert.deepStrictEqual(msgs.map((m) => m.tool_call_id), calls.map((c) => c.id), 'call order');
      for (const [i, msg] of msgs.entries()) {
        assert.ok(msg.content.length <= 12000, `concurrent path over budget: ${msg.content.length}`);
        const parsed = JSON.parse(msg.content);
        assert.strictEqual(parsed.truncated, true);
        assert.strictEqual(parsed.idx, i, 'results stay in call order');
      }
    } finally {
      for (const n of names) registry.tools.delete(n);
    }
  });

  await asyncTest('engine: a within-budget result is written byte-identically (no truncated key)', async () => {
    const name = 'm6_small';
    const small = { status: 'ok', items: Array.from({ length: 60 }, (_, i) => `item-${String(i).padStart(3, '0')}`) };
    registry.register(new ToolDefinition(name, 'Small result.', async () => small));
    try {
      const engine = makeEngine({ toolResultMaxChars: 12000 });
      const { captured } = await runEngineRound(
        engine,
        [{ id: 'sm_1', type: 'function', function: { name, arguments: '{}' } }],
        'm6-small-session'
      );
      const msg = captured[1].find((m) => m.role === 'tool');
      assert.strictEqual(msg.content, JSON.stringify(small), 'within-budget result must be byte-identical');
    } finally {
      registry.tools.delete(name);
    }
  });

  await asyncTest('engine: DEBUG_AGENT_TOOL_RESULT_MAX_CHARS reaches the engine through the environment', async () => {
    const name = 'm6_env_tool';
    registry.register(new ToolDefinition(name, 'Medium result.', async () => ({ pad: 'p'.repeat(11000) })));
    const saved = process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
    try {
      process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = '1500';
      const engine = new DebugEngine(new AgentConfig({
        enabled: true, apiKey: 'test-key', maxSessions: 0, sessionTtlSeconds: 0, maxHistoryMessages: 0,
        llm: { apiKey: 'test-key', maxToolRounds: 4 },
      }));
      const { captured } = await runEngineRound(
        engine,
        [{ id: 'e_1', type: 'function', function: { name, arguments: '{}' } }],
        'm6-env-session'
      );
      const msg = captured[1].find((m) => m.role === 'tool');
      assert.ok(msg.content.length <= 1500, `env budget not applied: ${msg.content.length}`);
      // A single 11000-character value cannot be made to fit 1500 by trimming
      // (string values keep 2000 characters), so the fallback object is used.
      const parsed = JSON.parse(msg.content);
      assert.strictEqual(parsed.error, 'result too large');
      assert.strictEqual(parsed.chars, 11010);
      assert.ok(parsed.preview.endsWith('…'));
      assert.deepStrictEqual(Object.keys(parsed).sort(), ['chars', 'error', 'preview']);
    } finally {
      if (saved === undefined) delete process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
      else process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = saved;
      registry.tools.delete(name);
    }
  });

  await asyncTest('engine: a budget that fits after trimming yields the trimmed shape (not the fallback)', async () => {
    const name = 'm6_env_trim';
    registry.register(new ToolDefinition(name, 'Many rows.', async () => ({ rows: rows(100, 400) })));
    const saved = process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
    try {
      process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = '3000';
      const engine = new DebugEngine(new AgentConfig({
        enabled: true, apiKey: 'test-key', maxSessions: 0, sessionTtlSeconds: 0, maxHistoryMessages: 0,
        llm: { apiKey: 'test-key', maxToolRounds: 4 },
      }));
      const { captured } = await runEngineRound(
        engine,
        [{ id: 'e_2', type: 'function', function: { name, arguments: '{}' } }],
        'm6-env-trim-session'
      );
      const msg = captured[1].find((m) => m.role === 'tool');
      assert.ok(msg.content.length <= 3000, `env budget not applied: ${msg.content.length}`);
      const parsed = JSON.parse(msg.content);
      assert.strictEqual(parsed.truncated, true);
      assert.ok(parsed.rows.length <= 20, 'rows were trimmed');
      assert.strictEqual(parsed.rows_truncated, 100 - parsed.rows.length);
    } finally {
      if (saved === undefined) delete process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS;
      else process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS = saved;
      registry.tools.delete(name);
    }
  });

  await asyncTest('engine: the old hard cut is gone - a huge result never yields half a JSON document over the real HTTP path', async () => {
    const name = 'm6_http_huge';
    registry.register(new ToolDefinition(name, 'Huge result over HTTP.', async () => hugeResult()));
    const { createHttpHandler } = require('../src');
    const handler = createHttpHandler(new AgentConfig({
      enabled: true, apiKey: '', rateLimitPerMinute: 0, maxBodyBytes: 0,
      maxSessions: 0, sessionTtlSeconds: 0, maxHistoryMessages: 0,
      llm: { apiKey: 'test-key', maxToolRounds: 4 },
    }));
    const server = http.createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled && !res.writableEnded) { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      // Make the shared engine request our tool and capture the request it sends to the LLM.
      const engine = require('../src/middleware').getEngine();
      const captured = [];
      let round = 0;
      engine.llm.chatCompletionStreamRaw = (req, handler) => {
        captured.push(JSON.parse(JSON.stringify(req.messages)));
        setImmediate(() => {
          if (round++ === 0) handler.onComplete(
            [{ id: 'h_1', type: 'function', function: { name, arguments: '{}' } }], 'tool_calls', null);
          else { handler.onContent('done'); handler.onComplete([], 'stop', null); }
        });
      };

      const body = JSON.stringify({ message: 'go', sessionId: 'm6-http' });
      const res = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST', path: '/agent/api/chat',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (r) => {
          let data = '';
          r.setEncoding('utf8');
          r.on('data', (c) => (data += c));
          r.on('end', () => resolve({ status: r.statusCode, data }));
        });
        req.on('error', reject);
        req.write(body);
        req.end();
      });
      assert.strictEqual(res.status, 200, `chat answered ${res.status}: ${res.data.slice(0, 200)}`);
      assert.ok(res.data.includes('event: done'), 'stream did not complete');

      const msg = captured[1].find((m) => m.role === 'tool');
      assert.ok(msg, 'tool message missing');
      assert.ok(msg.content.length <= 12000, `HTTP path over budget: ${msg.content.length}`);
      assert.strictEqual(JSON.parse(msg.content).truncated, true);
      assert.ok(!/near \"/.test(''), 'sanity');
    } finally {
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((r) => server.close(r));
      registry.tools.delete(name);
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
