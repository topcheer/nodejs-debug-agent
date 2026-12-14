'use strict';

const { debugTool } = require('../tool-registry');
const { REDACTED, isSensitiveKey, redactString, redactValue } = require('../redactor');

// --- Registry of config sources ---
const configs = new Map();
const configSources = new Map(); // name -> { key: { value, source } }

// Kept exported for backward compatibility; masking uses the unified redactor.
const SENSITIVE_KEY_RE = /password|passwd|pwd|secret|token|api.?key|access.?key|private.?key|signing.?key|encryption.?key|credential|authorization|cookie|session.?id|jwt|bearer|dsn|connection.?string|account.?key|shared.?access.?key/i;

/**
 * Mask sensitive values using the unified M3 redactor.
 * @param {string} key - The config key
 * @param {*} value - The config value
 * @returns {*} masked value or original
 */
function maskIfSensitive(key, value) {
  if (isSensitiveKey(key)) {
    if (value === null || value === undefined || typeof value === 'boolean') {
      return value;
    }
    return REDACTED;
  }
  if (typeof value === 'string') {
    return redactString(value);
  }
  return value;
}

/**
 * Recursively mask sensitive values in a config object.
 * Returns a redacted copy without mutating the original.
 */
function maskConfigObject(obj) {
  return redactValue(obj);
}

/**
 * Register a config object for inspection.
 * @param {string} name - Identifier for this config (e.g. 'app', 'database')
 * @param {object} configObj - Config values object
 * @param {object} [sources] - Optional source provenance map { key: 'env'|'file'|'default' }
 */
function registerConfig(name, configObj, sources) {
  configs.set(name, configObj);
  if (sources) {
    configSources.set(name, sources);
  }
}

/**
 * Set config source provenance for a named config.
 * @param {string} name - Config name
 * @param {object} sources - { key: 'env'|'file'|'default'|'override' }
 */
function setConfigSources(name, sources) {
  configSources.set(name, sources);
}

// ── get_config_snapshot ─────────────────────────────────────────
debugTool('get_config_snapshot', 'Get all registered config values with automatic masking of sensitive keys and secret value patterns. Sensitive values are replaced with "[REDACTED]".', {
  config_name: { type: 'string', description: 'Specific config name to inspect. If omitted, returns all registered configs.', required: false },
})(
  async function getConfigSnapshot({ config_name }) {
    if (config_name) {
      const cfg = configs.get(config_name);
      if (!cfg) {
        return {
          error: `No config registered with name: ${config_name}`,
          registered_configs: [...configs.keys()],
        };
      }
      return {
        config_name,
        values: maskConfigObject(cfg),
        source: configSources.get(config_name) || null,
      };
    }

    // All configs
    const all = {};
    for (const [name, cfg] of configs) {
      all[name] = maskConfigObject(cfg);
    }

    return {
      config_count: configs.size,
      configs: all,
      note: 'Sensitive keys and secret value patterns are masked as "[REDACTED]"',
    };
  }
);

// ── get_env_vars ────────────────────────────────────────────────
debugTool('get_env_vars', 'Get process.env environment variables with optional prefix filter. Sensitive keys and secret value patterns are automatically masked as "[REDACTED]".', {
  prefix: { type: 'string', description: 'Only return env vars starting with this prefix (e.g. "REDIS", "DATABASE"). Case-insensitive.', required: false },
})(
  async function getEnvVars({ prefix }) {
    const vars = {};
    let total = 0;
    let masked = 0;

    for (const [key, value] of Object.entries(process.env)) {
      if (prefix && !key.toLowerCase().startsWith(prefix.toLowerCase())) {
        continue;
      }
      total++;

      if (isSensitiveKey(key)) {
        vars[key] = REDACTED;
        masked++;
      } else if (typeof value === 'string') {
        const safe = redactString(value);
        vars[key] = safe;
        if (safe !== value) masked++;
      } else {
        vars[key] = value;
      }
    }

    return {
      total_count: total,
      masked_count: masked,
      prefix: prefix || null,
      variables: vars,
    };
  }
);

// ── get_config_sources ──────────────────────────────────────────
debugTool('get_config_sources', 'Get config provenance: which config values came from which source (environment variable, config file, or default value). Helps debug configuration issues.', {
  config_name: { type: 'string', description: 'Specific config name to inspect. If omitted, returns sources for all registered configs.', required: false },
})(
  async function getConfigSources({ config_name }) {
    if (config_name) {
      const sources = configSources.get(config_name);
      if (!sources) {
        const message = 'No source provenance registered for this config. Call setConfigSources(name, sources) or pass sources to registerConfig() to track provenance.';
        return {
          config_name,
          status: 'No source provenance registered for this config',
          registered_configs: [...configSources.keys()],
          hint: message,
          count: 0,
          configs: {},
          message,
        };
      }

      return {
        config_name,
        sources,
        count: 1,
        configs: { [config_name]: sources },
        hint: null,
        message: null,
      };
    }

    // All config sources
    const all = {};
    for (const [name, sources] of configSources) {
      all[name] = sources;
    }

    // Also infer sources from env vars that match registered config keys
    const envInferred = {};
    for (const [name, cfg] of configs) {
      if (!configSources.has(name)) {
        const inferred = {};
        for (const key of Object.keys(cfg)) {
          const envKey = key.toUpperCase();
          if (process.env[envKey] !== undefined) {
            inferred[key] = { source: 'env', env_var: envKey };
          } else {
            inferred[key] = { source: 'default' };
          }
        }
        if (Object.keys(inferred).length > 0) {
          envInferred[name] = inferred;
        }
      }
    }

    return {
      registered_source_count: configSources.size,
      registered_sources: all,
      inferred_from_env: envInferred,
      hint: 'Sources can be: "env" (environment variable), "file" (config file), "default" (hardcoded default), or "override" (runtime override).',
      count: configSources.size,
      configs: all,
      config_name: null,
      message: configSources.size === 0
        ? 'No source provenance registered. Call setConfigSources(name, sources) or pass sources to registerConfig() to track provenance.'
        : null,
    };
  }
);

module.exports = {
  registerConfig,
  setConfigSources,
  maskIfSensitive,
  maskConfigObject,
  SENSITIVE_KEY_RE,
  configs,
  configSources,
};
