'use strict';

const { redactValue, redactString } = require('./redactor');

/**
 * Global tool registry. Tools are registered via `debugTool()` decorator,
 * or `debugMutatingTool()` for tools that change runtime state.
 *
 * Mutating tools (GC, log level, cache clears, non-safe HTTP to the host app)
 * are hidden from the LLM and refused by execute() while they are disabled,
 * which is the default until DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true.
 */

class ToolParam {
  constructor(description, opts = {}) {
    this.description = description;
    this.required = opts.required !== false;
  }
}

class ToolDefinition {
  constructor(name, description, func, params = {}, mutating = false) {
    this.name = name;
    this.description = description;
    this.func = func;
    this.params = params; // { paramName: { type, description, required } }
    // Mutating marks tools that change runtime state, affect business data, or
    // issue non-safe HTTP requests to the host app. They are hidden from the
    // LLM and refused by execute() unless DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true.
    this.mutating = !!mutating;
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

    // Also check function signature for unlisted params
    const fnStr = this.func.toString();
    const match = fnStr.match(/\(([^)]*)\)/);
    if (match) {
      const fnParams = match[1].split(',').map(s => s.trim()).filter(Boolean);
      for (const fp of fnParams) {
        const cleanName = fp.split('=')[0].trim().replace(/[{}]/g, '').trim();
        if (cleanName && !properties[cleanName] && cleanName !== 'ctx') {
          // Extract from destructuring
          if (cleanName.includes('...')) continue;
          properties[cleanName] = { type: 'string', description: '' };
          // Check if it has a default value
          if (!fp.includes('=')) {
            required.push(cleanName);
          }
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

  async execute(args = {}) {
    return await this.func(args);
  }
}

class ToolRegistry {
  constructor() {
    this.tools = new Map();
    this.allowMutating = false;
    this._schemasCache = null;
    this._schemasCacheSize = -1;
    this._schemasCacheAllowMutating = null;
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

  async execute(name, args) {
    const tool = this.tools.get(name);
    if (!tool) return { error: `Unknown tool: ${name}` };
    if (tool.mutating && !this.allowMutating) {
      return { error: mutatingDisabledError(name) };
    }
    try {
      const result = await tool.execute(args);
      return redactValue(result);
    } catch (e) {
      return { error: redactString(e && e.message ? e.message : String(e)) };
    }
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

function registerToolFactory(name, description, params, mutating) {
  return function (target, key, descriptor) {
    const func = descriptor ? descriptor.value : target;
    const tool = new ToolDefinition(name, description, func, params, mutating);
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
  setAllowMutatingTools,
  mutatingToolsAllowed,
  isSafeHttpMethod,
  mutatingDisabledError,
  ERR_MUTATING_DISABLED,
 };
