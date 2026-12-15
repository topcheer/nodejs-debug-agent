'use strict';

/**
 * Network Inspector: the effective defaults of the runtime's DEFAULT outbound
 * HTTP client, and the DNS resolver view.
 *
 *   get_http_client_config  - reads http.globalAgent / https.globalAgent (what
 *                             http.request / https.request use when no agent is
 *                             passed) plus the documented fetch() defaults.
 *                             Never opens a connection.
 *   get_dns_info            - performs a DNS LOOKUP ONLY (dns.promises.lookup)
 *                             and parses /etc/resolv.conf. No connection is made.
 *
 * Output keys are shared verbatim with the other debug-agent ports (null where
 * a value does not apply); keep them aligned when changing one.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const dns = require('dns');
const { performance } = require('perf_hooks');
const { debugTool } = require('../tool-registry');
const { redactString } = require('../redactor');

// fetch() is undici; these defaults are documented, not introspectable from userland.
const FETCH_HEADERS_TIMEOUT_MS = 300000;
const FETCH_BODY_TIMEOUT_MS = 300000;
const FETCH_MAX_REDIRECTS = 20;

// Node's documented default minimum TLS version for tls.connect (used when
// neither the agent nor the request sets options.minVersion).
const DOCUMENTED_MIN_TLS_VERSION = 'TLSv1.2';

// Indirections so tests can point the tools at fixtures instead of the host's
// real agents / resolver configuration (same pattern as inspectors/resources.js).
const sources = {
  httpAgent: () => http.globalAgent,
  httpsAgent: () => https.globalAgent,
  env: () => process.env,
  platform: () => process.platform,
  nodeVersion: () => process.version,
  // resolv.conf is not used on Windows.
  resolvConfPath: process.platform === 'win32' ? null : '/etc/resolv.conf',
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  lookup: (hostname, options) => dns.promises.lookup(hostname, options),
  lookupTimeoutMs: 5000,
  // The clock resolution_time_ms is measured with (tests inject a controllable one).
  now: () => performance.now(),
  getServers: () => dns.getServers(),
  getDefaultResultOrder: () => dns.getDefaultResultOrder(),
};

/** Infinity / NaN / non-numbers become null ("unlimited" / "not set"). */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The pool / timeout related fields of an http.Agent, with defaults for odd agents. */
function agentDefaults(agent) {
  const a = agent || {};
  const options = a.options || {};
  return {
    keepAlive: !!a.keepAlive,
    keepAliveMsecs: finiteOrNull(a.keepAliveMsecs),
    maxSockets: finiteOrNull(a.maxSockets), // Infinity (Node's default) -> null = unlimited
    maxFreeSockets: finiteOrNull(a.maxFreeSockets),
    scheduling: options.scheduling || null,
    // Socket inactivity timeout applied to every request made through the agent
    // (also covers the connect phase); undefined on Node versions without it.
    timeout: finiteOrNull(options.timeout),
    minVersion: options.minVersion || null,
    // Present (an object) only when Node was started with --use-env-proxy or
    // NODE_USE_ENV_PROXY (Node 24+); see proxyConfig().
    proxyEnv: options.proxyEnv,
  };
}

function describeAgent(label, d) {
  return `${label}: keepAlive=${d.keepAlive}, keepAliveMsecs=${d.keepAliveMsecs}, ` +
    `maxSockets=${d.maxSockets === null ? 'unlimited' : d.maxSockets}, ` +
    `maxFreeSockets=${d.maxFreeSockets}, timeout=${d.timeout === null ? 'unset' : d.timeout + ' ms'}`;
}

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];

/**
 * Proxy mode of the default client.
 *
 * http.request / https.request ignore HTTP_PROXY & friends unless Node was
 * started with --use-env-proxy or NODE_USE_ENV_PROXY (Node 24+): the global
 * agents are then built with a `proxyEnv` object (lib/_http_agent.js,
 * parseProxyConfigFromEnv). The live agent objects are the source of truth, so
 * a value set later at runtime is (correctly) not reported as active.
 */
function proxyConfig(env, httpDefaults, httpsDefaults) {
  const isProxyEnv = (pe) => typeof pe === 'object' && pe !== null;
  const pick = (obj, upper, lower) => (obj && (obj[upper] || obj[lower])) || null;
  const httpEnv = httpDefaults.proxyEnv;
  const httpsEnv = httpsDefaults.proxyEnv;
  const envMode = isProxyEnv(httpEnv) || isProxyEnv(httpsEnv);

  if (envMode) {
    const rawHttpProxy = pick(httpEnv, 'HTTP_PROXY', 'http_proxy') || pick(httpsEnv, 'HTTP_PROXY', 'http_proxy');
    const rawHttpsProxy = pick(httpsEnv, 'HTTPS_PROXY', 'https_proxy') || pick(httpEnv, 'HTTPS_PROXY', 'https_proxy');
    const httpProxy = rawHttpProxy ? redactString(rawHttpProxy) : null;
    const httpsProxy = rawHttpsProxy ? redactString(rawHttpsProxy) : null;
    const noProxy = pick(httpEnv, 'NO_PROXY', 'no_proxy') || pick(httpsEnv, 'NO_PROXY', 'no_proxy');
    // Without an HTTP(S)_PROXY value parseProxyConfigFromEnv yields no proxy.
    const mode = httpProxy || httpsProxy ? 'env' : 'none';
    return { mode, http: httpProxy, https: httpsProxy, no_proxy: noProxy, envMode, ignoredEnv: [] };
  }

  return {
    mode: 'none',
    http: null,
    https: null,
    no_proxy: null,
    envMode: false,
    ignoredEnv: PROXY_ENV_KEYS.filter((k) => env && env[k]),
  };
}

/**
 * Effective defaults of the default outbound HTTP client. Pure read, no I/O.
 * @returns {object} the get_http_client_config result
 */
function getHttpClientConfig() {
  const env = sources.env() || {};
  const httpAgent = sources.httpAgent();
  const httpsAgent = sources.httpsAgent();
  const httpDefaults = agentDefaults(httpAgent);
  const httpsDefaults = agentDefaults(httpsAgent);
  const proxy = proxyConfig(env, httpDefaults, httpsDefaults);
  const notes = [];
  const warnings = [];

  const keepAlive = httpDefaults.keepAlive;
  // Node has one socket inactivity timer per agent; it is the closest thing to
  // a response timeout, so it is reported as read_timeout_ms (see notes).
  const readTimeout = httpDefaults.timeout !== null ? httpDefaults.timeout : httpsDefaults.timeout;
  const insecureSkipVerify = env.NODE_TLS_REJECT_UNAUTHORIZED === '0';

  const result = {
    platform: 'node',
    client: 'http.globalAgent + https.globalAgent (defaults of http.request / https.request); fetch() = undici documented defaults',
    connect_timeout_ms: null,
    tls_handshake_timeout_ms: null,
    response_header_timeout_ms: null,
    read_timeout_ms: readTimeout,
    write_timeout_ms: null,
    overall_request_timeout_ms: null,
    keep_alive: keepAlive,
    keep_alive_timeout_ms: keepAlive ? httpDefaults.keepAliveMsecs : null,
    max_idle_connections: null,
    // Idle sockets are only kept when keepAlive is on (then maxFreeSockets per host).
    max_idle_connections_per_host: keepAlive ? httpDefaults.maxFreeSockets : 0,
    max_connections_per_host: httpDefaults.maxSockets, // null = unlimited
    proxy: { mode: proxy.mode, http: proxy.http, https: proxy.https, no_proxy: proxy.no_proxy },
    follows_redirects: false, // http.request returns 3xx as-is
    max_redirects: null,
    tls: {
      min_version: httpsDefaults.minVersion || DOCUMENTED_MIN_TLS_VERSION,
      insecure_skip_verify: insecureSkipVerify,
    },
    notes,
    warnings,
  };

  // ---- notes: what was inspected and what is documented instead ----
  notes.push(`Values read from the live global agents on Node ${sources.nodeVersion()} (${sources.platform()}); ` +
    'agent defaults differ by Node version (keepAlive was off before Node 19)');
  notes.push(describeAgent('http.globalAgent', httpDefaults));
  if (JSON.stringify(httpsDefaults) !== JSON.stringify(httpDefaults)) {
    notes.push(describeAgent('https.globalAgent', httpsDefaults));
  }

  notes.push('http.request has no separate connect, TLS handshake, response header or write timeouts ' +
    '(those fields are null); the agent socket timeout, when set, is a single inactivity timer that also covers the connect phase');
  if (readTimeout !== null) {
    notes.push(`read_timeout_ms is the agents' options.timeout (${readTimeout} ms): it only emits 'timeout' on the request - ` +
      "without a 'timeout' handler or an AbortSignal the request is NOT aborted, so a hung downstream still hangs the caller");
  } else {
    notes.push("http.request has no default timeout on this Node version (globalAgent.options.timeout is unset): " +
      'pass options.timeout or an AbortSignal, otherwise a hung downstream hangs the caller until the OS gives up');
  }
  if (httpDefaults.maxSockets === null) {
    notes.push('Connection pool is unbounded: http.globalAgent maxSockets is unlimited, so one slow downstream can accumulate sockets without limit ' +
      '(set maxSockets on a dedicated agent to cap it)');
  } else {
    notes.push(`Connection pool: at most ${httpDefaults.maxSockets} sockets per host (http.globalAgent maxSockets)`);
  }
  notes.push(`fetch() (undici) documented defaults, not introspected: headersTimeout ${FETCH_HEADERS_TIMEOUT_MS} ms, ` +
    `bodyTimeout ${FETCH_BODY_TIMEOUT_MS} ms, no overall timeout`);
  notes.push(`http.request does not follow redirects (3xx responses are returned as-is); ` +
    `fetch() follows redirects (up to ${FETCH_MAX_REDIRECTS})`);
  if (httpsDefaults.minVersion) {
    notes.push(`Minimum TLS version ${httpsDefaults.minVersion} is set on https.globalAgent`);
  } else {
    notes.push(`https.globalAgent sets no minimum TLS version; Node's documented default for tls.connect is ` +
      `${DOCUMENTED_MIN_TLS_VERSION} (documented, not introspected)`);
  }

  // ---- notes: proxy ----
  if (proxy.envMode) {
    if (proxy.mode === 'env') {
      notes.push(`Proxy taken from the environment (NODE_USE_ENV_PROXY / --use-env-proxy): http=${proxy.http || 'none'}, ` +
        `https=${proxy.https || 'none'}, no_proxy=${proxy.no_proxy || '(not set)'}`);
    } else {
      notes.push('Env-proxy mode is enabled (NODE_USE_ENV_PROXY / --use-env-proxy) but neither HTTP_PROXY nor HTTPS_PROXY is set: no proxy is used');
    }
  } else if (proxy.ignoredEnv.length > 0) {
    notes.push(`${proxy.ignoredEnv.join(', ')} set but ignored by http.request / https.request and fetch(): Node reads proxy ` +
      'environment variables only with NODE_USE_ENV_PROXY=1 or --use-env-proxy (Node 24+); otherwise pass an Agent with a proxy option');
  } else {
    notes.push('No proxy configured: Node does not read HTTP_PROXY / HTTPS_PROXY by default ' +
      '(only with NODE_USE_ENV_PROXY=1 or --use-env-proxy, Node 24+)');
  }
  if (insecureSkipVerify) {
    notes.push('NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate verification for every TLS connection in this process');
  }

  // ---- warnings (exact triggers, shared with the other ports) ----
  if (result.overall_request_timeout_ms === null) {
    warnings.push('No overall request timeout: a hung downstream blocks the caller until the OS gives up');
  }
  if (result.connect_timeout_ms === null) {
    warnings.push('No connect timeout');
  }
  if (result.response_header_timeout_ms === null && result.read_timeout_ms === null) {
    warnings.push('No response timeout: a server that accepts the connection and never answers hangs the call');
  }
  if (result.tls.insecure_skip_verify === true) {
    warnings.push('TLS certificate verification is disabled on the default client');
  }

  return result;
}

/**
 * Parse resolv.conf text (nameserver / search / domain / options lines; `#` and
 * `;` start comments). `domain` counts as a one-entry search list when there is
 * no `search` line, as in the resolver itself.
 * @param {string} text
 */
function parseResolvConf(text) {
  const nameservers = [];
  let search = [];
  let domain = null;
  const options = {};
  let optionCount = 0;

  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const match = /^(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rest = match[2].trim();

    if (key === 'nameserver') {
      const server = rest.split(/\s+/)[0];
      if (server) nameservers.push(server);
    } else if (key === 'search') {
      search = search.concat(rest.split(/\s+/).filter(Boolean));
    } else if (key === 'domain') {
      domain = rest.split(/\s+/)[0] || null;
    } else if (key === 'options') {
      for (const token of rest.split(/\s+/).filter(Boolean)) {
        const idx = token.search(/[:=]/);
        const name = idx === -1 ? token : token.slice(0, idx);
        const value = idx === -1 ? undefined : token.slice(idx + 1);
        if (!name) continue;
        if (value === undefined || value === '') {
          options[name] = true;
        } else if (/^\d+$/.test(value)) {
          options[name] = Number(value);
        } else {
          options[name] = value;
        }
        optionCount++;
      }
    }
    // sortlist / lookup are not reported
  }

  return {
    nameservers,
    searchDomains: search.length > 0 ? search : (domain ? [domain] : []),
    domain,
    options: optionCount > 0 ? options : null,
  };
}

function readResolvConf(path, notes) {
  if (!path) {
    notes.push('resolv.conf is not used on this platform (Windows): the OS resolver settings apply; see dns.getServers() below');
    return null;
  }
  try {
    const parsed = parseResolvConf(sources.readFile(path));
    parsed.path = path;
    return parsed;
  } catch (e) {
    notes.push(`Could not read ${path}: ${e.message}`);
    return null;
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  // The lookup may still reject after the race is over - never an unhandled rejection.
  Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function formatDuration(ms) {
  return ms < 1000 ? `${ms.toFixed(2)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/**
 * Resolve `hostname` (lookup only, no connection) and report the resolver
 * configuration. Failures are returned as `error`, never thrown.
 * @param {{hostname?: string}} [options]
 * @returns {Promise<object>} the get_dns_info result
 */
async function getDnsInfo(options = {}) {
  const hostname = String((options && options.hostname) || 'localhost');
  const notes = [];
  const warnings = [];
  const conf = readResolvConf(sources.resolvConfPath, notes);

  let resolvedIps = null;
  let error = null;
  const started = sources.now();
  try {
    const records = await withTimeout(
      sources.lookup(hostname, { all: true }),
      sources.lookupTimeoutMs,
      `DNS lookup of ${hostname}`,
    );
    resolvedIps = (Array.isArray(records) ? records : [records])
      .map((r) => (typeof r === 'string' ? r : r && r.address))
      .filter((a) => typeof a === 'string' && a.length > 0);
  } catch (e) {
    error = e && e.message ? e.message : String(e);
  }
  const elapsed = sources.now() - started;

  // Runtime resolver configuration exposed by Node.
  let runtimeServers = null;
  let resultOrder = null;
  try {
    runtimeServers = sources.getServers();
    resultOrder = sources.getDefaultResultOrder();
  } catch (e) {
    notes.push(`dns resolver configuration not available: ${e.message}`);
  }
  notes.push(`dns.getServers(): ${Array.isArray(runtimeServers) && runtimeServers.length > 0 ? runtimeServers.join(', ') : '(none)'}; ` +
    `dns.getDefaultResultOrder(): ${resultOrder || 'unknown'}`);
  if (conf && Array.isArray(runtimeServers) && runtimeServers.length > 0 &&
      JSON.stringify(runtimeServers) !== JSON.stringify(conf.nameservers)) {
    notes.push(`dns.getServers() ([${runtimeServers.join(', ')}]) differs from ${conf.path} ` +
      `(${conf.nameservers.join(', ') || 'no nameserver lines'}): ` +
      'dns.lookup() resolves through the OS resolver (getaddrinfo), dns.resolve*() uses the dns.getServers() list');
  }
  if (conf && conf.domain) {
    notes.push(`domain ${conf.domain}`);
  }
  if (sources.platform() === 'darwin') {
    notes.push('macOS: /etc/resolv.conf mirrors the system DNS settings (scutil --dns) but is not the resolver itself; dns.lookup() goes through getaddrinfo');
  }
  notes.push('dns.lookup() resolves through getaddrinfo (OS resolver: /etc/hosts and nsswitch apply); only a lookup was performed, no connection was made');

  const ndots = conf && conf.options ? conf.options.ndots : undefined;
  // One rounded duration for the field, the warning and the text, so they never disagree.
  const resolutionTimeMs = Math.round(elapsed * 100) / 100;
  if (elapsed > 500) {
    warnings.push(`DNS resolution took ${Math.round(resolutionTimeMs)} ms - slow name resolution adds latency to every new connection`);
  }
  if (typeof ndots === 'number' && ndots >= 3 && conf.searchDomains.length >= 2) {
    warnings.push(`ndots=${ndots} with ${conf.searchDomains.length} search domains: every external name may cost several lookups ` +
      '(typical in Kubernetes); consider FQDNs or a smaller ndots');
  }

  return {
    hostname,
    resolved_ips: resolvedIps,
    resolution_time_ms: resolutionTimeMs,
    resolution_time: formatDuration(resolutionTimeMs),
    nameservers: conf ? conf.nameservers : null,
    search_domains: conf ? conf.searchDomains : null,
    resolver_options: conf ? conf.options : null,
    resolver_config_path: conf ? conf.path : (sources.resolvConfPath || null),
    error,
    warnings,
    notes,
  };
}

// ── get_http_client_config ─────────────────────────────────────────
debugTool('get_http_client_config',
  'Show the effective defaults of the default outbound HTTP client: http.globalAgent / https.globalAgent used by http.request (keep-alive, pool limits, socket timeout), proxy mode (NODE_USE_ENV_PROXY), TLS minimum version and NODE_TLS_REJECT_UNAUTHORIZED=0, plus the documented fetch() timeouts. Answers whether a hung downstream can hang this process forever. Reads configuration only, never performs network I/O.',
  {})(
  async function getHttpClientConfigTool() {
    try {
      return getHttpClientConfig();
    } catch (e) {
      return { error: `Could not inspect the default HTTP client: ${e.message}` };
    }
  }
);

// ── get_dns_info ───────────────────────────────────────────────────
debugTool('get_dns_info',
  'Resolve a hostname with a DNS LOOKUP ONLY (no connection is made) and show the resolver configuration: resolved IPs, resolution time, nameservers, search domains and ndots/options from /etc/resolv.conf, dns.getServers() and the default result order. Warns about slow resolution and Kubernetes-style ndots settings.',
  {
    hostname: { type: 'string', description: 'Hostname to resolve (default: localhost)', required: false },
  })(
  async function getDnsInfoTool({ hostname }) {
    return getDnsInfo({ hostname });
  }
);

module.exports = { getHttpClientConfig, getDnsInfo, parseResolvConf, sources };
