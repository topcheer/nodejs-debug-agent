'use strict';

const { AgentConfig } = require('./config');
const { registry, debugTool, debugMutatingTool, debugToolWithTimeout, ToolParam, ToolRegistry, ToolDefinition,
  setAllowMutatingTools, mutatingToolsAllowed, isSafeHttpMethod,
  setToolTimeout, defaultToolTimeoutSeconds } = require('./tool-registry');
const { LLMClient, StreamHandler } = require('./llm-client');
const { DebugEngine } = require('./engine');
const { ChatSession } = require('./chat-session');
const { SystemPromptBuilder } = require('./system-prompt-builder');
const { ContextCompressor, CompressionResult } = require('./context-compressor');
const { createExpressRouter, createFastifyPlugin, createHttpHandler, createKoaMiddleware } = require('./middleware');
const { resolveClientIP, parseTrustedProxies } = require('./client-ip');
const {
  formatToolResult, parseToolResultBudget, DEFAULT_TOOL_RESULT_MAX_CHARS,
} = require('./tool-result-format');
const { setEnabled, isEnabled } = require('./runtime-switch');
const { recordRequest, beginRequest } = require('./inspectors/http-tracker');
const { getHttpClientConfig, getDnsInfo } = require('./inspectors/http-client-config');
// Inspector registration APIs, declared in index.d.ts and used by the demo (until now only
// reachable by module path): hosts register their stores, clients and servers through these.
const { captureError } = require('./inspectors/error-tracking');
const { registerConfig, setConfigSources } = require('./inspectors/config');
const { registerFeatureFlag } = require('./inspectors/feature-flags');
const { registerCache } = require('./inspectors/cache');
const { registerRedisClient } = require('./inspectors/redis');
const { registerWSServer, registerIO } = require('./inspectors/websocket');
const { registerPool } = require('./inspectors/pool');
const { registerMigrationProvider } = require('./inspectors/migrations');
const { registerLock } = require('./inspectors/locks');
const { getBaseUrl, setBaseUrl } = require('./inspectors/endpoint-test');

// Load built-in inspectors
require('./inspectors');

module.exports = {
  AgentConfig,
  // Declared in index.d.ts since the beginning but never exported at runtime:
  // `new ToolRegistry()` from a TypeScript project compiled and then failed with
  // "ToolRegistry is not a constructor".
  ToolRegistry,
  ToolDefinition,
  debugTool,
  debugMutatingTool,
  // Like debugTool, with the tool's own timeout limit in seconds.
  debugToolWithTimeout,
  ToolParam,
  registry,
  setAllowMutatingTools,
  mutatingToolsAllowed,
  isSafeHttpMethod,
  // Tool timeout backstop: default limit in seconds, and the active value.
  setToolTimeout,
  defaultToolTimeoutSeconds,
  LLMClient,
  StreamHandler,
  DebugEngine,
  ChatSession,
  SystemPromptBuilder,
  ContextCompressor,
  CompressionResult,
  createExpressRouter,
  createFastifyPlugin,
  createHttpHandler,
  createKoaMiddleware,
  // Tool result formatting: the budgeted, shape-aware formatter every engine
  // path runs a tool result through before it is written into the conversation.
  formatToolResult,
  parseToolResultBudget,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  // Client IP resolution (trusted-proxy aware; shared by rate limiting and callers).
  resolveClientIP,
  parseTrustedProxies,
  // Runtime switch: close or open the agent's gate while the process runs
  // (needs DEBUG_AGENT_RUNTIME_TOGGLE / AgentConfig.runtimeToggle; a hard-off
  // agent can never be switched on). setEnabled reports whether it had an effect.
  setEnabled,
  isEnabled,
  // HTTP tracker: record finished requests, and track requests still in flight
  // (read back through get_recent_requests / get_active_requests).
  recordRequest,
  beginRequest,
  // Network inspector: default outbound HTTP client defaults (no I/O) and a
  // DNS lookup with resolver configuration (lookup only, no connection). The
  // same results are available to the LLM through the get_http_client_config
  // and get_dns_info tools.
  getHttpClientConfig,
  getDnsInfo,
  // Inspector registration APIs (see the requires above): what index.d.ts declares.
  captureError,
  registerConfig,
  setConfigSources,
  registerFeatureFlag,
  registerCache,
  registerRedisClient,
  registerWSServer,
  registerIO,
  registerPool,
  registerMigrationProvider,
  registerLock,
  getBaseUrl,
  setBaseUrl,
};
