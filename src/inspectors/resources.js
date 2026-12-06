'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { debugTool } = require('../tool-registry');

// Resource limits inspector: answers "is this process starved?" without shell
// access. Reads the cgroup (v2 and v1) CPU / memory / pids limits and counters,
// pressure stall information and the host's TCP socket states. Everything here
// is read-only.

// Filesystem and command locations. Module-level so tests can point them at
// fixtures without touching the OS (same idea as the Go reference's vars).
const sources = {
  cgroupRoot: '/sys/fs/cgroup',
  procSelfCgroup: '/proc/self/cgroup',
  procNetTCPPaths: ['/proc/net/tcp', '/proc/net/tcp6'],
  netstatCommands: {
    darwin: ['/usr/sbin/netstat', '-an', '-p', 'tcp'],
    win32: ['netstat', '-an', '-p', 'TCP'],
  },
  netstatTimeoutMs: 2000,
  platform: process.platform,
};

// cgroup v1 reports "no limit" as a huge sentinel.
const UNLIMITED_BYTES = Math.pow(2, 60);

const TCP_STATE_NAMES = {
  '01': 'ESTABLISHED', '02': 'SYN_SENT', '03': 'SYN_RECV', '04': 'FIN_WAIT1', '05': 'FIN_WAIT2',
  '06': 'TIME_WAIT', '07': 'CLOSE', '08': 'CLOSE_WAIT', '09': 'LAST_ACK', '0A': 'LISTEN', '0B': 'CLOSING',
};

function round2(v) { return Math.trunc(v * 100 + 0.5) / 100; }

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function fields(s) { return s.trim().split(/\s+/).filter(Boolean); }

// Go's strings.SplitN(line, ":", 3): at most three parts.
function split3(line, sep) {
  const i = line.indexOf(sep);
  if (i < 0) return [line];
  const rest = line.slice(i + 1);
  const j = rest.indexOf(sep);
  if (j < 0) return [line.slice(0, i), rest];
  return [line.slice(0, i), rest.slice(0, j), rest.slice(j + 1)];
}

// ---------- cgroup file helpers ----------

// readTrim returns the trimmed file contents, or null when unreadable.
function readTrim(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch (e) { return null; }
}

// readIntFile returns the integer in a cgroup file; "max" and parse failures
// are reported as null so callers can render them as unlimited / missing.
function readIntFile(p) {
  const s = readTrim(p);
  if (s === null || !/^[+-]?\d+$/.test(s)) return null;
  return Number(s);
}

// readKVFile parses flat cgroup files such as cpu.stat ("nr_periods 100") into
// numbers; lines that do not parse are skipped. Null when the file is absent.
function readKVFile(p) {
  const s = readTrim(p);
  if (s === null) return null;
  const out = {};
  for (const line of s.split('\n')) {
    const f = fields(line);
    if (f.length !== 2) continue;
    if (/^[+-]?\d+$/.test(f[1])) out[f[0]] = Number(f[1]);
  }
  return out;
}

function kvOrNil(kv, key) { return kv && Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : null; }

// readPSIAvg10 returns the avg10 value of the "some" line of a pressure file
// ("some avg10=1.25 avg60=... total=..."), or null when absent.
function readPSIAvg10(p) {
  const s = readTrim(p);
  if (s === null) return null;
  for (const line of s.split('\n')) {
    if (!line.startsWith('some ')) continue;
    for (const tok of fields(line).slice(1)) {
      if (!tok.startsWith('avg10=')) continue;
      const v = Number(tok.slice('avg10='.length));
      if (Number.isFinite(v)) return v;
    }
  }
  return null;
}

// ---------- cgroup detection ----------

// cgroupPaths are the directories holding the controller files of the current
// process. Empty fields mean "not available".
function detectCgroup() {
  let data = null;
  try { data = fs.readFileSync(sources.procSelfCgroup, 'utf8'); } catch (e) { data = null; }
  if (data === null) {
    // Without procfs only a v2 root with controllers is usable.
    if (isDir(path.join(sources.cgroupRoot, 'cgroup.controllers'))) {
      return { version: 'v2', cpuDir: sources.cgroupRoot, memDir: sources.cgroupRoot, pidsDir: sources.cgroupRoot };
    }
    return { version: '', cpuDir: '', memDir: '', pidsDir: '' };
  }
  const p = { version: '', cpuDir: '', memDir: '', pidsDir: '' };
  let cpuMount = '';
  let cpuRel = '';
  let memRel = '';
  let pidsRel = '';
  for (const line of data.split('\n')) {
    const parts = split3(line, ':');
    if (parts.length !== 3) continue;
    if (parts[0] === '0') { // unified hierarchy
      const dir = cgroupDir(parts[2]);
      if (dir) return { version: 'v2', cpuDir: dir, memDir: dir, pidsDir: dir };
      continue;
    }
    for (const ctrl of parts[1].split(',')) {
      if (ctrl === 'cpu' || ctrl === 'cpuacct') {
        if (cpuMount === '') { cpuMount = parts[1]; cpuRel = parts[2]; }
      } else if (ctrl === 'memory') {
        memRel = parts[2];
      } else if (ctrl === 'pids') {
        pidsRel = parts[2];
      }
    }
  }
  if (cpuMount !== '') p.cpuDir = cgroupV1Dir(cpuMount.split(','), cpuRel);
  p.memDir = cgroupV1Dir(['memory'], memRel);
  p.pidsDir = cgroupV1Dir(['pids'], pidsRel);
  if (p.cpuDir !== '' || p.memDir !== '') p.version = 'v1';
  return p;
}

// cgroupDir maps a unified-hierarchy path to a directory under cgroupRoot.
function cgroupDir(rel) {
  if (rel === '') return '';
  const dir = path.join(sources.cgroupRoot, rel);
  return isDir(dir) ? dir : '';
}

// cgroupV1Dir finds the mount directory for a controller, trying the combined
// mount name first (e.g. "cpu,cpuacct") and then the first controller alone.
function cgroupV1Dir(controllers, rel) {
  if (controllers.length === 0 || rel === '') return '';
  for (const name of [controllers.join(','), controllers[0]]) {
    const dir = path.join(sources.cgroupRoot, name, rel);
    if (isDir(dir)) return dir;
  }
  return '';
}

// ---------- get_resource_limits ----------

function collectResourceLimits() {
  const paths = detectCgroup();
  const warnings = [];
  const cpu = { quota_cores: null, quota_us: null, period_us: null, shares: null, nr_periods: null, nr_throttled: null, throttled_ms: null, throttle_ratio: null };
  const mem = { limit_bytes: null, usage_bytes: null, max_usage_bytes: null, usage_percent: null, oom_kills: null };
  const pids = { current: null, limit: null };
  const pressure = { cpu_some_avg10: null, memory_some_avg10: null, io_some_avg10: null };
  // Node has no rlimit API: both fields stay null.
  const rlimits = { open_files_soft: null, open_files_hard: null };

  const result = {
    platform: sources.platform,
    available: paths.version !== '',
    cgroup_version: null,
    cgroup_path: null,
    cpu,
    memory: mem,
    pids,
    pressure,
    rlimits,
    warnings,
  };
  if (paths.version === '') {
    result.reason = 'no cgroup found: container limits are only visible inside Linux cgroups (v1 or v2)';
    return result;
  }
  result.cgroup_version = paths.version;
  result.cgroup_path = paths.cpuDir;

  // ---- CPU ----
  if (paths.cpuDir !== '') {
    if (paths.version === 'v2') {
      const s = readTrim(path.join(paths.cpuDir, 'cpu.max'));
      if (s !== null) {
        const f = fields(s);
        if (f.length === 2) {
          if (f[0] !== 'max' && /^[+-]?\d+$/.test(f[0])) cpu.quota_us = Number(f[0]);
          if (/^[+-]?\d+$/.test(f[1])) {
            const period = Number(f[1]);
            if (period > 0) cpu.period_us = period;
          }
        }
      }
      const kv = readKVFile(path.join(paths.cpuDir, 'cpu.stat'));
      if (kv !== null) {
        cpu.nr_periods = kvOrNil(kv, 'nr_periods');
        cpu.nr_throttled = kvOrNil(kv, 'nr_throttled');
        if (Object.prototype.hasOwnProperty.call(kv, 'throttled_usec')) cpu.throttled_ms = round2(kv.throttled_usec / 1000);
      }
    } else {
      const q = readIntFile(path.join(paths.cpuDir, 'cpu.cfs_quota_us'));
      if (q !== null && q > 0) cpu.quota_us = q;
      const per = readIntFile(path.join(paths.cpuDir, 'cpu.cfs_period_us'));
      if (per !== null && per > 0) cpu.period_us = per;
      const shares = readIntFile(path.join(paths.cpuDir, 'cpu.shares'));
      if (shares !== null) cpu.shares = shares;
      const kv = readKVFile(path.join(paths.cpuDir, 'cpu.stat'));
      if (kv !== null) {
        cpu.nr_periods = kvOrNil(kv, 'nr_periods');
        cpu.nr_throttled = kvOrNil(kv, 'nr_throttled');
        if (Object.prototype.hasOwnProperty.call(kv, 'throttled_time')) cpu.throttled_ms = round2(kv.throttled_time / 1e6);
      }
    }
    if (cpu.quota_us !== null && cpu.period_us !== null && cpu.period_us > 0) {
      cpu.quota_cores = round2(cpu.quota_us / cpu.period_us);
    }
    if (cpu.nr_periods !== null && cpu.nr_periods > 0 && cpu.nr_throttled !== null) {
      const ratio = round2(cpu.nr_throttled / cpu.nr_periods);
      cpu.throttle_ratio = ratio;
      if (ratio >= 0.01) {
        warnings.push(`CPU throttled in ${Math.round(ratio * 100)}% of periods (${cpu.throttled_ms} ms stalled so far): the CPU quota is saturated, expect latency spikes`);
      }
    }
  }

  // ---- Memory ----
  if (paths.memDir !== '') {
    let limit = 0;
    let usage = 0;
    let peak = 0;
    let hasLimit = false;
    let hasPeak = false;
    if (paths.version === 'v2') {
      const s = readTrim(path.join(paths.memDir, 'memory.max'));
      if (s !== null && s !== 'max' && /^[+-]?\d+$/.test(s)) {
        const v = Number(s);
        if (v < UNLIMITED_BYTES) { limit = v; hasLimit = true; }
      }
      const cur = readIntFile(path.join(paths.memDir, 'memory.current'));
      usage = cur === null ? 0 : cur;
      const pk = readIntFile(path.join(paths.memDir, 'memory.peak'));
      if (pk !== null) { peak = pk; hasPeak = true; }
      const kv = readKVFile(path.join(paths.memDir, 'memory.events'));
      if (kv !== null) mem.oom_kills = kvOrNil(kv, 'oom_kill');
    } else {
      const v = readIntFile(path.join(paths.memDir, 'memory.limit_in_bytes'));
      if (v !== null && v < UNLIMITED_BYTES) { limit = v; hasLimit = true; }
      const cur = readIntFile(path.join(paths.memDir, 'memory.usage_in_bytes'));
      usage = cur === null ? 0 : cur;
      const pk = readIntFile(path.join(paths.memDir, 'memory.max_usage_in_bytes'));
      if (pk !== null) { peak = pk; hasPeak = true; }
      const kv = readKVFile(path.join(paths.memDir, 'memory.oom_control'));
      if (kv !== null) mem.oom_kills = kvOrNil(kv, 'oom_kill');
    }
    if (hasLimit) {
      mem.limit_bytes = limit;
      if (limit > 0) {
        const pct = round2((usage / limit) * 100);
        mem.usage_percent = pct;
        if (pct >= 90) warnings.push(`Memory at ${Math.round(pct)}% of the cgroup limit (${usage} of ${limit} bytes)`);
      }
    }
    mem.usage_bytes = usage;
    if (hasPeak) mem.max_usage_bytes = peak;
    if (mem.oom_kills !== null && mem.oom_kills > 0) warnings.push(`${mem.oom_kills} OOM kill(s) recorded for this cgroup`);
  }

  // ---- PIDs ----
  if (paths.pidsDir !== '') {
    const cur = readIntFile(path.join(paths.pidsDir, 'pids.current'));
    const lim = readIntFile(path.join(paths.pidsDir, 'pids.max'));
    if (cur !== null) pids.current = cur;
    if (lim !== null) pids.limit = lim;
    if (cur !== null && lim !== null && lim > 0 && cur / lim >= 0.9) {
      warnings.push(`${cur} of ${lim} allowed processes/threads in use`);
    }
  }

  // ---- Pressure stall information (v2 only) ----
  if (paths.version === 'v2') {
    pressure.cpu_some_avg10 = readPSIAvg10(path.join(paths.cpuDir, 'cpu.pressure'));
    pressure.memory_some_avg10 = readPSIAvg10(path.join(paths.memDir, 'memory.pressure'));
    pressure.io_some_avg10 = readPSIAvg10(path.join(paths.memDir, 'io.pressure'));
  }

  // The list is complete only now: publish the final array, not a snapshot of
  // the empty one captured when the result object was built.
  result.warnings = warnings;
  return result;
}

// ---------- get_tcp_connection_states ----------

// summarizeTCP aggregates sockets by state and by remote endpoint (listening
// sockets excluded) and derives leak / churn warnings.
function summarizeTCP(conns, limit) {
  const byState = {};
  const remotes = {};
  for (const c of conns) {
    byState[c.state] = (byState[c.state] || 0) + 1;
    if (c.state !== 'LISTEN' && c.remote !== '') remotes[c.remote] = (remotes[c.remote] || 0) + 1;
  }
  const keys = Object.keys(remotes).sort((a, b) => (remotes[b] - remotes[a]) || (a < b ? -1 : a > b ? 1 : 0));
  const top = [];
  for (let i = 0; i < keys.length && i < limit; i++) {
    top.push({ remote_address: keys[i], count: remotes[keys[i]] });
  }
  const warnings = [];
  const cw = byState.CLOSE_WAIT || 0;
  if (cw >= 50) warnings.push(`${cw} sockets in CLOSE_WAIT: the application is not closing connections (possible leak)`);
  const tw = byState.TIME_WAIT || 0;
  if (tw >= 1000) warnings.push(`${tw} sockets in TIME_WAIT: high churn of short-lived connections may exhaust ephemeral ports`);
  for (const t of top) {
    if (t.count >= 200) {
      warnings.push(`${t.count} connections to ${t.remote_address}`);
      break;
    }
  }
  return { total: conns.length, by_state: byState, top_remote_endpoints: top, warnings };
}

// readTCPConnections lists the host's TCP sockets: procfs on Linux, netstat on
// macOS and Windows. `reason` is non-empty when no source could be read.
async function readTCPConnections() {
  if (sources.platform === 'linux') {
    let conns = [];
    for (const p of sources.procNetTCPPaths) {
      const parsed = parseProcNetTCP(p);
      if (parsed !== null) conns = conns.concat(parsed);
    }
    if (conns.length > 0) return { conns, source: 'procfs', reason: '' };
    return { conns: [], source: 'procfs', reason: 'no TCP sockets found in procfs' };
  }
  const cmd = sources.netstatCommands[sources.platform];
  if (!cmd) {
    return { conns: [], source: '', reason: 'TCP connection states are only available on Linux, macOS and Windows' };
  }
  const out = await runNetstat(cmd);
  if (out.error !== undefined) {
    return { conns: [], source: 'netstat', reason: `netstat failed: ${out.error}` };
  }
  const conns = parseNetstat(out.stdout);
  if (conns.length === 0) {
    // Honest "unknown" rather than a misleading "no connections": sandboxes
    // and some macOS setups hide the TCP table from netstat.
    return { conns: [], source: 'netstat', reason: 'netstat returned no TCP sockets (the TCP table may be hidden by a sandbox or OS policy)' };
  }
  return { conns, source: 'netstat', reason: '' };
}

// runNetstat runs the fixed netstat command with a hard timeout. No tool
// parameter ever reaches the command line.
function runNetstat(cmd) {
  return new Promise(resolve => {
    execFile(cmd[0], cmd.slice(1), { timeout: sources.netstatTimeoutMs }, (err, stdout) => {
      if (err) return resolve({ error: err.message });
      resolve({ stdout: String(stdout) });
    });
  });
}

async function collectTCPStates(limit) {
  const { conns, source, reason } = await readTCPConnections();
  const result = {
    platform: sources.platform,
    available: reason === '',
    source,
    total: conns.length,
    by_state: {},
    top_remote_endpoints: [],
    warnings: [],
  };
  if (reason !== '') {
    result.reason = reason;
    return result;
  }
  return Object.assign(result, summarizeTCP(conns, limit));
}

// parseProcNetTCP parses /proc/net/tcp (and tcp6): hex little-endian addresses
// and two-digit hex state codes. Returns null when the file cannot be read.
function parseProcNetTCP(file) {
  let data;
  try { data = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  const out = [];
  for (const line of data.split('\n').slice(1)) { // skip header
    const f = fields(line);
    if (f.length < 4) continue;
    const local = parseProcAddr(f[1]);
    const remote = parseProcAddr(f[2]);
    if (!local || !remote) continue;
    out.push({ local: `${local.ip}:${local.port}`, remote: `${remote.ip}:${remote.port}`, state: TCP_STATE_NAMES[f[3]] });
  }
  return out;
}

// parseProcAddr decodes "0100007F:0BB8" (IPv4) or 32 hex chars (IPv6) into an
// { ip, port } pair; procfs stores each 32-bit word in little-endian order.
function parseProcAddr(s) {
  const i = s.lastIndexOf(':');
  if (i < 0) return null;
  const raw = s.slice(0, i);
  if (!/^[0-9A-Fa-f]+$/.test(raw) || (raw.length !== 8 && raw.length !== 32)) return null;
  const b = [];
  for (let k = 0; k < raw.length; k += 2) b.push(parseInt(raw.slice(k, k + 2), 16));
  for (let w = 0; w < b.length; w += 4) {
    const tmp = [b[w + 3], b[w + 2], b[w + 1], b[w]];
    b[w] = tmp[0]; b[w + 1] = tmp[1]; b[w + 2] = tmp[2]; b[w + 3] = tmp[3];
  }
  const port = parseInt(s.slice(i + 1), 16);
  if (!Number.isFinite(port)) return null;
  return { ip: formatIP(b), port: String(port) };
}

// formatIP renders 4 bytes as dotted quad and 16 bytes as IPv6, with the
// IPv4-mapped form (::ffff:a.b.c.d) collapsed like Go's net.IP.String().
function formatIP(b) {
  if (b.length === 4) return b.join('.');
  let mapped = true;
  for (let i = 0; i < 10; i++) {
    if (b[i] !== 0) { mapped = false; break; }
  }
  if (mapped && b[10] === 0xff && b[11] === 0xff) return b.slice(12).join('.');
  return formatIPv6(b);
}

function formatIPv6(b) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((b[i] << 8) | b[i + 1]);
  // Longest run of zero groups (two or more: "::" never shortens a single
  // 16-bit field), first run wins on ties.
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] === 0) {
      let j = i;
      while (j < 8 && groups[j] === 0) j++;
      if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
      i = j;
    } else {
      i++;
    }
  }
  const hex = groups.map(g => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  const head = hex.slice(0, bestStart).join(':');
  const tail = hex.slice(bestStart + bestLen).join(':');
  return `${head}::${tail}`;
}

// parseNetstat parses `netstat -an -p tcp` output:
//   macOS:   "tcp4  0  0  127.0.0.1.5432  127.0.0.1.52341  ESTABLISHED"
//   Windows: "TCP  127.0.0.1:5432  127.0.0.1:52341  ESTABLISHED"
function parseNetstat(out) {
  const conns = [];
  for (const line of String(out).split('\n')) {
    const f = fields(line);
    if (f.length < 4) continue;
    const proto = f[0].toLowerCase();
    const trim46 = f[0].replace(/[46]+$/, '').toLowerCase();
    if (!(proto === 'tcp') && !(f.length >= 6 && trim46 === 'tcp')) continue;
    let li = 1; let ri = 2; let si = 3; // Windows layout
    if (f.length >= 6) { li = 3; ri = 4; si = 5; } // macOS layout (recv-q, send-q)
    conns.push({ local: normalizeNetstatAddr(f[li]), remote: normalizeNetstatAddr(f[ri]), state: f[si].toUpperCase() });
  }
  return conns;
}

function isDigits(s) { return s !== '' && /^\d+$/.test(s); }

// normalizeNetstatAddr turns "127.0.0.1.5432" / "::1.5432" into "ip:port" and
// wildcard endpoints ("*.*", "*.3000") into "".
function normalizeNetstatAddr(s) {
  if (s === '' || s.startsWith('*')) return '';
  const ci = s.lastIndexOf(':');
  if (ci > 0) {
    if (s.slice(0, ci).endsWith(']')) return s; // Windows "[::1]:port"
    if (!s.slice(0, ci).includes(':') && isDigits(s.slice(ci + 1))) return s; // Windows "127.0.0.1:port"
  }
  const di = s.lastIndexOf('.');
  if (di > 0) return `${s.slice(0, di)}:${s.slice(di + 1)}`;
  return s;
}

// ---------- tools ----------

debugTool('get_resource_limits', "CPU/memory/pids limits of this process's cgroup (container quota), CPU throttling, OOM kills, pressure stall info and the open-files rlimit, with headroom warnings", {})(
  async function getResourceLimits() {
    try {
      return collectResourceLimits();
    } catch (e) {
      // Never throw: report an honest "unknown" instead.
      return { platform: sources.platform, available: false, reason: `resource limits unavailable: ${e.message}`, warnings: [] };
    }
  }
);

debugTool('get_tcp_connection_states', 'TCP sockets of the host by state (ESTABLISHED, CLOSE_WAIT, TIME_WAIT, ...) and the busiest remote endpoints; CLOSE_WAIT growth signals a connection leak', {
  limit: { type: 'integer', description: 'Max remote endpoints to return (default 10)', required: false },
})(
  async function getTcpConnectionStates({ limit } = {}) {
    let max = 10;
    const n = Number(limit);
    if (Number.isFinite(n) && n > 0) max = Math.floor(n);
    try {
      return await collectTCPStates(max);
    } catch (e) {
      return { platform: sources.platform, available: false, source: '', reason: `TCP connection states unavailable: ${e.message}`, warnings: [] };
    }
  }
);

module.exports = {
  sources,
  collectResourceLimits,
  collectTCPStates,
  detectCgroup,
  summarizeTCP,
  parseProcNetTCP,
  parseProcAddr,
  parseNetstat,
  normalizeNetstatAddr,
};
