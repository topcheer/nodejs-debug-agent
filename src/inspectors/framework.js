'use strict';

const { debugTool } = require('../tool-registry');
const { REDACTED, isSensitiveKey, redactString } = require('../redactor');

// get_routes — introspect Express routes (M8 contract: one list across frameworks; Node lists Express here,
// Fastify routes are get_fastify_routes)
debugTool('get_routes', 'Registered Express routes with their methods and handler paths', {
  framework: { type: 'string', description: 'Only this framework (express). Omitted or express: the Express routes; any other name answers with a message.', required: false },
})(
  async function getRoutes({ framework }) {
    if (framework && framework !== 'express') {
      return {
        framework: null,
        route_count: 0,
        routes: [],
        message: `Only Express routes are listed by get_routes; ${framework} routes are not collected here (Fastify: get_fastify_routes). Register the Express app with registerExpressApp(name, app) to have its routes listed.`,
      };
    }

    const express = safeRequire('express');
    if (!express) {
      return {
        error: 'Express is not installed',
        framework: null,
        route_count: 0,
        routes: [],
        message: 'Express is not installed in this process, so no Express route exists to list.',
      };
    }

    const routes = [];
    // The router of an Express app: _router (Express 4, also kept in 5) or router (Express 5).
    const routerOf = (app) => (app && (app._router || (app.router && app.router.stack ? app.router : null))) || null;
    // Apps the host registered (registerExpressApp) come first, then the apps found in require.cache.
    const { expressApps } = require('./express');
    const registered = new Set(expressApps.values());
    for (const app of registered) {
      const router = routerOf(app);
      if (router) walkRouter(router, '', routes);
    }
    for (const [, mod] of Object.entries(require.cache)) {
      const exp = mod.exports;
      if (!exp || typeof exp !== 'function' || registered.has(exp)) continue;
      const router = routerOf(exp);
      if (router) walkRouter(router, '', routes);
    }
    return { framework: 'express', route_count: routes.length, routes, message: null };
  }
);

function walkRouter(router, basePath, routes) {
  if (!router.stack) return;
  for (const layer of router.stack) {
    if (layer.route) {
      const path = basePath + layer.route.path;
      const methods = Object.keys(layer.route.methods).map(m => m.toUpperCase());
      routes.push({ framework: 'express', path, methods, name: layer.route.path });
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
