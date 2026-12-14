'use strict';

const { debugTool } = require('../tool-registry');

// Registry of Redis clients (ioredis or node-redis)
const redisClients = new Map();

/**
 * Register a Redis client for inspection.
 * @param {string} name - Identifier for this client
 * @param {object} client - ioredis or node-redis client instance
 */
function registerRedisClient(name, client) {
  redisClients.set(name, client);
}

// Detect client type: 'ioredis' | 'node-redis' | 'unknown'
function detectClientType(client) {
  if (!client) return 'unknown';
  if (client.constructor && client.constructor.name === 'Redis') return 'ioredis';
  if (typeof client.createCommand === 'function' || client.options !== undefined && client.isOpen !== undefined) {
    return 'node-redis';
  }
  if (client.constructor && client.constructor.name === 'Commander') return 'node-redis';
  // Fallback heuristics
  if (typeof client.sendCommand === 'function' && typeof client.duplicate === 'function') return 'ioredis';
  if (typeof client.connect === 'function' && typeof client.disconnect === 'function') return 'node-redis';
  return 'unknown';
}

// ── get_redis_pool_stats ──────────────────────────────────────────
debugTool('get_redis_pool_stats', 'Get Redis connection pool/client stats for all registered ioredis or node-redis clients (connection name, host, port, status)', {})(
  async function getRedisPoolStats() {
    if (redisClients.size === 0) {
      return { status: 'No Redis clients registered. Call registerRedisClient(name, client) first.' };
    }

    const results = [];
    for (const [name, client] of redisClients) {
      const type = detectClientType(client);
      if (type === 'ioredis') {
        results.push(inspectIoredis(name, client));
      } else if (type === 'node-redis') {
        results.push(inspectNodeRedis(name, client));
      } else {
        results.push({ name, type: 'unknown', status: 'Unable to detect Redis client type' });
      }
    }

    return { client_count: results.length, clients: results };
  }
);

function inspectIoredis(name, client) {
  const info = {
    name,
    type: 'ioredis',
    status: client.status || 'unknown',
    connection_name: client.options?.name || null,
    host: client.options?.host || 'localhost',
    port: client.options?.port || 6379,
    db: client.options?.db || 0,
  };

  // Connection pool stats
  if (client.connectionPool) {
    const pool = client.connectionPool;
    info.pool = {
      max: client.options?.maxConnections || pool._idleMax || 'n/a',
      idle: pool.idle ? pool.idle.length : undefined,
      waiting: pool.waiting ? pool.waiting.length : undefined,
    };
  }

  return info;
}

function inspectNodeRedis(name, client) {
  const info = {
    name,
    type: 'node-redis',
    status: client.isOpen ? 'ready' : 'closed',
    host: client.options?.socket?.host || 'localhost',
    port: client.options?.socket?.port || 6379,
    database: client.options?.database || 0,
    username: client.options?.username || 'default',
  };

  // node-redis v4+ exposes client.serverInfo after connect
  if (client.serverInfo) {
    info.server_version = client.serverInfo.version || undefined;
    info.server_mode = client.serverInfo.mode || undefined;
  }

  return info;
}

// Replaceable timeout knobs (overridable in tests).
const _sources = {
  commandTimeoutMs: 5000,   // INFO, DBSIZE
  pingTimeoutMs: 2000,      // per PING sample
  latencyBudgetMs: 10000,   // total budget for get_redis_latency
};

const MAX_LATENCY_SAMPLES = 50;
const DEFAULT_LATENCY_SAMPLES = 10;

function raceWithTimeout(promise, ms, label, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${label} aborted`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`${label} timed out after ${ms} ms`));
    }, ms);
    if (timer.unref) timer.unref();
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

// ── get_redis_info ────────────────────────────────────────────────
debugTool('get_redis_info', 'Execute the Redis INFO command and parse key sections (Server, Clients, Memory, Stats, Keyspace) for registered clients', {
  client_name: { type: 'string', description: 'Specific registered client name. If omitted, uses the first registered client.', required: false },
  section: { type: 'string', description: 'Specific INFO section to retrieve (e.g., server, clients, memory, stats, keyspace). Default: default (all).', required: false },
})(
  async function getRedisInfo({ client_name, section }, signal) {
    const client = resolveClient(client_name);
    if (!client) {
      return { error: redisClients.size === 0 ? 'No Redis clients registered' : `Client "${client_name}" not found` };
    }

    try {
      const raw = await raceWithTimeout(
        executeCommand(client, 'INFO', section || 'default'),
        _sources.commandTimeoutMs,
        'Redis INFO',
        signal
      );
      const parsed = parseRedisInfo(raw);
      return { client: client_name || firstClientName(), section: section || 'default', info: parsed };
    } catch (e) {
      return { error: e.message };
    }
  }
);

function parseRedisInfo(raw) {
  if (typeof raw !== 'string') return raw;

  const sections = {};
  let currentSection = 'misc';

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Section header: # Server, # Clients, etc.
    if (trimmed.startsWith('#')) {
      currentSection = trimmed.slice(1).trim().toLowerCase();
      continue;
    }

    const eqIdx = trimmed.indexOf(':');
    if (eqIdx === -1) continue;

    const key = trimmed.substring(0, eqIdx).trim();
    const value = trimmed.substring(eqIdx + 1).trim();

    if (!sections[currentSection]) sections[currentSection] = {};
    sections[currentSection][key] = isNaN(value) ? value : Number(value);
  }

  return sections;
}

// ── get_redis_latency ─────────────────────────────────────────────
debugTool('get_redis_latency', 'Measure Redis PING latency over 1-50 samples (default 10; 2 s per PING, 10 s total budget), reporting min/avg/max in milliseconds', {
  client_name: { type: 'string', description: 'Only this client. If omitted, every registered client is measured.', required: false },
  samples: { type: 'integer', description: 'Number of PING samples per client, clamped to 1-50 (default 10).', required: false },
})(
  async function getRedisLatency({ client_name, samples }, signal) {
    let n = Number(samples);
    if (!Number.isFinite(n) || n <= 0) n = DEFAULT_LATENCY_SAMPLES;
    n = Math.min(Math.max(Math.floor(n), 1), MAX_LATENCY_SAMPLES);

    const targets = (client_name ? [[client_name, redisClients.get(client_name)]] : [...redisClients])
      .filter(([, c]) => c);

    if (targets.length === 0) {
      const registered = redisClients.size ? [...redisClients.keys()].join(', ') : 'none';
      const message = redisClients.size === 0
        ? 'No Redis clients registered. Call registerRedisClient(name, client) first.'
        : `Redis client "${client_name}" is not registered (registered: ${registered}).`;
      return {
        error: redisClients.size === 0 ? 'No Redis clients registered' : `Client "${client_name}" not found`,
        client_count: redisClients.size,
        clients: [],
        message,
      };
    }

    // One budget for every client: 2 s per PING at most, the total budget overall.
    const budgetStart = Date.now();
    const measured = [];

    for (const [name, client] of targets) {
      const latencies = [];
      let failed = 0;
      let lastError = null;
      let budgetExceeded = false;

      for (let i = 0; i < n; i++) {
        const remaining = _sources.latencyBudgetMs - (Date.now() - budgetStart);
        if (remaining <= 0) {
          budgetExceeded = true;
          break;
        }
        const start = process.hrtime.bigint();
        try {
          await raceWithTimeout(
            executeCommand(client, 'PING'),
            Math.min(_sources.pingTimeoutMs, remaining),
            'Redis PING',
            signal
          );
        } catch (e) {
          // A PING that timed out or failed ends this client's measurement at once:
          // hammering a hung client for the rest of the samples tells nothing new.
          failed++;
          lastError = e.message;
          break;
        }
        const elapsedNs = Number(process.hrtime.bigint() - start);
        latencies.push(elapsedNs / 1e6); // convert to ms
      }

      latencies.sort((a, b) => a - b);
      const count = latencies.length;
      const sum = latencies.reduce((a, b) => a + b, 0);
      measured.push({
        name,
        samples: count,
        successful_pings: count,
        failed_pings: failed,
        min_ms: count > 0 ? +latencies[0].toFixed(3) : null,
        avg_ms: count > 0 ? +(sum / count).toFixed(3) : null,
        max_ms: count > 0 ? +latencies[count - 1].toFixed(3) : null,
        p50_ms: count > 0 ? +latencies[Math.floor(count * 0.5)].toFixed(3) : null,
        error: lastError,
        budget_exceeded: budgetExceeded,
      });
    }

    // The keys that stay describe the first measured client (the one asked for, or the first registered).
    const first = measured[0];
    const result = {
      client: first.name,
      samples: first.samples,
      min_ms: first.min_ms,
      avg_ms: first.avg_ms,
      max_ms: first.max_ms,
      p50_ms: first.p50_ms,
      client_count: redisClients.size,
      clients: measured,
      message: null,
    };
    if (first.samples === 0) {
      if (first.budget_exceeded) result.error = `Redis latency budget of ${_sources.latencyBudgetMs} ms exhausted`;
      else if (first.error) result.error = `PING failed: ${first.error}`;
    }
    return result;
  }
);

// ── get_redis_db_size ─────────────────────────────────────────────
debugTool('get_redis_db_size', 'Execute the Redis DBSIZE command to get the total number of keys in the current database', {
  client_name: { type: 'string', description: 'Specific registered client name. If omitted, uses the first registered client.', required: false },
})(
  async function getRedisDbSize({ client_name }, signal) {
    const client = resolveClient(client_name);
    if (!client) {
      return { error: redisClients.size === 0 ? 'No Redis clients registered' : `Client "${client_name}" not found` };
    }

    try {
      const size = await raceWithTimeout(
        executeCommand(client, 'DBSIZE'),
        _sources.commandTimeoutMs,
        'Redis DBSIZE',
        signal
      );
      return {
        client: client_name || firstClientName(),
        db_size: typeof size === 'number' ? size : Number(size),
      };
    } catch (e) {
      return { error: e.message };
    }
  }
);

// ── Helpers ───────────────────────────────────────────────────────

function resolveClient(name) {
  if (name) return redisClients.get(name);
  // Return the first registered client
  for (const [, client] of redisClients) return client;
  return null;
}

function firstClientName() {
  for (const [name] of redisClients) return name;
  return null;
}

/**
 * Execute a Redis command on either ioredis or node-redis.
 */
async function executeCommand(client, ...args) {
  const type = detectClientType(client);

  if (type === 'ioredis') {
    // ioredis: client.call(command, ...args)
    if (args[0] === 'PING') return client.ping();
    if (args[0] === 'DBSIZE') return client.dbsize();
    if (args[0] === 'INFO') return client.info(args[1] && args[1] !== 'default' ? args[1] : undefined);
    return client.call(...args);
  }

  // node-redis: client.sendCommand({ command, args })
  const command = args[0].toLowerCase();
  const cmdArgs = args.slice(1).filter(a => a && a !== 'default');

  if (command === 'ping') return client.ping();
  if (command === 'dbsize') return client.dbSize ? client.dbSize() : client.sendCommand({ command: 'DBSIZE' });
  if (command === 'info') {
    // node-redis v4+ returns a function client.info()
    if (typeof client.info === 'function') return client.info(cmdArgs[0] || undefined);
    return client.sendCommand({ command: 'INFO', args: cmdArgs });
  }

  return client.sendCommand({ command, args: cmdArgs });
}

module.exports = { registerRedisClient, redisClients, _sources };
