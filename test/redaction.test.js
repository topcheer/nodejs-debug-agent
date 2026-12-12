'use strict';

/**
 * M3 secret redaction tests for nodejs-debug-agent.
 *
 * Verifies the unified cross-port M3 contract:
 *  1. Exit-layer recursive redaction in engine & registry (results + error text)
 *  2. Key-name normalization (case-insensitive, -/_/space ignored, camelCase split)
 *  3. Metadata key exemptions (password_policy, token_count, has_secret, ...)
 *  4. Value-pattern detection (JWT, PEM, prefixes, URL user:pass@, conn strings,
 *     query params, Bearer/Basic, sensitive headers, JSON strings)
 *  5. Uniform "[REDACTED]" mask everywhere (no ***, ***masked***, or partial reveal)
 *  6. Hashed session IDs (8-char SHA-256 prefix) in get_active_sessions
 *  7. Source hardening across audited inspectors & zero disable/opt-out paths
 *
 * Run: node test/redaction.test.js   (also part of `npm test`)
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const {
  AgentConfig, DebugEngine, ToolDefinition, registry,
} = require('../src');
const { registerConfig, configs: registeredConfigs } = require('../src/inspectors/config');
const {
  registerAuthConfig, registerSessionStore, registerApiKey,
  authConfigs, sessionStores,
} = require('../src/inspectors/security');
const { registerCache } = require('../src/inspectors/cache');
const { recordRequest } = require('../src/inspectors/http-tracker');
const { captureError } = require('../src/inspectors/error-tracking');
const { captureLog } = require('../src/inspectors/logging');
const httpClientConfig = require('../src/inspectors/http-client-config');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    failed++;
    console.error(`  \u2717 ${name}`);
    console.error(`    ${e.message}`);
  }
}

// Synthetic test sentinels (never real credentials)
const SENTINEL_PASS = 'M3SentinelPass_98765';
const SENTINEL_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const SENTINEL_PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestSentinelBody\n-----END RSA PRIVATE KEY-----';
const SENTINEL_SK = 'sk-m3sentinelkey99887766';
const SENTINEL_GHP = 'ghp_m3sentinelGitHubToken12345';
const SENTINEL_GHPAT = 'github_pat_m3sentinelFineGrained999';
const SENTINEL_AKIA = 'AKIAM3SENTINEL123456';
const SENTINEL_AIZA = 'AIzaSyM3SentinelGoogleApiKey1234567';
const SENTINEL_XOX = 'xoxb-SENTINEL-SLACK-NOT-A-REAL-TOKEN';
const SENTINEL_GLPAT = 'glpat-m3sentinelGitLab99';
const SENTINEL_HVS = 'hvs.m3sentinelVaultToken99';
const SENTINEL_SID = 's:m3-raw-session-identifier-secret.signature';

function loadRedactor() {
  return require('../src/redactor');
}

async function main() {
  console.log('\n  Running nodejs-debug-agent M3 secret redaction tests\n');

  // 1. Key-name rules & metadata exemptions
  test('redactor: masks all sensitive key roots (case/separator/camelCase) and whole objects/arrays', () => {
    const { redactValue, REDACTED } = loadRedactor();
    assert.strictEqual(REDACTED, '[REDACTED]');

    const input = {
      password: 'p1',
      dbPasswd: 'p2',
      user_pwd: 'p3',
      clientSecret: 's1',
      access_token: 't1',
      'X-API-Key': 'k1',
      apiKey: 'k2',
      awsAccessKey: 'k3',
      rsa_private_key: 'k4',
      signingKey: 'k5',
      encryption_key: 'k6',
      db_credential: 'c1',
      Authorization: 'raw-auth-val',
      cookie: 'sid=raw',
      'Set-Cookie': 'sid=raw; HttpOnly',
      sessionId: 'raw-sid',
      jwt: 'raw-jwt-val',
      bearer: 'raw-bearer-val',
      sentry_dsn: 'https://key@sentry.io/1',
      connectionString: 'Server=db;Uid=u;Pwd=p',
      account_key: 'ak1',
      SharedAccessKey: 'sak1',
      numeric_secret: 123456,
      secret_bundle: { a: '1', b: '2' },
      api_keys: ['k-one', 'k-two'],
      // Non-sensitive keys stay untouched
      host: 'localhost',
      port: 3000,
    };

    const out = redactValue(input);
    for (const k of Object.keys(input)) {
      if (k === 'host' || k === 'port') continue;
      assert.strictEqual(out[k], '[REDACTED]', `key "${k}" should be [REDACTED], got ${JSON.stringify(out[k])}`);
    }
    assert.strictEqual(out.host, 'localhost');
    assert.strictEqual(out.port, 3000);
  });

  test('redactor: preserves metadata keys (password_policy, token_count, has_secret, is_*, etc.)', () => {
    const { redactValue } = loadRedactor();

    const meta = {
      password_policy: 'min 12 chars, mixed case',
      token_count: 42,
      has_secret: true,
      hasPassword: false,
      is_token_valid: true,
      isSecretConfigured: true,
      secret_size: 32,
      password_length: 16,
      cookie_enabled: true,
      token_present: true,
      auth_type: 'oauth2',
      api_key_name: 'primary',
      token_ttl: 3600,
      session_expiry: '2026-12-31T00:00:00Z',
      max_tokens: 4096,
      password_min_length: 8,
      token_limit: 100,
      session_timeout: 1800,
      cookie_max_age: 86400,
      token_status: 'active',
      jwt_algorithm: 'RS256',
      secret_configured: true,
      password_required: true,
      key_rotation: '90d',
    };

    const out = redactValue(meta);
    assert.deepStrictEqual(out, meta);
  });

  test('redactor: masks nested objects, arrays, and JSON strings (valid JSON and non-JSON strings)', () => {
    const { redactValue } = loadRedactor();

    const nestedJsonStr = JSON.stringify({
      db: { password: SENTINEL_PASS, host: 'db.local' },
      nested_list: [{ api_key: 'nested-key-val', label: 'ok' }],
      token_count: 7,
    });

    const input = {
      deep: {
        items: [
          { info: nestedJsonStr },
          { note: `unparseable { json with ${SENTINEL_SK} inside` },
        ],
      },
    };

    const out = redactValue(input);
    const parsedInner = JSON.parse(out.deep.items[0].info);
    assert.strictEqual(parsedInner.db.password, '[REDACTED]');
    assert.strictEqual(parsedInner.db.host, 'db.local');
    assert.strictEqual(parsedInner.nested_list[0].api_key, '[REDACTED]');
    assert.strictEqual(parsedInner.nested_list[0].label, 'ok');
    assert.strictEqual(parsedInner.token_count, 7);

    assert.ok(!out.deep.items[1].note.includes(SENTINEL_SK));
    assert.ok(out.deep.items[1].note.includes('[REDACTED]'));
  });

  test('redactor: masks all value patterns regardless of key name', () => {
    const { redactValue } = loadRedactor();

    const samples = {
      jwt_blob: `got ${SENTINEL_JWT} here`,
      pem_blob: `cert:\n${SENTINEL_PEM}\ndone`,
      sk_blob: `openai=${SENTINEL_SK}`,
      ghp_blob: `gh=${SENTINEL_GHP}`,
      ghpat_blob: `gh2=${SENTINEL_GHPAT}`,
      aws_blob: `aws=${SENTINEL_AKIA}`,
      google_blob: `gcp=${SENTINEL_AIZA}`,
      slack_blob: `slack=${SENTINEL_XOX}`,
      gitlab_blob: `gl=${SENTINEL_GLPAT}`,
      vault_blob: `vault=${SENTINEL_HVS}`,
      url_creds: `postgres://alice:${SENTINEL_PASS}@db.internal:5432/app`,
      redis_no_user: `redis://:${SENTINEL_PASS}@redis.internal:6379/0`,
      conn_pass: `Server=db;Uid=sa;Password=${SENTINEL_PASS};Database=app`,
      conn_pwd: `Driver=ODBC;Pwd=${SENTINEL_PASS};Server=db`,
      conn_acct: 'DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=M3AcctKeySecret==;EndpointSuffix=core.windows.net',
      conn_sas: 'Endpoint=sb://demo/;SharedAccessKeyName=Root;SharedAccessKey=M3SasSecretValue123=',
      query_url: `https://api.local/orders?api_key=${SENTINEL_PASS}&token=tok999&page=2&token_count=5`,
      bearer_line: 'using Bearer m3-bearer-token-secret-val in call',
      basic_line: 'using Basic dXNlcjpzZWNyZXQ= in call',
      prose_basic: 'Basic authentication is enabled',
      hdr_auth: 'Authorization: Bearer raw-header-tok-99',
      hdr_cookie: 'Cookie: sid=raw-cookie-99; theme=dark',
      hdr_set_cookie: 'Set-Cookie: connect.sid=s%3Araw99; Path=/; HttpOnly',
      hdr_apikey: 'X-API-Key: raw-header-api-key-99',
    };

    const out = redactValue(samples);
    const serialized = JSON.stringify(out);

    for (const secret of [
      SENTINEL_PASS, SENTINEL_JWT, 'MIIEpAIBAAKCAQEAtestSentinelBody',
      SENTINEL_SK, SENTINEL_GHP, SENTINEL_GHPAT, SENTINEL_AKIA,
      SENTINEL_AIZA, SENTINEL_XOX, SENTINEL_GLPAT, SENTINEL_HVS,
      'M3AcctKeySecret==', 'M3SasSecretValue123=', 'tok999',
      'm3-bearer-token-secret-val', 'dXNlcjpzZWNyZXQ=',
      'raw-header-tok-99', 'raw-cookie-99', 's%3Araw99', 'raw-header-api-key-99',
    ]) {
      assert.ok(!serialized.includes(secret), `value pattern leaked "${secret}" in ${serialized}`);
    }

    assert.ok(out.url_creds.includes('postgres://[REDACTED]@db.internal:5432/app'), out.url_creds);
    assert.ok(out.redis_no_user.includes('redis://[REDACTED]@redis.internal:6379/0'), out.redis_no_user);
    assert.ok(out.query_url.includes('page=2'), `non-sensitive query param must remain: ${out.query_url}`);
    assert.ok(out.query_url.includes('token_count=5'), `metadata query param must remain: ${out.query_url}`);
    assert.ok(out.conn_sas.includes('SharedAccessKeyName=Root'), `metadata key name must remain: ${out.conn_sas}`);
    assert.strictEqual(out.prose_basic, 'Basic authentication is enabled');
  });

  // 2. End-to-end engine exit redaction (sentinel result + sentinel thrown error)
  await asyncTest('engine exit redaction: masks sentinel secrets in tool result and thrown error before sending to LLM', async () => {
    const resultToolName = 'm3_sentinel_result_tool';
    const throwToolName = 'm3_sentinel_throw_tool';

    const resultSentinel = 'M3ResultSentinel_XYZ789';
    const errorSentinel = 'M3ErrorSentinel_ABC456';

    registry.register(new ToolDefinition(resultToolName, 'Returns sentinel secrets for M3 test.', async () => ({
      db_password: resultSentinel,
      payload_json: JSON.stringify({ client_secret: resultSentinel, safe_field: 'visible' }),
      misc_text: `token ${SENTINEL_SK} and jwt ${SENTINEL_JWT}`,
      password_policy: 'strict-12',
    })));
    registry.register(new ToolDefinition(throwToolName, 'Throws sentinel secret for M3 test.', async () => {
      throw new Error(`connect failed: postgres://admin:${errorSentinel}@db.local/app with ${SENTINEL_SK}`);
    }));

    const cfg = new AgentConfig({
      enabled: true,
      apiKey: 'test-key',
      llm: { apiKey: 'test-key', maxToolRounds: 4 },
    });
    const engine = new DebugEngine(cfg);

    const sentToLlm = [];
    const streamedToolResults = [];
    let round = 0;

    engine.llm.chatCompletionStreamRaw = (req, handler) => {
      sentToLlm.push(JSON.parse(JSON.stringify(req.messages)));
      const r = round++;
      setImmediate(() => {
        if (r === 0) {
          handler.onComplete([
            { id: 'c_res', type: 'function', function: { name: resultToolName, arguments: '{}' } },
            { id: 'c_err', type: 'function', function: { name: throwToolName, arguments: '{}' } },
          ], 'tool_calls', null);
        } else {
          handler.onContent('Analyzed.');
          handler.onComplete([], 'stop', null);
        }
      });
    };

    try {
      await engine.chat('run sentinel tools', 'm3-sentinel-session', {
        onContent: () => {},
        onToolStart: () => {},
        onToolResult: (name, str) => { streamedToolResults.push({ name, str }); },
        onContextCompressed: () => {},
        onComplete: () => {},
        onError: (e) => { throw new Error(`unexpected engine error: ${e}`); },
      });

      assert.strictEqual(sentToLlm.length, 2, 'expected 2 LLM rounds');
      const llmJson = JSON.stringify(sentToLlm[1]);
      const streamJson = JSON.stringify(streamedToolResults);

      for (const leak of [resultSentinel, errorSentinel, SENTINEL_SK, SENTINEL_JWT]) {
        assert.ok(!llmJson.includes(leak), `LLM message leaked sentinel "${leak}": ${llmJson}`);
        assert.ok(!streamJson.includes(leak), `onToolResult leaked sentinel "${leak}": ${streamJson}`);
      }

      const toolMsgs = sentToLlm[1].filter((m) => m.role === 'tool');
      assert.strictEqual(toolMsgs.length, 2);
      const parsedRes = JSON.parse(toolMsgs[0].content);
      assert.strictEqual(parsedRes.db_password, '[REDACTED]');
      assert.strictEqual(parsedRes.password_policy, 'strict-12');
      assert.strictEqual(JSON.parse(parsedRes.payload_json).client_secret, '[REDACTED]');
      assert.strictEqual(JSON.parse(parsedRes.payload_json).safe_field, 'visible');

      const parsedErr = JSON.parse(toolMsgs[1].content);
      assert.ok(parsedErr.error.includes('[REDACTED]'), `expected [REDACTED] in error: ${parsedErr.error}`);
    } finally {
      registry.tools.delete(resultToolName);
      registry.tools.delete(throwToolName);
    }
  });

  // 3. Source-level hardening across audited inspectors (through registry)
  await asyncTest('source hardening: config & framework env tools use [REDACTED], mask URL creds, keep metadata', async () => {
    const cfgName = 'm3_src_cfg';
    const prevVars = {
      M3_ENV_DB_URL: process.env.M3_ENV_DB_URL,
      M3_ENV_SECRET_VAL: process.env.M3_ENV_SECRET_VAL,
      M3_ENV_TOKEN_COUNT: process.env.M3_ENV_TOKEN_COUNT,
    };
    process.env.M3_ENV_DB_URL = `postgres://user:${SENTINEL_PASS}@db.local:5432/prod`;
    process.env.M3_ENV_SECRET_VAL = SENTINEL_PASS;
    process.env.M3_ENV_TOKEN_COUNT = '17';

    try {
      registerConfig(cfgName, {
        redis_url: `redis://:${SENTINEL_PASS}@redis.local:6379`,
        db_password: SENTINEL_PASS,
        password_policy: 'len>=12',
        credentials_obj: { user: 'root', pass: SENTINEL_PASS },
      });

      const snap = await registry.execute('get_config_snapshot', { config_name: cfgName });
      assert.strictEqual(snap.values.db_password, '[REDACTED]');
      assert.strictEqual(snap.values.credentials_obj, '[REDACTED]');
      assert.strictEqual(snap.values.password_policy, 'len>=12');
      assert.strictEqual(snap.values.redis_url, 'redis://[REDACTED]@redis.local:6379');
      assert.ok(!JSON.stringify(snap).includes(SENTINEL_PASS));

      const envVars = await registry.execute('get_env_vars', { prefix: 'M3_ENV_' });
      assert.strictEqual(envVars.variables.M3_ENV_SECRET_VAL, '[REDACTED]');
      assert.strictEqual(envVars.variables.M3_ENV_DB_URL, 'postgres://[REDACTED]@db.local:5432/prod');
      assert.strictEqual(envVars.variables.M3_ENV_TOKEN_COUNT, '17');
      assert.ok(!JSON.stringify(envVars).includes(SENTINEL_PASS));

      const fwEnv = await registry.execute('get_environment_variables', { prefix: 'M3_ENV_' });
      assert.strictEqual(fwEnv.variables.M3_ENV_SECRET_VAL, '[REDACTED]');
      assert.strictEqual(fwEnv.variables.M3_ENV_DB_URL, 'postgres://[REDACTED]@db.local:5432/prod');
      assert.strictEqual(fwEnv.variables.M3_ENV_TOKEN_COUNT, '17');
      assert.ok(!JSON.stringify(fwEnv).includes('***masked***'));
      assert.ok(!JSON.stringify(fwEnv).includes(SENTINEL_PASS));
    } finally {
      registeredConfigs.delete(cfgName);
      for (const [k, v] of Object.entries(prevVars)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  await asyncTest('source hardening: security tools mask with [REDACTED] (no partial reveal) and hash session_id to 8 hex chars', async () => {
    const authName = 'm3_auth_cfg';
    const storeName = 'm3_sess_store';
    const keyName = 'm3_api_key_entry';
    const rawApiKey = 'sk-live-ABCD1234567890WXYZ';

    const expectedHash = crypto.createHash('sha256').update(SENTINEL_SID).digest('hex').slice(0, 8);

    try {
      registerAuthConfig(authName, {
        jwt_algorithm: 'HS256',
        jwt_secret: SENTINEL_PASS,
        providers: [
          { name: 'oauth', client_secret: 'oauth-secret-in-array', callback_url: `https://app.local/cb?token=${SENTINEL_PASS}` },
        ],
      });
      registerApiKey(keyName, { key: rawApiKey, scope: 'admin', permissions: ['read'] });
      registerSessionStore(storeName, {
        sessions: new Map([
          [SENTINEL_SID, JSON.stringify({ user: 'alice', cookie: { path: '/', httpOnly: true, secure: true, maxAge: 3600 } })],
        ]),
      });

      const authRes = await registry.execute('get_auth_config', {});
      const authEntry = authRes.configs.find((c) => c.name === authName);
      assert.ok(authEntry, 'registered auth config missing');
      assert.strictEqual(authEntry.config.jwt_algorithm, 'HS256');
      assert.strictEqual(authEntry.config.jwt_secret, '[REDACTED]');
      assert.strictEqual(authEntry.config.providers[0].client_secret, '[REDACTED]');
      assert.ok(!JSON.stringify(authRes).includes(SENTINEL_PASS));
      assert.ok(!JSON.stringify(authRes).includes('oauth-secret-in-array'));

      const keysRes = await registry.execute('get_api_keys', {});
      const keyEntry = keysRes.api_keys.find((k) => k.name === keyName);
      assert.ok(keyEntry, 'registered api key entry missing');
      assert.strictEqual(keyEntry.key, '[REDACTED]', `expected [REDACTED] without partial reveal, got ${keyEntry.key}`);
      assert.strictEqual(keyEntry.scope, 'admin');
      assert.ok(!JSON.stringify(keysRes).includes('WXYZ'), 'must not expose suffix of API key');
      assert.ok(!JSON.stringify(keysRes).includes('sk-l'), 'must not expose prefix of API key');

      const sessRes = await registry.execute('get_active_sessions', { store_name: storeName });
      assert.strictEqual(sessRes.stores[0].sessions.length, 1);
      const sess = sessRes.stores[0].sessions[0];
      assert.strictEqual(sess.session_id, expectedHash,
        `expected 8-char SHA-256 hash "${expectedHash}", got "${sess.session_id}"`);
      assert.strictEqual(sess.user, 'alice');
      assert.ok(!JSON.stringify(sessRes).includes(SENTINEL_SID), 'raw session ID must never be emitted');
    } finally {
      authConfigs.delete(authName);
      sessionStores.delete(storeName);
    }
  });

  await asyncTest('source hardening: http-client-config redacts proxy URL credentials in proxy object and notes', async () => {
    const proxyEnv = {
      HTTP_PROXY: `http://proxyuser:${SENTINEL_PASS}@10.0.0.1:3128`,
      HTTPS_PROXY: `https://proxyuser:${SENTINEL_PASS}@10.0.0.2:3128`,
      NO_PROXY: 'localhost',
    };
    const origHttp = httpClientConfig.sources.httpAgent;
    const origHttps = httpClientConfig.sources.httpsAgent;
    const origEnv = httpClientConfig.sources.env;
    httpClientConfig.sources.httpAgent = () => ({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5, options: { proxyEnv } });
    httpClientConfig.sources.httpsAgent = () => ({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5, options: { proxyEnv } });
    httpClientConfig.sources.env = () => ({});

    try {
      const res = await registry.execute('get_http_client_config', {});
      assert.strictEqual(res.proxy.http, 'http://[REDACTED]@10.0.0.1:3128');
      assert.strictEqual(res.proxy.https, 'https://[REDACTED]@10.0.0.2:3128');
      assert.ok(!JSON.stringify(res).includes(SENTINEL_PASS), `proxy credentials leaked: ${JSON.stringify(res)}`);
    } finally {
      httpClientConfig.sources.httpAgent = origHttp;
      httpClientConfig.sources.httpsAgent = origHttps;
      httpClientConfig.sources.env = origEnv;
    }
  });

  await asyncTest('source hardening: endpoint-test, cache, http-tracker, error-tracking, and logging redact secrets', async () => {
    // 1. endpoint-test & batch_test_endpoints
    const srv = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `connect.sid=${SENTINEL_SID}; HttpOnly`,
        'X-API-Key': 'resp-header-secret-99',
      });
      res.end(JSON.stringify({ access_token: SENTINEL_JWT, ok: true }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const single = await registry.execute('test_endpoint', {
        path: `http://127.0.0.1:${port}/ep?api_key=${SENTINEL_PASS}`,
        headers: { Authorization: `Bearer ${SENTINEL_PASS}` },
      });
      assert.strictEqual(single.headers['set-cookie'], '[REDACTED]');
      assert.strictEqual(single.headers['x-api-key'], '[REDACTED]');
      assert.strictEqual(single.body.access_token, '[REDACTED]');
      assert.strictEqual(single.body.ok, true);
      assert.ok(!JSON.stringify(single).includes(SENTINEL_PASS));
      assert.ok(!JSON.stringify(single).includes(SENTINEL_JWT));
      assert.ok(!JSON.stringify(single).includes(SENTINEL_SID));
      assert.ok(!JSON.stringify(single).includes('resp-header-secret-99'));

      const batch = await registry.execute('batch_test_endpoints', {
        tests: [{
          path: `http://127.0.0.1:${port}/ep?token=${SENTINEL_PASS}`,
          headers: { Authorization: `Bearer req-hdr-secret-99`, 'X-API-Key': 'req-apikey-secret-99' },
          expected_status: 200,
        }],
      });
      const batchJson = JSON.stringify(batch);
      assert.strictEqual(batch.passed, 1);
      assert.ok(!batchJson.includes('req-hdr-secret-99'), `batch echoed Authorization header: ${batchJson}`);
      assert.ok(!batchJson.includes('req-apikey-secret-99'), `batch echoed X-API-Key header: ${batchJson}`);
      assert.ok(!batchJson.includes(SENTINEL_PASS));
      assert.ok(!batchJson.includes(SENTINEL_JWT));
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }

    // 2. get_cache_keys
    const m3Cache = new Map([
      [`session:${SENTINEL_JWT}`, 1],
      [`url:https://u:${SENTINEL_PASS}@host/x`, 2],
      ['safe:user:42', 3],
    ]);
    registerCache('m3_cache', m3Cache);
    const cacheRes = await registry.execute('get_cache_keys', { cache_name: 'm3_cache' });
    const cacheJson = JSON.stringify(cacheRes);
    assert.ok(!cacheJson.includes(SENTINEL_JWT), `cache keys leaked JWT: ${cacheJson}`);
    assert.ok(!cacheJson.includes(SENTINEL_PASS), `cache keys leaked URL password: ${cacheJson}`);
    assert.ok(cacheRes.keys.includes('safe:user:42'));

    // 3. http-tracker (recent requests + stats by_path keys)
    recordRequest('GET', `/m3-path?token=${SENTINEL_PASS}&page=1`, 200, 12, '127.0.0.1');
    const recentReq = await registry.execute('get_recent_requests', { limit: 5 });
    assert.ok(!JSON.stringify(recentReq).includes(SENTINEL_PASS), `recent_requests leaked query secret`);
    const statsReq = await registry.execute('get_request_stats', {});
    assert.ok(!JSON.stringify(statsReq).includes(SENTINEL_PASS), `request_stats by_path leaked query secret`);

    // 4. error-tracking
    captureError(new Error(`auth failed with ${SENTINEL_SK}`), 'manual', { url: `/login?password=${SENTINEL_PASS}` });
    const errs = await registry.execute('get_recent_errors', { limit: 5 });
    assert.ok(!JSON.stringify(errs).includes(SENTINEL_SK));
    assert.ok(!JSON.stringify(errs).includes(SENTINEL_PASS));

    // 5. logging
    captureLog('error', [`Authorization: Bearer ${SENTINEL_PASS}`, { api_key: SENTINEL_SK }]);
    const logs = await registry.execute('get_log_buffer', { limit: 5 });
    assert.ok(!JSON.stringify(logs).includes(SENTINEL_PASS));
    assert.ok(!JSON.stringify(logs).includes(SENTINEL_SK));
  });

  // 4. No disable/opt-out path exists anywhere in src/
  test('no disable path: no show_sensitive/includeDetails params and no redaction-disabling env vars in src/', () => {
    for (const schema of registry.allSchemas()) {
      const props = schema.function.parameters.properties || {};
      for (const forbidden of ['show_sensitive', 'showSensitive', 'include_details', 'includeDetails', 'unmasked', 'disable_redaction']) {
        assert.ok(!(forbidden in props), `tool ${schema.function.name} exposes forbidden opt-out param ${forbidden}`);
      }
    }

    const srcDir = path.resolve(__dirname, '..', 'src');
    const files = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    })(srcDir);

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/\bshow_sensitive\b/.test(src), `${file} still references show_sensitive`);
      assert.ok(!/DISABLE_REDACT|NO_REDACT|SKIP_REDACT|ALLOW_SECRETS/i.test(src),
        `${file} references a redaction-disabling env var`);
      // Old masks must not remain in inspector source
      assert.ok(!src.includes("'***masked***'"), `${file} still uses legacy ***masked***`);
      assert.ok(!src.includes("'***'"), `${file} still uses legacy ***`);
    }

    // Even if hypothetical env vars are set at runtime, redaction stays active
    const { redactValue } = loadRedactor();
    process.env.DEBUG_AGENT_DISABLE_REDACTION = 'true';
    process.env.DEBUG_AGENT_SHOW_SENSITIVE = 'true';
    try {
      assert.strictEqual(redactValue({ password: SENTINEL_PASS }).password, '[REDACTED]');
    } finally {
      delete process.env.DEBUG_AGENT_DISABLE_REDACTION;
      delete process.env.DEBUG_AGENT_SHOW_SENSITIVE;
    }
  });

  // 5. Identity preservation & copy-on-write (M3 rework)
  await asyncTest('identity: clean Map, Set, class instance, Date, Buffer, Symbol keys, nested arrays/objects, and shared refs return the exact same reference', async () => {
    const { redactValue } = loadRedactor();

    class MetricBox {
      constructor(label, value) {
        this.label = label;
        this.value = value;
      }
      describe() {
        return `${this.label}=${this.value}`;
      }
    }

    const symKey = Symbol('customMeta');
    const cleanMap = new Map([['alpha', 1], ['beta', { ok: true }]]);
    const cleanSet = new Set(['one', 'two']);
    const cleanInstance = new MetricBox('latency_ms', 42);
    const cleanDate = new Date('2026-12-13T00:00:00Z');
    const cleanBuf = Buffer.from('plain-bytes');
    const cleanRegex = /^ok-\d+$/;
    const cleanErr = new Error('plain failure');
    const cleanShared = { host: 'localhost', port: 3000, ratio: NaN };
    const cleanWithSym = { host: 'localhost', [symKey]: 'keep-me' };
    const cleanRoot = {
      map: cleanMap,
      set: cleanSet,
      box: cleanInstance,
      at: cleanDate,
      buf: cleanBuf,
      re: cleanRegex,
      err: cleanErr,
      symObj: cleanWithSym,
      nested: [{ a: 1 }, [2, 3]],
      first: cleanShared,
      second: cleanShared,
    };

    assert.strictEqual(redactValue(cleanMap), cleanMap, 'clean Map must return same reference');
    assert.strictEqual(cleanMap instanceof Map, true);
    assert.strictEqual(cleanMap.get('alpha'), 1);

    assert.strictEqual(redactValue(cleanSet), cleanSet, 'clean Set must return same reference');
    assert.strictEqual(cleanSet instanceof Set, true);
    assert.strictEqual(cleanSet.has('one'), true);

    assert.strictEqual(redactValue(cleanInstance), cleanInstance, 'clean class instance must return same reference');
    assert.strictEqual(redactValue(cleanInstance).describe(), 'latency_ms=42');

    assert.strictEqual(redactValue(cleanDate), cleanDate);
    assert.strictEqual(redactValue(cleanBuf), cleanBuf);
    assert.strictEqual(redactValue(cleanRegex), cleanRegex);
    assert.strictEqual(redactValue(cleanErr), cleanErr);
    assert.strictEqual(redactValue(cleanWithSym), cleanWithSym);
    assert.strictEqual(redactValue(cleanWithSym)[symKey], 'keep-me');

    const outRoot = redactValue(cleanRoot);
    assert.strictEqual(outRoot, cleanRoot, 'clean root object must return same reference');
    assert.strictEqual(outRoot.first, outRoot.second, 'shared object reference must be preserved');
    assert.strictEqual(outRoot.map, cleanMap);
    assert.strictEqual(outRoot.set, cleanSet);
    assert.strictEqual(outRoot.box, cleanInstance);

    // End-to-end through registry.execute(): clean runtime types survive intact
    const toolName = 'm3_identity_clean_tool';
    registry.register(new ToolDefinition(toolName, 'Returns clean runtime types.', async () => cleanRoot));
    try {
      const execRes = await registry.execute(toolName, {});
      assert.strictEqual(execRes, cleanRoot, 'registry.execute() must preserve reference on clean result');
      assert.strictEqual(execRes.map instanceof Map, true);
      assert.strictEqual(execRes.set instanceof Set, true);
      assert.strictEqual(execRes.box instanceof MetricBox, true);
      assert.strictEqual(execRes.box.describe(), 'latency_ms=42');
    } finally {
      registry.tools.delete(toolName);
    }
  });

  test('identity: clean strings including pretty-printed JSON are returned verbatim without decode/re-encode', () => {
    const { redactString, redactValue } = loadRedactor();

    const prettyJsonObj = '{\n  "host": "localhost",\n  "port": 3000,\n  "password_policy": "min-12"\n}';
    const prettyJsonArr = '[ 1,  2,  { "ok": true } ]';
    const plainText = 'service started on port 3000';

    assert.strictEqual(redactString(prettyJsonObj), prettyJsonObj, 'clean JSON object string must not be re-encoded');
    assert.strictEqual(redactString(prettyJsonArr), prettyJsonArr, 'clean JSON array string must not be re-encoded');
    assert.strictEqual(redactString(plainText), plainText);

    const container = { a: prettyJsonObj, b: prettyJsonArr, c: plainText };
    assert.strictEqual(redactValue(container), container, 'object holding only clean JSON strings must be identity');
  });

  test('copy-on-write: only affected path is cloned when redacting; unaffected subtrees keep original references and input is not mutated', () => {
    const { redactValue } = loadRedactor();

    class ServiceConn {
      constructor(host, port, pw, meta) {
        this.host = host;
        this.port = port;
        this.password = pw;
        this.meta = meta;
      }
      describe() {
        return `${this.host}:${this.port}`;
      }
    }

    const cleanBranch = { status: 'ok', metrics: [1, 2, 3] };
    const safeSibling = { region: 'ap-east-1' };
    const safeElem = { id: 101, name: 'order' };
    const shared = { host: 'cache.local', port: 6379 };
    const safeMeta = { pool_size: 10 };
    const conn = new ServiceConn('db.local', 5432, 'fake-db-pw-only', safeMeta);
    const symTag = Symbol('tag');
    const dirtyObj = {
      [symTag]: 'preserved-sym',
      safeSibling,
      secret_value: 'fake-secret-only',
      nestedArr: [safeElem, { password: 'fake-nested-pw-only' }],
    };
    const root = {
      cleanBranch,
      dirtyBranch: dirtyObj,
      conn,
      sharedA: shared,
      sharedB: shared,
    };

    const out = redactValue(root);

    // Affected path is newly allocated and redacted
    assert.notStrictEqual(out, root);
    assert.notStrictEqual(out.dirtyBranch, dirtyObj);
    assert.notStrictEqual(out.dirtyBranch.nestedArr, dirtyObj.nestedArr);
    assert.strictEqual(out.dirtyBranch.secret_value, '[REDACTED]');
    assert.strictEqual(out.dirtyBranch.nestedArr[1].password, '[REDACTED]');
    assert.strictEqual(out.dirtyBranch[symTag], 'preserved-sym');

    // Unaffected subtrees keep the exact original reference
    assert.strictEqual(out.cleanBranch, cleanBranch, 'unaffected branch must remain same reference');
    assert.strictEqual(out.dirtyBranch.safeSibling, safeSibling, 'unaffected sibling must remain same reference');
    assert.strictEqual(out.dirtyBranch.nestedArr[0], safeElem, 'unaffected array element must remain same reference');
    assert.strictEqual(out.sharedA, shared);
    assert.strictEqual(out.sharedB, shared);
    assert.strictEqual(out.sharedA, out.sharedB);

    // Class instance with secret keeps prototype, methods, and clean subtrees
    assert.notStrictEqual(out.conn, conn);
    assert.strictEqual(out.conn instanceof ServiceConn, true, 'cloned class instance must preserve prototype');
    assert.strictEqual(out.conn.describe(), 'db.local:5432');
    assert.strictEqual(out.conn.password, '[REDACTED]');
    assert.strictEqual(out.conn.meta, safeMeta);

    // Input objects must NOT be mutated
    assert.strictEqual(dirtyObj.secret_value, 'fake-secret-only');
    assert.strictEqual(dirtyObj.nestedArr[1].password, 'fake-nested-pw-only');
    assert.strictEqual(conn.password, 'fake-db-pw-only');
  });

  test('copy-on-write: Map and Set containing secrets return new Map/Set with secrets redacted without mutating originals', () => {
    const { redactValue } = loadRedactor();

    const safeSub = { ok: true };
    const secretMap = new Map([
      ['token', 'fake-map-token-only'],
      ['safe', safeSub],
      ['url:postgres://demo:fake-map-pw@db.local:5432/app', 1],
      ['endpoint', 'https://demo:fake-val-pw@api.local/v1'],
    ]);

    const outMap = redactValue(secretMap);
    assert.strictEqual(outMap instanceof Map, true, 'redacted Map must remain a Map');
    assert.notStrictEqual(outMap, secretMap);
    assert.strictEqual(outMap.get('token'), '[REDACTED]');
    assert.strictEqual(outMap.get('safe'), safeSub, 'unaffected Map value must remain same reference');
    assert.strictEqual(outMap.get('url:postgres://[REDACTED]@db.local:5432/app'), 1);
    assert.strictEqual(outMap.get('endpoint'), 'https://[REDACTED]@api.local/v1');
    assert.strictEqual(outMap.has('url:postgres://demo:fake-map-pw@db.local:5432/app'), false);
    // Original Map untouched
    assert.strictEqual(secretMap.get('token'), 'fake-map-token-only');
    assert.strictEqual(secretMap.get('endpoint'), 'https://demo:fake-val-pw@api.local/v1');

    const secretSet = new Set([
      'safe-label',
      safeSub,
      'postgres://demo:fake-set-pw@db.local:5432/app',
    ]);
    const outSet = redactValue(secretSet);
    assert.strictEqual(outSet instanceof Set, true, 'redacted Set must remain a Set');
    assert.notStrictEqual(outSet, secretSet);
    assert.strictEqual(outSet.has('safe-label'), true);
    assert.strictEqual(outSet.has(safeSub), true);
    assert.strictEqual(outSet.has('postgres://[REDACTED]@db.local:5432/app'), true);
    assert.strictEqual(outSet.has('postgres://demo:fake-set-pw@db.local:5432/app'), false);
    // Original Set untouched
    assert.strictEqual(secretSet.has('postgres://demo:fake-set-pw@db.local:5432/app'), true);
  });

  test('circular references: cycles are replaced with [Circular] without infinite recursion while preserving redaction', () => {
    const { redactValue } = loadRedactor();

    const cleanCycle = { label: 'loop' };
    cleanCycle.self = cleanCycle;
    const outCleanCycle = redactValue(cleanCycle);
    assert.strictEqual(outCleanCycle.label, 'loop');
    assert.strictEqual(outCleanCycle.self, '[Circular]');
    assert.strictEqual(cleanCycle.self, cleanCycle, 'original cycle must not be mutated');
    assert.doesNotThrow(() => JSON.stringify(outCleanCycle));

    const secretCycle = { password: 'fake-cycle-pw-only' };
    secretCycle.self = secretCycle;
    const outSecretCycle = redactValue(secretCycle);
    assert.strictEqual(outSecretCycle.password, '[REDACTED]');
    assert.strictEqual(outSecretCycle.self, '[Circular]');
    assert.strictEqual(secretCycle.password, 'fake-cycle-pw-only');
    assert.strictEqual(secretCycle.self, secretCycle);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test runner error:', e);
  process.exit(1);
});
