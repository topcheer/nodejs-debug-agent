'use strict';

/**
 * Builds the system prompt dynamically from registered tools.
 *
 * Instead of hardcoding tool descriptions, this reads all registered tools
 * from the ToolRegistry and groups them by category for the LLM —
 * exactly matching the Spring agent's SystemPromptBuilder.
 */

const CATEGORY_MAP = {
  // Runtime / V8
  heap:           'Memory & GC',
  gc:             'Memory & GC',
  trigger:        'Memory & GC',
  v8:             'V8 Engine',
  // Process & Handles
  process:        'Process Info',
  active:         'Active Handles',
  event:          'Event Loop',
  resource:       'Process Info',
  // System
  system:         'System Info',
  cpu:            'System Info',
  disk:           'System Info',
  uptime:         'System Info',
  // Modules
  module:         'Module Info',
  loaded:         'Module Info',
  require:        'Module Info',
  // Framework
  routes:         'Framework',
  middleware:     'Framework',
  installed:      'Dependencies',
  environment:    'Environment & Config',
  // HTTP
  recent:         'HTTP Requests',
  slow:           'HTTP Requests',
  error:          'HTTP Requests',
  request:        'HTTP Requests',
  http:           'HTTP Requests',
  // Database
  db:             'Database',
  sql:            'Database',
  // Profiling
  start:          'Profiling',
  stop:           'Profiling',
  top:            'Profiling',
  // Memory & Snapshots
  take:           'Memory & Snapshots',
  compare:        'Memory & Snapshots',
  list:           'Memory & Snapshots',
  // Health & Security
  health:         'Health Checks',
  auth:           'Security',
  cors:           'Security',
  // Error Tracking
  recent_errors:  'Error Tracking',
  // Network
  outbound:       'Network & HTTP',
  http_client:    'Network & HTTP',
  dns:            'Network & HTTP',
  ws:             'WebSocket',
  // Cache
  cache:          'Cache',
  // Configuration
  config:         'Configuration',
  env:            'Configuration',
  // Feature Flags
  feature:        'Feature Flags',
  evaluate:       'Feature Flags',
  flag:           'Feature Flags',
  // Endpoints
  test:           'Endpoint Testing',
  batch:          'Endpoint Testing',
  endpoint:       'Endpoint Testing',
  // Pool & Resources
  pool:           'Connection Pool',
  fd:             'File Descriptors',
  handle:         'File Descriptors',
  // Metrics
  metric:         'Metrics',
  counter:        'Metrics',
  // Migration
  migration:      'Database Migration',
  pending:        'Database Migration',
  // Build & Deployment
  build:          'Build & Deployment',
  deployment:     'Build & Deployment',
  get_runtime:    'Build & Deployment',
  // Services
  registered:     'Service Registry',
  service:        'Service Registry',
  // Threads & Locks
  thread:         'Threads & Locks',
  lock:           'Threads & Locks',
  async:          'Threads & Locks',
  // Cluster
  cluster:        'Cluster',
  worker:         'Cluster',
  // Logging
  log:            'Logging',
  // Redis
  redis:          'Redis',
  // Queue
  bull:           'Job Queue',
  queue:          'Job Queue',
  job:            'Job Queue',
  scheduled:      'Job Queue',
  // Streams & Sockets
  socket:         'Network & I/O',
  stream:         'Network & I/O',
  perf:           'Performance',
  // Mongoose
  mongoose:       'Database',
  // Fastify
  fastify:        'Framework',
  plugins:        'Framework',
  // Leak
  leak:           'Memory & Snapshots',
};

class SystemPromptBuilder {
  constructor(toolRegistry) {
    this.registry = toolRegistry;
    this._cachedSchemas = null;
    this._cachedPrompt = null;
  }

  build() {
    const schemas = this.registry.allSchemas();
    if (this._cachedPrompt !== null && this._cachedSchemas === schemas) {
      return this._cachedPrompt;
    }

    const categories = this._collectCategories(schemas);

    let sb = '';
    sb += 'You are an expert Node.js runtime debugging assistant.\n';
    sb += 'You are running INSIDE the developer\'s Node.js application and have direct access\n';
    sb += 'to its runtime state through diagnostic tools.\n\n';
    sb += '## Your Capabilities\n';
    if (categories.length > 0) {
      sb += 'You have diagnostic tools provided in the tool definitions covering these categories: ';
      sb += categories.join(', ');
      sb += '.\n';
      sb += 'Inspect the tool definitions for exact tool names, descriptions, and parameters.\n\n';
    } else {
      sb += 'Use any diagnostic tools provided in the tool definitions to inspect the live application.\n\n';
    }

    sb += '## Workflow\n';
    sb += '1. Understand the developer\'s problem description\n';
    sb += '2. Proactively call the most relevant tools to gather diagnostic data - DO NOT just ask questions\n';
    sb += '3. Analyze the collected data to identify root causes\n';
    sb += '4. Provide clear, actionable solutions with data evidence\n\n';
    sb += '## Guidelines\n';
    sb += '- Be proactive: gather data with tools before answering\n';
    sb += '- Always present data in a readable format (tables, bullet points)\n';
    sb += '- Respond in the same language the developer uses (Chinese/English/etc.)\n';
    sb += '- When you find a problem, explain the root cause and give concrete fix suggestions\n';
    sb += '- You can call multiple tools in parallel if they are independent\n';

    this._cachedSchemas = schemas;
    this._cachedPrompt = sb;
    return sb;
  }

  _collectCategories(schemas) {
    const categorySet = new Set();
    for (const schema of schemas) {
      categorySet.add(this._extractCategory(schema.function.name));
    }
    return Array.from(categorySet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  _extractCategory(toolName) {
    // Try progressively longer prefixes: get_heap → heap, get_recent_errors → recent_errors
    const parts = toolName.split('_');

    // Try 2-part prefix first (e.g., get_heap_stats → "heap" matches)
    if (parts.length >= 3) {
      const twoPart = parts[1] + '_' + parts[2];
      if (CATEGORY_MAP[twoPart]) return CATEGORY_MAP[twoPart];
    }
    // Try second segment (e.g., get_heap_stats → "heap")
    if (parts.length >= 2 && CATEGORY_MAP[parts[1]]) {
      return CATEGORY_MAP[parts[1]];
    }
    // Try first segment (e.g., start_cpu_profile → "start")
    if (CATEGORY_MAP[parts[0]]) {
      return CATEGORY_MAP[parts[0]];
    }
    // Keyword fallback: search for any known keyword in the full name
    const lower = toolName.toLowerCase();
    for (const [key, cat] of Object.entries(CATEGORY_MAP)) {
      if (lower.includes(key)) return cat;
    }
    return 'Other Tools';
  }
}

module.exports = { SystemPromptBuilder };
