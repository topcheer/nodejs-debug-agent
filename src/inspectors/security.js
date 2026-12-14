'use strict';

const { debugTool } = require('../tool-registry');
const {
  REDACTED,
  redactValue,
  hashSessionId,
  markSafeHashedKeys,
  markSafeContainerKeys,
} = require('../redactor');

// Registry of auth configurations, session stores, and API keys
const authConfigs = new Map();
const sessionStores = new Map();
const apiKeys = new Map();
// CORS policies the host registered for get_cors_config (M8 contract)
const corsConfigs = new Map();

/**
 * Register a CORS policy for get_cors_config.
 * @param {string} name - Identifier for this policy (e.g. 'api', 'admin')
 * @param {object} cfg - { origins, methods, headers, expose_headers, allow_credentials, max_age }
 *   (arrays or comma-separated strings; camelCase spellings are accepted too)
 */
function registerCorsConfig(name, cfg) {
  corsConfigs.set(name, cfg || {});
}

/**
 * Register an auth configuration for inspection.
 * @param {string} name - Identifier for this auth config (e.g. 'passport', 'jwt')
 * @param {object} config - Auth config object
 */
function registerAuthConfig(name, config) {
  authConfigs.set(name, config);
}

/**
 * Register a session store for active-session inspection.
 * @param {string} name - Identifier for this session store (e.g. 'express-session')
 * @param {object} store - Session store instance (express-session Store, cookie-session, etc.)
 */
function registerSessionStore(name, store) {
  sessionStores.set(name, store);
}

/**
 * Register an API key for masked display.
 * @param {string} name - Identifier for this API key
 * @param {object} keyInfo - { key, scope, permissions }
 */
function registerApiKey(name, keyInfo) {
  apiKeys.set(name, keyInfo);
}

// ── get_auth_config ───────────────────────────────────────────────
debugTool('get_auth_config', 'List registered authentication configurations (passport strategies, JWT config, session settings). Also auto-discovers passport strategies from require.cache.', {})(
  async function getAuthConfig() {
    const configs = [];

    // Registered configs
    for (const [name, config] of authConfigs) {
      configs.push({ name, config: sanitizeConfig(name, config) });
    }

    // Auto-discover passport strategies from require.cache
    const passport = safeRequire('passport');
    if (passport && passport._strategies) {
      const strategies = [];
      for (const [sname, strategy] of Object.entries(passport._strategies)) {
        strategies.push({
          name: sname,
          type: strategy.name || strategy.constructor?.name || 'unknown',
        });
      }
      if (strategies.length > 0) {
        configs.push({ name: 'passport (auto)', config: { strategies } });
      }
    }

    // CORS configuration is reported by get_cors_config (M8); the entry that
    // used to be added here reported Express's x-powered-by setting as CORS.

    if (configs.length === 0) {
      return { status: 'No auth configurations registered. Call registerAuthConfig(name, config) first.' };
    }

    return { config_count: configs.length, configs };
  }
);

/**
 * Sanitize a config object recursively (including nested arrays and value patterns).
 */
function sanitizeConfig(name, config) {
  return redactValue(config);
}

// ── get_active_sessions ───────────────────────────────────────────
debugTool('get_active_sessions', 'List active sessions from registered session stores (express-session, cookie-session). Returns hashed session ID (first 8 hex chars of SHA-256), user info, creation time, and expiry.', {
  store_name: { type: 'string', description: 'Specific session store name. If omitted, queries all registered stores.', required: false },
})(
  async function getActiveSessions({ store_name }) {
    const requested = store_name ? [[store_name, sessionStores.get(store_name)]] : [...sessionStores];
    const valid = requested.filter(([name, s]) => s);

    if (valid.length === 0) {
      const registered = sessionStores.size ? [...sessionStores.keys()].join(', ') : 'none';
      const message = store_name
        ? `Session store "${store_name}" is not registered (registered: ${registered}). Call registerSessionStore(name, store) to register one.`
        : 'No session stores registered. Call registerSessionStore(name, store) first.';
      return { status: message, total_sessions: 0, stores: [], message };
    }

    const results = [];

    for (const [name, store] of valid) {
      try {
        const sessions = await getSessionsFromStore(store);
        results.push({ store: name, name, active_count: sessions.length, session_count: sessions.length, sessions, error: null });
      } catch (e) {
        results.push({ store: name, name, active_count: null, session_count: null, sessions: null, error: e.message });
      }
    }

    const totalSessions = results.reduce((sum, r) => sum + (r.active_count || 0), 0);

    return { store_count: results.length, total_sessions: totalSessions, stores: results, message: null };
  }
);

/**
 * Extract session info from a session store.
 * Supports express-session Store interface (all/ids/length) and in-memory stores.
 */
async function getSessionsFromStore(store) {
  const sessions = [];

  // express-session MemoryStore has `store.sessions` (a Map/object)
  if (store.sessions) {
    if (store.sessions instanceof Map) {
      for (const [sid, data] of store.sessions) {
        sessions.push(parseSessionEntry(sid, data));
      }
    } else if (typeof store.sessions === 'object') {
      for (const [sid, data] of Object.entries(store.sessions)) {
        sessions.push(parseSessionEntry(sid, data));
      }
    }
    return sessions;
  }

  // express-session Store interface: store.all() or store.ids()
  if (typeof store.all === 'function') {
    const all = await store.all();
    if (all && typeof all === 'object') {
      for (const [sid, data] of Object.entries(all)) {
        sessions.push(parseSessionEntry(sid, data));
      }
    }
    return sessions;
  }

  if (typeof store.ids === 'function') {
    const ids = await store.ids();
    for (const sid of ids) {
      const data = typeof store.get === 'function' ? await store.get(sid) : null;
      sessions.push(parseSessionEntry(sid, data));
    }
    return sessions;
  }

  return [];
}

function parseSessionEntry(sid, data) {
  let parsed = data;
  if (typeof data === 'string') {
    try { parsed = JSON.parse(data); } catch {}
  }

  const entry = {
    session_id: hashSessionId(sid),
    user: redactValue(parsed?.user || parsed?.userId || parsed?.passport?.user || null),
    created_at: parsed?.createdAt || parsed?.cookie?.originalMaxAge ? new Date(Date.now() - (parsed?.cookie?.originalMaxAge || 0)).toISOString() : null,
    expires_at: parsed?.cookie?.expires || parsed?.expires || null,
    cookie: parsed?.cookie ? {
      path: parsed.cookie.path || '/',
      http_only: parsed.cookie.httpOnly !== false,
      secure: parsed.cookie.secure || false,
      max_age: parsed.cookie.maxAge || null,
    } : null,
  };

  markSafeHashedKeys(entry, ['session_id']);
  markSafeContainerKeys(entry, ['cookie']);
  return entry;
}

// ── get_api_keys ──────────────────────────────────────────────────
debugTool('get_api_keys', 'List registered API keys (masked as "[REDACTED]") for debugging auth issues.', {})(
  async function getApiKeys() {
    if (apiKeys.size === 0) {
      return { status: 'No API keys registered. Call registerApiKey(name, keyInfo) first.' };
    }

    const keys = [];
    for (const [name, info] of apiKeys) {
      keys.push({
        name,
        key: REDACTED,
        scope: info.scope || 'default',
        permissions: info.permissions || [],
      });
    }

    return markSafeContainerKeys({ key_count: keys.length, api_keys: keys }, ['api_keys']);
  }
);

// ── get_cors_config (M8 contract) ─────────────────────────────────
// The policy in effect, in this order: a policy the host registered
// (registerCorsConfig), a `cors` middleware recognised by its name in a registered
// Express app (registerExpressApp; the middleware does not expose its options), then
// the agent's own policy (source debug-agent). The agent's own policy is always
// reported under node.agent_cors.
function corsList(value) {
  if (value === undefined || value === null) return null;
  const items = Array.isArray(value) ? value : String(value).split(',');
  const out = items.map((v) => String(v).trim()).filter(Boolean);
  return out.length ? out : null;
}

/** A registered policy in the contract's keys (snake_case or camelCase input). */
function normalizeCorsConfig(cfg) {
  const origins = corsList(cfg.origins !== undefined ? cfg.origins : cfg.origin);
  const methods = corsList(cfg.methods !== undefined ? cfg.methods : cfg.allowedMethods);
  const headers = corsList(cfg.headers !== undefined ? cfg.headers : cfg.allowedHeaders);
  const expose = corsList(cfg.expose_headers !== undefined ? cfg.expose_headers : cfg.exposedHeaders);
  const credentials = cfg.allow_credentials !== undefined ? cfg.allow_credentials : cfg.credentials !== undefined ? cfg.credentials : cfg.allowCredentials;
  const maxAge = cfg.max_age !== undefined ? cfg.max_age : cfg.maxAge;
  return {
    origins,
    allow_all_origins: origins ? origins.includes('*') : null,
    methods: methods ? methods.map((m) => m.toUpperCase()) : null,
    headers,
    expose_headers: expose,
    allow_credentials: credentials === undefined || credentials === null ? null : !!credentials,
    max_age: maxAge === undefined || maxAge === null ? null : Number(maxAge),
  };
}

/** Registered Express apps whose router stack holds a layer named `cors`. */
function appsWithCorsMiddleware() {
  const { expressApps } = require('./express');
  const names = [];
  for (const [name, app] of expressApps) {
    const stack = (app && app._router && app._router.stack) || (app && app.router && app.router.stack) || [];
    if (stack.some((layer) => layer && layer.handle && layer.handle.name === 'cors')) names.push(name);
  }
  return names;
}

/** The agent's own policy: the configured origin, the same-origin rule and the headers the guard emits. */
function agentCorsPolicy() {
  const { AgentConfig } = require('../config');
  const { RequestGuard } = require('../middleware');
  const cfg = new AgentConfig();
  const emitted = Object.keys(new RequestGuard(cfg).corsHeaders());
  return {
    cors_origin: cfg.corsOrigin,
    same_origin_only_when_api_key: !!cfg.apiKey && cfg.corsOrigin === '*',
    allow_methods: ['GET', 'POST', 'OPTIONS'],
    allow_headers: ['Content-Type', 'Authorization', 'X-API-Key'],
    headers_emitted: emitted,
  };
}

debugTool('get_cors_config', 'CORS policy in effect: a policy registered with registerCorsConfig, a cors middleware in a registered Express app, else the agent\'s own policy', {})(
  async function getCorsConfig() {
    const hostPolicies = [];
    for (const [name, cfg] of corsConfigs) {
      hostPolicies.push({ name, ...normalizeCorsConfig(cfg || {}) });
    }
    const corsApps = appsWithCorsMiddleware();
    const agent = agentCorsPolicy();

    let result;
    if (hostPolicies.length > 0) {
      const first = hostPolicies[0];
      result = { detected: true, source: 'registered', ...normalizeCorsConfig(corsConfigs.get(first.name) || {}), message: null };
    } else if (corsApps.length > 0) {
      result = {
        detected: true,
        source: 'cors',
        origins: null,
        allow_all_origins: null,
        methods: null,
        headers: null,
        expose_headers: null,
        allow_credentials: null,
        max_age: null,
        message: `A cors middleware is mounted in the registered Express app(s) ${corsApps.join(', ')}; the middleware does not expose its options, so they are null. Register the policy with registerCorsConfig(name, { origins, methods, headers, expose_headers, allow_credentials, max_age }) to have it reported.`,
      };
    } else {
      const allowAll = agent.cors_origin === '*' && !agent.same_origin_only_when_api_key;
      result = {
        detected: true,
        source: 'debug-agent',
        origins: [agent.cors_origin],
        allow_all_origins: allowAll,
        methods: agent.allow_methods.slice(),
        headers: agent.allow_headers.slice(),
        expose_headers: null,
        allow_credentials: false,
        max_age: null,
        message: 'Only the agent\'s own CORS policy is known. Register the Express app with registerExpressApp(name, app) so a cors middleware is recognised, or the policy itself with registerCorsConfig(name, { origins, methods, headers, expose_headers, allow_credentials, max_age }).',
      };
    }

    return {
      ...result,
      node: {
        agent_cors: agent,
        host_policies: hostPolicies,
        cors_middleware_in_apps: corsApps,
      },
    };
  }
);

// ── Helpers ───────────────────────────────────────────────────────

function safeRequire(name) {
  try { return require(name); } catch { return null; }
}

module.exports = { registerAuthConfig, registerSessionStore, registerApiKey, registerCorsConfig, authConfigs, sessionStores, corsConfigs };
