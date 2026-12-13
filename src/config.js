'use strict';

/**
 * AgentConfig holds all configuration for the debug agent.
 *
 * Production hardening (all optional, env-driven):
 *   - enabled=false → no agent routes are mounted (every endpoint 404s). Read once,
 *     at start-up: a hard-off that no runtime switch can undo.
 *   - runtimeToggle → opts into the runtime switch: setEnabled() and a switch
 *     file (enabledFile, polled once a second) can close the agent's gate while
 *     the process runs; closed = every endpoint 404s (before CORS and auth) and
 *     the flight recorder pauses. Without the opt-in setEnabled() is a no-op.
 *   - apiKey set    → the UI and all /api/* require the key.
 *   - corsOrigin    → Access-Control-Allow-Origin; "*" + apiKey = same-origin only.
 *   - maxSessions / sessionTtlSeconds → bound the in-memory session table.
 *   - maxHistoryMessages → stored messages per session (oldest whole rounds dropped).
 *   - maxBodyBytes  → oversized POST bodies answer 413.
 *   - rateLimitPerMinute → POST /api/chat is limited per client IP (429).
 *   - trustedProxies → extra proxy IPs/CIDRs (DEBUG_AGENT_TRUSTED_PROXIES) allowed to
 *     supply X-Forwarded-For in addition to loopback and private networks.
 *   - toolTimeoutSeconds → per-tool execution timeout backstop
 *     (DEBUG_AGENT_TOOL_TIMEOUT_SECONDS, default 30); a tool may declare its own limit.
 *   - toolResultMaxChars → budget for the string written into a tool message
 *     (DEBUG_AGENT_TOOL_RESULT_MAX_CHARS, default 12000, clamped to 1000..100000);
 *     larger results are trimmed by shape instead of being cut mid-JSON.
 *   - allowMutatingTools=false → tools that change state (trigger_gc, set_log_level,
 *     clear_cache, non-GET/HEAD/OPTIONS endpoint tests) are hidden from the LLM and refused.
 *   - metricsIntervalSeconds → cadence of the flight recorder behind get_metric_history /
 *     get_metric_trends (default 10; 0 disables it; other values outside 1..3600 fall back
 *     to the default).
 */

const { normalizeTrustedProxyEntries } = require('./client-ip');
const { DEFAULT_TOOL_TIMEOUT_SECONDS } = require('./tool-registry');
const { parseToolResultBudget } = require('./tool-result-format');

function envInt(key, defaultVal) {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultVal;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) return defaultVal;
  return n;
}

function envBool(key, defaultVal) {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultVal;
  if (/^(1|t|T|TRUE|true|True)$/.test(val)) return true;
  if (/^(0|f|F|FALSE|false|False)$/.test(val)) return false;
  return defaultVal;
}

function envStr(key, defaultVal) {
  const val = process.env[key];
  return val === undefined || val === '' ? defaultVal : val;
}

/** Resolve an int option: explicit option wins (including 0), then env, then default. */
function intOpt(opts, key, envKey, defaultVal) {
  if (opts[key] !== undefined && opts[key] !== null) return opts[key];
  return envInt(envKey, defaultVal);
}

/** Resolve a boolean option: explicit option wins, then env, then default. */
function boolOpt(opts, key, envKey, defaultVal) {
  if (opts[key] !== undefined && opts[key] !== null) return !!opts[key];
  return envBool(envKey, defaultVal);
}

class AgentConfig {
  constructor(opts = {}) {
    if (opts.enabled !== undefined) {
      this.enabled = opts.enabled !== false;
    } else {
      this.enabled = envBool('DEBUG_AGENT_ENABLED', true);
    }
    this.basePath = opts.basePath || process.env.DEBUG_AGENT_BASE_PATH || '/agent';

    // Runtime switch (opt-in). The switch file decides the initial state too;
    // an empty path means no file is polled.
    this.runtimeToggle = boolOpt(opts, 'runtimeToggle', 'DEBUG_AGENT_RUNTIME_TOGGLE', false);
    this.enabledFile = opts.enabledFile || process.env.DEBUG_AGENT_ENABLED_FILE || '';

    // API key is stored as a non-enumerable property so it never leaks through
    // JSON.stringify / spread / console.log of the config object.
    Object.defineProperty(this, 'apiKey', {
      value: opts.apiKey || process.env.DEBUG_AGENT_API_KEY || '',
      enumerable: false,
      writable: true,
      configurable: true,
    });

    // CORSOrigin is the Access-Control-Allow-Origin value (default "*"). When
    // apiKey is set and corsOrigin is "*", no CORS headers are emitted so the
    // UI only works same-origin (a wildcard origin must never be combined with
    // a bearer-protected endpoint).
    this.corsOrigin = opts.corsOrigin || process.env.DEBUG_AGENT_CORS_ORIGIN || '*';

    // Session table bounds (LRU eviction by last activity; 0 = unlimited).
    // SessionTTLSeconds drops a session's history after that much inactivity.
    this.maxSessions = intOpt(opts, 'maxSessions', 'DEBUG_AGENT_MAX_SESSIONS', 200);
    this.sessionTtlSeconds = intOpt(opts, 'sessionTtlSeconds', 'DEBUG_AGENT_SESSION_TTL_SECONDS', 3600);

    // Stored messages per session; oldest whole rounds dropped (0 = unlimited).
    this.maxHistoryMessages = intOpt(opts, 'maxHistoryMessages', 'DEBUG_AGENT_MAX_HISTORY', 100);

    // Request body cap for POST endpoints (default 1 MiB; 0 = unlimited).
    this.maxBodyBytes = intOpt(opts, 'maxBodyBytes', 'DEBUG_AGENT_MAX_BODY_BYTES', 1 << 20);

    // POST /api/chat requests per client IP per minute (0 = unlimited).
    this.rateLimitPerMinute = intOpt(opts, 'rateLimitPerMinute', 'DEBUG_AGENT_RATE_LIMIT', 60);

    // Extra trusted reverse proxies (IPs or CIDRs, comma-separated via
    // DEBUG_AGENT_TRUSTED_PROXIES or passed as string / string[]). Loopback and
    // private/link-local networks are always trusted by default.
    const rawTrusted = opts.trustedProxies !== undefined && opts.trustedProxies !== null
      ? opts.trustedProxies
      : (process.env.DEBUG_AGENT_TRUSTED_PROXIES || '');
    this.trustedProxies = normalizeTrustedProxyEntries(rawTrusted);

    // Per-tool execution timeout backstop in seconds (0 or invalid = default 30).
    // Heavy tools may declare a longer limit of their own.
    const rawToolTimeout = opts.toolTimeoutSeconds !== undefined && opts.toolTimeoutSeconds !== null
      ? opts.toolTimeoutSeconds
      : (process.env.DEBUG_AGENT_TOOL_TIMEOUT_SECONDS || '');
    const toolTimeout = Number(rawToolTimeout);
    this.toolTimeoutSeconds = Number.isFinite(toolTimeout) && toolTimeout > 0
      ? toolTimeout
      : DEFAULT_TOOL_TIMEOUT_SECONDS;

    // Budget (characters) for the final tool-result string. Unset, empty or not
    // an integer -> 12000; integers are clamped to 1000..100000.
    const rawToolResultMaxChars = opts.toolResultMaxChars !== undefined && opts.toolResultMaxChars !== null
      ? opts.toolResultMaxChars
      : (process.env.DEBUG_AGENT_TOOL_RESULT_MAX_CHARS || '');
    this.toolResultMaxChars = parseToolResultBudget(rawToolResultMaxChars);

    // Tools with side effects (trigger_gc, set_log_level, clear_cache, non-safe
    // HTTP in endpoint testing). Off by default: they are hidden from the LLM
    // tool list and refused with a `disabled` error until explicitly enabled.
    this.allowMutatingTools = boolOpt(opts, 'allowMutatingTools', 'DEBUG_AGENT_ALLOW_MUTATING_TOOLS', false);

    // Flight recorder: seconds between metric samples (720 kept). 0 disables the
    // recorder; anything else outside 1..3600 falls back to the default.
    this.metricsIntervalSeconds = intOpt(opts, 'metricsIntervalSeconds', 'DEBUG_AGENT_METRICS_INTERVAL_SECONDS', 10);

    const llm = opts.llm || {};
    this.llm = {
      baseUrl: llm.baseUrl || process.env.LLM_BASE_URL || 'https://open.bigmodel.cn/api/coding/paas/v4',
      apiKey: llm.apiKey || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
      model: llm.model || process.env.LLM_MODEL || 'glm-5.2',
      temperature: llm.temperature ?? 0.3,
      maxTokens: llm.maxTokens || 4096,
      maxToolRounds: llm.maxToolRounds || 25,
      timeoutSeconds: llm.timeoutSeconds || 120,
      maxRetries: llm.maxRetries ?? 3,
      retryBaseDelayMs: llm.retryBaseDelayMs || 1000,
      retryMaxDelayMs: llm.retryMaxDelayMs || 30000,
      contextWindowTokens: llm.contextWindowTokens || 100000,
    };
  }

  /**
   * Explicit serialization hook: the API key must never be serialized.
   */
  toJSON() {
    const out = {};
    for (const k of Object.keys(this)) out[k] = this[k];
    return out;
  }

  static fromEnv() {
    return new AgentConfig();
  }
}

module.exports = { AgentConfig };
