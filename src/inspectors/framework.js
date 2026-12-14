'use strict';

const { debugTool } = require('../tool-registry');
const { REDACTED, isSensitiveKey, redactString } = require('../redactor');

// get_routes — introspect Express routes
debugTool('get_routes', 'List all registered Express routes with methods and paths', {})(
  async function getRoutes() {
    const express = safeRequire('express');
    if (!express) return { error: 'Express is not installed' };

    const routes = [];
    // Walk loaded modules to find Express apps
    for (const [name, mod] of Object.entries(require.cache)) {
      if (mod.exports && typeof mod.exports === 'function' && mod.exports._router) {
        // It's likely an Express app
        walkRouter(mod.exports._router, '', routes);
      }
      if (mod.exports && mod.exports.router && mod.exports.router.stack) {
        walkRouter(mod.exports.router, '', routes);
      }
    }
    return { framework: 'express', route_count: routes.length, routes };
  }
);

function walkRouter(router, basePath, routes) {
  if (!router.stack) return;
  for (const layer of router.stack) {
    if (layer.route) {
      const path = basePath + layer.route.path;
      const methods = Object.keys(layer.route.methods).map(m => m.toUpperCase());
      routes.push({ path, methods, name: layer.route.path });
    } else if (layer.name === 'router' && layer.handle.stack) {
      let prefix = basePath;
      if (layer.regexp && layer.regexp.source) {
        const match = layer.regexp.source.match(/^\/\^([^?]+)/);
        if (match) prefix = basePath + match[1].replace(/\\/g, '');
      }
      walkRouter(layer.handle, prefix, routes);
    }
  }
}

// get_middleware — list middleware stack
debugTool('get_middleware', 'List Express middleware stack', {})(
  async function getMiddleware() {
    const express = safeRequire('express');
    if (!express) return { error: 'Express is not installed' };

    const middlewares = [];
    for (const [name, mod] of Object.entries(require.cache)) {
      if (mod.exports && typeof mod.exports === 'function' && mod.exports._router) {
        for (const layer of mod.exports._router.stack) {
          if (!layer.route) {
            middlewares.push({
              name: layer.name,
              params: layer.keys?.length || 0,
              regexp: layer.regexp?.source?.slice(0, 80) || '',
            });
          }
        }
      }
    }
    return { middleware_count: middlewares.length, middlewares };
  }
);

// get_installed_packages
debugTool('get_installed_packages', 'List installed npm packages from package.json', {
  prefix: { type: 'string', description: 'Filter by name prefix', required: false },
})(
  async function getInstalledPackages({ prefix }) {
    const path = require('path');
    const fsp = require('fs').promises;
    let packages = [];

    // Read from node_modules on the libuv thread pool (M8: the scan used to be
    // readdirSync/existsSync/readFileSync, blocking the event loop for the
    // whole tree - about 50 ms for 125 packages, linear in the package count).
    const cwd = process.cwd();
    const nmPath = path.join(cwd, 'node_modules');

    try {
      let entries = null;
      try {
        entries = await fsp.readdir(nmPath);
      } catch (e) {
        entries = null; // no node_modules here
      }
      if (entries) {
        const queue = [];
        for (const entry of entries) {
          if (entry.startsWith('.')) continue;
          if (entry.startsWith('@')) {
            let scoped = [];
            try {
              scoped = await fsp.readdir(path.join(nmPath, entry));
            } catch (e) {
              scoped = [];
            }
            for (const name of scoped) queue.push(`${entry}/${name}`);
          } else {
            queue.push(entry);
          }
        }

        // Bounded concurrency: a monorepo can hold thousands of packages, and
        // one pending read per package would hit the descriptor limit.
        const CONCURRENCY = 32;
        let next = 0;
        const worker = async () => {
          while (next < queue.length) {
            const name = queue[next++];
            try {
              const pkg = JSON.parse(await fsp.readFile(path.join(nmPath, name, 'package.json'), 'utf8'));
              packages.push({ name, version: pkg.version });
            } catch (e) {}
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
      }
    } catch (e) {
      return { error: e.message };
    }

    if (prefix) {
      packages = packages.filter(p => p.name.toLowerCase().includes(prefix.toLowerCase()));
    }
    packages.sort((a, b) => a.name.localeCompare(b.name));

    return { total: packages.length, packages };
  }
);

// get_environment_variables
debugTool('get_environment_variables', 'List environment variables (potential secrets masked)', {
  prefix: { type: 'string', description: 'Filter by prefix', required: false },
})(
  async function getEnvironmentVariables({ prefix }) {
    let env = { ...process.env };
    if (prefix) {
      const filtered = {};
      for (const [k, v] of Object.entries(env)) {
        if (k.toUpperCase().startsWith(prefix.toUpperCase())) filtered[k] = v;
      }
      env = filtered;
    }
    const masked = {};
    for (const [k, v] of Object.entries(env)) {
      if (isSensitiveKey(k)) {
        masked[k] = REDACTED;
      } else if (typeof v === 'string') {
        masked[k] = redactString(v);
      } else {
        masked[k] = v;
      }
    }
    return { variables: masked, count: Object.keys(masked).length };
  }
);

function safeRequire(name) {
  try { return require(name); } catch { return null; }
}
