'use strict';

/**
 * Framework integration middleware.
 *
 * Provides Express router, Fastify plugin, raw HTTP handler and Koa middleware
 * that serve the chat UI and SSE streaming endpoints.
 *
 * SSE events (matching Spring agent):
 *   content, tool_start, tool_result, done, error, context_compressed
 *
 * Endpoints:
 *   GET  /agent          — Chat UI
 *   POST /agent/api/chat — SSE streaming chat
 *   POST /agent/api/clear — Clear conversation
 *   GET  /agent/api/health — Health check
 *   GET  /agent/api/tools — List available tools
 *
 * Hardening, all controlled through AgentConfig (see config.js) and enforced
 * identically by every adapter through the shared RequestGuard below:
 *   - enabled=false → routes are not mounted (every endpoint 404s).
 *   - runtimeToggle → the gate can be closed while the process runs (setEnabled
 *     or the switch file); closed = every agent route answers 404 through the
 *     host's not-found handling, before CORS and auth.
 *   - apiKey set    → UI and /api/* require the key (Bearer / X-API-Key /
 *     ?api_key=); otherwise 401. With a key set, CORS is same-origin only
 *     unless corsOrigin is configured explicitly.
 *   - maxBodyBytes  → oversized POST bodies answer 413; malformed JSON 400.
 *   - rateLimitPerMinute → POST /api/chat is limited per client IP (429).
 */

const crypto = require('crypto');
const { AgentConfig } = require('./config');
const { DebugEngine } = require('./engine');
const { render } = require('./web/chat-page');
const { allows: runtimeSwitchAllows, configureRuntimeSwitch } = require('./runtime-switch');
const { resolveClientIP, parseTrustedProxies } = require('./client-ip');

// Shared engine instance (lazy init)
let _engine = null;

function getEngine(config) {
  if (!_engine) {
    const cfg = config || AgentConfig.fromEnv();
    _engine = new DebugEngine(cfg);
  }
  return _engine;
}

// ==================== Shared request guard ====================

const ERROR_TOO_LARGE = { error: 'request body too large' };
const ERROR_INVALID_JSON = { error: 'invalid JSON body' };
const ERROR_RATE_LIMITED = { error: 'rate limit exceeded, retry later' };
const ERROR_UNAUTHORIZED = { error: 'unauthorized' };
const ERROR_METHOD_NOT_ALLOWED = { error: 'method not allowed' };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** Constant-time string comparison on equal-length buffers. */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Normalize any framework request into a plain view the guard can inspect:
 *   { method, url, headers (lower-case keys), remoteAddress }
 */
function requestView(method, url, headers, remoteAddress) {
  const lower = {};
  for (const k of Object.keys(headers || {})) lower[k.toLowerCase()] = headers[k];
  return { method, url: String(url || '/'), headers: lower, remoteAddress };
}

function viewFromIncoming(req) {
  return requestView(req.method, req.url, req.headers, req.socket && req.socket.remoteAddress);
}

/** True when the request path is the base path itself or anything below it. */
function isUnderBase(view, basePath) {
  const path = view.url.split('?')[0];
  if (path === basePath) return true;
  const prefix = basePath.endsWith('/') ? basePath : basePath + '/';
  return path.startsWith(prefix);
}

/**
 * Resolve the client IP for a normalized request view using the shared
 * trusted-proxy resolver (`resolveClientIP`).
 */
function clientIP(view, trustedProxies) {
  return resolveClientIP(view.remoteAddress, view.headers, trustedProxies);
}

/**
 * Fixed-window per-IP rate limiter (requests per minute).
 */
class RateLimiter {
  constructor(perMinute) {
    this.limit = perMinute || 0;
    this.hits = new Map();
  }

  allow(ip) {
    if (this.limit <= 0) return true;
    const now = Date.now();
    // Bound memory: reset the table if an attacker sprays source addresses.
    if (this.hits.size > 10000) this.hits.clear();
    const w = this.hits.get(ip);
    if (!w || now - w.start >= 60000) {
      this.hits.set(ip, { start: now, count: 1 });
      return true;
    }
    w.count++;
    return w.count <= this.limit;
  }
}

/**
 * RequestGuard bundles the hardening checks shared by every framework adapter.
 * Adapters normalize their request with requestView()/viewFromIncoming() and
 * then call, in order: corsHeaders → preflight → authorized → rate limit →
 * body size / parse.
 */
class RequestGuard {
  constructor(cfg) {
    this.cfg = cfg;
    this.limiter = new RateLimiter(cfg.rateLimitPerMinute);
    // Parse DEBUG_AGENT_TRUSTED_PROXIES once at mount/startup time (zero parsing on hot path).
    this.trustedProxies = parseTrustedProxies(cfg.trustedProxies);
  }

  /**
   * CORS headers for the configured policy. With auth enabled and the default
   * wildcard origin, no CORS headers are emitted (same-origin only), because a
   * wildcard origin must never be combined with a bearer-protected endpoint.
   * Returns a plain object (possibly empty) of header name → value.
   */
  corsHeaders() {
    let origin = this.cfg.corsOrigin;
    if (!origin) origin = '*';
    if (this.cfg.apiKey && origin === '*') return {};
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
    };
    if (origin !== '*') headers['Vary'] = 'Origin';
    return headers;
  }

  isPreflight(view) {
    return view.method === 'OPTIONS';
  }

  /**
   * Reports whether the request carries the configured API key. An empty
   * configured key disables auth entirely.
   */
  authorized(view) {
    const apiKey = this.cfg.apiKey;
    if (!apiKey) return true;
    let presented = view.headers['x-api-key'] || '';
    if (!presented) {
      const auth = view.headers['authorization'] || '';
      if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
        presented = auth.slice('Bearer '.length).trim();
      }
    }
    if (!presented) {
      const query = view.url.split('?')[1];
      if (query) presented = new URLSearchParams(query).get('api_key') || '';
    }
    if (!presented) return false;
    return safeEqual(presented, apiKey);
  }

  clientIP(view) {
    return resolveClientIP(view.remoteAddress, view.headers, this.trustedProxies);
  }

  allowChat(view) {
    return this.limiter.allow(this.clientIP(view));
  }

  /** Rejected when the declared Content-Length already exceeds the cap. */
  exceedsDeclaredLength(view) {
    const max = this.cfg.maxBodyBytes;
    if (max <= 0) return false;
    const raw = view.headers['content-length'];
    if (raw === undefined) return false;
    const len = Number(Array.isArray(raw) ? raw[0] : raw);
    return Number.isFinite(len) && len > max;
  }

  /** A pre-parsed body is usable only if the host produced an object. */
  isValidParsedBody(body) {
    return body !== undefined && body !== null && typeof body === 'object';
  }

  /**
   * Read a raw request body with a real byte limit. Resolves to
   * { ok: true, body: string } or { ok: false, tooLarge: true }.
   * Never destroys the socket (the caller still has to answer 413).
   */
  readBody(req) {
    const max = this.cfg.maxBodyBytes;
    return new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        req.removeListener('aborted', onError);
        resolve(result);
      };
      const onData = (chunk) => {
        total += chunk.length;
        if (max > 0 && total > max) {
          req.pause();
          finish({ ok: false, tooLarge: true });
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => finish({ ok: true, body: Buffer.concat(chunks).toString('utf8') });
      const onError = () => finish({ ok: false, tooLarge: false, aborted: true });
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onError);
    });
  }

  /** Parse a JSON body string → { ok: true, value } | { ok: false, status, body }. */
  parseJson(text) {
    try {
      const value = JSON.parse(text);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, status: 400, body: ERROR_INVALID_JSON };
      }
      return { ok: true, value };
    } catch (e) {
      return { ok: false, status: 400, body: ERROR_INVALID_JSON };
    }
  }
}

/** Write a JSON error with the given status to a raw http.ServerResponse. */
function sendJsonRaw(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  const headers = { ...JSON_HEADERS, ...(extraHeaders || {}) };
  res.writeHead(status, headers);
  res.end(body);
}

const DEFAULT_SSE_HEARTBEAT_MS = 15000;
// Test-tunable internal timing (mirrors tool-registry.js / endpoint-test.js).
const _sources = {
  sseHeartbeatMs: DEFAULT_SSE_HEARTBEAT_MS,
};

/**
 * Create the SSE callback object that bridges engine → SSE response.
 */
function createSseCallback(res, writeFn) {
  const write = writeFn || ((event, data) => {
    res.write(`event: ${event}\n`);
    // The blank line terminates the frame: parsers dispatch an event only when they see it.
    res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  });

  return {
    onContent(chunk) {
      // JSON-encode so newlines survive SSE transport
      write('content', JSON.stringify(chunk));
    },
    onToolStart(toolName, arguments_) {
      write('tool_start', toolName);
    },
    onToolResult(toolName, result) {
      write('tool_result', toolName + ': ' + result);
    },
    onComplete() {
      write('done', '');
    },
    onError(message) {
      write('error', message);
    },
    onContextCompressed(originalTokens, compressedTokens, removedRounds) {
      write('context_compressed', JSON.stringify({ originalTokens, compressedTokens, removedRounds }));
    },
  };
}

async function runChat(engine, res, message, sid) {
  // One cancel flag per request (C1.4): tripped when the response closes
  // prematurely, errors, or fails a write (including the SSE heartbeat).
  const cancelController = new AbortController();
  const markCancelled = () => {
    if (!cancelController.signal.aborted) cancelController.abort();
  };
  const isCancelled = () => cancelController.signal.aborted;

  const onClose = () => {
    if (!res.writableEnded) markCancelled();
  };
  const onError = () => {
    markCancelled();
  };
  if (typeof res.on === 'function') {
    res.on('close', onClose);
    res.on('error', onError);
  }

  const writeRaw = (chunk) => {
    if (isCancelled()) return false;
    if (res.writableEnded || res.destroyed) {
      markCancelled();
      return false;
    }
    try {
      res.write(chunk, (err) => {
        if (err) markCancelled();
      });
      return true;
    } catch (_) {
      markCancelled();
      return false;
    }
  };

  // Flush SSE headers immediately so a silent model does not block the client
  // before the first chunk or heartbeat arrives. Note: writeHead() sets
  // res.headersSent=true while still buffering the header block until flushed.
  if (typeof res.flushHeaders === 'function') {
    try {
      res.flushHeaders();
    } catch (_) {
      markCancelled();
    }
  }

  // Heartbeat (C1.5): write `: ping\n\n` every 15 s while generating.
  const heartbeatMs = _sources.sseHeartbeatMs > 0 ? _sources.sseHeartbeatMs : DEFAULT_SSE_HEARTBEAT_MS;
  const heartbeat = setInterval(() => {
    writeRaw(': ping\n\n');
  }, heartbeatMs);
  if (heartbeat.unref) heartbeat.unref();

  const callback = createSseCallback(res, (event, data) => {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    writeRaw(`event: ${event}\ndata: ${payload}\n\n`);
  });

  try {
    await engine._chatWithCancel(message, sid, callback, cancelController.signal);
  } catch (e) {
    if (!isCancelled()) {
      callback.onError('Internal error: ' + e.message);
    }
  } finally {
    clearInterval(heartbeat);
    if (typeof res.removeListener === 'function') {
      res.removeListener('close', onClose);
      res.removeListener('error', onError);
    }
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch (_) {
        // Response socket already closed during shutdown.
      }
    }
  }
}

// ==================== Express ====================

/**
 * Create an Express router with all debug agent endpoints.
 */
function createExpressRouter(config) {
  const express = require('express');
  const router = express.Router();
  const cfg = new AgentConfig(config || {});
  if (!cfg.enabled) return router; // routes not mounted → host answers 404
  configureRuntimeSwitch(cfg);

  const basePath = cfg.basePath;
  const engine = getEngine(cfg);
  const guard = new RequestGuard(cfg);

  // CORS + preflight (no auth) + auth guard for every agent route.
  router.use(basePath, (req, res, next) => {
    // The runtime gate comes first: a closed agent leaves the router here, so
    // the host's own not-found handling answers (no CORS, no auth challenge).
    if (!runtimeSwitchAllows()) return next('router');
    const view = requestView(req.method, req.originalUrl || req.url, req.headers, req.socket.remoteAddress);
    const cors = guard.corsHeaders();
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    if (guard.isPreflight(view)) {
      res.status(204).end();
      return;
    }
    if (!guard.authorized(view)) {
      res.status(401).json(ERROR_UNAUTHORIZED);
      return;
    }
    next();
  });

  const preParsedBody = (view, req, res) => {
    // Express/Fastify/Koa pre-parse JSON via the host; enforce the declared
    // Content-Length and require the host to have produced an object.
    if (guard.exceedsDeclaredLength(view)) {
      res.status(413).json(ERROR_TOO_LARGE);
      return null;
    }
    if (!guard.isValidParsedBody(req.body)) {
      res.status(400).json(ERROR_INVALID_JSON);
      return null;
    }
    return req.body;
  };

  const methodGuard = (allowed) => (req, res, next) => {
    if (req.method === allowed) return next();
    res.status(405).json(ERROR_METHOD_NOT_ALLOWED);
  };

  // Chat UI
  router.get(basePath, (req, res) => {
    const contextPath = req.baseUrl || '';
    const base = (contextPath + basePath).replace(/\/+/g, '/');
    res.type('html').send(render(base));
  });
  router.get(basePath + '/', (req, res) => {
    const contextPath = req.baseUrl || '';
    const base = (contextPath + basePath).replace(/\/+/g, '/');
    res.type('html').send(render(base));
  });

  // SSE streaming chat: method → rate limit → body limit/parse → engine
  router.all(basePath + '/api/chat', methodGuard('POST'), (req, res, next) => {
    const view = requestView(req.method, req.originalUrl || req.url, req.headers, req.socket.remoteAddress);
    if (!guard.allowChat(view)) {
      res.status(429).json(ERROR_RATE_LIMITED);
      return;
    }
    const body = preParsedBody(view, req, res);
    if (!body) return;
    next();
  }, async (req, res) => {
    const { message, sessionId } = req.body;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sid = sessionId || ('session-' + Date.now());
    await runChat(engine, res, message, sid);
  });

  // Clear conversation
  router.all(basePath + '/api/clear', methodGuard('POST'), (req, res, next) => {
    const view = requestView(req.method, req.originalUrl || req.url, req.headers, req.socket.remoteAddress);
    const body = preParsedBody(view, req, res);
    if (!body) return;
    next();
  }, (req, res) => {
    const { sessionId } = req.body;
    if (sessionId) engine.clearSession(sessionId);
    res.json({ status: 'cleared' });
  });

  // Health check
  router.get(basePath + '/api/health', (req, res) => {
    res.json({ status: 'ok', agent: 'nodejs-debug-agent' });
  });

  // List tools
  router.get(basePath + '/api/tools', (req, res) => {
    res.json({ tools: engine.tools.allSchemas() });
  });

  return router;
}

// ==================== Raw HTTP ====================

/**
 * Create a plain HTTP handler function (for use with http.createServer).
 * Returns true when the request was handled, false to let the host respond.
 */
function createHttpHandler(config) {
  const cfg = new AgentConfig(config || {});
  if (!cfg.enabled) {
    return async () => false; // routes not mounted → host answers 404
  }
  configureRuntimeSwitch(cfg);
  const engine = getEngine(cfg);
  const guard = new RequestGuard(cfg);
  const base = cfg.basePath;

  return async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const view = requestView(req.method, req.url, req.headers, req.socket && req.socket.remoteAddress);

    // The runtime gate comes first: a closed agent reports "not handled" so the
    // host answers its own 404 (no CORS, no auth challenge, nothing consumed).
    if (!runtimeSwitchAllows()) return false;

    // Every agent route: CORS, preflight without auth, then auth.
    if (!isUnderBase(view, base)) return false;

    const cors = guard.corsHeaders();
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    if (guard.isPreflight(view)) {
      res.writeHead(204);
      res.end();
      return true;
    }
    if (!guard.authorized(view)) {
      sendJsonRaw(res, 401, ERROR_UNAUTHORIZED);
      return true;
    }

    // Chat UI
    if ((path === base || path === base + '/') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(render(base));
      return true;
    }

    const isChat = path === base + '/api/chat';
    const isClear = path === base + '/api/clear';
    if (!isChat && !isClear) {
      // Health check
      if (path === base + '/api/health' && req.method === 'GET') {
        sendJsonRaw(res, 200, { status: 'ok', agent: 'nodejs-debug-agent' });
        return true;
      }
      // List tools
      if (path === base + '/api/tools' && req.method === 'GET') {
        sendJsonRaw(res, 200, { tools: engine.tools.allSchemas() });
        return true;
      }
      return false;
    }

    // POST endpoints: method → rate limit (chat only) → body limit/parse → engine
    if (req.method !== 'POST') {
      sendJsonRaw(res, 405, ERROR_METHOD_NOT_ALLOWED, { Allow: 'POST' });
      return true;
    }
    if (isChat && !guard.allowChat(view)) {
      sendJsonRaw(res, 429, ERROR_RATE_LIMITED);
      return true;
    }

    const tooLargeHeaders = { Connection: 'close' };
    if (guard.exceedsDeclaredLength(view)) {
      sendJsonRaw(res, 413, ERROR_TOO_LARGE, tooLargeHeaders);
      return true;
    }

    const read = await guard.readBody(req);
    if (!read.ok) {
      if (read.tooLarge) sendJsonRaw(res, 413, ERROR_TOO_LARGE, tooLargeHeaders);
      else if (!res.writableEnded) sendJsonRaw(res, 400, ERROR_INVALID_JSON);
      return true;
    }
    const parsed = guard.parseJson(read.body);
    if (!parsed.ok) {
      sendJsonRaw(res, parsed.status, parsed.body);
      return true;
    }

    if (isChat) {
      const { message, sessionId } = parsed.value;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      const sid = sessionId || ('session-' + Date.now());
      await runChat(engine, res, message, sid);
      return true;
    }

    // Clear conversation
    const { sessionId } = parsed.value;
    if (sessionId) engine.clearSession(sessionId);
    sendJsonRaw(res, 200, { status: 'cleared' });
    return true;
  };
}

// ==================== Fastify ====================

/**
 * Fastify plugin. Register it with fastify.register(createFastifyPlugin(cfg))
 * so the auth/CORS hook is scoped to the agent's routes.
 */
function createFastifyPlugin(config) {
  const cfg = new AgentConfig(config || {});
  const guard = new RequestGuard(cfg);

  if (!cfg.enabled) {
    return async function () {}; // routes not mounted
  }
  configureRuntimeSwitch(cfg);
  const engine = getEngine(cfg);

  return async function (fastify, opts) {
    fastify.addHook('onRequest', async (req, reply) => {
      const view = viewFromIncoming(req.raw);
      if (!isUnderBase(view, cfg.basePath)) return;
      // The runtime gate comes first: a closed agent hands the request to the
      // host's not-found handling (no CORS, no auth challenge).
      if (!runtimeSwitchAllows()) return reply.callNotFound();
      const cors = guard.corsHeaders();
      for (const [k, v] of Object.entries(cors)) reply.header(k, v);
      if (guard.isPreflight(view)) {
        return reply.code(204).send();
      }
      if (!guard.authorized(view)) {
        return reply.code(401).send(ERROR_UNAUTHORIZED);
      }
    });

    const preParsedBody = (req, reply) => {
      const view = viewFromIncoming(req.raw);
      if (guard.exceedsDeclaredLength(view)) {
        return reply.code(413).send(ERROR_TOO_LARGE);
      }
      if (!guard.isValidParsedBody(req.body)) {
        return reply.code(400).send(ERROR_INVALID_JSON);
      }
      return null;
    };

    const sendPage = async (req, reply) => reply.type('text/html').send(render(cfg.basePath));
    fastify.get(cfg.basePath, sendPage);
    // Like the Express router, the UI answers with and without a trailing slash.
    fastify.get(cfg.basePath + '/', sendPage);

    fastify.post(cfg.basePath + '/api/chat', async (req, reply) => {
      const view = viewFromIncoming(req.raw);
      if (!guard.allowChat(view)) {
        return reply.code(429).send(ERROR_RATE_LIMITED);
      }
      const rejected = preParsedBody(req, reply);
      if (rejected) return rejected;

      const { message, sessionId } = req.body;
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      const sid = sessionId || ('session-' + Date.now());
      await runChat(engine, reply.raw, message, sid);
      return reply;
    });

    fastify.post(cfg.basePath + '/api/clear', async (req, reply) => {
      const rejected = preParsedBody(req, reply);
      if (rejected) return rejected;
      const { sessionId } = req.body;
      if (sessionId) engine.clearSession(sessionId);
      return { status: 'cleared' };
    });

    fastify.get(cfg.basePath + '/api/health', async (req, reply) => {
      return { status: 'ok', agent: 'nodejs-debug-agent' };
    });

    fastify.get(cfg.basePath + '/api/tools', async (req, reply) => {
      return { tools: engine.tools.allSchemas() };
    });
  };
}

// ==================== Koa ====================

/**
 * Koa middleware.
 * Usage: app.use(createKoaMiddleware({ llm: { ... } }))
 */
function createKoaMiddleware(config) {
  const cfg = new AgentConfig(config || {});
  const guard = new RequestGuard(cfg);
  if (!cfg.enabled) {
    return async function (ctx, next) { await next(); }; // routes not mounted
  }
  configureRuntimeSwitch(cfg);
  const engine = getEngine(cfg);
  const base = cfg.basePath;

  return async function (ctx, next) {
    const view = requestView(ctx.method, ctx.url, ctx.headers, ctx.req.socket && ctx.req.socket.remoteAddress);

    // The runtime gate comes first: a closed agent passes the request on so the
    // host's own not-found handling answers (no CORS, no auth challenge).
    if (!runtimeSwitchAllows() || !isUnderBase(view, base)) {
      await next();
      return;
    }

    // CORS for all agent routes; preflight needs no auth.
    const cors = guard.corsHeaders();
    for (const [k, v] of Object.entries(cors)) ctx.set(k, v);
    if (guard.isPreflight(view)) {
      ctx.status = 204;
      return;
    }
    if (!guard.authorized(view)) {
      ctx.status = 401;
      ctx.body = ERROR_UNAUTHORIZED;
      return;
    }

    // Chat UI
    if ((ctx.path === base || ctx.path === base + '/') && ctx.method === 'GET') {
      ctx.type = 'html';
      ctx.body = render(base);
      return;
    }

    const reject = (status, payload) => {
      ctx.status = status;
      ctx.body = payload;
    };

    // POST endpoints: method → rate limit → body limit/parse → engine
    if (ctx.path === base + '/api/chat' || ctx.path === base + '/api/clear') {
      const isChat = ctx.path === base + '/api/chat';
      if (ctx.method !== 'POST') {
        reject(405, ERROR_METHOD_NOT_ALLOWED);
        return;
      }
      if (isChat && !guard.allowChat(view)) {
        reject(429, ERROR_RATE_LIMITED);
        return;
      }
      if (guard.exceedsDeclaredLength(view)) {
        reject(413, ERROR_TOO_LARGE);
        return;
      }
      // Koa does not parse request bodies. Use the parsed body when a body
      // parser is mounted (koa-bodyparser); otherwise read the JSON body here so
      // the one-line integration works without extra middleware. Same limits
      // and error answers as the other mounts.
      if (ctx.request.body === undefined) {
        const read = await guard.readBody(ctx.req);
        if (!read.ok) {
          reject(read.tooLarge ? 413 : 400, read.tooLarge ? ERROR_TOO_LARGE : ERROR_INVALID_JSON);
          return;
        }
        const parsed = guard.parseJson(read.body);
        if (!parsed.ok) {
          reject(parsed.status, parsed.body);
          return;
        }
        ctx.request.body = parsed.value;
      }
      if (!guard.isValidParsedBody(ctx.request.body)) {
        reject(400, ERROR_INVALID_JSON);
        return;
      }
    }

    // SSE streaming chat
    if (ctx.path === base + '/api/chat' && ctx.method === 'POST') {
      const { message, sessionId } = ctx.request.body || {};
      ctx.status = 200;
      ctx.set('Content-Type', 'text/event-stream');
      ctx.set('Cache-Control', 'no-cache');
      ctx.set('Connection', 'keep-alive');

      const sid = sessionId || ('session-' + Date.now());
      await runChat(engine, ctx.res, message, sid);
      return;
    }

    // Clear conversation
    if (ctx.path === base + '/api/clear' && ctx.method === 'POST') {
      const { sessionId } = ctx.request.body || {};
      if (sessionId) engine.clearSession(sessionId);
      ctx.body = { status: 'cleared' };
      return;
    }

    // Health check
    if (ctx.path === base + '/api/health' && ctx.method === 'GET') {
      ctx.body = { status: 'ok', agent: 'nodejs-debug-agent' };
      return;
    }

    // List tools
    if (ctx.path === base + '/api/tools' && ctx.method === 'GET') {
      ctx.body = { tools: engine.tools.allSchemas() };
      return;
    }

    await next();
  };
}

module.exports = {
  createExpressRouter,
  createHttpHandler,
  createFastifyPlugin,
  createKoaMiddleware,
  getEngine,
  RequestGuard,
  RateLimiter,
  clientIP,
  resolveClientIP,
  parseTrustedProxies,
  _sources,
  _runChat: runChat,
};
