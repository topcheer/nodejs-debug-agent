# Node.js Debug Agent

[![@ggaiteam/node-debug-agent](https://img.shields.io/npm/v/@ggaiteam/node-debug-agent.svg)](https://www.npmjs.com/package/@ggaiteam/node-debug-agent)
![Tools](https://img.shields.io/badge/tools-115-blue)
![Inspectors](https://img.shields.io/badge/inspectors-42-green)
![Node](https://img.shields.io/badge/Node.js-18%2B-339933)
![npm](https://img.shields.io/badge/npm-latest-CB3837)

An AI-powered runtime debugging agent that embeds directly into your Node.js application. Add one dependency, configure an LLM key, and chat with your live app at `/agent` to inspect heap, event loop, active handles, loaded modules, process info, database pools, Redis, Express/Fastify routes, Mongoose models, BullMQ queues, cluster workers, HTTP requests, metric history and trends, and more — **115 diagnostic tools across 42 inspectors**.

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

## Add it with an AI coding agent

Paste the prompt below into your coding agent (Claude Code, Codex, Cursor, ggcode, Copilot, ...).
It is self-contained: the agent detects your framework, mounts the debug agent, keeps secrets in the
environment, verifies the build and reports back.

```text
Integrate the Node.js debug agent (@ggaiteam/node-debug-agent) into this repository. Full docs: https://github.com/topcheer/nodejs-debug-agent#quick-start

Steps:
1. Detect the framework and entry point: Express, Fastify, Koa, NestJS, raw http, or Next.js.
2. Install the latest release: npm install @ggaiteam/node-debug-agent
3. Mount the agent. The router already carries the /agent prefix, so do not add it again: Express app.use(createExpressRouter()); Fastify app.register(createFastifyPlugin()); Koa app.use(createKoaMiddleware()); raw http: const handler = createHttpHandler(), then http.createServer((req, res) => handler(req, res).then(handled => { if (!handled) /* serve the app normally */ })). For NestJS or Next.js use the Express/raw forms in the appropriate adapter or route handler.
4. Recommended: wrap request handling with const end = beginRequest(req.method, req.path, req.ip) and call end(status) when the response finishes so in-flight and slow requests are visible; recorded requests also feed the flight recorder's request_rate / request_latency_ms trends.
5. Add the package to package.json dependencies (not devDependencies if the agent must run in deployed environments) and document the environment variables without values: LLM_API_KEY (required), LLM_BASE_URL and LLM_MODEL (optional), DEBUG_AGENT_METRICS_INTERVAL_SECONDS (optional, default 10; 0 disables the metric history recorder), DEBUG_AGENT_RUNTIME_TOGGLE and DEBUG_AGENT_ENABLED_FILE (optional, the runtime on/off switch - only if I ask for it).
Constraints:
- Configuration comes from environment variables only. Never hard-code keys and never commit secrets.
- Do not change application behaviour, existing routes or middleware order beyond mounting the agent.
- The agent has no authentication by default; that is only acceptable on localhost. Document DEBUG_AGENT_API_KEY (required on the UI and every /agent/api/* route) and DEBUG_AGENT_ENABLED=false for any reachable environment and do not weaken either.
- Leave DEBUG_AGENT_ALLOW_MUTATING_TOOLS off: troubleshooting stays read-only unless I opt in.
- Leave the runtime switch alone unless I ask for it: DEBUG_AGENT_RUNTIME_TOGGLE opts into the switch (setEnabled(false) from the application, or a switch file at DEBUG_AGENT_ENABLED_FILE). The switch has no HTTP endpoint - do not add one.
Finish by running the project's build and tests, then report: the files you changed, the environment variables I must set (names only), and the chat UI URL.
```

## Quick Start

### 1. Install

```bash
npm install @ggaiteam/node-debug-agent express
```

The agent has no web-framework dependency: your application provides Express,
Fastify or Koa, or uses `node:http` directly. In an empty project install the
framework next to the agent (`express` above; `fastify` or `koa` for the
examples below).

### 2. Integrate (Express)

```javascript
const express = require('express');
const { createExpressRouter } = require('@ggaiteam/node-debug-agent');

const app = express();
app.use(express.json());

// One line to integrate. The router already carries the /agent prefix - do not mount it under a path.
app.use(createExpressRouter());

app.listen(3000);
```

Other frameworks use the matching factory from the same package (none needs an extra path prefix):

```javascript
// Fastify
const fastify = require('fastify')();
fastify.register(require('@ggaiteam/node-debug-agent').createFastifyPlugin()); // carries /agent itself
fastify.listen({ port: 3000 });
```

```javascript
// Koa
const Koa = require('koa');
const app = new Koa();
app.use(require('@ggaiteam/node-debug-agent').createKoaMiddleware()); // reads the JSON body itself; a body parser is optional
app.listen(3000);
```

```javascript
// Raw node:http
const http = require('node:http');
const handler = require('@ggaiteam/node-debug-agent').createHttpHandler();
// Resolves true when the agent answered, false when your application must respond.
http.createServer((req, res) => {
  handler(req, res).then((handled) => {
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
}).listen(3000);
```

Each factory accepts an optional `AgentConfig`, for example `createExpressRouter({ enabled: false })`.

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

- **Streaming AI responses** with real-time tool call badges (pending / success / error; collapses beyond two rows into `+N` with tap-to-expand), a 15 s SSE heartbeat, and **Stop generating** (button or `Esc`) that keeps the partial reply and stops server-side work at the next checkpoint with paired history
- **Context compression** — automatically summarizes old conversation when token limit is approached
- **Dark-themed chat UI** with full markdown rendering (tables, code blocks, lists), zero-dependency syntax highlighting (JSON, SQL, shell, logs), and mobile layout (safe areas, on-screen keyboard scroll, 44x44 touch targets, sideways-scrolling code blocks)
- **Max tool rounds** (25) with forced final summary when limit is reached
- **115 diagnostic tools** across **42 inspectors** (111 read-only by default; mutating tools need `DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true`)
- **Metric history and trends** — a flight recorder samples the process every 10 s (2 h kept) so the agent can answer "is it growing?"
- Zero external dependencies (no Datadog, no Grafana, no APM)

## Inspectors & Tools (115)

### Runtime Inspector
| Tool | Description |
|------|-------------|
| `get_heap_stats` | v8.getHeapStatistics() — total/used/available heap |
| `get_gc_stats` | Garbage collector statistics since the agent loaded: collections and pause time in total and per GC kind, and the live heap size |
| `trigger_gc` | Trigger garbage collection and show before/after comparison *(mutating: hidden unless `DEBUG_AGENT_ALLOW_MUTATING_TOOLS=true`)* |
| `get_system_info` | Hostname, load average, CPU cores |
| `get_v8_flags` | Get V8 engine flags and Harmony features status |

### V8 Heap Inspector
| Tool | Description |
|------|-------------|
| `get_heap_space_stats` | v8.getHeapSpaceStatistics() — per-space breakdown |
| `get_heap_code_stats` | v8.getHeapCodeStatistics() — code and bytecode stats |
| `get_heap_snapshot_stats` | Get detailed V8 heap statistics: total, used, free, external memory, and V8 internal counts |
| `get_alloc_profile` | Where the process allocates: samples allocations for a `duration_seconds` window (1-30, default 5; `limit` sites) with V8's sampling heap profiler and lists the sites (`function`, `file`, `line`) with the most bytes; sampled estimates, `since` the window opened; one profile at a time (answers `available: false` while a CPU profile runs) |

### Active Handles Inspector
| Tool | Description |
|------|-------------|
| `get_active_handles` | List active libuv handles (timers, sockets, servers) |
| `get_libuv_active_requests` | List active libuv requests (pending I/O operations). Renamed from `get_active_requests`, which now means HTTP requests in flight (HTTP Tracker Inspector) |
| `get_handle_summary` | Count handles by type |

### Process Inspector
| Tool | Description |
|------|-------------|
| `get_process_info` | PID, platform, arch, Node version, uptime |
| `get_resource_usage` | process.resourceUsage() details |
| `get_event_loop_lag` | Event loop lag via perf_hooks |
| `get_warnings` | Runtime warnings captured since the agent loaded (`process.on('warning')`, 200-entry ring): deprecations, experimental use; newest last, `limit` (1-200, default 50) and `category` (substring, case-insensitive); per warning `message`, `category`, `file`, `line`, `timestamp`; `node.kinds`, `node.buffer_capacity`, `node.settings` (`noDeprecation`, `throwDeprecation`, `traceDeprecation`) |

### Modules Inspector
| Tool | Description |
|------|-------------|
| `get_loaded_modules` | List loaded modules from require.cache |
| `get_module_count` | Total loaded module count |

### Database Inspector
| Tool | Description |
|------|-------------|
| `get_db_pool_status` | Connection pool stats (pg, mysql2, mongodb) |

### Framework Inspector
| Tool | Description |
|------|-------------|
| `get_routes` | Registered Express routes (`framework`: express; another name answers with a message), from apps registered with `registerExpressApp` and apps found in require.cache: per route `framework`, `path`, `methods`, `name`; Fastify routes are `get_fastify_routes` |
| `get_middleware` | List middleware stack |
| `get_installed_packages` | List installed npm packages from package.json |
| `get_environment_variables` | List environment variables (potential secrets masked) |

### HTTP Tracker Inspector
| Tool | Description |
|------|-------------|
| `get_recent_requests` | Recent HTTP requests ring buffer |
| `get_slow_requests` | Slowest requests by duration |
| `get_error_requests` | Error requests (4xx/5xx) |
| `get_request_stats` | P50/P95/P99 latency, error rate |
| `get_active_requests` | HTTP requests in flight right now, oldest first, with age; only requests wrapped with `beginRequest` are tracked. Long-lived entries point at stuck handlers or slow downstream calls |

The tools above only see a request once it finishes. To see what is still in
flight (and for how long), wrap your handlers with the begin API; the returned
callback records the request with its real duration and removes it from the
in-flight list, even if it is called more than once:

```javascript
const { beginRequest, recordRequest } = require('@ggaiteam/node-debug-agent');

app.use((req, res, next) => {
  const end = beginRequest(req.method, req.path, req.ip);
  res.on('finish', () => end(res.statusCode));
  next();
});

// Without in-flight tracking, report a finished request directly:
// recordRequest('GET', '/orders', 200, 12.5, req.ip);
```

### System Inspector
| Tool | Description |
|------|-------------|
| `get_disk_usage` | Disk usage for working directory |
| `get_cpu_info` | Get CPU information: cores, model, load average |
| `get_uptime` | Process uptime and Node.js version |

### Redis Inspector
| Tool | Description |
|------|-------------|
| `get_redis_info` | Redis server info: memory, connected clients, role |
| `get_redis_pool_stats` | Get Redis connection pool/client stats for all registered ioredis or node-redis clients (connection name, host, port, status) |
| `get_redis_latency` | Measure Redis PING latency per registered client (`client_name`, `samples` 1-50, default 10): samples, successful/failed pings, min/avg/max/P50 in milliseconds, budget flag, and a message when nothing is registered |
| `get_redis_db_size` | Execute the Redis DBSIZE command to get the total number of keys in the current database |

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
| `get_mongoose_connections` | List Mongoose connection states (readyState, host, port, db name) for all connections |

### BullMQ Inspector
| Tool | Description |
|------|-------------|
| `get_bull_queues` | List registered Bull/BullMQ queues with job counts (active, completed, delayed, failed, pending/waiting) |
| `get_bull_queue_stats` | Get per-queue throughput metrics for Bull/BullMQ queues (processed, failed totals, throughput, rates) |

### Cluster Inspector
| Tool | Description |
|------|-------------|
| `get_cluster_info` | Get Node.js cluster module information: isMaster/isPrimary, worker count, worker IDs, and per-worker status |
| `get_worker_threads` | List Node.js worker_threads status: active worker threads, their thread IDs, resource limits, and message ports |
| `get_thread_summary` | Threads of the process: OS thread count (Linux only, else null), the main thread, worker_threads Workers and cluster workers with their ids; states, daemon count and peak are null in Node; libuv threadpool size and active requests under `node` |

### Logging Inspector
| Tool | Description |
|------|-------------|
| `get_log_buffer` | Recent log entries from the built-in ring buffer (console capture), newest first; filters `limit` (1-200, default 20), `level` (lowest level returned), `source`, `contains`, `since_seconds` echoed under `filters`; entries carry RFC 3339 `timestamp`, `level`, `source`, `message`, `exception` |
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

### Network Inspector
Answers "what are the defaults of the default outbound HTTP client, and can a hung
downstream hang this process?" and "how does this process resolve names?".
Both tools are read-only: `get_http_client_config` reads configuration only (no
network I/O) and `get_dns_info` performs a DNS lookup only (no connection).

| Tool | Description |
|------|-------------|
| `get_http_client_config` | Effective defaults of the default outbound HTTP client: `http.globalAgent` / `https.globalAgent` used by `http.request` (keep-alive, pool limits, socket timeout), proxy mode (`NODE_USE_ENV_PROXY`), TLS minimum version and `NODE_TLS_REJECT_UNAUTHORIZED=0`, plus the documented `fetch()` (undici) timeouts in notes. Same output keys as the other agents; warns about missing overall/connect/response timeouts and disabled TLS verification, and notes an unbounded connection pool |
| `get_dns_info` | DNS lookup only (no connection): resolved IPs, resolution time, nameservers, search domains and `ndots`/options from `/etc/resolv.conf`, `dns.getServers()` and the default result order. Warns about slow resolution (> 500 ms) and Kubernetes-style `ndots` with several search domains |

### File Descriptor Inspector
| Tool | Description |
|------|-------------|
| `get_fd_info` | Open file descriptor count and system limits (RLIMIT_NOFILE) |

### Metrics Inspector
| Tool | Description |
|------|-------------|
| `get_registered_metrics` | List registered Prometheus metrics from prom-client |
| `get_metric_value` | Get the value of a specific registered Prometheus metric by name |

### Metric History Inspector (flight recorder)

The agent samples its own process every `DEBUG_AGENT_METRICS_INTERVAL_SECONDS`
(default 10 s) and keeps the last 720 samples (2 hours at the default;
`retention_minutes = interval * 720 / 60`), so the model can answer "is it
growing", "when did it start" and "is it getting worse" instead of only "how is
it right now". Sampling starts with the mount and takes its first sample at
once. It only observes: one unref'd timer (it never keeps the process alive), a
fixed-size buffer, no child process on a timer, and a failed sample is dropped.

| Tool | Description |
|------|-------------|
| `get_metric_trends` | Trends of every sampled metric over a window (default 10 min): current, min, max, average, change percent and `rising` / `falling` / `flat` (10% threshold), most changed first. Start here |
| `get_metric_history` | Time series of one metric over a window (`metric`, `last_minutes`, `max_points`): points oldest first, averaged into at most 300 buckets, with a summary and trend |

| Metric | Kind | Meaning on Node.js |
|--------|------|-------------------|
| `rss_bytes`, `heap_used_bytes` | gauge | `process.memoryUsage()`: resident set size and bytes of allocated heap objects |
| `cpu_percent` | per interval | CPU time (`process.cpuUsage()`, user+system) as a percent of one core; 100 = one full core, can exceed 100 |
| `thread_count`, `open_fds` | gauge | OS threads (`/proc/self/task` on Linux; `null` elsewhere) and open file descriptors (`/proc/self/fd` on Linux, `/dev/fd` on macOS; `null` on Windows) - read through the filesystem, never with a child process |
| `active_requests` | gauge | Requests in flight (only those wrapped with `beginRequest`) |
| `request_rate`, `request_latency_ms` | per interval | Requests recorded by the tracker (`recordRequest` / `beginRequest`) per second, and their average duration (`null` when none completed) |
| `response_4xx_rate`, `response_5xx_rate`, `error_rate` | per interval | 4xx / 5xx responses and errors captured by the error recorder (uncaught exceptions, unhandled rejections, `captureError`) per second |
| `gc_pause_ms`, `gc_count` | per interval / gauge | GC pause time in the interval and GC cycles completed since mount, from a `PerformanceObserver` on `gc` entries (`gc_pause_ms` is `null` on a runtime whose entries carry no `duration`) |
| `event_loop_lag_ms`, `active_handles` | gauge | Worst event-loop delay since the previous sample (timer lateness, `perf_hooks.monitorEventLoopDelay`) and active libuv handles |

A metric the platform cannot provide is reported as `null` and listed under
`unavailable_metrics`. The trend compares the mean of the first third of the
window with the mean of the last third (with fewer than three values, the first
and the last value): `rising` or `falling` once they differ by 10% or more,
`flat` otherwise, `unknown` without a value; a metric rising from zero is
`rising` with `change_percent: null` and the note "was zero at the start of the
window". Both tools add the same notes: fewer than three samples in the window
(`only N sample(s) in the window: trends become meaningful after a few
minutes`), a history younger than two minutes (`history covers only N s since
the agent was mounted: start-up effects can dominate trends`), and - history
only - a window without a value (`no value in the window: <description>`).
`DEBUG_AGENT_METRICS_INTERVAL_SECONDS=0` turns the recorder off (both tools then
answer with an error naming the variable); any other value outside 1..3600
falls back to 10.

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

### Deadlock & Lock Contention Inspector
| Tool | Description |
|------|-------------|
| `get_lock_contention` | Mutex/RWLock contention stats (wait time, hold time, acquisition count) |
| `get_event_loop_blocked` | Measure event loop blocking using perf_hooks monitorEventLoopDelay. Shows min/max/mean/p99 blocking time in milliseconds. Flags as "blocked" if p99 > 100ms. |
| `get_event_loop_utilization` | Event loop utilization (`perf_hooks` eventLoopUtilization) over the window since the previous call (`utilization`, `active_ms`, `idle_ms`, `window_seconds`; the first call: since the agent loaded) and since the agent loaded (`since_load`); says what was measured and since when |
| `get_blocked_operations` | Detect synchronous operations that block the event loop. Tracks sync I/O, long-running CPU tasks, and timer delays. Reports recent blocking events and sync I/O detection. |
| `detect_deadlock` | Circular-wait check over the locks registered with `registerLock`: pending acquisitions per lock, a risk level and a recommendation; `unavailable` when nothing is registered (Node has no runtime lock graph, so no cycle is ever invented) |

### Database Migration Inspector
| Tool | Description |
|------|-------------|
| `get_migration_status` | Current schema version, applied count, last migration applied |
| `get_pending_migrations` | Migrations not yet applied (version, description, dependencies) |
| `get_migration_history` | Applied migration history (version, applied_at, duration_ms) |

### Resource Limits Inspector
Answers "is this process starved?" - the first thing to check for latency in Kubernetes.

| Tool | Description |
|------|-------------|
| `get_resource_limits` | CPU/memory/pids limits of this process's cgroup (container quota), CPU throttling, OOM kills, pressure stall info and the open-files rlimit, with headroom warnings |
| `get_tcp_connection_states` | TCP sockets of the host by state (ESTABLISHED, CLOSE_WAIT, TIME_WAIT, ...) and the busiest remote endpoints; CLOSE_WAIT growth signals a connection leak |

Both tools are read-only and never guess: outside a Linux cgroup (v1 or v2),
`get_resource_limits` returns `available: false` with a `reason` and null
fields. Node has no rlimit API, so `rlimits.open_files_soft` /
`open_files_hard` are `null` (`get_fd_info` reports the soft/hard limits).
TCP states come from `/proc/net/tcp` and `/proc/net/tcp6` on Linux and from a
fixed `netstat -an -p tcp` (2 s timeout) on macOS/Windows; when that returns no
sockets the tool reports `available: false` with a reason instead of "0
connections".

### Configuration Inspector
| Tool | Description |
|------|-------------|
| `get_config_snapshot` | All registered config values (sensitive keys masked) |
| `get_config_sources` | Where every key of every registered configuration comes from (`config_name`): `configs` as name -> key -> `env` / `file` / `default` / `override`, `count`, plus the env inference for configs without registered provenance |
| `get_env_vars` | Get process.env environment variables with optional prefix filter. Sensitive keys and secret value patterns are automatically masked as `"[REDACTED]"`. |

### Feature Flags Inspector
| Tool | Description |
|------|-------------|
| `get_feature_flags` | List all registered feature flags with current state |
| `evaluate_flag` | Evaluate a feature flag for a specific user/context. If the flag has a registered evaluator function, it will be called with the context. Otherwise returns the registered state. |

### Endpoint Testing Inspector
| Tool | Description |
|------|-------------|
| `test_endpoint` | Make an HTTP request to own app, return full response (status, headers, body). Only loopback / allowlisted hosts; non-GET/HEAD/OPTIONS needs `DEBUG_AGENT_ALLOW_MUTATING_TOOLS` |
| `batch_test_endpoints` | Test multiple endpoints in one call with aggregated results |
| `get_endpoint_coverage` | Compare registered routes vs tested endpoints (coverage report) |

### Connection Pool Inspector
| Tool | Description |
|------|-------------|
| `get_pool_details` | Detailed DB pool stats (pool size, active, idle, waiting, max) |
| `detect_pool_leaks` | Heuristic leak check per registered pool (`pool_name`, `threshold_seconds` default 30): issues, a risk level (`none`/`low`/`elevated`/`high`) and pool stats; `long_held_connections` is null in Node (no checkout-time instrumentation) |
| `get_pool_wait_stats` | Connection acquire wait stats per registered pool (`pool_name`): samples, wait count, avg/min/max, P95 (null under 20 samples), threads waiting, plus Node's P50/P90/P99 and a live acquire timing |

### CPU Profiler Inspector
| Tool | Description |
|------|-------------|
| `start_cpu_profile` | Start CPU sampling of the main thread in the background and return at once (`duration_seconds` 1-120, default 10): `status` `started` / `already_running` / `error`, `active`, `started_at`; the profile stops by itself or with `stop_cpu_profile`; `node.coverage` says that worker_threads Workers are not sampled (own isolate, no inspector Target domain) |
| `stop_cpu_profile` | Stop the background profile, or read the one that finished by itself: `status` `stopped` / `completed` / `not_running`, `elapsed_seconds`, `total_samples`, `top_functions` (20 entries: `function`, `file`, `line`, `self_ms`, `total_ms`, `samples`, `calls`) plus `total_nodes` and `profiled_functions` |
| `get_top_functions` | Top functions of the last CPU profile (`limit` 1-200 default 20; `sort_by` `self`, `total`, `samples` or `calls`, default `total`): `count`, `sort_by`, `functions` |

### Memory Leak Detector Inspector
| Tool | Description |
|------|-------------|
| `take_heap_snapshot` | Capture a V8 heap snapshot for leak analysis |
| `compare_heap_snapshots` | Compare two heap snapshots to identify object growth |
| `get_leak_candidates` | Identify objects likely to be memory leaks |

### Deployment/Build Info Inspector
| Tool | Description |
|------|-------------|
| `get_build_info` | Build version, commit hash, and package metadata |
| `get_deployment_info` | Deployment environment, container, and orchestration metadata |
| `get_runtime_version` | Node.js/V8 runtime version and feature flags |

### Snapshot & Diff Inspector
| Tool | Description |
|------|-------------|
| `take_snapshot` | Capture a runtime state snapshot |
| `compare_snapshots` | Compare two snapshots to identify state changes |
| `list_snapshots` | List all saved snapshots with timestamps |

### Service Registry Inspector
| Tool | Description |
|------|-------------|
| `get_registered_services` | List all registered application services |
| `service_dependencies` | Show loaded modules from require.cache filtered to project modules (excludes node_modules internals). Useful for understanding the dependency graph. |

### Error Tracking Inspector
| Tool | Description |
|------|-------------|
| `get_recent_errors` | List recent uncaught exceptions and errors captured via process.on(uncaughtException), process.on(unhandledRejection), and Express error middleware. Shows timestamp, message, source, and stack trace. |
| `get_error_stats` | Compute error statistics: total count, rate per minute, top error types, and breakdown by source. |
| `get_error_patterns` | Group captured errors into patterns by message and stack signature. Shows recurring error patterns with occurrence counts and first/last seen timestamps. |

### Health Inspector
| Tool | Description |
|------|-------------|
| `get_health_status` | Run all registered health checks and return aggregate status (UP/DOWN per component). Reports overall status and individual component health. |
| `get_health_detail` | Run one registered health check by name: `status` (`UP` / `DOWN` / `DEGRADED`; other status text stays under `node.raw_status`), `latency_ms`, `details`, `timestamp`; `available` lists the registered checks when the name is not one of them |
| `register_health_check` | Register a custom health check at runtime. The check function should return { status: "up"\|"down", detail?: any }. NOTE: This tool registers a health check identified by its name; call get_health_status to execute it *(mutating, off by default: it adds a check that every later get_health_status runs)* |

### Scheduler Inspector
| Tool | Description |
|------|-------------|
| `get_scheduled_jobs` | List registered cron/scheduled jobs from node-cron, node-schedule, or custom timers. Shows schedule, run count, last/next run, and status. |
| `get_job_history` | Recent runs of scheduled jobs (`job_name`, `limit` 1-500 default 50): runs, successes, failures, average duration, last run and status, newest history entries (`started_at`, `duration_ms`, `status`, `error`); `available` lists the registered jobs when the name is not one of them |

### Security Inspector
| Tool | Description |
|------|-------------|
| `get_auth_config` | List registered authentication configurations (passport strategies, JWT config, session settings). Also auto-discovers passport strategies from require.cache. |
| `get_cors_config` | CORS policy in effect: a policy registered with `registerCorsConfig(name, cfg)`, a `cors` middleware in a registered Express app (recognised by name, options not exposed), else the agent's own policy; the agent's policy is always under `node.agent_cors` |
| `get_active_sessions` | List active sessions from registered session stores (`store_name`; express-session, cookie-session): per store `name`, `active_count`, `sessions` (hashed session ID: first 8 hex chars of SHA-256, user, creation, expiry) or `error`, `total_sessions`, and a message when nothing is registered |
| `get_api_keys` | List registered API keys (masked as `"[REDACTED]"`) for debugging auth issues. |

### WebSocket Inspector
| Tool | Description |
|------|-------------|
| `get_ws_connections` | List active WebSocket connections from ws library or Socket.IO servers. Shows connection ID, remote address, uptime, and message counts. |
| `get_ws_stats` | Get WebSocket statistics: total connections ever, active connections now, and total messages sent/received across all registered servers. |
| `get_ws_rooms` | List Socket.IO rooms with member counts. Only applicable when Socket.IO is used. |

## Custom Tools

```javascript
const { debugTool } = require('@ggaiteam/node-debug-agent');

// debugTool(name, description, params)(handler); debugMutatingTool for tools with side effects
debugTool('check_redis', 'Check Redis connection', {})(
    async () => ({ connected: true })
);
```

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `LLM_BASE_URL` | `https://open.bigmodel.cn/api/coding/paas/v4` | LLM endpoint |
| `LLM_API_KEY` | (required) | API key |
| `LLM_MODEL` | `glm-5.2` | Model name |
| `DEBUG_AGENT_ENABLED` | `true` | Set `false` to make every `/agent` route answer 404 (read once at start-up: a hard-off that no runtime switch can undo) |
| `DEBUG_AGENT_RUNTIME_TOGGLE` | `false` | Opt into the runtime switch: `setEnabled()` and the switch file can close and open the agent while the process runs; without it `setEnabled()` is a no-op |
| `DEBUG_AGENT_ENABLED_FILE` | *(empty = no file)* | Switch file polled once a second (`true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`, `enabled`/`disabled`); decides the initial state, a missing or unparsable file keeps the last state |
| `DEBUG_AGENT_BASE_PATH` | `/agent` | Mount path |
| `DEBUG_AGENT_API_KEY` | *(empty = no auth)* | When set, the UI and all `/agent/api/*` require this key |
| `DEBUG_AGENT_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin`; with an API key set, `*` means same-origin only |
| `DEBUG_AGENT_MAX_SESSIONS` | `200` | In-memory session cap (least-recently-active evicted first) |
| `DEBUG_AGENT_SESSION_TTL_SECONDS` | `3600` | Drop a session's history after this much inactivity |
| `DEBUG_AGENT_MAX_HISTORY` | `100` | Stored messages per session (oldest whole rounds dropped) |
| `DEBUG_AGENT_MAX_BODY_BYTES` | `1048576` | Request body limit for POST endpoints (413 beyond) |
| `DEBUG_AGENT_RATE_LIMIT` | `60` | `POST /agent/api/chat` requests per client IP per minute (429 beyond) |
| `DEBUG_AGENT_TRUSTED_PROXIES` | *(empty)* | Comma-separated proxy IPs or CIDRs (e.g. `203.0.113.0/24, 2001:db8::/48`) allowed to supply `X-Forwarded-For`. Loopback (`127.0.0.0/8`, `::1`) and private/link-local ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `fe80::/10`) are trusted by default. When deployed behind a public reverse proxy, you must add the proxy's IP/CIDR here, otherwise all clients are counted as the same address and share one rate-limit budget |
| `DEBUG_AGENT_ALLOW_MUTATING_TOOLS` | `false` | Opt in to tools with side effects: `trigger_gc`, `set_log_level`, `clear_cache`, `register_health_check`, and non-GET/HEAD/OPTIONS requests through `test_endpoint` / `batch_test_endpoints` |
| `DEBUG_AGENT_ENDPOINT_ALLOWED_HOSTS` | *(empty)* | Comma-separated extra hosts `test_endpoint` / `batch_test_endpoints` may target with an absolute URL (exact host match, case-insensitive). Loopback is always allowed |
| `DEBUG_AGENT_TOOL_TIMEOUT_SECONDS` | `30` | Default per-tool execution timeout backstop in seconds (timed-out calls return `{"error": "tool '<name>' timed out after <N> seconds"}`; heavy tools such as `take_heap_snapshot` declare a `120` s limit) |
| `DEBUG_AGENT_TOOL_RESULT_MAX_CHARS` | `12000` | Budget in characters for the string written into a tool message (unset, empty or not an integer -> `12000`; integers clamped to `1000..100000`). Results within budget are returned untouched; larger ones are trimmed by shape (arrays, long strings, depth) instead of being cut mid-JSON, and carry `"truncated": true` |
| `DEBUG_AGENT_METRICS_INTERVAL_SECONDS` | `10` | Seconds between flight-recorder samples (720 kept = 2 h at the default); `0` disables `get_metric_trends` / `get_metric_history`, any other value outside 1..3600 falls back to 10 |

The same settings can be passed programmatically (`camelCase`) to any of the
integration entry points — the key is never serialized with the config object:

```javascript
app.use(createExpressRouter({
  enabled: true,
  apiKey: process.env.DEBUG_AGENT_API_KEY,   // '' = no auth
  corsOrigin: '*',                            // '*' + apiKey = same-origin only
  maxSessions: 200, sessionTtlSeconds: 3600, maxHistoryMessages: 100,
  maxBodyBytes: 1048576, rateLimitPerMinute: 60,
  trustedProxies: process.env.DEBUG_AGENT_TRUSTED_PROXIES, // extra proxy IPs/CIDRs
  toolTimeoutSeconds: 30,                     // per-tool timeout backstop in seconds
  toolResultMaxChars: 12000,                  // budget for a tool-result string
  allowMutatingTools: false,                  // opt in to tools that change state
  llm: { maxToolRounds: 25, contextWindowTokens: 100000 }, // programmatic only: no environment variable for these
}));
```

The LLM settings that have no environment variable are the `llm` fields above:
`maxToolRounds` (default `25`, the tool-calling round limit) and
`contextWindowTokens` (default `100000`, the window the context compressor
budgets for), next to `maxTokens` (`4096`) and `timeoutSeconds` (`120`).

### Troubleshooting is read-only by default

Only read-only tools are offered to the model. Mutating tools (`trigger_gc`,
`set_log_level`, `clear_cache`, `register_health_check`) are hidden from the tool list and `/agent/api/tools`,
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

> **Upgrade note (0.9.2):** requiring the package no longer swallows uncaught
errors. `get_recent_errors` still records them, but a process that would crash
under Node's default behaviour crashes again (exit code 1) unless your application
registers its own `uncaughtException` / `unhandledRejection` handler. SSE frames
now end with the blank line the spec asks for, which some strict clients expect.

### Switching the agent on and off at runtime

`DEBUG_AGENT_ENABLED` is read once, at start-up. To switch a running process, opt in explicitly:

```bash
export DEBUG_AGENT_RUNTIME_TOGGLE=true
export DEBUG_AGENT_ENABLED_FILE=/etc/myapp/debug-agent.enabled   # optional
```

With the opt-in the agent has a process-wide on/off gate with two sources:

- **Switch file** - polled once a second. Content is `true`/`false` (also `1`/`0`,
  `yes`/`no`, `on`/`off`, `enabled`/`disabled`, trimmed and case-insensitive); a missing or
  unparsable file keeps the last state. The file also decides the initial state, so create it
  with `false` before starting to start switched off. In a container, mount it from a ConfigMap
  or run `kubectl exec <pod> -- sh -c 'echo false > /etc/myapp/debug-agent.enabled'`.
- **From the application** - `setEnabled(false)` / `isEnabled()`, exported from the package
  root. `setEnabled` returns whether it had an effect (`false` without the opt-in or for a
  hard-off agent); the result stays until the file content changes. Use it to wire the switch to
  your own admin UI or config centre - authentication is then the host's job.

The same two settings can be passed programmatically as `runtimeToggle` and `enabledFile`.
Like the other hardening settings they are applied by the first mount in the process: a later
mount changes nothing about the switch.

While the agent is switched off every `/agent` route answers 404 - before CORS, auth and
rate limiting, so nothing of the agent is visible - and the flight recorder pauses (its
history is kept for when the agent is switched back on). A request that already passed the
gate, such as a streaming answer, finishes. Sessions, history and the ring buffers are kept.

The 404 comes from the host framework, exactly as if the agent were not mounted: the raw HTTP
handler resolves `false`, the Express router calls `next('router')` (mount it with
`app.use(router)`, as shown above, so the rest of your stack answers), the Fastify plugin calls
`reply.callNotFound()` (your `setNotFoundHandler` answers) and the Koa middleware calls
`next()`. Requests outside `/agent` are never touched.

`DEBUG_AGENT_ENABLED=false` stays a hard-off: nothing is created and `setEnabled(true)`
returns `false`. Without `DEBUG_AGENT_RUNTIME_TOGGLE` the switch is inert as well
(`setEnabled` returns `false` and changes nothing). There is deliberately no HTTP endpoint
for the switch: a switched-off agent must offer nothing to probe.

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
explicit origin. `POST /api/chat` is rate-limited per client IP: forwarding
headers are only trusted when the direct peer is loopback, private/link-local,
or listed in `DEBUG_AGENT_TRUSTED_PROXIES`, and `X-Forwarded-For` is walked from
right to left (skipping trusted proxies). If you deploy behind a public reverse
proxy (CDN, cloud load balancer with a public source IP), you must add the
proxy's CIDR/IP to `DEBUG_AGENT_TRUSTED_PROXIES`; otherwise `X-Forwarded-For` is
ignored and all clients are counted as the same address and share one rate-limit
budget.
Oversized request bodies answer `413`, malformed JSON `400`; the agent is never
mounted at all when `DEBUG_AGENT_ENABLED=false`. All of this is enforced the same
way by the Express router, Fastify plugin, raw HTTP handler and Koa middleware.

### Tool timeouts and concurrency

Every tool execution runs under a registry-wide timeout backstop
(`DEBUG_AGENT_TOOL_TIMEOUT_SECONDS`, default `30` s; `take_heap_snapshot`
declares a `120` s limit). An `AbortSignal` is passed as the second argument to
tool handlers; even if a tool ignores the signal, the registry returns
`{"error": "tool '<name>' timed out after <N> seconds"}` without holding up the
turn, and bounds stuck worker slots (max `32`, rejecting new calls with a clear
error while saturated and reclaiming abandoned slots after a bounded grace
window).

- **Per-tool I/O and callback limits**: `get_dns_info` 5 s; `test_endpoint`
  10 s per request; `batch_test_endpoints` max `20` tests and `25` s total
  budget; `get_redis_info` / `get_redis_db_size` 5 s; `get_redis_latency` 2 s
  per PING and 10 s total budget; `get_bull_queues` / `get_bull_queue_stats`
  5 s; `get_health_status` / `get_health_detail` and migration provider
  callbacks 5 s each; `get_tcp_connection_states` netstat 2 s; `get_fd_info`
  `ulimit` 2 s.
- **Clamped parameters and cooldowns**: `get_event_loop_blocked` `duration` is
  clamped to `0-5000` ms; `start_cpu_profile` `duration_seconds` is clamped to
  `1-120` s (default `10`); `get_redis_latency` `samples` is clamped to `1-50`
  (default `10`); `batch_test_endpoints` caps batches at `20` items;
  `trigger_gc` and `take_heap_snapshot` enforce a `10` s cooldown between runs
  (and `take_heap_snapshot` keeps at most `50` stored snapshots).
- **Concurrency**: when the model requests several tool calls in one turn,
  contiguous read-only calls run concurrently (max `4` in flight) and results
  are returned in exact call order; mutating calls (including non-GET/HEAD/OPTIONS
  `test_endpoint` / `batch_test_endpoints` calls) run strictly serially.

### Tool result budget

The string the engine writes into a tool message is limited to
`DEBUG_AGENT_TOOL_RESULT_MAX_CHARS` characters (default `12000`, clamped to
`1000..100000`; a value that is unset, empty or not an integer - floats included
- falls back to `12000`). This replaces the old hard cut that could hand the
model half a JSON document. The budget applies to the final string after
redaction and is counted in characters, not bytes, so Chinese text is not
penalised. Every path that writes a tool result goes through it, including the
concurrent read-only path.

- **Within budget: untouched.** The result is the exact serialized string, with
  no keys added. A 2 KB list of 60 short items stays complete.
- **Over budget: trimmed by shape**, in rounds that keep `20`, then `10`, `5`, `2`
  array items, each round starting from the original result; the first round
  that fits wins. In a round, at every level: an array with more than `50` items
  keeps the first K and its object gets a sibling `<field>_truncated` with the
  number of omitted items; a string value longer than `2000` characters keeps
  its first `2000` characters followed by `… [truncated, total N chars]`; any
  container at level `7` or deeper becomes `[object, depth limit]`. Keys are
  never trimmed, numbers keep their exact digits, and the tool's result object
  is never modified.
- **Top-level shapes**: a trimmed object carries `"truncated": true`; a trimmed
  top-level array becomes `{"items": [...], "items_truncated": N, "truncated": true}`
  (`items_truncated` is omitted when no item was dropped); a trimmed top-level
  string becomes `{"result": "first 2000 chars… [truncated, total N chars]", "truncated": true}`.
- **Fallback**: when even the `2`-item round does not fit, the result is
  `{"error": "result too large", "chars": N, "preview": "..."}` - the first
  `2000` characters of the original plus `…` (or `budget - 400` characters when
  the budget is below `2400`) - so a half JSON document is never emitted.

Non-ASCII characters are never escaped into `\uXXXX`, and a cut never splits a
surrogate pair.

## Run the Demo

The demo lives in this repository (the npm package ships `src` only, so it is not inside an installed `node_modules/@ggaiteam/node-debug-agent`): clone the repository and run the commands below from its root. It uses **Express** + **ioredis** + **better-sqlite3** + **BullMQ**. Start Redis with Docker Compose first:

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
