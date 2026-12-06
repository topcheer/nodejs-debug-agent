'use strict';

/**
 * Incident-triage tool trio: resource limits (cgroup v1/v2), TCP connection
 * states (procfs / netstat) and in-flight HTTP requests (beginRequest).
 *
 * Mirrors go-debug-agent/inspector_resources_test.go. Hand-rolled assert
 * harness, no dependencies: cgroup trees and socket tables are fixtures in a
 * temp dir, so nothing depends on the OS the suite runs on.
 *
 * Run: npm test
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { registry } = require('../src');
const resources = require('../src/inspectors/resources');
const httpTracker = require('../src/inspectors/http-tracker');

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

// Run one test and count it before the next starts, so module-level state
// overridden by a test is always restored by its own finally block.
async function test(name, fn) {
  try {
    await fn();
    report(true, name);
  } catch (e) {
    report(false, name, e);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- fixture helpers ----------

const DEFAULT_NETSTAT_COMMANDS = {
  darwin: ['/usr/sbin/netstat', '-an', '-p', 'tcp'],
  win32: ['netstat', '-an', '-p', 'TCP'],
};

// withSources points the inspectors at fixtures and restores the real
// locations afterwards, so module-level state never leaks between tests.
function withSources(overrides) {
  const saved = {};
  for (const k of Object.keys(overrides)) saved[k] = resources.sources[k];
  Object.assign(resources.sources, overrides);
  return () => {
    Object.assign(resources.sources, saved);
    resources.sources.netstatCommands = Object.assign({}, DEFAULT_NETSTAT_COMMANDS);
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

function withCgroup(files, selfCgroup) {
  const root = tmpDir('dbg-cgroup-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  if (selfCgroup !== '') {
    const self = path.join(root, 'self', 'cgroup');
    fs.mkdirSync(path.dirname(self), { recursive: true });
    fs.writeFileSync(self, selfCgroup);
  }
  const restore = withSources({ cgroupRoot: root, procSelfCgroup: path.join(root, 'self', 'cgroup') });
  return () => { restore(); rmrf(root); };
}

function withProcNetTCP(body) {
  const dir = tmpDir('dbg-procnet-');
  const file = path.join(dir, 'tcp');
  fs.writeFileSync(file, body);
  const restore = withSources({ platform: 'linux', procNetTCPPaths: [file] });
  return () => { restore(); rmrf(dir); };
}

// withNetstat swaps the fixed netstat command for a stand-in that emits the
// given text (or fails / hangs), proving the execFile path end to end.
function withNetstat({ stdout = '', fail = false, hangMs = 0 }) {
  const script = fail ? 'process.exit(3)'
    : hangMs ? `setTimeout(() => {}, ${hangMs})`
      : `process.stdout.write(${JSON.stringify(stdout)})`;
  return withSources({
    platform: 'darwin',
    netstatCommands: { darwin: [process.execPath, '-e', script] },
  });
}

function warningsOf(res) { return (res.warnings || []).join('\n'); }

function wantWarnings(res, ...substrings) {
  const joined = warningsOf(res);
  for (const s of substrings) {
    assert.ok(joined.includes(s), `warnings missing "${s}" in:\n${joined}`);
  }
}

function sub(res, key) {
  assert.ok(res[key] && typeof res[key] === 'object', `${key} is not an object: ${JSON.stringify(res[key])}`);
  return res[key];
}

function clearActive() { httpTracker.activeRequests.clear(); }

// ---------- runner ----------

async function main() {
  console.log('\n  Running resource-limits / TCP / active-request tests\n');

  // ==================== get_resource_limits ====================

  await test('resource limits: cgroup v2 quota, throttling, memory, pids and pressure', async () => {
    const restore = withCgroup({
      'app/cpu.max': '150000 100000',
      'app/cpu.stat': 'usage_usec 1000\nuser_usec 600\nnr_periods 100\nnr_throttled 10\nthrottled_usec 50000\n',
      'app/cpu.pressure': 'some avg10=1.25 avg60=0.50 avg300=0.10 total=1000000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
      'app/memory.max': '200000000',
      'app/memory.current': '190000000',
      'app/memory.peak': '195000000',
      'app/memory.events': 'low 0\nhigh 0\nmax 1\noom 1\noom_kill 2\n',
      'app/memory.pressure': 'some avg10=0.40 avg60=0.10 avg300=0.02 total=5000\n',
      'app/io.pressure': 'some avg10=0.10 avg60=0.02 avg300=0.00 total=200\n',
      'app/pids.current': '50',
      'app/pids.max': '100',
    }, '12:cpu,cpuacct:/x\n0::/app\n');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.available, true, `cgroup not detected: ${JSON.stringify(res)}`);
      assert.strictEqual(res.cgroup_version, 'v2');
      assert.strictEqual(res.cgroup_path, resources.sources.cgroupRoot + '/app');

      const cpu = sub(res, 'cpu');
      assert.deepStrictEqual(
        [cpu.quota_cores, cpu.quota_us, cpu.period_us],
        [1.5, 150000, 100000],
        `cpu quota = ${JSON.stringify(cpu)}`);
      assert.deepStrictEqual(
        [cpu.nr_periods, cpu.nr_throttled, cpu.throttled_ms, cpu.throttle_ratio],
        [100, 10, 50, 0.1],
        `cpu throttling = ${JSON.stringify(cpu)}`);
      assert.strictEqual(cpu.shares, null, 'shares is v1 only');

      const mem = sub(res, 'memory');
      assert.deepStrictEqual(
        [mem.limit_bytes, mem.usage_bytes, mem.max_usage_bytes, mem.usage_percent, mem.oom_kills],
        [200000000, 190000000, 195000000, 95, 2],
        `memory = ${JSON.stringify(mem)}`);

      const pids = sub(res, 'pids');
      assert.deepStrictEqual([pids.current, pids.limit], [50, 100]);

      const press = sub(res, 'pressure');
      assert.deepStrictEqual(
        [press.cpu_some_avg10, press.memory_some_avg10, press.io_some_avg10],
        [1.25, 0.40, 0.10],
        `pressure = ${JSON.stringify(press)}`);

      wantWarnings(res, 'CPU throttled in 10% of periods', '50 ms stalled so far',
        'Memory at 95% of the cgroup limit', '190000000 of 200000000 bytes', '2 OOM kill');

      // Node has no rlimit API: both fields are reported as unknown, never faked.
      assert.deepStrictEqual(sub(res, 'rlimits'), { open_files_soft: null, open_files_hard: null });
      assert.strictEqual(res.reason, undefined, 'no reason when available');
    } finally {
      restore();
    }
  });

  await test('resource limits: cgroup v1 with unlimited cpu / memory / pids', async () => {
    const restore = withCgroup({
      'cpu,cpuacct/app/cpu.cfs_quota_us': '-1',
      'cpu,cpuacct/app/cpu.cfs_period_us': '100000',
      'cpu,cpuacct/app/cpu.shares': '512',
      'cpu,cpuacct/app/cpu.stat': 'nr_periods 50\nnr_throttled 0\nthrottled_time 0\n',
      'memory/app/memory.limit_in_bytes': '9223372036854771712',
      'memory/app/memory.usage_in_bytes': '123456',
      'memory/app/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 3\n',
      'pids/app/pids.current': '10',
      'pids/app/pids.max': 'max',
    }, '3:cpu,cpuacct:/app\n4:blkio:/app\n5:memory:/app\n6:pids:/app\n');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.cgroup_version, 'v1', `version = ${res.cgroup_version}`);

      const cpu = sub(res, 'cpu');
      assert.deepStrictEqual(
        [cpu.quota_us, cpu.quota_cores, cpu.period_us, cpu.shares, cpu.throttle_ratio, cpu.throttled_ms],
        [null, null, 100000, 512, 0, 0],
        `unlimited v1 cpu = ${JSON.stringify(cpu)}`);

      const mem = sub(res, 'memory');
      assert.deepStrictEqual(
        [mem.limit_bytes, mem.usage_percent, mem.usage_bytes, mem.max_usage_bytes, mem.oom_kills],
        [null, null, 123456, null, 3],
        `unlimited v1 memory = ${JSON.stringify(mem)}`);

      const pids = sub(res, 'pids');
      assert.deepStrictEqual([pids.current, pids.limit], [10, null], 'pids.max should be unlimited');

      wantWarnings(res, '3 OOM kill');
      assert.strictEqual(res.warnings.length, 1, `unexpected extra warnings: ${JSON.stringify(res.warnings)}`);
      // Pressure stall info is v2 only.
      assert.deepStrictEqual(sub(res, 'pressure'),
        { cpu_some_avg10: null, memory_some_avg10: null, io_some_avg10: null });
    } finally {
      restore();
    }
  });

  await test('resource limits: no cgroup -> unavailable with reason and null fields', async () => {
    const restore = withCgroup({}, '');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.available, false);
      assert.strictEqual(res.reason,
        'no cgroup found: container limits are only visible inside Linux cgroups (v1 or v2)');
      for (const k of ['cpu', 'memory', 'pids', 'pressure', 'rlimits']) {
        for (const [f, v] of Object.entries(sub(res, k))) {
          assert.strictEqual(v, null, `${k}.${f} should be null when unavailable: ${JSON.stringify(v)}`);
        }
      }
      assert.deepStrictEqual(res.warnings, []);
      assert.strictEqual(res.cgroup_version, null);
      assert.strictEqual(res.cgroup_path, null);
    } finally {
      restore();
    }
  });

  await test('resource limits: unreadable /proc/self/cgroup degrades instead of throwing', async () => {
    const root = tmpDir('dbg-cgroup-');
    // A directory where the file is expected makes readFileSync fail (EISDIR).
    fs.mkdirSync(path.join(root, 'self', 'cgroup'), { recursive: true });
    const restore = withSources({ cgroupRoot: root, procSelfCgroup: path.join(root, 'self', 'cgroup') });
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.available, false);
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    } finally {
      restore();
      rmrf(root);
    }
  });

  await test('resource limits: a cgroup dir with files missing must not throw', async () => {
    const restore = withCgroup({ 'app/note': 'nothing useful' }, '0::/app');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.available, true, 'cgroup dir should be detected');
      assert.strictEqual(res.cgroup_version, 'v2');
      assert.deepStrictEqual(res.warnings, [],
        `no warnings expected for an unknown cgroup: ${JSON.stringify(res.warnings)}`);
      // memory.current is absent: the limit stays unknown and so does the percentage.
      assert.strictEqual(res.memory.limit_bytes, null);
      assert.strictEqual(res.memory.usage_percent, null);
    } finally {
      restore();
    }
  });

  await test('resource limits: pids and memory warnings fire at their thresholds', async () => {
    const restore = withCgroup({
      'app/memory.max': '1000',
      'app/memory.current': '900',
      'app/pids.current': '95',
      'app/pids.max': '100',
    }, '0::/app');
    try {
      const res = await registry.execute('get_resource_limits', {});
      wantWarnings(res, '95 of 100 allowed processes/threads in use');
      assert.strictEqual(res.memory.usage_percent, 90);
      wantWarnings(res, 'Memory at 90% of the cgroup limit (900 of 1000 bytes)');
    } finally {
      restore();
    }
  });

  await test('resource limits: unlimited v2 memory leaves usage_percent null', async () => {
    const restore = withCgroup({ 'app/memory.max': 'max', 'app/memory.current': '500' }, '0::/app');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.memory.limit_bytes, null);
      assert.strictEqual(res.memory.usage_percent, null, 'usage_percent must be null when unlimited');
      assert.strictEqual(res.memory.usage_bytes, 500);
      assert.deepStrictEqual(res.warnings, []);
    } finally {
      restore();
    }
  });

  await test('resource limits: cpu.max "max" means no quota, no throttling warning', async () => {
    const restore = withCgroup({
      'app/cpu.max': 'max 100000',
      'app/cpu.stat': 'nr_periods 100\nnr_throttled 0\nthrottled_usec 0\n',
    }, '0::/app');
    try {
      const res = await registry.execute('get_resource_limits', {});
      assert.strictEqual(res.cpu.quota_us, null);
      assert.strictEqual(res.cpu.quota_cores, null, 'quota_cores must be null when unlimited');
      assert.strictEqual(res.cpu.period_us, 100000);
      assert.strictEqual(res.cpu.throttle_ratio, 0);
      assert.deepStrictEqual(res.warnings, []);
    } finally {
      restore();
    }
  });

  // ==================== TCP parsers (pure functions) ====================

  await test('parseProcAddr decodes little-endian hex addresses', () => {
    const cases = {
      '0100007F:0BB8': ['127.0.0.1', '3000'],
      '00000000:0000': ['0.0.0.0', '0'],
      '00000000000000000000000001000000:1F90': ['::1', '8080'],
      '0000000000000000FFFF00000100007F:0035': ['127.0.0.1', '53'],
    };
    for (const [input, want] of Object.entries(cases)) {
      const got = resources.parseProcAddr(input);
      assert.ok(got, `parseProcAddr(${input}) returned null`);
      assert.deepStrictEqual([got.ip, got.port], want, `parseProcAddr(${input})`);
    }
    assert.strictEqual(resources.parseProcAddr('zz:1'), null, 'invalid hex accepted');
    assert.strictEqual(resources.parseProcAddr('0100:1'), null, 'wrong address length accepted');
    assert.strictEqual(resources.parseProcAddr('0100007F'), null, 'missing port accepted');
  });

  await test('parseProcNetTCP parses states and skips header / garbage', () => {
    const restore = withProcNetTCP(
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n' +
      '   0: 0100007F:0BB8 0A0A0A0A:1538 01 00000000:00000000 00:00000000 00000000 1000        0 12345 1\n' +
      '   1: 0100007F:0BB8 0A0A0A0A:1538 08 00000000:00000000 00:00000000 00000000 1000        0 12346 1\n' +
      '   2: 0100007F:C350 0A0A0A0A:1538 06 00000000:00000000 00:00000000 00000000 1000        0 12347 1\n' +
      '   3: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000        0 12348 1\n' +
      'garbage line\n');
    try {
      const [file] = resources.sources.procNetTCPPaths;
      const conns = resources.parseProcNetTCP(file);
      assert.deepStrictEqual(conns, [
        { local: '127.0.0.1:3000', remote: '10.10.10.10:5432', state: 'ESTABLISHED' },
        { local: '127.0.0.1:3000', remote: '10.10.10.10:5432', state: 'CLOSE_WAIT' },
        { local: '127.0.0.1:50000', remote: '10.10.10.10:5432', state: 'TIME_WAIT' },
        { local: '0.0.0.0:3000', remote: '0.0.0.0:0', state: 'LISTEN' },
      ]);
      assert.strictEqual(resources.parseProcNetTCP(file + '.missing'), null, 'unreadable file should be null');
    } finally {
      restore();
    }
  });

  await test('parseNetstat handles macOS and Windows layouts', () => {
    const mac = 'Active Internet connections\nProto Recv-Q Send-Q  Local Address          Foreign Address        (state)\n' +
      'tcp4       0      0  127.0.0.1.5432         10.0.0.5.52341         ESTABLISHED\n' +
      'tcp6       0      0  ::1.5432              ::1.52341              CLOSE_WAIT\n' +
      'tcp4      0      0  *.3000                *.*                   LISTEN\n' +
      'udp4       0      0  *.*                   *.*\n';
    const win = '\nActive Connections\n\n  Proto  Local Address          Foreign Address        State\n' +
      '  TCP    127.0.0.1:5432         10.0.0.5:52341          ESTABLISHED\n' +
      '  TCP    [::1]:3000             [::1]:52341              ESTABLISHED\n';
    const wantMac = [
      { local: '127.0.0.1:5432', remote: '10.0.0.5:52341', state: 'ESTABLISHED' },
      { local: '::1:5432', remote: '::1:52341', state: 'CLOSE_WAIT' },
      { local: '', remote: '', state: 'LISTEN' },
    ];
    assert.deepStrictEqual(resources.parseNetstat(mac), wantMac, 'macOS layout');
    const gotWin = resources.parseNetstat(win);
    assert.strictEqual(gotWin.length, 2);
    assert.strictEqual(gotWin[0].remote, '10.0.0.5:52341');
    assert.strictEqual(gotWin[1].local, '[::1]:3000');
    assert.deepStrictEqual(resources.parseNetstat(''), [], 'empty output');
  });

  await test('normalizeNetstatAddr maps dotted and wildcard endpoints', () => {
    const n = resources.normalizeNetstatAddr;
    assert.strictEqual(n('127.0.0.1.5432'), '127.0.0.1:5432');
    assert.strictEqual(n('::1.5432'), '::1:5432');
    assert.strictEqual(n('*.*'), '');
    assert.strictEqual(n('*.3000'), '');
    assert.strictEqual(n('[::1]:3000'), '[::1]:3000');
    assert.strictEqual(n('127.0.0.1:5432'), '127.0.0.1:5432');
  });

  // ==================== TCP aggregation (pure) ====================

  await test('summarizeTCP groups by state, ranks remotes and warns', () => {
    const conns = [];
    for (let i = 0; i < 60; i++) conns.push({ local: '10.0.0.2:40000', remote: '10.0.0.9:5432', state: 'CLOSE_WAIT' });
    for (let i = 0; i < 3; i++) conns.push({ local: '10.0.0.2:40001', remote: '10.0.0.9:6379', state: 'ESTABLISHED' });
    conns.push({ local: '0.0.0.0:3000', remote: '0.0.0.0:0', state: 'LISTEN' });

    const res = resources.summarizeTCP(conns, 1);
    assert.deepStrictEqual(res.by_state, { CLOSE_WAIT: 60, ESTABLISHED: 3, LISTEN: 1 });
    assert.strictEqual(res.total, 64);
    assert.deepStrictEqual(res.top_remote_endpoints,
      [{ remote_address: '10.0.0.9:5432', count: 60 }], 'limit / ordering not honoured');
    wantWarnings(res, '60 sockets in CLOSE_WAIT');

    const full = resources.summarizeTCP(conns, 10).top_remote_endpoints;
    assert.strictEqual(full.length, 2, `LISTEN sockets must not appear as remote endpoints: ${JSON.stringify(full)}`);

    const none = resources.summarizeTCP([], 10);
    assert.strictEqual(none.total, 0);
    assert.deepStrictEqual(none.warnings, []);
  });

  await test('summarizeTCP ranks by count desc then address asc and warns on churn', () => {
    const conns = [
      { remote: '10.0.0.2:80', state: 'ESTABLISHED' },
      { remote: '10.0.0.1:80', state: 'ESTABLISHED' },
      { remote: '10.0.0.1:80', state: 'ESTABLISHED' },
    ];
    assert.deepStrictEqual(resources.summarizeTCP(conns, 10).top_remote_endpoints, [
      { remote_address: '10.0.0.1:80', count: 2 },
      { remote_address: '10.0.0.2:80', count: 1 },
    ]);

    const busy = [];
    for (let i = 0; i < 200; i++) busy.push({ remote: '10.0.0.9:5432', state: 'ESTABLISHED' });
    wantWarnings(resources.summarizeTCP(busy, 10), '200 connections to 10.0.0.9:5432');

    const churn = [];
    for (let i = 0; i < 1000; i++) churn.push({ remote: `10.0.0.${i % 250}:${i}`, state: 'TIME_WAIT' });
    wantWarnings(resources.summarizeTCP(churn, 10), '1000 sockets in TIME_WAIT');
  });

  // ==================== get_tcp_connection_states (real code paths) ====================

  await test('tcp tool reads procfs and honours limit', async () => {
    const restore = withProcNetTCP(
      'sl local_address rem_address st\n' +
      '0: 0100007F:C0A8 0A0A0A0A:1538 01 0 0 0 0 0\n' +
      '1: 0100007F:C0A9 0A0A0A0A:1538 08 0 0 0 0 0\n' +
      '2: 0100007F:C0AA 0A0A0A0A:1539 01 0 0 0 0 0\n' +
      '3: 00000000:0BB8 00000000:0000 0A 0 0 0 0 0\n');
    try {
      const res = await registry.execute('get_tcp_connection_states', { limit: 1 });
      assert.strictEqual(res.platform, 'linux');
      assert.strictEqual(res.available, true);
      assert.strictEqual(res.source, 'procfs');
      assert.strictEqual(res.total, 4);
      assert.deepStrictEqual(res.by_state, { ESTABLISHED: 2, CLOSE_WAIT: 1, LISTEN: 1 });
      assert.strictEqual(res.top_remote_endpoints.length, 1, 'limit ignored');
      assert.deepStrictEqual(res.top_remote_endpoints[0], { remote_address: '10.10.10.10:5432', count: 2 });
      assert.deepStrictEqual(res.warnings, []);
      assert.strictEqual(res.reason, undefined);
    } finally {
      restore();
    }
  });

  await test('tcp tool reports unavailable when procfs has no sockets', async () => {
    const restore = withProcNetTCP('sl local_address rem_address st\n');
    try {
      const res = await registry.execute('get_tcp_connection_states', {});
      assert.strictEqual(res.available, false);
      assert.strictEqual(res.source, 'procfs');
      assert.strictEqual(res.reason, 'no TCP sockets found in procfs');
    } finally {
      restore();
    }
  });

  await test('tcp tool runs netstat and aggregates its output', async () => {
    const restore = withNetstat({ stdout:
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)\n' +
      'tcp4       0      0  127.0.0.1.5432         10.0.0.5.52341         ESTABLISHED\n' +
      'tcp6       0      0  ::1.5432              ::1.52341              CLOSE_WAIT\n' +
      'tcp4       0      0  *.3000                *.*                   LISTEN\n' });
    try {
      const res = await registry.execute('get_tcp_connection_states', { limit: 10 });
      assert.strictEqual(res.platform, 'darwin');
      assert.strictEqual(res.available, true);
      assert.strictEqual(res.source, 'netstat');
      assert.strictEqual(res.total, 3);
      assert.deepStrictEqual(res.by_state, { ESTABLISHED: 1, CLOSE_WAIT: 1, LISTEN: 1 });
      // Listening sockets are counted but never appear as remote endpoints.
      assert.deepStrictEqual(res.top_remote_endpoints, [
        { remote_address: '10.0.0.5:52341', count: 1 },
        { remote_address: '::1:52341', count: 1 },
      ]);
    } finally {
      restore();
    }
  });

  await test('tcp tool reports unknown, not "0 connections", when netstat yields nothing', async () => {
    const restore = withNetstat({ stdout: 'Active Internet connections\nProto Recv-Q Send-Q Local Foreign (state)\n' });
    try {
      const res = await registry.execute('get_tcp_connection_states', {});
      assert.strictEqual(res.available, false);
      assert.strictEqual(res.source, 'netstat');
      assert.strictEqual(res.reason,
        'netstat returned no TCP sockets (the TCP table may be hidden by a sandbox or OS policy)');
      assert.deepStrictEqual(res.top_remote_endpoints, []);
      assert.deepStrictEqual(res.warnings, []);
    } finally {
      restore();
    }
  });

  await test('tcp tool reports a netstat failure instead of throwing', async () => {
    const restore = withNetstat({ fail: true });
    try {
      const res = await registry.execute('get_tcp_connection_states', {});
      assert.strictEqual(res.available, false);
      assert.strictEqual(res.source, 'netstat');
      assert.ok(String(res.reason).startsWith('netstat failed:'), `reason = ${res.reason}`);
    } finally {
      restore();
    }
  });

  await test('tcp tool enforces the netstat timeout', async () => {
    const restore = withNetstat({ hangMs: 10000 });
    const savedTimeout = resources.sources.netstatTimeoutMs;
    resources.sources.netstatTimeoutMs = 200; // keep the suite fast; default is 2000
    try {
      const started = Date.now();
      const res = await registry.execute('get_tcp_connection_states', {});
      assert.ok(Date.now() - started < 5000, 'timeout not enforced');
      assert.strictEqual(res.available, false);
      assert.ok(String(res.reason).startsWith('netstat failed:'), `reason = ${res.reason}`);
    } finally {
      resources.sources.netstatTimeoutMs = savedTimeout;
      restore();
    }
  });

  await test('tcp tool defaults netstatTimeoutMs to 2 s and never takes params into the command', () => {
    assert.strictEqual(resources.sources.netstatTimeoutMs, 2000);
    assert.deepStrictEqual(resources.sources.netstatCommands.darwin, ['/usr/sbin/netstat', '-an', '-p', 'tcp']);
    assert.deepStrictEqual(resources.sources.netstatCommands.win32, ['netstat', '-an', '-p', 'TCP']);
    const props = Object.keys(registry.tools.get('get_tcp_connection_states').schema().function.parameters.properties);
    assert.deepStrictEqual(props, ['limit'], 'the only parameter is limit; it never reaches a command line');
  });

  await test('tcp tool works on the real host platform without throwing', async () => {
    // Whatever this OS exposes, the shape must be honest: either real counts or
    // an explicit reason. Never a bare "0 connections".
    const res = await registry.execute('get_tcp_connection_states', { limit: 3 });
    assert.strictEqual(res.platform, process.platform);
    assert.strictEqual(typeof res.available, 'boolean');
    if (res.available) {
      assert.ok(res.by_state && typeof res.by_state === 'object', 'by_state missing');
      assert.ok(res.top_remote_endpoints.length <= 3, 'limit ignored');
    } else {
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0, 'unavailable without reason');
    }
    assert.ok(Array.isArray(res.warnings));
  });

  // ==================== get_active_requests + beginRequest ====================

  await test('active requests: two begins + one end -> total 1, age advances, filter keeps total', async () => {
    clearActive();
    const endA = httpTracker.beginRequest('GET', '/slow', '10.0.0.1');
    const endB = httpTracker.beginRequest('POST', '/fast', '10.0.0.2');
    await sleep(25);
    endB(200);

    const res = await registry.execute('get_active_requests', {});
    assert.strictEqual(res.total, 1, `total = ${res.total}, want 1 (the finished request must be gone)`);
    assert.strictEqual(res.requests.length, 1);
    const req = res.requests[0];
    assert.deepStrictEqual([req.method, req.path, req.client], ['GET', '/slow', '10.0.0.1']);
    assert.ok(req.age_ms >= 20, `age not advancing: ${JSON.stringify(req)}`);
    assert.ok(res.oldest_age_ms >= 20, `oldest_age_ms = ${res.oldest_age_ms}`);
    assert.ok(!Number.isNaN(Date.parse(req.started_at)), `started_at not ISO-8601: ${req.started_at}`);
    assert.ok(res.tracking_hint.includes('beginRequest'), 'tracking_hint must name the begin API');
    assert.deepStrictEqual(res.warnings, []);

    // min_duration_ms filters the list but keeps the real total.
    const filtered = await registry.execute('get_active_requests', { min_duration_ms: 3600000 });
    assert.strictEqual(filtered.requests.length, 0, 'young requests should be hidden');
    assert.strictEqual(filtered.total, 1, 'filter must keep the real total');

    // Ending twice records once; the ring buffer receives the real duration.
    const before = httpTracker.getAll().length;
    endA(500);
    endA(500);
    const after = httpTracker.getAll();
    assert.strictEqual(after.length, before + 1, `ring buffer grew by ${after.length - before}, want 1`);
    const last = after[after.length - 1];
    assert.deepStrictEqual([last.method, last.path, last.status, last.client], ['GET', '/slow', 500, '10.0.0.1']);
    assert.ok(last.duration_ms >= 20, `recorded duration = ${last.duration_ms}`);

    const empty = await registry.execute('get_active_requests', {});
    assert.strictEqual(empty.total, 0);
    assert.deepStrictEqual(empty.warnings, []);
  });

  await test('active requests: oldest first, truncated to limit, total counts everything', async () => {
    clearActive();
    const now = Date.now();
    httpTracker.activeRequests.set(9001, { id: 9001, method: 'GET', path: '/newest', client: 'c3', started: now - 100 });
    httpTracker.activeRequests.set(9002, { id: 9002, method: 'GET', path: '/oldest', client: 'c1', started: now - 5000 });
    httpTracker.activeRequests.set(9003, { id: 9003, method: 'POST', path: '/middle', client: 'c2', started: now - 1000 });
    try {
      const res = await registry.execute('get_active_requests', { limit: 2 });
      assert.strictEqual(res.total, 3, 'total is ALL in flight, before filtering');
      assert.deepStrictEqual(res.requests.map(r => r.path), ['/oldest', '/middle']);
      assert.ok(res.oldest_age_ms >= 5000, `oldest_age_ms = ${res.oldest_age_ms}`);
      assert.ok(res.requests[0].age_ms >= res.requests[1].age_ms, 'oldest first');
    } finally {
      clearActive();
    }
  });

  await test('active requests: a 45 s old entry triggers the stuck warning', async () => {
    clearActive();
    httpTracker.activeRequests.set(999,
      { id: 999, method: 'GET', path: '/hung', client: '', started: Date.now() - 45000 });
    try {
      const res = await registry.execute('get_active_requests', {});
      wantWarnings(res, '1 request(s) in flight for more than 30 s');
      assert.strictEqual(res.requests.length, 1);
      assert.ok(res.requests[0].age_ms >= 45000);
      assert.deepStrictEqual([res.requests[0].method, res.requests[0].path], ['GET', '/hung']);
    } finally {
      clearActive();
    }
  });

  await test('active requests: end() twice records once and the first status wins', () => {
    clearActive();
    const before = httpTracker.getAll().length;
    const end = httpTracker.beginRequest('GET', '/twice');
    assert.strictEqual(httpTracker.activeRequests.size, 1);
    assert.strictEqual(httpTracker.getAll().length, before, 'nothing recorded before end()');
    end(204);
    assert.strictEqual(httpTracker.activeRequests.size, 0, 'in-flight entry must be removed');
    end(500);
    assert.strictEqual(httpTracker.getAll().length, before + 1, 'end() must record exactly once');
    assert.strictEqual(httpTracker.getAll()[before].status, 204, 'the first status wins');
  });

  await test('active requests: beginRequest defaults client to an empty string', async () => {
    clearActive();
    const end = httpTracker.beginRequest('GET', '/anon');
    try {
      const res = await registry.execute('get_active_requests', {});
      assert.strictEqual(res.requests[0].client, '');
    } finally {
      end(200);
      clearActive();
    }
  });

  // ==================== registry contract ====================

  await test('the trio is registered, read-only and exposes valid schemas', () => {
    for (const name of ['get_resource_limits', 'get_tcp_connection_states', 'get_active_requests']) {
      const tool = registry.tools.get(name);
      assert.ok(tool, `${name} missing`);
      assert.strictEqual(tool.mutating, false, `${name} must not be mutating`);
      const schema = tool.schema();
      assert.strictEqual(schema.type, 'function');
      assert.strictEqual(schema.function.name, name);
      assert.ok(schema.function.description.length > 0);
      assert.strictEqual(schema.function.parameters.type, 'object');
      assert.ok(!schema.function.parameters.required.includes('limit'), `${name}: limit must be optional`);
    }
    assert.ok(registry.allSchemas().some(s => s.function.name === 'get_active_requests'),
      'get_active_requests must be visible to the LLM (read-only)');
    assert.strictEqual(
      registry.tools.get('get_tcp_connection_states').schema().function.parameters.properties.limit.type, 'integer');
    assert.strictEqual(
      registry.tools.get('get_active_requests').schema().function.parameters.properties.min_duration_ms.type, 'number');
    assert.deepStrictEqual(
      registry.tools.get('get_resource_limits').schema().function.parameters.required, []);
  });

  await test('get_active_requests is the HTTP tracker tool; the libuv list keeps its own name', async () => {
    const res = await registry.execute('get_active_requests', {});
    assert.ok('total' in res && 'tracking_hint' in res, `unexpected shape: ${JSON.stringify(res)}`);
    const libuv = registry.tools.get('get_libuv_active_requests');
    assert.ok(libuv, 'the libuv request list must stay available under get_libuv_active_requests');
    const libuvRes = await registry.execute('get_libuv_active_requests', {});
    assert.ok(Array.isArray(libuvRes.active_requests), `libuv shape: ${JSON.stringify(libuvRes)}`);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error('Test runner error:', e);
  process.exit(1);
});
