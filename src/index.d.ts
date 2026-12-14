// Type definitions for @debug-agent/node

// ==================== Config ====================

export interface LLMConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  maxToolRounds?: number;
  timeoutSeconds?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  contextWindowTokens?: number;
}

export interface AgentConfigOptions {
  enabled?: boolean;
  /** Opt into the runtime switch (DEBUG_AGENT_RUNTIME_TOGGLE; default false). Without it setEnabled() is a no-op that returns false. */
  runtimeToggle?: boolean;
  /** Switch file polled once a second (DEBUG_AGENT_ENABLED_FILE): true/false, 1/0, yes/no, on/off, enabled/disabled; decides the initial state. */
  enabledFile?: string;
  basePath?: string;
  /** Required on the UI and all /api/* when non-empty (never serialized). */
  apiKey?: string;
  /** Access-Control-Allow-Origin; "*" with apiKey means same-origin only. */
  corsOrigin?: string;
  /** In-memory session cap (LRU eviction); 0 = unlimited. */
  maxSessions?: number;
  /** Drop a session's history after this many idle seconds; 0 = never. */
  sessionTtlSeconds?: number;
  /** Stored messages per session (oldest whole rounds dropped); 0 = unlimited. */
  maxHistoryMessages?: number;
  /** Request body limit for POST endpoints (413 beyond); 0 = unlimited. */
  maxBodyBytes?: number;
  /** POST /api/chat requests per client IP per minute (429 beyond); 0 = unlimited. */
  rateLimitPerMinute?: number;
  /** Extra trusted proxy IPs or CIDRs (DEBUG_AGENT_TRUSTED_PROXIES; loopback and private networks are trusted by default). */
  trustedProxies?: string | string[];
  /** Default per-tool execution timeout backstop in seconds (DEBUG_AGENT_TOOL_TIMEOUT_SECONDS; default 30). */
  toolTimeoutSeconds?: number;
  /** Budget in characters for a tool-result string (DEBUG_AGENT_TOOL_RESULT_MAX_CHARS; default 12000, clamped to 1000..100000). */
  toolResultMaxChars?: number;
  /** Enable tools that change state (trigger_gc, set_log_level, clear_cache, register_health_check, non-safe endpoint tests). Default false. */
  allowMutatingTools?: boolean;
  /** Seconds between flight-recorder samples (720 kept); 0 disables, otherwise clamped to 1..3600 (default 10). */
  metricsIntervalSeconds?: number;
  llm?: Partial<LLMConfig>;
}

export class AgentConfig {
  enabled: boolean;
  runtimeToggle: boolean;
  enabledFile: string;
  basePath: string;
  readonly apiKey: string;
  corsOrigin: string;
  maxSessions: number;
  sessionTtlSeconds: number;
  maxHistoryMessages: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  /** Extra trusted proxy IPs/CIDRs parsed from DEBUG_AGENT_TRUSTED_PROXIES or options. */
  trustedProxies: string[];
  /** Default per-tool execution timeout backstop in seconds (default 30). */
  toolTimeoutSeconds: number;
  /** Budget in characters for a tool-result string (default 12000, clamped to 1000..100000). */
  toolResultMaxChars: number;
  allowMutatingTools: boolean;
  /** Raw configured cadence; the recorder normalizes it (0 = disabled). */
  metricsIntervalSeconds: number;
  llm: LLMConfig;
  constructor(opts?: AgentConfigOptions);
  static fromEnv(): AgentConfig;
}

// ==================== Tool Registry ====================

export interface ToolParamMeta {
  type?: string;
  description?: string;
  required?: boolean;
}

export class ToolParam {
  constructor(description: string, opts?: { required?: boolean });
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
  };
}

export interface ToolResult {
  [key: string]: unknown;
}

export class ToolRegistry {
  /** Enable/disable mutating tools on this registry (default off). */
  setAllowMutatingTools(allowed: boolean): void;
  mutatingToolsAllowed(): boolean;
  register(tool: ToolDefinition): void;
  /** Schemas for the tools the LLM may call; mutating tools are omitted while disabled. */
  allSchemas(): ToolSchema[];
  /** Whether a specific call has side effects and must run serially. */
  isToolCallMutating(name: string, args?: Record<string, unknown>): boolean;
  /** Number of tool calls currently occupying a worker slot (running or timed out). */
  inflightToolWorkers(): number;
  /** Refused with a `disabled` error when the tool is mutating and disabled; enforces the timeout backstop. */
  execute(name: string, args: Record<string, unknown>, parentSignal?: AbortSignal): Promise<ToolResult>;
  /** Same as execute(), passing an optional parent AbortSignal for cooperative cancellation. */
  executeWithSignal(name: string, args: Record<string, unknown>, parentSignal?: AbortSignal): Promise<ToolResult>;
  /** Every registered tool name, including disabled mutating tools. */
  names(): string[];
}

export class ToolDefinition {
  name: string;
  description: string;
  params: Record<string, ToolParamMeta>;
  /** True for tools that change state; hidden and refused unless mutating tools are enabled. */
  readonly mutating: boolean;
  /** Per-tool timeout backstop in seconds (0 = use registry default). */
  readonly timeoutSeconds: number;
  constructor(
    name: string,
    description: string,
    func: (args: Record<string, unknown>, signal?: AbortSignal) => unknown,
    params?: Record<string, ToolParamMeta>,
    mutating?: boolean,
    timeoutSeconds?: number
  );
  effectiveTimeoutSeconds(): number;
  schema(): ToolSchema;
  execute(args?: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

export const registry: ToolRegistry;

export function debugTool(
  name: string,
  description: string,
  params?: Record<string, ToolParamMeta>
): (target: any, key?: string, descriptor?: PropertyDescriptor) => any;

/** Like debugTool, but the tool changes state and stays disabled until opted in. */
export function debugMutatingTool(
  name: string,
  description: string,
  params?: Record<string, ToolParamMeta>
): (target: any, key?: string, descriptor?: PropertyDescriptor) => any;

/** Like debugTool, declaring a per-tool timeout backstop in seconds (e.g. 120 for heap snapshots). */
export function debugToolWithTimeout(
  name: string,
  description: string,
  params: Record<string, ToolParamMeta>,
  timeoutSeconds: number,
  mutating?: boolean
): (target: any, key?: string, descriptor?: PropertyDescriptor) => any;

/** Set the default per-tool timeout backstop in seconds (0 resets to env / 30 s default). */
export function setToolTimeout(seconds: number): void;
/** Return the active default per-tool timeout backstop in seconds. */
export function defaultToolTimeoutSeconds(): number;

// ==================== Tool Result Formatting ====================

/** Default tool-result budget in characters. */
export const DEFAULT_TOOL_RESULT_MAX_CHARS: 12000;
/** Parse DEBUG_AGENT_TOOL_RESULT_MAX_CHARS: unset/empty/non-integer -> 12000; integers clamped to 1000..100000. */
export function parseToolResultBudget(raw?: string | number | null): number;
/**
 * Format a tool result under `budget` characters. Within budget the exact
 * JSON.stringify string is returned untouched; over budget the result is trimmed
 * by shape (arrays keep 20/10/5/2, long strings, depth) and marked truncated, or
 * replaced by the `{error: "result too large", chars, preview}` fallback.
 * Never mutates `result`.
 */
export function formatToolResult(result: unknown, budget?: number): string;

/** Toggle mutating tools on the global registry (default off; mirrors AgentConfig.allowMutatingTools). */
export function setAllowMutatingTools(allowed: boolean): void;
/** Whether mutating tools are currently enabled on the global registry. */
export function mutatingToolsAllowed(): boolean;
/** Whether an HTTP method is read-only: GET, HEAD, OPTIONS (empty = GET). */
export function isSafeHttpMethod(method: string): boolean;
/** The refusal message; the error for tool `x` is `x is ${ERR_MUTATING_DISABLED}`. */
export const ERR_MUTATING_DISABLED: string;
export function mutatingDisabledError(subject: string): string;

// ==================== LLM Client ====================

export class StreamHandler {
  onContent(content: string): void;
  onComplete(toolCalls: any[], finishReason: string | null, usage: any | null): void;
  onError(error: Error): void;
}

export class LLMClient {
  constructor(config: LLMConfig);
  chatCompletion(request: {
    model?: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    maxTokens?: number;
    tools?: any[];
  }): Promise<any>;
  chatCompletionStreamRaw(request: {
    model?: string;
    messages: Array<{ role: string; content: string }>;
    temperature?: number;
    maxTokens?: number;
    tools?: any[];
    toolChoice?: string;
  }, handler: StreamHandler): Promise<void>;
}

// ==================== Chat Session ====================

export class ChatSession {
  sessionId: string;
  messages: Array<Record<string, any>>;
  lastTokenUsage: any | null;
  cumulativePromptTokens: number;
  cumulativeCompletionTokens: number;
  constructor(sessionId: string);
  addMessage(message: Record<string, any>): void;
  replaceMessages(newMessages: Array<Record<string, any>>): void;
  recordTokenUsage(usage: any): void;
  getCurrentContextTokens(): number;
  clear(): void;
}

// ==================== System Prompt Builder ====================

export class SystemPromptBuilder {
  constructor(toolRegistry: ToolRegistry);
  build(): string;
}

// ==================== Context Compressor ====================

export class CompressionResult {
  originalTokens: number;
  compressedTokens: number;
  removedRounds: number;
  strategy: string;
}

export class ContextCompressor {
  constructor(
    llmClient: LLMClient,
    model: string,
    temperature: number,
    maxContextTokens: number,
    recentRoundsToKeep?: number
  );
  needsCompression(currentTokens: number): boolean;
  compress(session: ChatSession): Promise<CompressionResult | null>;
}

// ==================== Debug Engine ====================

export interface ChatCallback {
  onContent(chunk: string): void;
  onToolStart(toolName: string, args: string): void;
  onToolResult(toolName: string, result: string): void;
  onComplete(): void;
  onError(message: string): void;
  onContextCompressed?(originalTokens: number, compressedTokens: number, removedRounds: number): void;
}

export class DebugEngine {
  constructor(config: AgentConfig);
  chat(userMessage: string, sessionId: string, callback: ChatCallback, signal?: AbortSignal): Promise<void>;
  clearSession(sessionId: string): void;
}

// ==================== Framework Integration ====================

export function createExpressRouter(config?: AgentConfigOptions): any;
export function createFastifyPlugin(config?: AgentConfigOptions): any;
export function createHttpHandler(config?: AgentConfigOptions): (req: any, res: any) => Promise<boolean>;
export function createKoaMiddleware(config?: AgentConfigOptions): any;

// ==================== Client IP & Trusted Proxies ====================

export interface TrustedProxyList {
  extraNets: Array<{ family: 4 | 6; bytes: Uint8Array; prefixLen: number }>;
}

/**
 * Parse comma-separated proxy IPs or CIDRs once at startup into a reusable
 * matcher for `resolveClientIP`. Invalid entries warn and are ignored.
 */
export function parseTrustedProxies(raw?: string | string[] | TrustedProxyList | null): TrustedProxyList;

/**
 * Resolve the client IP from the direct socket peer (`req.socket.remoteAddress`)
 * and request headers (`X-Forwarded-For` only, walked right-to-left when the
 * direct peer is a trusted proxy).
 */
export function resolveClientIP(
  remoteAddress: string | null | undefined,
  headers?: Record<string, string | string[] | undefined> | null,
  trustedProxies?: TrustedProxyList | string | string[] | null
): string;

// ==================== Runtime Switch ====================

/**
 * Close or open the agent while the process runs. Returns true when the state
 * was applied, false when the switch is inert (no runtimeToggle opt-in) or the
 * agent is hard-off (enabled=false). The result sticks until the switch file's
 * content changes. Needs AgentConfigOptions.runtimeToggle.
 */
export function setEnabled(enabled: boolean): boolean;
/** Whether the agent currently serves requests and samples. */
export function isEnabled(): boolean;
export function getEngine(config?: AgentConfigOptions): DebugEngine;

// ==================== Inspector Registration APIs ====================

// HTTP Tracker
/**
 * Record a completed HTTP request in the ring buffer read by get_recent_requests,
 * get_slow_requests, get_error_requests and get_request_stats.
 */
export function recordRequest(method: string, path: string, status: number, durationMs: number, client?: string): void;
/**
 * Register an in-flight HTTP request and get the callback to invoke when it
 * completes, e.g. `const end = beginRequest(req.method, req.path, req.ip);
 * res.on('finish', () => end(res.statusCode))`. The callback removes the
 * in-flight entry (seen by get_active_requests) and records the request with
 * its real duration; calling it more than once is a no-op.
 */
export function beginRequest(method: string, path: string, client?: string): (status: number) => void;

// Error Tracking
export function captureError(error: Error | string, context?: { path?: string; method?: string }): void;

// Config
export function registerConfig(name: string, config: Record<string, any>): void;
export function setConfigSources(sources: Record<string, { source: string; value: any }>): void;

// Feature Flags
export function registerFeatureFlag(name: string, flag: { enabled: boolean; variant?: string; reason?: string }): void;

// Database
export function registerDatabase(name: string, db: any): void;

// Cache
export function registerCache(name: string, cache: any): void;

// Redis
export function registerRedisClient(name: string, client: any): void;

// WebSocket
export function registerWSServer(name: string, wss: any): void;
export function registerIO(name: string, io: any): void;

// Pool
export function registerPool(name: string, pool: any): void;

// Migrations
export function registerMigrationProvider(name: string, provider: { current: string | number; pending: string[]; history: Array<{ version: string; applied_at: string }> }): void;

// Locks
export function registerLock(name: string, lock: any): void;

// Endpoint Testing
export function getBaseUrl(): string;
export function setBaseUrl(url: string): void;
export function resolveEndpointTarget(path: string): { url?: string; error?: string };

// Network Inspector
/** Proxy configuration of the default outbound HTTP client. */
export interface HttpClientProxyInfo {
  mode: 'env' | 'none' | 'fixed' | 'unknown';
  http: string | null;
  https: string | null;
  no_proxy: string | null;
}

/** TLS defaults of the default outbound HTTP client. */
export interface HttpClientTlsInfo {
  min_version: string | null;
  insecure_skip_verify: boolean | null;
}

/** Result of get_http_client_config / the get_http_client_config tool (timeouts in ms; null = none / not applicable, max_connections_per_host null = unlimited). */
export interface HttpClientConfigInfo {
  platform: string;
  client: string;
  connect_timeout_ms: number | null;
  tls_handshake_timeout_ms: number | null;
  response_header_timeout_ms: number | null;
  read_timeout_ms: number | null;
  write_timeout_ms: number | null;
  overall_request_timeout_ms: number | null;
  keep_alive: boolean | null;
  keep_alive_timeout_ms: number | null;
  max_idle_connections: number | null;
  max_idle_connections_per_host: number | null;
  max_connections_per_host: number | null;
  proxy: HttpClientProxyInfo;
  follows_redirects: boolean | null;
  max_redirects: number | null;
  tls: HttpClientTlsInfo;
  notes: string[];
  warnings: string[];
}

/**
 * Effective defaults of the default outbound HTTP client (http.globalAgent /
 * https.globalAgent, proxy mode, TLS, documented fetch() timeouts). Reads
 * configuration only; never performs network I/O.
 */
export function getHttpClientConfig(): HttpClientConfigInfo;

/** Options from resolv.conf `options` lines (ndots, timeout, attempts, flags ...). */
export interface DnsResolverOptions {
  [name: string]: number | string | boolean;
}

/** Result of getDnsInfo / the get_dns_info tool. */
export interface DnsInfo {
  hostname: string;
  resolved_ips: string[] | null;
  /** Lookup wall time; the lookup gives up after 5 s (reported as `error`). */
  resolution_time_ms: number;
  /** Human-readable resolution time. */
  resolution_time: string;
  nameservers: string[] | null;
  search_domains: string[] | null;
  resolver_options: DnsResolverOptions | null;
  resolver_config_path: string | null;
  error: string | null;
  warnings: string[];
  notes: string[];
}

/**
 * Resolve a hostname (DNS lookup only - no connection is made) and report the
 * resolver configuration. Failures are returned as `error`, never thrown.
 */
export function getDnsInfo(options?: { hostname?: string }): Promise<DnsInfo>;
