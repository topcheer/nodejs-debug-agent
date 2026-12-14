'use strict';

// register_health_check changes runtime state (it adds a check that every later
// get_health_status call executes), so it is gated like Go's register_logger.
const { debugTool, debugMutatingTool } = require('../tool-registry');

// Registry of health checks
const healthChecks = new Map();

const _sources = {
  checkTimeoutMs: 5000,
};

function runCheckWithTimeout(fn, ms, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('health check aborted'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`health check timed out after ${ms} ms`));
    }, ms);
    if (timer.unref) timer.unref();
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve()
      .then(() => fn(signal))
      .then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(res);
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

/**
 * Register a custom health check at runtime.
 * @param {string} name - Identifier for this health check (e.g. 'database', 'redis')
 * @param {function} fn - Async function returning { status: 'up'|'down', detail?: any }
 */
function registerHealthCheck(name, fn) {
  healthChecks.set(name, fn);
}

// ── get_health_status ─────────────────────────────────────────────
debugTool('get_health_status', 'Run all registered health checks and return aggregate status (UP/DOWN per component). Reports overall status and individual component health.', {})(
  async function getHealthStatus(_args, signal) {
    if (healthChecks.size === 0) {
      return { status: 'No health checks registered. Call registerHealthCheck(name, fn) first.' };
    }

    const components = [];
    let overallUp = true;

    for (const [name, checkFn] of healthChecks) {
      const start = Date.now();
      try {
        const result = await runCheckWithTimeout(checkFn, _sources.checkTimeoutMs, signal);
        const elapsed = Date.now() - start;
        const isUp = result?.status === 'up' || result?.status === 'UP';
        if (!isUp) overallUp = false;

        components.push({
          name,
          status: isUp ? 'UP' : 'DOWN',
          response_time_ms: elapsed,
          detail: result?.detail || undefined,
        });
      } catch (e) {
        overallUp = false;
        components.push({
          name,
          status: 'DOWN',
          response_time_ms: Date.now() - start,
          error: e.message,
        });
      }
    }

    return {
      overall_status: overallUp ? 'UP' : 'DOWN',
      component_count: components.length,
      up_count: components.filter(c => c.status === 'UP').length,
      down_count: components.filter(c => c.status === 'DOWN').length,
      components,
    };
  }
);

// ── get_health_detail ─────────────────────────────────────────────
debugTool('get_health_detail', 'Run a specific health check by component name and return detailed status information.', {
  component_name: { type: 'string', description: 'Name of the registered health check component to run' },
})(
  async function getHealthDetail({ component_name }, signal) {
    const registered = healthChecks.size > 0 ? [...healthChecks.keys()] : [];
    if (!component_name) {
      return {
        error: 'component_name is required. Registered checks: ' + (registered.length > 0 ? registered.join(', ') : 'none'),
        name: null,
        status: null,
        latency_ms: null,
        details: null,
        available: registered,
        timestamp: null,
      };
    }

    const checkFn = healthChecks.get(component_name);
    if (!checkFn) {
      return {
        error: `Health check "${component_name}" not found`,
        registered_checks: registered,
        name: component_name,
        status: null,
        latency_ms: null,
        details: null,
        available: registered,
        timestamp: null,
      };
    }

    // The contract's three statuses; any other text is kept under node.raw_status.
    function contractStatus(text) {
      const s = String(text || '').toUpperCase();
      if (s === 'UP' || s === 'DOWN' || s === 'DEGRADED') return s;
      return null;
    }

    const start = Date.now();
    try {
      const result = await runCheckWithTimeout(checkFn, _sources.checkTimeoutMs, signal);
      const elapsed = Date.now() - start;
      const isUp = result?.status === 'up' || result?.status === 'UP';
      const returned = result && typeof result === 'object' && !Array.isArray(result) ? result.status : undefined;
      let status = contractStatus(returned);
      if (status === null) {
        if (isUp) status = 'UP';
        else if (returned === undefined || returned === null) status = 'DOWN'; // no status text: the check did not say up
      }
      const details = result && typeof result === 'object' && 'detail' in result ? result.detail : result;
      const extra = status === null ? { node: { raw_status: String(returned) } } : {};

      return {
        component: component_name,
        name: component_name,
        status,
        response_time_ms: elapsed,
        latency_ms: elapsed,
        detail: result?.detail || result,
        details: details === undefined ? null : details,
        available: null,
        error: null,
        timestamp: new Date().toISOString(),
        ...extra,
      };
    } catch (e) {
      return {
        component: component_name,
        name: component_name,
        status: 'DOWN',
        response_time_ms: Date.now() - start,
        latency_ms: Date.now() - start,
        detail: null,
        details: null,
        available: null,
        error: e.message,
        timestamp: new Date().toISOString(),
      };
    }
  }
);

// ── register_health_check ─────────────────────────────────────────
debugMutatingTool('register_health_check', 'Register a custom health check at runtime. The check function should return { status: "up"|"down", detail?: any }. NOTE: This tool registers a health check identified by its name; call get_health_status to execute it.', {
  name: { type: 'string', description: 'Identifier for this health check' },
  description: { type: 'string', description: 'Human-readable description of what this check does', required: false },
})(
  async function registerHealthCheckTool({ name, description }) {
    if (!name) {
      return { error: 'name is required' };
    }

    // Register a placeholder check that the app can later replace with a real function.
    // In practice, apps call registerHealthCheck(name, fn) from code.
    if (!healthChecks.has(name)) {
      registerHealthCheck(name, async () => ({
        status: 'up',
        detail: description || 'Health check registered at runtime (placeholder)',
      }));
    }

    return {
      status: 'registered',
      name,
      description: description || null,
      total_checks: healthChecks.size,
      all_checks: [...healthChecks.keys()],
    };
  }
);

module.exports = { registerHealthCheck, healthChecks, _sources };
