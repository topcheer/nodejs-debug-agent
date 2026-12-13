'use strict';

const {
  debugTool,
  isSafeHttpMethod,
  mutatingToolsAllowed,
  mutatingDisabledError,
} = require('../tool-registry');
const { redactString, redactValue } = require('../redactor');

// --- Registry of routes tested and their base URL ---
const testedRoutes = new Set(); // 'METHOD /path'
let _baseUrl = null;

// Replaceable runtime knobs (overridable in tests)
const _sources = {
  timeoutMs: 10000,   // per request, whole exchange (connect + read)
  maxBatchTests: 20,  // batch_test_endpoints: at most this many entries are run
  batchBudgetMs: 25000, // batch_test_endpoints: total time budget for the whole batch
};

/**
 * Set the base URL for endpoint testing.
 * @param {string} url - Base URL (e.g. 'http://localhost:3000')
 */
function setBaseUrl(url) {
  _baseUrl = url;
}

/**
 * Get the base URL for endpoint testing.
 * Falls back to process.env.PORT or localhost:3000.
 */
function getBaseUrl() {
  if (_baseUrl) return _baseUrl;
  const port = process.env.PORT || 3000;
  return `http://localhost:${port}`;
}

/**
 * Register a tested route (called internally by test_endpoint).
 */
function recordTestedRoute(method, path) {
  testedRoutes.add(`${method.toUpperCase()} ${path}`);
}

// ── Target validation (SSRF guard) ─────────────────────────────
//
// Relative paths are concatenated with the app's own base URL and then the
// resulting URL is parsed and validated with the exact same rule as absolute
// URLs: scheme must be http/https AND host must be loopback or explicitly
// allowlisted via DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS (comma-separated, exact
// host match, case-insensitive). This blocks userinfo/host-hijack payloads
// like "x@evil.com/" or ".evil.com/" as well as off-loopback absolute URLs,
// cloud metadata, file://, ftp://, etc.

const ERR_TARGET_REJECTED = 'endpoint target rejected: only loopback hosts or hosts in DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS are allowed';

// Anything with a scheme prefix ("http://", "file:///", "http:evil") is treated
// as absolute; everything else is resolved against the app's own base URL.
const ABSOLUTE_URL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function isLoopbackHost(hostname) {
  const host = String(hostname).toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  // 127.0.0.0/8 (the WHATWG URL parser already normalises forms like 127.1)
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  return octets[0] === 127 && octets.every(o => o <= 255);
}

function allowedHosts() {
  const raw = process.env.DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS || '';
  return new Set(raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * Validate and resolve a request target.
 * @returns {{ url?: string, error?: string }} the URL to fetch, or an error.
 */
function resolveEndpointTarget(path) {
  if (typeof path !== 'string' || path.length === 0) {
    return { error: ERR_TARGET_REJECTED };
  }
  const candidate = ABSOLUTE_URL_RE.test(path) ? path : `${getBaseUrl()}${path}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { error: ERR_TARGET_REJECTED };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: ERR_TARGET_REJECTED };
  }
  const host = parsed.hostname.toLowerCase();
  if (!isLoopbackHost(host) && !allowedHosts().has(host)) {
    return { error: ERR_TARGET_REJECTED };
  }
  return { url: parsed.href };
}

/**
 * Run an async fetch+body operation under an AbortController timeout.
 */
async function runWithTimeout(timeoutMs, fn, parentSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (timer.unref) timer.unref();

  try {
    return await fn(controller.signal);
  } catch (e) {
    if (timedOut) {
      throw new Error(`request timed out after ${timeoutMs} ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Gate a request before it is sent. Returns an error string to refuse it, or
 * null when it may proceed: non-safe methods need mutating tools enabled.
 */
function endpointRefusal(httpMethod, path) {
  if (!isSafeHttpMethod(httpMethod) && !mutatingToolsAllowed()) {
    return mutatingDisabledError(`${httpMethod} ${path}`);
  }
  return null;
}

/**
 * Attempt to extract routes from registered Express apps.
 */
function getRegisteredRoutes() {
  const routes = [];
  try {
    const { expressApps } = require('./express');
    for (const [appName, app] of expressApps) {
      const router = app._router || app.router;
      if (router && router.stack) {
        walkExpressStack(router.stack, '', routes);
      }
    }
  } catch {}
  return routes;
}

function walkExpressStack(stack, basePath, routes) {
  for (const layer of stack) {
    if (layer.route) {
      const path = basePath + layer.route.path;
      const methods = Object.keys(layer.route.methods).map(m => m.toUpperCase());
      for (const method of methods) {
        routes.push({ method, path });
      }
    } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      const prefix = extractMountPath(layer, basePath);
      walkExpressStack(layer.handle.stack, prefix, routes);
    }
  }
}

function extractMountPath(layer, basePath) {
  if (!layer.regexp || !layer.regexp.source) return basePath;
  const src = layer.regexp.source;
  const match = src.match(/^\/\^([^?]*?)\\\/?(?=\$|\(|\\\?)/);
  if (match) {
    let path = match[1].replace(/\\\//g, '/').replace(/\\\./g, '.');
    return basePath + '/' + path.replace(/^\//, '');
  }
  return basePath;
}

// ── test_endpoint ───────────────────────────────────────────────
debugTool('test_endpoint', 'Make an HTTP request to your own application and return status, headers, body, and response time. Uses built-in fetch (Node 18+).', {
  method: { type: 'string', description: 'HTTP method: GET, POST, PUT, PATCH, DELETE, HEAD. Default: GET.', required: false },
  path: { type: 'string', description: 'Request path (e.g. /api/health). Will be prefixed with the app base URL.' },
  headers: { type: 'object', description: 'Request headers as a JSON object (e.g. {"x-api-key": "..."}).', required: false },
  body: { type: 'string', description: 'Request body as a string (will be sent as-is). For JSON, pass a JSON string.', required: false },
})(
  async function testEndpoint({ method, path, headers, body }, parentSignal) {
    if (!path) {
      return { error: 'path is required (e.g. /api/health)' };
    }

    const httpMethod = (method || 'GET').toUpperCase();
    const baseUrl = getBaseUrl();

    const refusal = endpointRefusal(httpMethod, path);
    if (refusal) {
      return { error: refusal, url: path, method: httpMethod };
    }

    const target = resolveEndpointTarget(path);
    if (target.error) {
      return { error: target.error, url: path, method: httpMethod };
    }
    const url = target.url;
    const start = Date.now();

    const fetchOptions = { method: httpMethod, headers: {}, redirect: 'manual' };

    // Merge custom headers
    if (headers && typeof headers === 'object') {
      Object.assign(fetchOptions.headers, headers);
    }

    // Set body for methods that support it
    if (body && ['POST', 'PUT', 'PATCH'].includes(httpMethod)) {
      fetchOptions.body = body;
      // Set content-type to JSON if not already set and body looks like JSON
      if (!fetchOptions.headers['content-type'] && !fetchOptions.headers['Content-Type']) {
        const trimmed = body.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          fetchOptions.headers['content-type'] = 'application/json';
        }
      }
    }

    try {
      const { response, responseBody, duration_ms } = await runWithTimeout(_sources.timeoutMs, async (signal) => {
        const res = await fetch(url, { ...fetchOptions, signal });
        const elapsed = Date.now() - start;

        // Read response body
        let parsedBody;
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          try {
            parsedBody = await res.json();
          } catch (err) {
            if (signal.aborted) throw err;
            parsedBody = await res.text();
          }
        } else {
          parsedBody = await res.text();
          // Try to parse as JSON anyway
          if (parsedBody.trim().startsWith('{') || parsedBody.trim().startsWith('[')) {
            try { parsedBody = JSON.parse(parsedBody); } catch {}
          }
        }

        return { response: res, responseBody: parsedBody, duration_ms: elapsed };
      }, parentSignal);

      // Record tested route
      recordTestedRoute(httpMethod, path);

      // Collect response headers as object
      const responseHeaders = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });

      return {
        status: response.status,
        status_text: response.statusText,
        headers: redactValue(responseHeaders),
        body: redactValue(responseBody),
        duration_ms,
        url: redactString(url),
        method: httpMethod,
      };
    } catch (e) {
      return {
        error: redactString(e.message),
        url: redactString(url),
        method: httpMethod,
        duration_ms: Date.now() - start,
        hint: `Ensure the app is running and listening on ${redactString(baseUrl)}.`,
      };
    }
  }
);

// ── batch_test_endpoints ────────────────────────────────────────
debugTool('batch_test_endpoints', 'Run multiple endpoint tests in sequence. Each test can specify method, path, headers, body, and an optional expected_status assertion. Returns pass/fail per test. At most 20 tests are run and the whole batch has a 25 s budget.', {
  tests: { type: 'array', description: 'Array of test specs: [{ method?, path, headers?, body?, expected_status? }]' },
})(
  async function batchTestEndpoints({ tests }, parentSignal) {
    if (!tests || !Array.isArray(tests) || tests.length === 0) {
      return { error: 'tests array is required. Each item: { method?, path, headers?, body?, expected_status? }' };
    }

    const results = [];
    let passCount = 0;
    let failCount = 0;
    const maxTests = _sources.maxBatchTests;
    const batchStart = Date.now();

    for (let i = 0; i < tests.length; i++) {
      const test = tests[i];
      const testResult = { index: i, test: redactValue(test) };

      try {
        // Count cap: entries beyond the limit are refused without a request.
        if (i >= maxTests) {
          throw new Error(`batch limit reached: at most ${maxTests} tests are run per call`);
        }
        // Total budget: once it is spent the rest are skipped without a request.
        if (Date.now() - batchStart > _sources.batchBudgetMs) {
          throw new Error(`batch time budget of ${_sources.batchBudgetMs} ms exhausted`);
        }

        const httpMethod = (test.method || 'GET').toUpperCase();
        // Refusals are reported per entry (caught below) so the remaining
        // tests still run.
        const refusal = endpointRefusal(httpMethod, test.path);
        if (refusal) throw new Error(refusal);
        const target = resolveEndpointTarget(test.path);
        if (target.error) throw new Error(target.error);
        const url = target.url;
        const start = Date.now();

        const fetchOptions = {
          method: httpMethod,
          headers: test.headers || {},
          redirect: 'manual',
        };

        if (test.body && ['POST', 'PUT', 'PATCH'].includes(httpMethod)) {
          fetchOptions.body = test.body;
          if (!fetchOptions.headers['content-type'] && !fetchOptions.headers['Content-Type']) {
            const trimmed = test.body.trim();
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              fetchOptions.headers['content-type'] = 'application/json';
            }
          }
        }

        const remainingBudget = _sources.batchBudgetMs - (Date.now() - batchStart);
        if (remainingBudget <= 0) {
          throw new Error(`batch time budget of ${_sources.batchBudgetMs} ms exhausted`);
        }
        const perRequestTimeout = Math.min(_sources.timeoutMs, remainingBudget);

        const { status, duration_ms, body } = await runWithTimeout(perRequestTimeout, async (signal) => {
          const response = await fetch(url, { ...fetchOptions, signal });
          const elapsed = Date.now() - start;

          // Read body (truncated for batch)
          let parsedBody;
          try {
            parsedBody = await response.text();
            if (parsedBody.length > 500) parsedBody = parsedBody.substring(0, 500) + '... (truncated)';
            try { parsedBody = JSON.parse(parsedBody); } catch {}
          } catch (err) {
            if (signal.aborted) throw err;
            parsedBody = null;
          }

          return { status: response.status, duration_ms: elapsed, body: parsedBody };
        }, parentSignal);

        // Record tested route
        recordTestedRoute(httpMethod, test.path);

        // Assert expected status
        const expected = test.expected_status;
        const passed = expected === undefined || status === expected;

        if (passed) passCount++; else failCount++;

        testResult.method = httpMethod;
        testResult.path = typeof test.path === 'string' ? redactString(test.path) : test.path;
        testResult.status = status;
        testResult.duration_ms = duration_ms;
        testResult.body = redactValue(body);
        testResult.expected_status = expected;
        testResult.passed = passed;
        if (!passed) {
          testResult.failure_reason = `Expected status ${expected}, got ${status}`;
        }
      } catch (e) {
        failCount++;
        const safeErr = redactString(e.message);
        testResult.method = (test.method || 'GET').toUpperCase();
        testResult.path = typeof test.path === 'string' ? redactString(test.path) : test.path;
        testResult.error = safeErr;
        testResult.passed = false;
        testResult.failure_reason = safeErr;
      }

      results.push(testResult);
    }

    return {
      total: results.length,
      max_tests: maxTests,
      passed: passCount,
      failed: failCount,
      pass_rate: results.length > 0 ? `${(passCount / results.length * 100).toFixed(1)}%` : '0%',
      results,
    };
  }
);

// ── get_endpoint_coverage ───────────────────────────────────────
debugTool('get_endpoint_coverage', 'Compare registered application routes against tested routes to show endpoint coverage. Reports which routes have been tested and which have not.', {})(
  async function getEndpointCoverage() {
    const registered = getRegisteredRoutes();
    const tested = [...testedRoutes];

    // Normalize: remove parameter values, keep parameter placeholders
    const normalizePath = (p) => p.replace(/\/\d+/g, '/:id').replace(/\/[0-9a-f]{8,}/gi, '/:id');

    const registeredSet = new Set(registered.map(r => `${r.method} ${normalizePath(r.path)}`));
    const testedSet = new Set(tested.map(t => {
      const [method, ...pathParts] = t.split(' ');
      return `${method} ${normalizePath(pathParts.join(' '))}`;
    }));

    const testedAndRegistered = [...registeredSet].filter(r => testedSet.has(r));
    const registeredNotTested = [...registeredSet].filter(r => !testedSet.has(r));
    const testedNotRegistered = [...testedSet].filter(t => !registeredSet.has(t));

    const coveragePercent = registeredSet.size > 0
      ? (testedAndRegistered.length / registeredSet.size * 100).toFixed(1)
      : '0.0';

    return {
      registered_route_count: registeredSet.size,
      tested_route_count: testedSet.size,
      coverage_percent: `${coveragePercent}%`,
      tested: testedAndRegistered.map(r => {
        const [method, ...pathParts] = r.split(' ');
        return { method, path: pathParts.join(' ') };
      }),
      untested: registeredNotTested.map(r => {
        const [method, ...pathParts] = r.split(' ');
        return { method, path: pathParts.join(' ') };
      }),
      extra_tested: testedNotRegistered.map(t => {
        const [method, ...pathParts] = t.split(' ');
        return { method, path: pathParts.join(' ') };
      }),
      hint: registeredSet.size === 0
        ? 'No routes detected from registered Express apps. Call registerExpressApp(name, app) or test endpoints via test_endpoint.'
        : null,
    };
  }
);

module.exports = { setBaseUrl, getBaseUrl, testedRoutes, resolveEndpointTarget, _sources };
