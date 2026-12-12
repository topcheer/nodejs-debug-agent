'use strict';

/**
 * M4 client IP & trusted proxies tests for nodejs-debug-agent.
 *
 * Verifies:
 *  - No forwarding headers -> direct peer address (with port/brackets/zone/mapped-v4 normalized)
 *  - Untrusted public peer with forged X-Forwarded-For -> header ignored, peer address used
 *  - Trusted peer (loopback, RFC1918, IPv6 ULA/link-local/::1, or DEBUG_AGENT_TRUSTED_PROXIES)
 *    walks X-Forwarded-For right-to-left skipping trusted proxies and stops on invalid entries
 *  - Only X-Forwarded-For is consulted (X-Real-IP, CF-Connecting-IP, etc. ignored)
 *  - Invalid DEBUG_AGENT_TRUSTED_PROXIES entries warn once and are ignored without crashing
 *  - Rate limiting through the real middleware HTTP path enforces per-client budgets and
 *    blocks X-Forwarded-For spoofing
 *
 * Run: node test/client-ip.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const http = require('http');

const {
  AgentConfig, createHttpHandler, resolveClientIP, parseTrustedProxies,
} = require('../src');
const { RequestGuard, clientIP } = require('../src/middleware');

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

function startServer(cfg) {
  const handler = createHttpHandler(cfg);
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => {
          server.closeAllConnections && server.closeAllConnections();
          server.close(r);
        }),
      });
    });
  });
}

function postChat(port, body, headers = {}) {
  const sendHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/agent/api/chat', headers: sendHeaders },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M4 client IP & trusted proxies tests\n');

  test('exports resolveClientIP and parseTrustedProxies from package root', () => {
    assert.strictEqual(typeof resolveClientIP, 'function', 'resolveClientIP must be exported');
    assert.strictEqual(typeof parseTrustedProxies, 'function', 'parseTrustedProxies must be exported');
  });

  test('no headers: returns normalized direct peer address', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(resolveClientIP('198.51.100.7', {}, empty), '198.51.100.7');
    assert.strictEqual(resolveClientIP('198.51.100.7:4444', {}, empty), '198.51.100.7');
    assert.strictEqual(resolveClientIP('127.0.0.1', {}, empty), '127.0.0.1');
    assert.strictEqual(resolveClientIP('::1', {}, empty), '::1');
    assert.strictEqual(resolveClientIP('[::1]:1234', {}, empty), '::1');
    assert.strictEqual(resolveClientIP('[2001:db8::1]:4444', {}, empty), '2001:db8::1');
    assert.strictEqual(resolveClientIP('fe80::1%eth0', {}, empty), 'fe80::1');
    assert.strictEqual(resolveClientIP('[fe80::1%en0]:8080', {}, empty), 'fe80::1');
    assert.strictEqual(resolveClientIP('::ffff:198.51.100.7', {}, empty), '198.51.100.7');
    assert.strictEqual(resolveClientIP('[::ffff:127.0.0.1]:5555', {}, empty), '127.0.0.1');
  });

  test('untrusted public peer with forged X-Forwarded-For: header is ignored and peer address is used', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('198.51.100.7', { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, empty),
      '198.51.100.7'
    );
    assert.strictEqual(
      resolveClientIP('203.0.113.10', { 'X-Forwarded-For': '198.51.100.7' }, empty),
      '203.0.113.10'
    );
    assert.strictEqual(
      resolveClientIP('::ffff:198.51.100.7', { 'x-forwarded-for': '1.2.3.4' }, empty),
      '198.51.100.7'
    );
  });

  test('loopback peer with X-Forwarded-For "1.2.3.4, 5.6.7.8" picks rightmost untrusted hop 5.6.7.8', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('127.0.0.1', { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, empty),
      '5.6.7.8'
    );
    assert.strictEqual(
      resolveClientIP('::ffff:127.0.0.1', { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, empty),
      '5.6.7.8'
    );
    // Array header form behaves identically to comma-joined string
    assert.strictEqual(
      resolveClientIP('127.0.0.1', { 'x-forwarded-for': ['1.2.3.4', '5.6.7.8'] }, empty),
      '5.6.7.8'
    );
  });

  test('private peer 10.0.0.2 with X-Forwarded-For "1.2.3.4, 10.0.0.1" skips trusted hops right-to-left', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('10.0.0.2', { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, empty),
      '1.2.3.4'
    );
    assert.strictEqual(
      resolveClientIP('172.16.5.4', { 'x-forwarded-for': '198.51.100.9, 192.168.1.10, 10.0.0.1' }, empty),
      '198.51.100.9'
    );
    // 172.32.0.1 is NOT in 172.16.0.0/12 (public)
    assert.strictEqual(
      resolveClientIP('172.32.0.1', { 'x-forwarded-for': '1.2.3.4' }, empty),
      '172.32.0.1'
    );
    // All hops trusted -> returns leftmost valid trusted IP
    assert.strictEqual(
      resolveClientIP('10.0.0.2', { 'x-forwarded-for': '192.168.1.50, 10.0.0.1' }, empty),
      '192.168.1.50'
    );
  });

  test('DEBUG_AGENT_TRUSTED_PROXIES allowlist (exact IP and CIDR) enables forwarding from listed public proxies', () => {
    const exactList = parseTrustedProxies('203.0.113.10');
    const emptyList = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('203.0.113.10', { 'x-forwarded-for': '198.51.100.7' }, exactList),
      '198.51.100.7'
    );
    assert.strictEqual(
      resolveClientIP('203.0.113.10', { 'x-forwarded-for': '198.51.100.7' }, emptyList),
      '203.0.113.10'
    );

    // CIDR prefix match
    const cidrList = parseTrustedProxies('203.0.113.0/24, 2001:db8:abcd::/48');
    assert.strictEqual(
      resolveClientIP('203.0.113.42', { 'x-forwarded-for': '198.51.100.8, 203.0.113.99' }, cidrList),
      '198.51.100.8'
    );
    // Outside /24 -> untrusted
    assert.strictEqual(
      resolveClientIP('203.0.114.1', { 'x-forwarded-for': '198.51.100.8' }, cidrList),
      '203.0.114.1'
    );
    // IPv6 CIDR match
    assert.strictEqual(
      resolveClientIP('2001:db8:abcd::5', { 'x-forwarded-for': '198.51.100.9' }, cidrList),
      '198.51.100.9'
    );
    // IPv4-mapped IPv6 peer matches IPv4 CIDR
    assert.strictEqual(
      resolveClientIP('::ffff:203.0.113.10', { 'x-forwarded-for': '198.51.100.7' }, cidrList),
      '198.51.100.7'
    );
  });

  test('IPv6 peer ([::1]:1234, ::1, fc00::/7, fe80::/10) with X-Forwarded-For "2001:db8::1, 10.0.0.9" -> 2001:db8::1', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('[::1]:1234', { 'x-forwarded-for': '2001:db8::1, 10.0.0.9' }, empty),
      '2001:db8::1'
    );
    assert.strictEqual(
      resolveClientIP('::1', { 'x-forwarded-for': '2001:db8::1, 10.0.0.9' }, empty),
      '2001:db8::1'
    );
    assert.strictEqual(
      resolveClientIP('fd12:3456::1', { 'x-forwarded-for': '2001:db8::2, fe80::1%eth0' }, empty),
      '2001:db8::2'
    );
    assert.strictEqual(
      resolveClientIP('[fe80::1%en0]:8080', { 'x-forwarded-for': '[2001:db8::3]:9000' }, empty),
      '2001:db8::3'
    );
  });

  test('non-XFF headers (X-Real-IP, CF-Connecting-IP) are ignored and invalid XFF entries stop at last valid IP', () => {
    const empty = parseTrustedProxies('');
    assert.strictEqual(
      resolveClientIP('127.0.0.1', { 'x-real-ip': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' }, empty),
      '127.0.0.1'
    );
    // Invalid rightmost entry -> stop immediately, fall back to peer
    assert.strictEqual(
      resolveClientIP('127.0.0.1', { 'x-forwarded-for': '1.2.3.4, not-an-ip' }, empty),
      '127.0.0.1'
    );
    // Valid trusted hop then invalid entry -> stop and return last valid hop
    assert.strictEqual(
      resolveClientIP('127.0.0.1', { 'x-forwarded-for': 'garbage, 10.0.0.1' }, empty),
      '10.0.0.1'
    );
  });

  test('invalid DEBUG_AGENT_TRUSTED_PROXIES entries log a warning and are ignored without throwing', () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    let parsed;
    try {
      parsed = parseTrustedProxies('not-an-ip, 203.0.113.0/33, 2001:db8::/129, 203.0.113.10');
    } finally {
      console.warn = origWarn;
    }

    assert.strictEqual(warnings.length, 3, `expected 3 warnings for 3 invalid entries, got ${JSON.stringify(warnings)}`);
    assert.strictEqual(
      resolveClientIP('203.0.113.10', { 'x-forwarded-for': '198.51.100.7' }, parsed),
      '198.51.100.7'
    );
  });

  test('AgentConfig reads DEBUG_AGENT_TRUSTED_PROXIES from env and programmatic options', () => {
    const saved = process.env.DEBUG_AGENT_TRUSTED_PROXIES;
    try {
      delete process.env.DEBUG_AGENT_TRUSTED_PROXIES;
      assert.deepStrictEqual(new AgentConfig().trustedProxies, []);

      process.env.DEBUG_AGENT_TRUSTED_PROXIES = ' 203.0.113.10 , 198.51.100.0/24 ';
      assert.deepStrictEqual(AgentConfig.fromEnv().trustedProxies, ['203.0.113.10', '198.51.100.0/24']);

      // Explicit option overrides env
      assert.deepStrictEqual(
        new AgentConfig({ trustedProxies: '203.0.113.20' }).trustedProxies,
        ['203.0.113.20']
      );
      assert.deepStrictEqual(
        new AgentConfig({ trustedProxies: ['203.0.113.30', '203.0.113.0/24'] }).trustedProxies,
        ['203.0.113.30', '203.0.113.0/24']
      );
    } finally {
      if (saved === undefined) delete process.env.DEBUG_AGENT_TRUSTED_PROXIES;
      else process.env.DEBUG_AGENT_TRUSTED_PROXIES = saved;
    }
  });

  await asyncTest('rate limit (real HTTP middleware): separate clients behind same proxy get independent budgets; forged left-hand XFF cannot bypass limit', async () => {
    const cfg = new AgentConfig({
      enabled: true,
      apiKey: '',
      maxBodyBytes: 64,
      rateLimitPerMinute: 2,
      llm: { apiKey: 'test-key', maxToolRounds: 1 },
    });
    const srv = await startServer(cfg);
    // Oversized body answers 413 after passing rate limit, so no LLM is touched.
    const big = '{"message":"' + 'a'.repeat(120) + '"}';

    try {
      // Client A behind a single loopback proxy tries to spoof different left-hand XFF values.
      // The proxy appends real client IP 198.51.100.1 on the right: all 3 must count against 198.51.100.1.
      const a1 = await postChat(srv.port, big, { 'X-Forwarded-For': '1.1.1.1, 198.51.100.1' });
      const a2 = await postChat(srv.port, big, { 'X-Forwarded-For': '2.2.2.2, 198.51.100.1' });
      const a3 = await postChat(srv.port, big, { 'X-Forwarded-For': '3.3.3.3, 198.51.100.1' });
      assert.strictEqual(a1.status, 413, `a1 expected 413, got ${a1.status}`);
      assert.strictEqual(a2.status, 413, `a2 expected 413, got ${a2.status}`);
      assert.strictEqual(a3.status, 429, `forged left-hand XFF bypassed rate limit: got ${a3.status}`);

      // Client B behind the exact same loopback proxy still has its own full budget of 2.
      const b1 = await postChat(srv.port, big, { 'X-Forwarded-For': '198.51.100.2' });
      const b2 = await postChat(srv.port, big, { 'X-Forwarded-For': '198.51.100.2' });
      const b3 = await postChat(srv.port, big, { 'X-Forwarded-For': '198.51.100.2' });
      assert.strictEqual(b1.status, 413, `b1 expected 413, got ${b1.status}`);
      assert.strictEqual(b2.status, 413, `b2 expected 413, got ${b2.status}`);
      assert.strictEqual(b3.status, 429, `b3 expected 429, got ${b3.status}`);
    } finally {
      await srv.close();
    }
  });

  test('rate limit (RequestGuard): untrusted public peer cannot spoof XFF; allowlisted public proxy separates clients', () => {
    const untrustedGuard = new RequestGuard(new AgentConfig({
      rateLimitPerMinute: 2,
      trustedProxies: '',
    }));

    // Direct public peer 203.0.113.50 sends different XFF values -> all count against 203.0.113.50
    assert.strictEqual(untrustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.1' }, remoteAddress: '203.0.113.50' }), true);
    assert.strictEqual(untrustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.2' }, remoteAddress: '203.0.113.50' }), true);
    assert.strictEqual(untrustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.3' }, remoteAddress: '203.0.113.50' }), false,
      'untrusted public peer bypassed rate limit by spoofing X-Forwarded-For');

    // Same public proxy after adding 203.0.113.0/24 to trustedProxies -> clients separated
    const trustedGuard = new RequestGuard(new AgentConfig({
      rateLimitPerMinute: 2,
      trustedProxies: '203.0.113.0/24',
    }));
    assert.strictEqual(trustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.1' }, remoteAddress: '203.0.113.50' }), true);
    assert.strictEqual(trustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.1' }, remoteAddress: '203.0.113.50' }), true);
    assert.strictEqual(trustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.1' }, remoteAddress: '203.0.113.50' }), false);
    // Different client behind the trusted public proxy gets its own budget
    assert.strictEqual(trustedGuard.allowChat({ headers: { 'x-forwarded-for': '198.51.100.2' }, remoteAddress: '203.0.113.50' }), true);

    // middleware.clientIP delegates to the same trusted-proxy logic
    assert.strictEqual(
      clientIP({ headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, remoteAddress: '127.0.0.1' }),
      '5.6.7.8'
    );
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
