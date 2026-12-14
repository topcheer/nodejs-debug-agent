'use strict';

const { redactValue, redactString } = require('./redactor');

/**
 * Global tool registry. Tools are registered via `debugTool()` decorator,
 * or `debugMutatingTool()` for tools that change runtime state.
 *
 * Mutating tools (GC, log level, cache clears, non-safe HTTP to the host app)
 * are hidden from the LLM and refused by execute() while they are disabled,
 * which is the default until DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true.
 *
 * Timeout backstop (M5): every call runs under a time limit (default 30 s,
 * DEBUG_AGENT_TOOL_TIMEOUT_SECONDS; a tool may declare its own limit). The tool
 * receives an AbortSignal as its second argument. A tool that ignores the
 * signal still cannot hold the answer, and stuck workers are bounded.
 */

const DEFAULT_TOOL_TIMEOUT_SECONDS = 30;
const MAX_INFLIGHT_TOOL_WORKERS = 32;
// How long a timed-out tool may keep its worker slot when it ignores the
// AbortSignal, past its own deadline, before the slot is reclaimed.
const _sources = {
  stuckSlotGraceMs: 5000,
};

// Explicit default set through setToolTimeout(); 0 = env or built-in default.
let toolTimeoutOverrideSeconds = 0;

/** Positive number from the environment, or `defaultVal` when unset/invalid. */
function envPositiveNumber(key, defaultVal) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return defaultVal;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : defaultVal;
}

/** The active default per-tool timeout in seconds (never <= 0). */
function defaultToolTimeoutSeconds() {
  if (toolTimeoutOverrideSeconds > 0) return toolTimeoutOverrideSeconds;
  return envPositiveNumber('DEBUG_AGENT_TOOL_TIMEOUT_SECONDS', DEFAULT_TOOL_TIMEOUT_SECONDS);
}

/**
 * Set the default per-tool timeout backstop in seconds (0 resets to
 * DEBUG_AGENT_TOOL_TIMEOUT_SECONDS / the 30 s default).
 */
function setToolTimeout(seconds) {
  const n = Number(seconds);
  toolTimeoutOverrideSeconds = Number.isFinite(n) && n > 0 ? n : 0;
}

/** Seconds for the timeout error text: integers stay integers, fractions keep their precision. */
function formatTimeoutSeconds(seconds) {
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toFixed(3)));
}

function toolTimeoutError(name, seconds) {
  return { error: `tool '${name}' timed out after ${formatTimeoutSeconds(seconds)} seconds` };
}

function toolSaturatedError(name) {
  return { error: `tool '${name}' rejected: too many timed-out tool calls still running` };
}

class ToolParam {
  constructor(description, opts = {}) {
    this.description = description;
    this.required = opts.required !== false;
  }
}

class ToolDefinition {
  constructor(name, description, func, params = {}, mutating = false, timeoutSeconds = 0) {
    this.name = name;
    this.description = description;
    this.func = func;
    this.params = params; // { paramName: { type, description, required } }
    // Mutating marks tools that change runtime state, affect business data, or
    // issue non-safe HTTP requests to the host app. They are hidden from the
    // LLM and refused by execute() unless DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true.
    this.mutating = !!mutating;
    // Per-tool timeout backstop in seconds (0 = registry default). Heavy tools
    // such as take_heap_snapshot declare a longer limit.
    this.timeoutSeconds = Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 0;
  }

  /** The tool's effective timeout backstop in seconds. */
  effectiveTimeoutSeconds() {
    return this.timeoutSeconds > 0 ? this.timeoutSeconds : defaultToolTimeoutSeconds();
  }

  schema() {
    const properties = {};
    const required = [];

    for (const [pname, pmeta] of Object.entries(this.params)) {
      properties[pname] = {
        type: pmeta.type || 'string',
        description: pmeta.description || '',
      };
      if (pmeta.required !== false) {
        required.push(pname);
      }
    }

    // Parameters the handler destructures but the registration did not declare.
    // Rule: a tool handler is `func(args, signal)` - its FIRST parameter is the
    // model's arguments object, every later parameter is injected by the
    // registry at call time (the AbortSignal, see execute()). So only the
    // destructuring of the first parameter describes model parameters; a bare
    // identifier there (args, _args, ctx) is the container itself and yields
    // nothing, and later parameters are never offered whatever they are named.
    const list = paramListOf(this.func.toString());
    const first = list === null ? '' : (splitTopLevel(list)[0] || '').trim();
    if (first.startsWith('{')) {
      for (const { name, required: isRequired } of destructuredParams(bracePatternOf(first))) {
        if (!properties[name]) {
          properties[name] = { type: 'string', description: '' };
          if (isRequired) required.push(name);
        }
      }
    }

    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties,
          required,
        },
      },
    };
  }

  async execute(args = {}, signal) {
    return await this.func(args, signal);
  }
}

// ---- Handler signature parsing for ToolDefinition.schema() ----
// Hand-written because Function.prototype.toString is the only description of
// a tool's parameters when the registration declares none; the parser below
// respects nesting and quotes so defaults such as `= {}` or `= { a: 1, b: 2 }`
// are not mistaken for extra parameters.

/** Splits `text` on top-level commas (nesting of {}, [] and (), and quotes, respected). */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      current += c;
      if (c === '\\') current += text[++i] || '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') depth++;
    if (c === '}' || c === ']' || c === ')') depth--;
    if (c === ',' && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  if (current.trim()) out.push(current);
  return out.map((part) => part.trim());
}

/** Index of the first top-level occurrence of `ch` in `text`, or -1. */
function topLevelIndexOf(text, ch) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') depth++;
    if (c === '}' || c === ']' || c === ')') depth--;
    if (c === ch && depth === 0) return i;
  }
  return -1;
}

/** The parameter list of a function's source: between its first '(' and the matching ')'. Null when there is none. */
function paramListOf(fnStr) {
  const open = fnStr.indexOf('(');
  if (open < 0) return null;
  let depth = 0;
  let quote = null;
  for (let i = open; i < fnStr.length; i++) {
    const c = fnStr[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') {
      depth--;
      if (depth === 0) return fnStr.slice(open + 1, i);
    }
  }
  return null;
}

/** The leading brace-balanced `{...}` of a parameter (a destructuring pattern, which may be followed by `= default`). */
function bracePatternOf(param) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < param.length; i++) {
    const c = param[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '{') depth++;
    if (c === '}') {
      depth--;
      if (depth === 0) return param.slice(0, i + 1);
    }
  }
  return param;
}

/**
 * Model-facing names a destructuring pattern declares: `{ a, b = 1, 'x-y': z, ...rest }`
 * -> [{ name: 'a', required: true }, { name: 'b', required: false }, { name: 'x-y', required: true }].
 * A rest element is never a parameter; `ctx` (a host request context received by
 * name) is not a model parameter either.
 */
function destructuredParams(pattern) {
  const out = [];
  for (let entry of splitTopLevel(pattern.slice(1, -1))) {
    if (entry.startsWith('...')) continue;
    const defaultAt = topLevelIndexOf(entry, '=');
    const hasDefault = defaultAt >= 0;
    if (hasDefault) entry = entry.slice(0, defaultAt).trim();
    const colonAt = topLevelIndexOf(entry, ':');
    let name = (colonAt >= 0 ? entry.slice(0, colonAt) : entry).trim();
    if ((name.startsWith("'") || name.startsWith('"')) && name.length >= 2) name = name.slice(1, -1);
    if (!name || name === 'ctx') continue;
    out.push({ name, required: !hasDefault });
  }
  return out;
}

class ToolRegistry {
  constructor() {
    this.tools = new Map();
    this.allowMutating = false;
    this._schemasCache = null;
    this._schemasCacheSize = -1;
    this._schemasCacheAllowMutating = null;
    this._inflightWorkers = 0;
  }

  _invalidateCache() {
    this._schemasCache = null;
    this._schemasCacheSize = -1;
    this._schemasCacheAllowMutating = null;
  }

  register(tool) {
    this.tools.set(tool.name, tool);
    this._invalidateCache();
  }

  get(name) {
    return this.tools.get(name);
  }

  /** Toggle mutating tools for this registry (default off). */
  setAllowMutatingTools(allowed) {
    const next = !!allowed;
    if (this.allowMutating !== next) {
      this.allowMutating = next;
      this._invalidateCache();
    }
  }

  /** Report whether mutating tools are currently enabled. */
  mutatingToolsAllowed() {
    return this.allowMutating;
  }

  // Schemas for all tools the LLM may call: sorted by tool name for a stable
  // request prefix and cached until the registry changes. Mutating tools are
  // omitted while disabled. names() still lists every registered tool.
  allSchemas() {
    const allowed = this.allowMutating;
    if (
      this._schemasCache !== null &&
      this._schemasCacheSize === this.tools.size &&
      this._schemasCacheAllowMutating === allowed
    ) {
      return this._schemasCache;
    }

    const entries = [];
    for (const t of this.tools.values()) {
      if (t.mutating && !allowed) continue;
      entries.push(t);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const schemas = entries.map((t) => t.schema());
    this._schemasCache = schemas;
    this._schemasCacheSize = this.tools.size;
    this._schemasCacheAllowMutating = allowed;
    return schemas;
  }

  /**
   * Whether a specific call has side effects and must be scheduled serially:
   * a tool registered as mutating, or an endpoint test whose HTTP method (or any
   * batch entry's method) is not GET/HEAD/OPTIONS.
   */
  isToolCallMutating(name, args) {
    const tool = this.tools.get(name);
    if (tool && tool.mutating) return true;
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'test_endpoint') {
      return !isSafeHttpMethod(a.method);
    }
    if (name === 'batch_test_endpoints' && Array.isArray(a.tests)) {
      return a.tests.some((t) => t && typeof t === 'object' && !isSafeHttpMethod(t.method));
    }
    return false;
  }

  /** Number of tool calls still occupying a worker slot (running or timed out). */
  inflightToolWorkers() {
    return this._inflightWorkers;
  }

  /**
   * Run a tool under the timeout backstop. Resolves to the redacted result or a
   * structured `{ error }` - it never rejects and never holds the caller longer
   * than the tool's limit, even when the tool ignores the AbortSignal.
   */
  async executeWithSignal(name, args, parentSignal) {
    const tool = this.tools.get(name);
    if (!tool) return { error: `Unknown tool: ${name}` };
    if (tool.mutating && !this.allowMutating) {
      return { error: mutatingDisabledError(name) };
    }

    const limitSeconds = tool.effectiveTimeoutSeconds();

    // Bounded worker slots: a tool that ignores its signal keeps its slot until
    // it settles, so stuck calls cannot accumulate without limit.
    if (this._inflightWorkers >= MAX_INFLIGHT_TOOL_WORKERS) {
      return toolSaturatedError(name);
    }
    this._inflightWorkers++;

    const controller = new AbortController();
    let timedOut = false;
    let slotReleased = false;
    let reclaimTimer = null;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      if (reclaimTimer) clearTimeout(reclaimTimer);
      this._inflightWorkers--;
    };
    // A tool that never settles would hold its slot forever and, once all slots
    // are taken, starve every later call. So a slot is reclaimed after a
    // bounded grace period past the deadline; the abandoned tool keeps running
    // but no longer counts against the bound (it is at most one orphan per
    // reclaim, and each reclaim frees capacity for healthy tools).
    const scheduleReclaim = () => {
      if (slotReleased || reclaimTimer) return;
      reclaimTimer = setTimeout(releaseSlot, limitSeconds * 1000 + _sources.stuckSlotGraceMs);
      if (reclaimTimer.unref) reclaimTimer.unref();
    };

    const onParentAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    // The deadline timer is deliberately NOT unref'd: an in-flight tool call is
    // work the process is waiting on, and an unref'd timer would never fire in
    // an otherwise-idle event loop, leaving the caller hanging forever. It is
    // always cleared when the call settles, so it never keeps a finished
    // process alive.
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('tool timeout'));
    }, limitSeconds * 1000);

    try {
      return await new Promise((resolve) => {
        let settled = false;
        const settle = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
          resolve(value);
        };

        Promise.resolve()
          .then(() => tool.execute(args, controller.signal))
          .then(
            (result) => {
              releaseSlot();
              if (timedOut) {
                settle(toolTimeoutError(name, limitSeconds));
              } else {
                settle(redactValue(result));
              }
            },
            (err) => {
              releaseSlot();
              if (timedOut) {
                settle(toolTimeoutError(name, limitSeconds));
              } else {
                settle({ error: redactString(err && err.message ? err.message : String(err)) });
              }
            }
          );

        const onAbort = () => {
          // Only the registry's own deadline answers with the standardized
          // timeout error. A parent abort (timedOut === false) lets the tool's
          // own settlement surface instead of reporting a timeout.
          if (!timedOut) return;
          scheduleReclaim();
          settle(toolTimeoutError(name, limitSeconds));
        };
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async execute(name, args, parentSignal) {
    return this.executeWithSignal(name, args, parentSignal);
  }

  names() {
    return Array.from(this.tools.keys());
  }
}

const registry = new ToolRegistry();

/**
 * Decorator to register a debug tool.
 * @param {string} name - Tool name
 * @param {string} description - Tool description
 * @param {object} params - Parameter metadata { paramName: { type, description, required } }
 */
function debugTool(name, description, params = {}) {
  return registerToolFactory(name, description, params, false);
}

/**
 * Decorator to register a tool with side effects (GC, log level, cache
 * clears, non-safe HTTP to the host app). Same shape as `debugTool`, but the
 * tool is hidden from the LLM and refused until mutating tools are enabled.
 */
function debugMutatingTool(name, description, params = {}) {
  return registerToolFactory(name, description, params, true);
}

/**
 * Decorator that also declares the tool's own timeout limit in seconds (0 or
 * omitted = registry default), e.g. 120 for a heap snapshot.
 */
function debugToolWithTimeout(name, description, params, timeoutSeconds, mutating = false) {
  return registerToolFactory(name, description, params, mutating, timeoutSeconds);
}

function registerToolFactory(name, description, params, mutating, timeoutSeconds = 0) {
  return function (target, key, descriptor) {
    const func = descriptor ? descriptor.value : target;
    const tool = new ToolDefinition(name, description, func, params, mutating, timeoutSeconds);
    registry.register(tool);
    return descriptor || func;
  };
}

// ERR_MUTATING_DISABLED is the message returned when a mutating tool is refused.
const ERR_MUTATING_DISABLED = 'disabled: this tool changes state and mutating tools are off (set DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true)';

/** Build the refusal message for `subject` (a tool name, or "METHOD /path"). */
function mutatingDisabledError(subject) {
  return `${subject} is ${ERR_MUTATING_DISABLED}`;
}

/** Toggle mutating tools for the global registry. */
function setAllowMutatingTools(allowed) {
  registry.setAllowMutatingTools(allowed);
}

/** Report whether mutating tools are enabled on the global registry. */
function mutatingToolsAllowed() {
  return registry.mutatingToolsAllowed();
}

/** Report whether an HTTP method is read-only (GET/HEAD/OPTIONS; empty = GET). */
function isSafeHttpMethod(method) {
  return ['', 'GET', 'HEAD', 'OPTIONS'].includes(String(method || '').toUpperCase());
}

module.exports = {
  ToolParam,
  ToolDefinition,
  ToolRegistry,
  registry,
  debugTool,
  debugMutatingTool,
  debugToolWithTimeout,
  setAllowMutatingTools,
  mutatingToolsAllowed,
  isSafeHttpMethod,
  mutatingDisabledError,
  ERR_MUTATING_DISABLED,
  // Timeout backstop (M5)
  DEFAULT_TOOL_TIMEOUT_SECONDS,
  MAX_INFLIGHT_TOOL_WORKERS,
  defaultToolTimeoutSeconds,
  setToolTimeout,
  formatTimeoutSeconds,
  toolTimeoutError,
  toolSaturatedError,
  _sources,
};
