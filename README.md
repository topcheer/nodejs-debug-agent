# Node.js Debug Agent

[![@ggaiteam/node-debug-agent](https://img.shields.io/npm/v/@ggaiteam/node-debug-agent.svg)](https://www.npmjs.com/package/@ggaiteam/node-debug-agent)
![Tools](https://img.shields.io/badge/tools-101-blue)
![Inspectors](https://img.shields.io/badge/inspectors-39-green)
![Node](https://img.shields.io/badge/Node.js-18%2B-339933)
![npm](https://img.shields.io/badge/npm-latest-CB3837)

An AI-powered runtime debugging agent that embeds directly into your Node.js application. Add one dependency, configure an LLM key, and chat with your live app at `/agent` to inspect heap, event loop, active handles, loaded modules, process info, database pools, Redis, Express/Fastify routes, Mongoose models, BullMQ queues, cluster workers, HTTP requests, and more — **101 diagnostic tools across 39 inspectors**.

## Version Support

| Node.js Version | Status |
|-----------------|--------|
| 16.x            | Not supported |
| 18.x (LTS)      | Minimum supported (built-in `fetch`) |
| 20.x (LTS)      | Supported |
| 22.x (LTS)      | Supported |
| 24.x            | Supported |
| 26.x            | Tested |

> Requires Node.js 18+ for built-in `fetch()`, optional chaining (`?.`), and nullish coalescing (`??`).

## Quick Start

### 1. Install

```bash
npm install @ggaiteam/node-debug-agent
```

### 2. Integrate (Express)

```javascript
const express = require('express');
const { DebugAgent } = require('@ggaiteam/node-debug-agent');

const app = express();
app.use(express.json());

// One line to integrate
app.use('/agent', DebugAgent.middleware());

app.listen(3000);
```

### 3. Configure LLM

```bash
export LLM_API_KEY=your-key
export LLM_BASE_URL=https://open.bigmodel.cn/api/coding/paas/v4  # default
export LLM_MODEL=glm-5.2                                          # default
```

Supports any OpenAI-compatible endpoint.

### 4. Run and open

```
http://localhost:3000/agent
```

## Features

- **Streaming AI responses** with real-time tool call badges (pending / success / error)
- **Context compression** — automatically summarizes old conversation when token limit is approached
- **Dark-themed chat UI** with full markdown rendering (tables, code blocks, lists)
- **Max tool rounds** (25) with forced final summary when limit is reached
- **101 diagnostic tools** across **39 inspectors**
- Zero external dependencies (no Datadog, no Grafana, no APM)

## Inspectors & Tools (101)

### Runtime Inspector
| Tool | Description |
|------|-------------|
| `get_memory_usage` | process.memoryUsage() — RSS, heap, external |
| `get_cpu_usage` | process.cpuUsage() — user and system time |
| `get_uptime` | Process uptime and Node.js version |
| `get_event_loop_lag` | Event loop lag via perf_hooks |

### V8 Heap Inspector
| Tool | Description |
|------|-------------|
| `get_heap_stats` | v8.getHeapStatistics() — total/used/available heap |
| `get_heap_space_stats` | v8.getHeapSpaceStatistics() — per-space breakdown |
| `get_heap_code_stats` | v8.getHeapCodeStatistics() — code and bytecode stats |

### Active Handles Inspector
| Tool | Description |
|------|-------------|
| `get_active_handles` | List active libuv handles (timers, sockets, servers) |
| `get_active_requests` | List active libuv requests |
| `get_handle_summary` | Count handles by type |

### Process Inspector
| Tool | Description |
|------|-------------|
| `get_process_info` | PID, platform, arch, Node version, uptime |
| `get_resource_usage` | process.resourceUsage() details |
| `get_env_variables` | Environment variables (masked secrets) |

### Modules Inspector
| Tool | Description |
|------|-------------|
| `get_loaded_modules` | List loaded modules from require.cache |
| `get_module_count` | Total loaded module count |

### Database Inspector
| Tool | Description |
|------|-------------|
| `get_db_pool_status` | Connection pool stats (pg, mysql2, mongodb) |
| `get_db_query_stats` | Query count, avg duration, slow query detection |

### Framework Inspector
| Tool | Description |
|------|-------------|
| `get_routes` | List Express/Fastify routes |
| `get_middleware` | List middleware stack |
| `get_app_config` | Application configuration |

### HTTP Tracker Inspector
| Tool | Description |
|------|-------------|
| `get_recent_requests` | Recent HTTP requests ring buffer |
| `get_slow_requests` | Slowest requests by duration |
| `get_error_requests` | Error requests (4xx/5xx) |
| `get_request_stats` | P50/P95/P99 latency, error rate |

### System Inspector
| Tool | Description |
|------|-------------|
| `get_system_info` | Hostname, load average, CPU cores |
| `get_disk_usage` | Disk usage for working directory |
| `get_os_uptime` | OS uptime, free memory, load averages |

### Redis Inspector
| Tool | Description |
|------|-------------|
| `get_redis_info` | Redis server info: memory, connected clients, role |
| `get_redis_keys` | Scan Redis keyspace with pattern and count |
| `get_redis_slowlog` | Redis slow query log entries |
| `get_redis_client_stats` | Per-client connection stats and command stats |

### Express Routes Inspector
| Tool | Description |
|------|-------------|
| `get_express_routes` | List all Express routes with methods, paths, and params |
| `get_express_middleware` | List Express middleware stack with mount paths |

### Fastify Inspector
| Tool | Description |
|------|-------------|
| `get_fastify_routes` | List Fastify routes with constraints and schemas |
| `get_fastify_plugins` | List registered Fastify plugins and decorators |

### Mongoose Inspector
| Tool | Description |
|------|-------------|
| `get_mongoose_models` | List Mongoose models with schema field definitions |
| `get_mongoose_indexes` | List indexes and connection state per model |

### BullMQ Inspector
| Tool | Description |
|------|-------------|
| `get_bullmq_queues` | List BullMQ queues with job counts (active, waiting, completed) |
| `get_bullmq_jobs` | Inspect jobs in a queue with status filter and payload |

### Cluster Inspector
| Tool | Description |
|------|-------------|
| `get_cluster_workers` | List cluster workers with PID, state, and isPrimary flag |
| `get_worker_resource_usage` | Per-worker memory and CPU usage |

### Logging Inspector
| Tool | Description |
|------|-------------|
| `get_log_buffer` | Recent log entries from the built-in ring buffer (console capture) |
| `get_log_level` | Current log level for registered loggers (winston, pino, bunyan) |
| `set_log_level` | Dynamically change the log level of a registered logger *(mutating, off by default)* |
| `get_log_transports` | List configured transports/handlers for registered loggers |

### Cache Inspector
| Tool | Description |
|------|-------------|
| `get_cache_stats` | Stats for registered caches (hit rate, miss count, key count) |
| `get_cache_keys` | List keys from a registered cache with optional prefix filter |
| `clear_cache` | Clear all entries from a registered cache *(mutating, off by default)* |

### Outbound HTTP Inspector
| Tool | Description |
|------|-------------|
| `get_http_agents` | List http.Agent/https.Agent instances with connection pool stats |
| `get_outbound_summary` | Summary of outbound HTTP calls (total, avg latency, error rate, top hosts) |

### File Descriptor Inspector
| Tool | Description |
|------|-------------|
| `get_fd_info` | Open file descriptor count and system limits (RLIMIT_NOFILE) |

### Metrics Inspector
| Tool | Description |
|------|-------------|
| `get_registered_metrics` | List registered Prometheus metrics from prom-client |
| `get_metric_value` | Get the value of a specific registered Prometheus metric by name |

### Sockets Inspector
| Tool | Description |
|------|-------------|
| `get_socket_info` | List active net.Socket connections (remote address, bytes read/written, state) |

### Streams Inspector
| Tool | Description |
|------|-------------|
| `get_stream_status` | List active readable/writable/transform streams with their state |

### Performance Inspector
| Tool | Description |
|------|-------------|
| `get_perf_entries` | PerformanceObserver entries (GC, function, measure marks) |

### Deadlock & Lock Contention Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `get_lock_contention` | Mutex/RWLock contention stats (wait time, hold time, acquisition count) |
| `detect_deadlock` | Analyze all async operations for deadlock patterns (circular wait detection) |
| `get_mutex_stats` | Per-lock statistics: total acquisitions, contentions, average wait time |

### Database Migration Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `get_migration_status` | Current schema version, applied count, last migration applied |
| `get_pending_migrations` | Migrations not yet applied (version, description, dependencies) |
| `get_migration_history` | Applied migration history (version, applied_at, duration_ms) |

### Configuration Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `get_config_snapshot` | All registered config values (sensitive keys masked) |
| `get_env_vars_masked` | Process environment variables with secret values redacted |
| `get_config_sources` | Config source hierarchy (env, file, defaults) with effective values |

### Feature Flags Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `get_feature_flags` | List all registered feature flags with current state |
| `evaluate_feature_flag` | Evaluate a specific flag for a given context/user |

### Endpoint Testing Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `test_endpoint` | Make an HTTP request to own app, return full response (status, headers, body). Only loopback / allowlisted hosts; non-GET/HEAD/OPTIONS needs `DEBUG_AGENT_ALLOW_MUTATING_TOOLS` |
| `batch_test_endpoints` | Test multiple endpoints in one call with aggregated results |
| `get_endpoint_coverage` | Compare registered routes vs tested endpoints (coverage report) |

### Connection Pool Inspector (v0.6.0)
| Tool | Description |
|------|-------------|
| `get_pool_details` | Detailed DB pool stats (pool size, active, idle, waiting, max) |
| `detect_pool_leaks` | Heuristic leak detection (growing pool, high wait ratio, saturation) |
| `get_pool_wait_stats` | Connection acquire wait stats (avg, P95, max wait, timeout count) |

### CPU Profiler Inspector (v0.7.0)
| Tool | Description |
|------|-------------|
| `start_cpu_profile` | Start a CPU profiling session |
| `stop_cpu_profile` | Stop CPU profiling and return collected profile data |
| `get_top_functions` | Get top CPU-consuming functions from the current profile |

### Memory Leak Detector Inspector (v0.7.0)
| Tool | Description |
|------|-------------|
| `take_heap_snapshot` | Capture a V8 heap snapshot for leak analysis |
| `compare_heap_snapshots` | Compare two heap snapshots to identify object growth |
| `get_leak_candidates` | Identify objects likely to be memory leaks |

### Deployment/Build Info Inspector (v0.7.0)
| Tool | Description |
|------|-------------|
| `get_build_info` | Build version, commit hash, and package metadata |
| `get_deployment_info` | Deployment environment, container, and orchestration metadata |
| `get_runtime_version` | Node.js/V8 runtime version and feature flags |

### Snapshot & Diff Inspector (v0.7.0)
| Tool | Description |
|------|-------------|
| `take_snapshot` | Capture a runtime state snapshot |
| `compare_snapshots` | Compare two snapshots to identify state changes |
| `list_snapshots` | List all saved snapshots with timestamps |

### Service Registry Inspector (v0.7.0)
| Tool | Description |
|------|-------------|
| `get_registered_services` | List all registered application services |
| `get_service_dependencies` | Map service-to-service dependency graph |

## Custom Tools

```javascript
const { DebugAgent } = require('@ggaiteam/node-debug-agent');

DebugAgent.registerTool('check_redis', 'Check Redis connection', async () => {
    return { connected: true };
});
```

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `LLM_BASE_URL` | `https://open.bigmodel.cn/api/coding/paas/v4` | LLM endpoint |
| `LLM_API_KEY` | (required) | API key |
| `LLM_MODEL` | `glm-5.2` | Model name |
| `LLM_MAX_TOOL_ROUNDS` | `25` | Max tool-calling rounds |
| `LLM_CONTEXT_WINDOW_TOKENS` | `100000` | Context window size |
| `DEBUG_AGENT_ENABLED` | `true` | Set `false` to make every `/agent` route answer 404 |
| `DEBUG_AGENT_BASE_PATH` | `/agent` | Mount path |
| `DEBUG_AGENT_API_KEY` | *(empty = no auth)* | When set, the UI and all `/agent/api/*` require this key |
| `DEBUG_AGENT_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin`; with an API key set, `*` means same-origin only |
| `DEBUG_AGENT_MAX_SESSIONS` | `200` | In-memory session cap (least-recently-active evicted first) |
| `DEBUG_AGENT_SESSION_TTL_SECONDS` | `3600` | Drop a session's history after this much inactivity |
| `DEBUG_AGENT_MAX_HISTORY` | `100` | Stored messages per session (oldest whole rounds dropped) |
| `DEBUG_AGENT_MAX_BODY_BYTES` | `1048576` | Request body limit for POST endpoints (413 beyond) |
| `DEBUG_AGENT_RATE_LIMIT` | `60` | `POST /agent/api/chat` requests per client IP per minute (429 beyond) |
| `DEBUG_AGENT_ALLOW_MUTATING_TOOLS` | `false` | Opt in to tools with side effects: `trigger_gc`, `set_log_level`, `clear_cache`, and non-GET/HEAD/OPTIONS requests through `test_endpoint` / `batch_test_endpoints` |
| `DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS` | *(empty)* | Comma-separated extra hosts `test_endpoint` / `batch_test_endpoints` may target with an absolute URL (exact host match, case-insensitive). Loopback is always allowed |

The same settings can be passed programmatically (`camelCase`) to any of the
integration entry points — the key is never serialized with the config object:

```javascript
app.use(createExpressRouter({
  enabled: true,
  apiKey: process.env.DEBUG_AGENT_API_KEY,   // '' = no auth
  corsOrigin: '*',                            // '*' + apiKey = same-origin only
  maxSessions: 200, sessionTtlSeconds: 3600, maxHistoryMessages: 100,
  maxBodyBytes: 1048576, rateLimitPerMinute: 60,
  allowMutatingTools: false,                  // opt in to tools that change state
}));
```

### Troubleshooting is read-only by default

Only read-only tools are offered to the model. Mutating tools (`trigger_gc`,
`set_log_level`, `clear_cache`) are hidden from the tool list and `/agent/api/tools`,
and refused with a `disabled` error until `DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true`.
Endpoint testing still works for `GET`/`HEAD`/`OPTIONS` and only targets loopback
hosts (`localhost`, `127.0.0.0/8`, `::1`) or hosts listed in
`DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS`; anything else — the cloud metadata service,
internal network, `file://` — is rejected before a request is made. Relative paths
are resolved against the app's own base URL as before. Starting without
`DEBUG_AGENT_API_KEY` logs a one-line warning to stderr; it does not change
behaviour.

> **Upgrade note (breaking):** before this change the mutating tools above were
available by default. After upgrading they are hidden from the model and refused
with a `disabled` error; calls with `POST`/`PUT`/`PATCH`/`DELETE` through the
endpoint-testing tools are refused in the same way. Set
`DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true` to restore the previous behaviour.

### Security in production

By default the agent has **no authentication** and allows any origin — fine on a
developer laptop, not on a reachable port. Before exposing it:

```bash
export DEBUG_AGENT_API_KEY=$(openssl rand -hex 32)   # required on every agent route
export DEBUG_AGENT_ENABLED=false                     # or switch it off entirely in prod
```

With a key set, present it as `Authorization: Bearer <key>`, `X-API-Key: <key>`,
or open the UI as `/agent?api_key=<key>` (the page then sends it as a Bearer
header). CORS becomes same-origin only unless `DEBUG_AGENT_CORS_ORIGIN` names an
explicit origin. `POST /api/chat` is rate-limited per client IP (first
`X-Forwarded-For` hop when behind a proxy — only trust it behind one you control).
Oversized request bodies answer `413`, malformed JSON `400`; the agent is never
mounted at all when `DEBUG_AGENT_ENABLED=false`. All of this is enforced the same
way by the Express router, Fastify plugin, raw HTTP handler and Koa middleware.

## Run the Demo

The demo uses **Express** + **ioredis** + **better-sqlite3** + **BullMQ**. Start Redis with Docker Compose first:

### Docker Compose

```yaml
# docker-compose.yml
services:
  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    command: redis-server --save 60 1 --loglevel warning
```

```bash
docker compose up -d
```

### Start the app

```bash
export LLM_API_KEY=your-key
cd demo && npm install && node app.js
# Open http://localhost:3000/agent
```

## npm

[![@ggaiteam/node-debug-agent](https://img.shields.io/npm/v/@ggaiteam/node-debug-agent.svg)](https://www.npmjs.com/package/@ggaiteam/node-debug-agent)

## Built With

[![ggcode](https://img.shields.io/badge/built%20with-ggcode-blue)](https://github.com/topcheer/ggcode)

This project was built using [ggcode](https://github.com/topcheer/ggcode) — an AI coding assistant for terminal-based development.

## License

MIT
