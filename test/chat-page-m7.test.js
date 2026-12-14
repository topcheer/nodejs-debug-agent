'use strict';

/**
 * M7 chat page & server disconnect tests (B1/B2, U1/U2, C1.1-C1.7, C2.1-C2.7, C3.1-C3.5).
 *
 * Covers:
 *  - Static assertions on the rendered chat page HTML (each test name carries its clause ID).
 *  - Page behavior tests in Node `vm` (base path, stop button, Escape key, Stopped notice,
 *    network error banner, heartbeat comments, visualViewport resize auto-scroll).
 *  - Server disconnect & heartbeat tests over real HTTP middleware + local mock OpenAI SSE LLM:
 *      * disconnect while a tool is running -> no further tool call, no 2nd LLM call,
 *        unexecuted tools paired with {"error":"cancelled by user"}, follow-up accepted
 *      * disconnect while LLM is still returning a tool call -> 0 tools executed, paired history
 *      * concurrent read-only batch (>4 calls) -> wave 2 skipped and paired on disconnect
 *      * checkpoint before final summary -> no final summary LLM call on disconnect
 *      * silent model -> `: ping\n\n` emitted within heartbeat interval (default 15000 ms)
 *      * failed SSE write sets cancel flag and stops the engine at the next checkpoint
 *      * library caller passing no signal sees unchanged behavior
 *
 * Run: node test/chat-page-m7.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');
const vm = require('vm');
const { loadPage } = require('../page-tests/harness');

const {
  AgentConfig, DebugEngine, ToolDefinition, registry,
  createHttpHandler, createExpressRouter, setAllowMutatingTools,
} = require('../src');
const middlewareMod = require('../src/middleware');
const { render, CHAT_HTML } = require('../src/web/chat-page');

let passed = 0;
let failed = 0;
let currentTest = '(setup)';

// Overall watchdog: turns any unexpected hang into a named non-zero exit.
const WATCHDOG_MS = 30000;
const watchdog = setTimeout(() => {
  console.error(`\n  FATAL: test/chat-page-m7.test.js timed out after ${WATCHDOG_MS} ms during: ${currentTest}\n`);
  process.exit(1);
}, WATCHDOG_MS);

function test(name, fn) {
  currentTest = name;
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
  currentTest = name;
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

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)), timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = cond();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out (${label})`);
    await sleep(10);
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        async close() {
          server.closeAllConnections && server.closeAllConnections();
          await withTimeout(new Promise((r) => server.close(r)), 3000, 'server.close').catch(() => {});
        },
      });
    });
  });
}

// ---------- Minimal fake DOM for Step 1 page behavior tests ----------
// Runs the entire inline <script> of the rendered page inside Node's vm.

function createMiniDom(html, opts = {}) {
  const scriptMatch = html.match(new RegExp('<script>([\\s\\S]*?)</script>'));
  assert.ok(scriptMatch, 'page has inline <script>');
  const script = scriptMatch[1];

  function makeEl(tag, id = '') {
    const listeners = Object.create(null);
    const attrs = Object.create(null);
    const children = [];
    let _text = '';
    let _inner = '';
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      style: {},
      dataset: {},
      disabled: false,
      value: '',
      scrollTop: 0,
      scrollHeight: 0,
      childNodes: children,
      classList: {
        add: (...ns) => ns.forEach((n) => classes.add(n)),
        remove: (...ns) => ns.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      get className() { return Array.from(classes).join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
      },
      setAttribute(name, val) {
        const k = String(name).toLowerCase();
        attrs[k] = String(val);
        if (k.startsWith('data-')) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[dk] = String(val);
        }
      },
      getAttribute(name) {
        const k = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      removeAttribute(name) {
        delete attrs[String(name).toLowerCase()];
      },
      get textContent() {
        if (children.length > 0) return children.map((c) => c.textContent).join('');
        if (_text) return _text;
        return _inner.replace(/<[^>]+>/g, '');
      },
      set textContent(v) {
        children.length = 0;
        _text = String(v);
        _inner = _text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      },
      get innerHTML() { return _inner; },
      set innerHTML(v) {
        _inner = String(v);
        _text = '';
        children.length = 0;
        if (_inner.includes('message-content')) {
          const contentEl = makeEl('div');
          contentEl.className = 'message-content md';
          children.push(contentEl);
        }
      },
      appendChild(child) {
        children.push(child);
        return child;
      },
      querySelector(sel) {
        if (sel === '.message-content') {
          return children.find((c) => c.classList.contains('message-content')) || null;
        }
        return null;
      },
      addEventListener(type, fn) {
        (listeners[type] || (listeners[type] = [])).push(fn);
      },
      dispatchEvent(type, init = {}) {
        const ev = Object.assign({ type, target: el, preventDefault() {} }, init);
        for (const fn of (listeners[type] || []).slice()) fn.call(el, ev);
        return ev;
      },
      click() {
        if (el.disabled) return;
        return el.dispatchEvent('click');
      },
      focus() {},
    };
    return el;
  }

  const chatMessages = makeEl('div', 'chat-messages');
  const chatContainer = makeEl('div', 'chat-container');
  const input = makeEl('textarea', 'input');
  const sendBtn = makeEl('button', 'send');
  sendBtn.textContent = 'Send';
  sendBtn.setAttribute('data-state', 'idle');
  const clearLink = makeEl('a', 'clear-link');

  const byId = {
    'chat-messages': chatMessages,
    'chat-container': chatContainer,
    input,
    send: sendBtn,
    'clear-link': clearLink,
  };

  const docListeners = Object.create(null);
  const document = {
    getElementById: (id) => byId[id] || null,
    createElement: (tag) => makeEl(tag),
    addEventListener(type, fn) {
      (docListeners[type] || (docListeners[type] = [])).push(fn);
    },
    dispatchEvent(type, init = {}) {
      const ev = Object.assign({ type, target: document, preventDefault() {} }, init);
      for (const fn of (docListeners[type] || []).slice()) fn.call(document, ev);
      return ev;
    },
  };

  const vvListeners = Object.create(null);
  const visualViewport = {
    addEventListener(type, fn) {
      (vvListeners[type] || (vvListeners[type] = [])).push(fn);
    },
    dispatchEvent(type, init = {}) {
      for (const fn of (vvListeners[type] || []).slice()) fn.call(visualViewport, Object.assign({ type }, init));
    },
  };

  const winListeners = Object.create(null);
  const location = Object.assign({ pathname: '/agent', search: '' }, opts.location || {});
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    TextEncoder,
    URLSearchParams,
    AbortController,
    DOMException,
    document,
    location,
    visualViewport,
    confirm: () => false,
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    fetch: opts.fetch || (() => Promise.reject(new TypeError('unconfigured fetch'))),
    addEventListener(type, fn) {
      (winListeners[type] || (winListeners[type] = [])).push(fn);
    },
    dispatchEvent(type, init = {}) {
      const ev = Object.assign({ type, preventDefault() {} }, init);
      for (const fn of (winListeners[type] || []).slice()) fn.call(sandbox, ev);
      return ev;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);

  return {
    page: sandbox,
    document,
    visualViewport,
    chatMessages,
    chatContainer,
    input,
    sendBtn,
  };
}

function makeFakeStream() {
  const enc = new TextEncoder();
  const st = { frames: [], pending: [], ended: false, failure: null, delivered: 0 };
  const reader = {
    read() {
      if (st.failure) return Promise.reject(st.failure);
      if (st.frames.length) {
        st.delivered++;
        return Promise.resolve({ done: false, value: st.frames.shift() });
      }
      if (st.ended) return Promise.resolve({ done: true });
      return new Promise((resolve, reject) => st.pending.push({ resolve, reject }));
    },
  };
  st.response = () => ({ ok: true, status: 200, body: { getReader: () => reader } });
  st.push = (text) => {
    const bytes = enc.encode(text);
    const w = st.pending.shift();
    if (w) { st.delivered++; w.resolve({ done: false, value: bytes }); }
    else st.frames.push(bytes);
  };
  st.end = () => {
    st.ended = true;
    for (const w of st.pending.splice(0)) w.resolve({ done: true });
  };
  st.fail = (err) => {
    st.failure = err;
    for (const w of st.pending.splice(0)) w.reject(err);
  };
  st.bindSignal = (sig) => {
    if (sig) sig.addEventListener('abort', () => st.fail(new DOMException('The operation was aborted.', 'AbortError')));
  };
  return st;
}

// ---------- Local mock OpenAI-compatible SSE server ----------

function writeSseChunk(res, delta, finishReason = null) {
  res.write(`data: ${JSON.stringify({
    id: 'mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`);
}

function startConfigurableLlmServer() {
  let handler = null;
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      requests.push(payload);
      if (!handler) {
        res.writeHead(500);
        res.end('no handler');
        return;
      }
      handler(payload, req, res, requests.length);
    });
  });
  return listen(server).then((srv) => ({
    ...srv,
    requests,
    setHandler(fn) {
      requests.length = 0;
      handler = fn;
    },
  }));
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M7 chat page & server disconnect tests\n');

  const html = render('/custom-ignored');

  // ==================== 1. Static assertions (with clause IDs) ====================

  test('B1: computes BASE_PATH on the client with exactly one window.location.pathname line and no placeholder', () => {
    const expectedLine = "const BASE_PATH = window.location.pathname.replace(/\\/+$/, '');";
    const matches = html.match(/const BASE_PATH = [^\n]+/g) || [];
    assert.strictEqual(matches.length, 1, `expected 1 BASE_PATH line, got ${matches.length}: ${JSON.stringify(matches)}`);
    assert.strictEqual(matches[0], expectedLine);
    assert.ok(!html.includes('/custom-ignored'), 'server basePath must not be substituted into HTML');
    assert.ok(!html.includes('${basePath}'), 'no template placeholder left');
    assert.ok(!html.includes('__BASE_PATH__'), 'no Spring placeholder');
    assert.strictEqual(render('/a'), render('/b'), 'render(basePath) ignores its argument');
    assert.strictEqual(CHAT_HTML, render(), 'CHAT_HTML equals render()');
  });

  test('B2: render(basePath) keeps its signature and documents browser-side base path', () => {
    assert.strictEqual(render.length, 1, 'render keeps 1-parameter signature');
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'web', 'chat-page.js'), 'utf8');
    assert.ok(!src.includes("render('/agent')"), "CHAT_HTML no longer passes '/agent'");
    assert.ok(/window\.location\.pathname|browser/i.test(src.slice(0, 600)), 'doc comment mentions browser-side path');
  });

  test('C1.1: page creates AbortController per send and passes signal to fetch', () => {
    assert.ok(html.includes('new AbortController()'), 'missing new AbortController()');
    assert.ok(html.includes('signal:'), 'missing signal: in fetch options');
  });

  test('C1.2 U1 U2: page defines setSendState, data-state, stopGeneration, aria-label, Stopping…, Escape', () => {
    assert.ok(html.includes('setSendState('), 'missing setSendState(');
    assert.ok(html.includes('data-state'), 'missing data-state');
    assert.ok(html.includes('stopGeneration('), 'missing stopGeneration(');
    assert.ok(html.includes('Stop generating'), 'missing Stop generating aria-label text');
    assert.ok(html.includes('Stopping\u2026'), 'missing Stopping… (U+2026)');
    assert.ok(html.includes("'Escape'"), "missing 'Escape' key handler");
  });

  test('C1.3: page adds Stopped system notice on abort', () => {
    assert.ok(html.includes("addSystemNotice('Stopped')"), "missing addSystemNotice('Stopped')");
  });

  test('C3.1: viewport meta includes viewport-fit=cover and interactive-widget=resizes-content', () => {
    assert.ok(html.includes('viewport-fit=cover'), 'missing viewport-fit=cover');
    assert.ok(html.includes('interactive-widget=resizes-content'), 'missing interactive-widget=resizes-content');
  });

  test('C3.2: 640px media query sets 100dvh, safe areas, 16px input font, and >=44x44 send button', () => {
    assert.ok(html.includes('@media (max-width: 640px)'), 'missing @media (max-width: 640px)');
    assert.ok(html.includes('100dvh'), 'missing 100dvh');
    assert.ok(html.includes('safe-area-inset-top'), 'missing safe-area-inset-top');
    assert.ok(html.includes('safe-area-inset-bottom'), 'missing safe-area-inset-bottom');
    assert.ok(html.includes('font-size: 16px'), 'missing font-size: 16px');
    assert.ok(/min-width:\s*44px/.test(html) && /min-height:\s*44px/.test(html), 'missing >=44x44 send button rule');
  });

  test('C3.3: visualViewport resize scrolls chat to bottom', () => {
    assert.ok(html.includes('visualViewport'), 'missing visualViewport listener');
  });

  test('C3.4: code blocks do not wrap and scroll sideways with touch momentum', () => {
    assert.ok(html.includes('white-space: pre'), 'missing white-space: pre');
    assert.ok(html.includes('overflow-x: auto'), 'missing overflow-x: auto');
    assert.ok(html.includes('-webkit-overflow-scrolling: touch'), 'missing -webkit-overflow-scrolling: touch');
  });

  test('C2.1 C2.2 C2.6: page defines highlight(code, lang), all seven tok- classes in script and CSS, and 20000 limit', () => {
    assert.ok(html.includes('function highlight('), 'missing function highlight(');
    assert.ok(html.includes('20000'), 'missing 20000-character limit');
    for (const cls of ['tok-k', 'tok-s', 'tok-n', 'tok-c', 'tok-t', 'tok-l', 'tok-f']) {
      assert.ok(new RegExp(`\\.${cls}\\s*\\{`).test(html), `missing CSS rule for .${cls}`);
      assert.ok(html.includes(`'${cls}'`) || html.includes(`"${cls}"`), `missing script class ${cls}`);
    }
  });

  test('C3.5: tool badges clip tool name on one line with ellipsis and collapse overflow into +N', () => {
    assert.ok(html.includes('text-overflow: ellipsis'), 'missing text-overflow: ellipsis on tool-name');
    assert.ok(html.includes('tool-badge-hidden'), 'missing tool-badge-hidden class');
    assert.ok(html.includes('tool-badge-more'), 'missing tool-badge-more class');
    assert.ok(html.includes('updateToolBadgesCollapse('), 'missing updateToolBadgesCollapse(');
  });

  test('C1.1-C3.5: inline script compiles cleanly in vm', () => {
    const script = (html.match(new RegExp('<script>([\\s\\S]*?)</script>')) || [])[1] || '';
    assert.ok(script.length > 1000);
    assert.doesNotThrow(() => new vm.Script(script));
  });

  // ==================== 2. Page behavior tests (Step 1) ====================

  await asyncTest('B1 C1.5 behavior: strips trailing slash from pathname and ignores : ping comments', async () => {
    const stream = makeFakeStream();
    const calls = [];
    const dom = createMiniDom(html, {
      location: { pathname: '/my/agent///', search: '' },
      fetch: (url, init) => {
        calls.push({ url, init });
        stream.bindSignal(init && init.signal);
        return Promise.resolve(stream.response());
      },
    });
    dom.input.value = 'hi';
    const done = dom.page.sendMessage();
    await waitFor(() => stream.pending.length === 1);
    stream.push(': ping\n\nevent: content\ndata: "Hel"\n\n');
    await waitFor(() => stream.pending.length === 1 && stream.delivered === 1);
    stream.push(': ping\n\nevent: content\ndata: "lo"\n\nevent: done\ndata: \n\n');
    await done;

    assert.strictEqual(calls[0].url, '/my/agent/api/chat');
    assert.strictEqual(dom.sendBtn.textContent, 'Send');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'idle');
    assert.strictEqual(dom.sendBtn.disabled, false);
    const errors = dom.chatMessages.childNodes.filter((n) => n.classList.contains('error-banner'));
    assert.strictEqual(errors.length, 0);
  });

  await asyncTest('C1.1 C1.2 C1.3 U1 U2 behavior: stop button aborts, keeps partial reply, adds Stopped notice', async () => {
    const stream = makeFakeStream();
    const calls = [];
    const dom = createMiniDom(html, {
      fetch: (url, init) => {
        calls.push({ url, init });
        stream.bindSignal(init && init.signal);
        return Promise.resolve(stream.response());
      },
    });
    dom.input.value = 'diagnose';
    const done = dom.page.sendMessage();
    await waitFor(() => stream.pending.length === 1);
    stream.push('event: content\ndata: "Partial answer"\n\n');
    await waitFor(() => stream.pending.length === 1 && stream.delivered === 1);

    assert.strictEqual(dom.sendBtn.textContent, 'Stop');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'generating');
    assert.strictEqual(dom.sendBtn.disabled, false);
    assert.strictEqual(dom.sendBtn.getAttribute('aria-label'), 'Stop generating');

    dom.sendBtn.click();
    assert.strictEqual(dom.sendBtn.textContent, 'Stopping\u2026');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'stopping');
    assert.strictEqual(dom.sendBtn.disabled, true);
    assert.strictEqual(calls[0].init.signal.aborted, true);

    await done;

    assert.strictEqual(dom.sendBtn.textContent, 'Send');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'idle');
    assert.strictEqual(dom.sendBtn.disabled, false);
    assert.strictEqual(dom.sendBtn.getAttribute('aria-label'), null);
    const errors = dom.chatMessages.childNodes.filter((n) => n.classList.contains('error-banner'));
    assert.strictEqual(errors.length, 0, 'abort must not render an error banner');
    const notices = dom.chatMessages.childNodes.filter((n) => n.classList.contains('system-notice'));
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(notices[0].textContent, 'Stopped');
    const agentMsgs = dom.chatMessages.childNodes.filter((n) => n.classList.contains('agent'));
    assert.ok(agentMsgs[agentMsgs.length - 1].querySelector('.message-content').innerHTML.includes('Partial answer'));
  });

  await asyncTest('C1.2 behavior: Escape key stops generation and is a no-op when idle', async () => {
    const stream = makeFakeStream();
    const calls = [];
    const dom = createMiniDom(html, {
      fetch: (url, init) => {
        calls.push({ url, init });
        stream.bindSignal(init && init.signal);
        return Promise.resolve(stream.response());
      },
    });
    dom.input.value = 'check';
    const done = dom.page.sendMessage();
    await waitFor(() => stream.pending.length === 1);
    stream.push('event: content\ndata: "Half"\n\n');
    await waitFor(() => stream.pending.length === 1 && stream.delivered === 1);

    dom.document.dispatchEvent('keydown', { key: 'Escape' });
    assert.strictEqual(dom.sendBtn.textContent, 'Stopping\u2026');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'stopping');
    assert.strictEqual(calls[0].init.signal.aborted, true);

    await done;
    assert.strictEqual(dom.sendBtn.textContent, 'Send');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'idle');

    // Escape while idle does nothing.
    const noticesBefore = dom.chatMessages.childNodes.filter((n) => n.classList.contains('system-notice')).length;
    dom.document.dispatchEvent('keydown', { key: 'Escape' });
    assert.strictEqual(dom.chatMessages.childNodes.filter((n) => n.classList.contains('system-notice')).length, noticesBefore);
    assert.strictEqual(dom.sendBtn.textContent, 'Send');
  });

  await asyncTest('U1 behavior: real network error shows Connection error banner without Stopped notice', async () => {
    const dom = createMiniDom(html, {
      fetch: () => Promise.reject(new TypeError('network down')),
    });
    dom.input.value = 'hello';
    await dom.page.sendMessage();

    const errors = dom.chatMessages.childNodes.filter((n) => n.classList.contains('error-banner'));
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].textContent.includes('Connection error: network down'));
    const notices = dom.chatMessages.childNodes.filter((n) => n.classList.contains('system-notice'));
    assert.strictEqual(notices.length, 0);
    assert.strictEqual(dom.sendBtn.textContent, 'Send');
    assert.strictEqual(dom.sendBtn.getAttribute('data-state'), 'idle');
  });

  test('C3.3 behavior: visualViewport resize scrolls chatContainer to bottom', () => {
    const dom = createMiniDom(html);
    dom.chatContainer.scrollHeight = 950;
    dom.chatContainer.scrollTop = 100;
    dom.visualViewport.dispatchEvent('resize');
    assert.strictEqual(dom.chatContainer.scrollTop, 950);
  });

  test('C2.3 behavior: blocks stay plain during streaming, highlight on finalize, and >20000 chars stay plain', () => {
    const h = loadPage(html);
    const md = '```json\n{"a": 1}\n```';
    const streamingHtml = h.page.renderMarkdown(md);
    assert.ok(!streamingHtml.includes('tok-'), 'streaming render must stay plain: ' + streamingHtml);
    const finalHtml = h.page.renderMarkdown(md, true);
    assert.ok(finalHtml.includes('tok-k') && finalHtml.includes('tok-n'), 'finalized render must highlight: ' + finalHtml);

    // Block > 20000 chars stays plain even in highlight() and finalized renderMarkdown().
    const huge = '{"k": "' + 'x'.repeat(20005) + '"}';
    assert.ok(!h.page.highlight(huge, 'json').includes('tok-'), 'highlight() must leave >20000 chars plain');
    const hugeHtml = h.page.renderMarkdown('```json\n' + huge + '\n```', true);
    assert.ok(!hugeHtml.includes('tok-'), 'wrapCodeBlock must leave >20000 chars plain');
  });

  test('C3.5 behavior: tool badges beyond two rows collapse into +N and expand when clicked', () => {
    const h = loadPage(html);
    // Simulate 5 badges laid out across 3 rows (offsetTop 0, 0, 30, 30, 60).
    const tops = [0, 0, 30, 30, 60];
    const badges = [];
    for (let i = 0; i < 5; i++) {
      const b = h.page.addToolBadge('tool_' + i);
      b.offsetTop = tops[i];
      badges.push(b);
    }
    const container = h.body.querySelector('.tool-badges');
    assert.ok(container, 'tool-badges container created');
    // Re-run collapse after setting simulated layout offsetTop values.
    h.page.updateToolBadgesCollapse(container);
    const more = container.querySelector('.tool-badge-more');
    assert.ok(more, 'overflow creates +N badge');
    assert.strictEqual(more.textContent, '+1');
    assert.strictEqual(badges[4].classList.contains('tool-badge-hidden'), true);
    assert.strictEqual(badges[0].classList.contains('tool-badge-hidden'), false);

    // Tapping +N reveals all hidden badges and removes the +N badge.
    more.click();
    assert.strictEqual(badges[4].classList.contains('tool-badge-hidden'), false);
    assert.strictEqual(container.querySelector('.tool-badge-more'), null);
  });

  // ==================== 3. Server disconnect & heartbeat tests (C1.4-C1.7) ====================

  test('C1.5: default SSE heartbeat interval is 15000 ms', () => {
    assert.ok(middlewareMod._sources, 'middleware exports _sources');
    assert.strictEqual(middlewareMod._sources.sseHeartbeatMs, 15000);
  });

  test('C1.7: public DebugEngine.chat signature stays 3 parameters', () => {
    assert.strictEqual(DebugEngine.prototype.chat.length, 3, 'DebugEngine.chat must keep its 3-parameter public signature');
  });

  const llmSrv = await startConfigurableLlmServer();
  const handler = createHttpHandler(new AgentConfig({
    enabled: true,
    apiKey: '',
    rateLimitPerMinute: 0,
    maxBodyBytes: 0,
    maxSessions: 0,
    sessionTtlSeconds: 0,
    maxHistoryMessages: 0,
    allowMutatingTools: true,
    llm: {
      apiKey: 'mock-key',
      baseUrl: `http://127.0.0.1:${llmSrv.port}/v1`,
      model: 'mock-model',
      maxToolRounds: 4,
      maxRetries: 0,
    },
  }));
  const appSrv = await listen(http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.writableEnded) { res.writeHead(404); res.end(); }
  }));
  const sharedEngine = middlewareMod.getEngine();

  function postChatStream(port, payload, timeoutMs = 5000) {
    const body = JSON.stringify(payload);
    return withTimeout(new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/agent/api/chat',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      }, (res) => resolve({ req, res }));
      req.on('error', reject);
      req.write(body);
      req.end();
    }), timeoutMs, 'postChatStream response headers');
  }

  function readAllResponse(res, timeoutMs = 5000) {
    return withTimeout(new Promise((resolve, reject) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(buf));
      res.on('error', reject);
    }), timeoutMs, 'response stream end');
  }

  try {
    // 3a. Client disconnects while tool 1 (serial/mutating) is executing; tool 2 must not run,
    //     no second model request, history paired with {"error":"cancelled by user"}, follow-up accepted.
    await asyncTest('C1.4 C1.6 C1.7: disconnect while tool runs stops remaining tools, skips 2nd LLM call, and pairs history', async () => {
      const tool1Name = 'm7_mut_slow_1';
      const tool2Name = 'm7_mut_never_2';
      let tool1Calls = 0;
      let tool2Calls = 0;
      let releaseTool1;
      let tool1StartedResolve;
      const tool1Started = new Promise((r) => { tool1StartedResolve = r; });

      registry.register(new ToolDefinition(tool1Name, 'Slow mutating tool 1', async () => {
        tool1Calls++;
        tool1StartedResolve();
        await new Promise((r) => { releaseTool1 = r; });
        return { ok: 'tool1-done' };
      }, {}, true));
      registry.register(new ToolDefinition(tool2Name, 'Mutating tool 2 that must be cancelled', async () => {
        tool2Calls++;
        return { ok: 'tool2-should-not-run' };
      }, {}, true));

      const sessionId = 'm7-disconnect-mid-tool';
      llmSrv.setHandler((payload, _req, res, callNo) => {
        if (callNo === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          writeSseChunk(res, {
            role: 'assistant',
            content: null,
            tool_calls: [
              { index: 0, id: 'call_a', type: 'function', function: { name: tool1Name, arguments: '{}' } },
              { index: 1, id: 'call_b', type: 'function', function: { name: tool2Name, arguments: '{}' } },
            ],
          });
          writeSseChunk(res, {}, 'tool_calls');
        } else {
          // Verify paired history on follow-up request (a strict OpenAI provider rejects unpaired tool_calls).
          const msgs = payload.messages || [];
          const assistantIdx = msgs.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
          if (assistantIdx < 0) {
            res.writeHead(400);
            res.end('missing assistant tool_calls');
            return;
          }
          const expectedIds = msgs[assistantIdx].tool_calls.map((tc) => tc.id);
          const actualIds = msgs.slice(assistantIdx + 1, assistantIdx + 1 + expectedIds.length)
            .filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
          if (JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
            res.writeHead(400);
            res.end('unpaired tool history');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          writeSseChunk(res, { role: 'assistant', content: 'follow-up accepted' });
          writeSseChunk(res, {}, 'stop');
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });

      try {
        const { req, res } = await postChatStream(appSrv.port, { message: 'start turn', sessionId });
        assert.strictEqual(res.statusCode, 200);
        await withTimeout(tool1Started, 5000, 'tool1Started');

        // Disconnect the client while tool 1 is still in flight.
        req.destroy();
        await sleep(80);
        // Tool 1 is NOT interrupted by disconnect (C1.6); release it now.
        releaseTool1();
        releaseTool1 = null;

        const session = sharedEngine.sessions.get(sessionId);
        await waitFor(() => session && session.messages.filter((m) => m.role === 'tool').length === 2, 5000, '2 tool messages');
        await sleep(100);

        assert.strictEqual(tool1Calls, 1, 'tool 1 ran once and finished');
        assert.strictEqual(tool2Calls, 0, 'tool 2 must NOT run after disconnect');
        assert.strictEqual(llmSrv.requests.length, 1, 'no second model request after disconnect');

        const toolMsgs = session.messages.filter((m) => m.role === 'tool');
        assert.strictEqual(toolMsgs.length, 2, 'both tool calls have paired results');
        assert.strictEqual(toolMsgs[0].tool_call_id, 'call_a');
        assert.deepStrictEqual(JSON.parse(toolMsgs[0].content), { ok: 'tool1-done' });
        assert.strictEqual(toolMsgs[1].tool_call_id, 'call_b');
        assert.deepStrictEqual(JSON.parse(toolMsgs[1].content), { error: 'cancelled by user' });

        // Follow-up request in the same session must succeed and be accepted by the strict mock LLM.
        const follow = await postChatStream(appSrv.port, { message: 'next turn', sessionId });
        const body = await readAllResponse(follow.res);
        assert.strictEqual(follow.res.statusCode, 200);
        assert.ok(body.includes('follow-up accepted'), 'follow-up reply missing: ' + body);
        assert.ok(body.includes('event: done'), 'follow-up did not finish');
        assert.strictEqual(llmSrv.requests.length, 2, 'exactly one follow-up LLM call');
      } finally {
        if (releaseTool1) releaseTool1();
        registry.tools.delete(tool1Name);
        registry.tools.delete(tool2Name);
      }
    });

    // 3b. Model returns one tool call then hangs before closing stream; client disconnects ->
    //     0 tool executions, paired {"error":"cancelled by user"}, no second LLM call.
    await asyncTest('C1.4 C1.6 C1.7: disconnect while LLM hangs after emitting a tool call skips executing the tool and pairs history', async () => {
      const toolName = 'm7_ro_never_called';
      let toolCallsCount = 0;
      let finishModelStream;
      let chunkSentResolve;
      const chunkSent = new Promise((r) => { chunkSentResolve = r; });

      registry.register(new ToolDefinition(toolName, 'Tool that must not run', async () => {
        toolCallsCount++;
        return { ok: true };
      }));

      const sessionId = 'm7-disconnect-during-llm';
      llmSrv.setHandler((_payload, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSseChunk(res, {
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, id: 'call_hang', type: 'function', function: { name: toolName, arguments: '{}' } }],
        });
        writeSseChunk(res, {}, 'tool_calls');
        chunkSentResolve();
        // Hang the model stream briefly until released after client disconnect.
        finishModelStream = () => {
          res.write('data: [DONE]\n\n');
          res.end();
        };
      });

      try {
        const { req, res } = await postChatStream(appSrv.port, { message: 'hang model', sessionId });
        assert.strictEqual(res.statusCode, 200);
        await withTimeout(chunkSent, 5000, 'chunkSent');

        // Client disconnects while model stream is still open.
        req.destroy();
        await sleep(80);
        finishModelStream();
        finishModelStream = null;

        const session = sharedEngine.sessions.get(sessionId);
        await waitFor(() => session && session.messages.some((m) => m.role === 'tool'), 5000, 'cancelled tool msg');
        await sleep(100);

        assert.strictEqual(toolCallsCount, 0, 'tool must not execute once client has disconnected');
        assert.strictEqual(llmSrv.requests.length, 1, 'no second model request');
        const toolMsgs = session.messages.filter((m) => m.role === 'tool');
        assert.strictEqual(toolMsgs.length, 1);
        assert.strictEqual(toolMsgs[0].tool_call_id, 'call_hang');
        assert.deepStrictEqual(JSON.parse(toolMsgs[0].content), { error: 'cancelled by user' });
      } finally {
        if (finishModelStream) finishModelStream();
        registry.tools.delete(toolName);
      }
    });

    // 3c. Concurrent read-only batch (>4 calls): disconnect during wave 1 skips wave 2 and pairs history.
    await asyncTest('C1.6 C1.7: concurrent read-only batch skips wave 2 on disconnect and pairs all 6 tool calls', async () => {
      const names = [];
      let ran = 0;
      let wave1Started = 0;
      let wave1ReadyResolve;
      const wave1Ready = new Promise((r) => { wave1ReadyResolve = r; });
      const releases = [];

      for (let i = 0; i < 6; i++) {
        const n = `m7_ro_batch_${i}`;
        names.push(n);
        registry.register(new ToolDefinition(n, `Batch RO ${i}`, async () => {
          ran++;
          if (i < 4) {
            wave1Started++;
            if (wave1Started === 4) wave1ReadyResolve();
            await new Promise((r) => releases.push(r));
          }
          return { idx: i };
        }));
      }

      const sessionId = 'm7-disconnect-ro-batch';
      llmSrv.setHandler((_payload, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSseChunk(res, {
          role: 'assistant',
          content: null,
          tool_calls: names.map((n, i) => ({
            index: i, id: `ro_${i}`, type: 'function', function: { name: n, arguments: '{}' },
          })),
        });
        writeSseChunk(res, {}, 'tool_calls');
        res.write('data: [DONE]\n\n');
        res.end();
      });

      try {
        const { req } = await postChatStream(appSrv.port, { message: 'batch', sessionId });
        await withTimeout(wave1Ready, 5000, 'wave1Ready');
        req.destroy();
        await sleep(80);
        for (const r of releases.splice(0)) r();

        const session = sharedEngine.sessions.get(sessionId);
        await waitFor(() => session && session.messages.filter((m) => m.role === 'tool').length === 6, 5000, '6 batch tool msgs');
        await sleep(100);

        assert.strictEqual(ran, 4, `only wave 1 (4 calls) should execute, got ${ran}`);
        assert.strictEqual(llmSrv.requests.length, 1, 'no second LLM call');
        const toolMsgs = session.messages.filter((m) => m.role === 'tool');
        assert.deepStrictEqual(toolMsgs.map((m) => m.tool_call_id), names.map((_, i) => `ro_${i}`));
        for (let i = 0; i < 4; i++) assert.deepStrictEqual(JSON.parse(toolMsgs[i].content), { idx: i });
        for (let i = 4; i < 6; i++) assert.deepStrictEqual(JSON.parse(toolMsgs[i].content), { error: 'cancelled by user' });
      } finally {
        for (const r of releases.splice(0)) r();
        for (const n of names) registry.tools.delete(n);
      }
    });

    // 3c2. Batch of 60 fast synchronous-ish read-only tools (mirrors stop_probe.py --count 60):
    //      disconnecting on the first tool_start must cancel most of the batch (event loop yields
    //      let res.on('close') fire instead of running all 60 calls in one microtask chain).
    await asyncTest('C1.4 C1.6 C1.7: fast-tool batch (60 calls) detects client disconnect before executing the whole batch', async () => {
      const count = 60;
      const sessionId = 'm7-disconnect-fast-batch';

      llmSrv.setHandler((payload, _req, res, callNo) => {
        if (callNo === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          writeSseChunk(res, {
            role: 'assistant',
            content: null,
            tool_calls: Array.from({ length: count }, (_, i) => ({
              index: i,
              id: `fast_${i}`,
              type: 'function',
              function: { name: 'get_build_info', arguments: '{}' },
            })),
          });
          writeSseChunk(res, {}, 'tool_calls');
        } else {
          const msgs = payload.messages || [];
          const assistantIdx = msgs.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
          const expectedIds = assistantIdx >= 0 ? msgs[assistantIdx].tool_calls.map((tc) => tc.id) : [];
          const actualIds = assistantIdx >= 0
            ? msgs.slice(assistantIdx + 1, assistantIdx + 1 + expectedIds.length)
              .filter((m) => m.role === 'tool').map((m) => m.tool_call_id)
            : [];
          if (assistantIdx < 0 || JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
            res.writeHead(400);
            res.end('unpaired tool history');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          writeSseChunk(res, { role: 'assistant', content: 'fast-follow-ok' });
          writeSseChunk(res, {}, 'stop');
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });

      const { req, res } = await postChatStream(appSrv.port, { message: 'run 60 fast tools', sessionId });
      assert.strictEqual(res.statusCode, 200);

      // Disconnect as soon as the first tool_start frame arrives.
      await withTimeout(new Promise((resolve, reject) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes('event: tool_start')) {
            req.destroy();
            resolve();
          }
        });
        res.on('end', () => reject(new Error('stream ended before first tool_start')));
        res.on('error', () => resolve());
      }), 5000, 'first tool_start on fast batch');

      const session = sharedEngine.sessions.get(sessionId);
      await waitFor(() => session && session.messages.filter((m) => m.role === 'tool').length === count, 5000, '60 fast tool msgs');
      await sleep(150);

      assert.strictEqual(llmSrv.requests.length, 1, 'no second LLM request after client disconnected');
      const toolMsgs = session.messages.filter((m) => m.role === 'tool');
      assert.strictEqual(toolMsgs.length, count, 'all 60 tool calls paired');
      const cancelledCount = toolMsgs.filter((m) => {
        try { return JSON.parse(m.content).error === 'cancelled by user'; } catch (_) { return false; }
      }).length;
      const executedCount = count - cancelledCount;
      assert.ok(cancelledCount > 0, `expected cancelled fast tool calls, got 0 (${executedCount} executed)`);
      assert.ok(executedCount <= count / 2, `too many fast tools executed after disconnect: ${executedCount}/${count}`);

      // Follow-up in same session must be accepted with paired history.
      const follow = await postChatStream(appSrv.port, { message: 'after fast stop', sessionId });
      const body = await readAllResponse(follow.res);
      assert.strictEqual(follow.res.statusCode, 200);
      assert.ok(body.includes('fast-follow-ok'), 'follow-up failed: ' + body);
      assert.strictEqual(llmSrv.requests.length, 2);
    });

    // 3d. Checkpoint before final summary (maxToolRounds = 1).
    await asyncTest('C1.6 C1.7: disconnect before final summary skips the final summary model call', async () => {
      const toolName = 'm7_ro_last_round';
      let startedResolve;
      const started = new Promise((r) => { startedResolve = r; });
      let releaseTool;
      registry.register(new ToolDefinition(toolName, 'Last round tool', async () => {
        startedResolve();
        await new Promise((r) => { releaseTool = r; });
        return { done: 1 };
      }));

      const prevRounds = sharedEngine.config.llm.maxToolRounds;
      sharedEngine.config.llm.maxToolRounds = 1;
      const sessionId = 'm7-disconnect-before-summary';

      llmSrv.setHandler((_payload, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSseChunk(res, {
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, id: 'call_last', type: 'function', function: { name: toolName, arguments: '{}' } }],
        });
        writeSseChunk(res, {}, 'tool_calls');
        res.write('data: [DONE]\n\n');
        res.end();
      });

      try {
        const { req } = await postChatStream(appSrv.port, { message: 'one round', sessionId });
        await withTimeout(started, 5000, 'last round tool started');
        req.destroy();
        await sleep(80);
        releaseTool();
        releaseTool = null;

        const session = sharedEngine.sessions.get(sessionId);
        await waitFor(() => session && session.messages.some((m) => m.role === 'tool'), 5000, 'last round tool msg');
        await sleep(120);

        assert.strictEqual(llmSrv.requests.length, 1, 'final summary model request must be skipped');
      } finally {
        if (releaseTool) releaseTool();
        sharedEngine.config.llm.maxToolRounds = prevRounds;
        registry.tools.delete(toolName);
      }
    });

    // 3e. Heartbeat `: ping\n\n` on a silent model.
    await asyncTest('C1.5: a silent model emits : ping heartbeat within the configured interval', async () => {
      const prevHb = middlewareMod._sources.sseHeartbeatMs;
      middlewareMod._sources.sseHeartbeatMs = 60;
      const sessionId = 'm7-heartbeat';

      llmSrv.setHandler((_payload, _req, res) => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          writeSseChunk(res, { role: 'assistant', content: 'after silence' });
          writeSseChunk(res, {}, 'stop');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 200);
      });

      try {
        const { res } = await postChatStream(appSrv.port, { message: 'slow model', sessionId });
        const raw = await readAllResponse(res);
        assert.strictEqual(res.statusCode, 200);
        assert.ok(raw.includes(': ping\n\n'), 'expected : ping heartbeat in stream: ' + JSON.stringify(raw));
        assert.ok(raw.includes('after silence'), 'expected model content after heartbeat');
        assert.ok(raw.includes('event: done'), 'expected done event');
      } finally {
        middlewareMod._sources.sseHeartbeatMs = prevHb;
      }
    });

    // 3f. Failed write (e.g. heartbeat write failing) sets the cancel flag too (C1.5).
    await asyncTest('C1.5: a failed SSE write sets the cancel flag and stops the engine at the next checkpoint', async () => {
      const prevHb = middlewareMod._sources.sseHeartbeatMs;
      middlewareMod._sources.sseHeartbeatMs = 30;
      const toolName = 'm7_write_fail_tool';
      let toolRuns = 0;
      registry.register(new ToolDefinition(toolName, 'Tool after write failure', async () => {
        toolRuns++;
        return { ok: true };
      }));

      let releaseModel;
      const engine = new DebugEngine(new AgentConfig({
        enabled: true,
        apiKey: '',
        allowMutatingTools: true,
        llm: { apiKey: 'k', maxToolRounds: 3, maxRetries: 0 },
      }));
      let modelCalls = 0;
      engine.llm.chatCompletionStreamRaw = (_req, h) => {
        modelCalls++;
        releaseModel = () => h.onComplete(
          [{ id: 'wf_1', type: 'function', function: { name: toolName, arguments: '{}' } }],
          'tool_calls',
          null
        );
      };

      // Fake response whose write fails on the first heartbeat write (no `close` event emitted).
      let writeAttempts = 0;
      const fakeRes = {
        writableEnded: false,
        destroyed: false,
        headersSent: true,
        on() {},
        removeListener() {},
        write(_chunk, cb) {
          writeAttempts++;
          if (typeof cb === 'function') cb(new Error('EPIPE'));
          return false;
        },
        end() { this.writableEnded = true; },
      };

      try {
        const chatPromise = middlewareMod._runChat(engine, fakeRes, 'hello', 'm7-write-fail');
        await waitFor(() => writeAttempts >= 1 && typeof releaseModel === 'function', 5000, 'write fail + releaseModel');
        await sleep(30);
        releaseModel();
        releaseModel = null;
        await withTimeout(chatPromise, 5000, 'write-fail chatPromise');

        assert.strictEqual(modelCalls, 1, 'no second model call after failed write');
        assert.strictEqual(toolRuns, 0, 'tool did not run once failed write set cancel flag');
        const session = engine.sessions.get('m7-write-fail');
        const toolMsg = session.messages.find((m) => m.role === 'tool');
        assert.ok(toolMsg, 'cancelled tool call still recorded');
        assert.deepStrictEqual(JSON.parse(toolMsg.content), { error: 'cancelled by user' });
      } finally {
        if (releaseModel) releaseModel();
        middlewareMod._sources.sseHeartbeatMs = prevHb;
        registry.tools.delete(toolName);
      }
    });

    // 3h. Real browser-style fetch() + AbortController abort against Express router (C1.1 + C1.4 + C1.6 + C1.7).
    await asyncTest('C1.4 C1.6 C1.7: Express router detects real fetch() AbortController.abort() and pairs history', async () => {
      setAllowMutatingTools(true);
      const express = require('express');
      const expApp = express();
      expApp.use(express.json());
      expApp.use(createExpressRouter(new AgentConfig({
        enabled: true, apiKey: '', rateLimitPerMinute: 0, maxBodyBytes: 0,
        allowMutatingTools: true,
        llm: { apiKey: 'mock-key', baseUrl: `http://127.0.0.1:${llmSrv.port}/v1`, model: 'mock-model', maxToolRounds: 4, maxRetries: 0 },
      })));
      const expSrv = await listen(http.createServer(expApp));

      const t1 = 'm7_exp_slow';
      const t2 = 'm7_exp_skipped';
      let t1Runs = 0;
      let t2Runs = 0;
      let t1StartedResolve;
      const t1Started = new Promise((r) => { t1StartedResolve = r; });
      let releaseT1;
      registry.register(new ToolDefinition(t1, 'Express slow tool', async () => {
        t1Runs++;
        t1StartedResolve();
        await new Promise((r) => { releaseT1 = r; });
        return { exp: 'ok' };
      }, {}, true));
      registry.register(new ToolDefinition(t2, 'Express skipped tool', async () => {
        t2Runs++;
        return { exp: 'skip' };
      }, {}, true));

      const sessionId = 'm7-express-fetch-abort';
      llmSrv.setHandler((_payload, _req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSseChunk(res, {
          role: 'assistant',
          content: null,
          tool_calls: [
            { index: 0, id: 'exp_1', type: 'function', function: { name: t1, arguments: '{}' } },
            { index: 1, id: 'exp_2', type: 'function', function: { name: t2, arguments: '{}' } },
          ],
        });
        writeSseChunk(res, {}, 'tool_calls');
        res.write('data: [DONE]\n\n');
        res.end();
      });

      try {
        const ac = new AbortController();
        const resp = await withTimeout(fetch(`http://127.0.0.1:${expSrv.port}/agent/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'via express', sessionId }),
          signal: ac.signal,
        }), 5000, 'express fetch headers');
        assert.strictEqual(resp.status, 200);
        const reader = resp.body.getReader();
        await withTimeout(t1Started, 5000, 'express t1Started');
        // Consume the tool_start frame so the next read() is pending when we abort.
        const firstChunk = await withTimeout(reader.read(), 5000, 'express firstChunk');
        assert.strictEqual(firstChunk.done, false);
        const readPromise = reader.read().catch((err) => err);

        ac.abort();
        const aborted = await withTimeout(readPromise, 5000, 'express abort read');
        assert.strictEqual(aborted.name, 'AbortError');
        await sleep(80);
        releaseT1();
        releaseT1 = null;

        const session = sharedEngine.sessions.get(sessionId);
        await waitFor(() => session && session.messages.filter((m) => m.role === 'tool').length === 2, 5000, 'express 2 tool msgs');
        await sleep(80);

        assert.strictEqual(t1Runs, 1);
        assert.strictEqual(t2Runs, 0);
        assert.strictEqual(llmSrv.requests.length, 1);
        const toolMsgs = session.messages.filter((m) => m.role === 'tool');
        assert.deepStrictEqual(JSON.parse(toolMsgs[1].content), { error: 'cancelled by user' });
      } finally {
        if (releaseT1) releaseT1();
        await expSrv.close();
        registry.tools.delete(t1);
        registry.tools.delete(t2);
      }
    });

    // 3g. Library caller passing no cancel flag sees unchanged behavior (C1.4, C1.7).
    await asyncTest('C1.4 C1.7: library caller calling engine.chat(msg, sid, cb) with 3 args sees no change', async () => {
      const engine = new DebugEngine(new AgentConfig({
        enabled: true,
        apiKey: '',
        llm: { apiKey: 'k', maxToolRounds: 3, maxRetries: 0 },
      }));
      engine.llm.chatCompletionStreamRaw = (_req, h) => {
        setImmediate(() => {
          h.onContent('plain reply');
          h.onComplete([], 'stop', null);
        });
      };
      const chunks = [];
      let completed = false;
      const ret = await engine.chat('hello', 'lib-caller', {
        onContent: (c) => chunks.push(c),
        onToolStart: () => {},
        onToolResult: () => {},
        onComplete: () => { completed = true; },
        onError: (e) => { throw new Error('unexpected error: ' + e); },
        onContextCompressed: () => {},
      });
      assert.strictEqual(ret, undefined, 'engine.chat returns void');
      assert.strictEqual(completed, true);
      assert.strictEqual(chunks.join(''), 'plain reply');
    });
  } finally {
    setAllowMutatingTools(false);
    await appSrv.close();
    await llmSrv.close();
  }

  clearTimeout(watchdog);
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  clearTimeout(watchdog);
  console.error('Test runner error:', e);
  process.exit(1);
});
