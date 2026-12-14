'use strict';

/**
 * The core agent reasoning engine.
 *
 * Implements the tool-calling loop:
 * 1. Send user message + tools to LLM
 * 2. If LLM returns tool calls → execute them → feed results back → repeat
 * 3. If LLM returns content → stream to caller → done
 *
 * Features:
 * - Dynamic system prompt generated from registered tools
 * - Real token usage tracking from LLM API responses
 * - Automatic context compression when token count exceeds threshold
 *
 * All responses are streamed via callback for real-time UX.
 *
 * Equivalent to Spring's DebugAgentEngine.
 */

const { LLMClient, StreamHandler } = require('./llm-client');
const { registry, setAllowMutatingTools, setToolTimeout } = require('./tool-registry');
const { ChatSession } = require('./chat-session');
const { SystemPromptBuilder } = require('./system-prompt-builder');
const { ContextCompressor } = require('./context-compressor');
const { startMetricSampler } = require('./inspectors/metric-history');
const { redactValue, redactString } = require('./redactor');
const { formatToolResult, DEFAULT_TOOL_RESULT_MAX_CHARS } = require('./tool-result-format');

// The unauthenticated warning is emitted once per process, never per engine.
// The built-in logging inspector wraps console.error on load, so this must
// resolve console.error at call time (not capture it at module load).
let warnedUnauthenticated = false;

function warnIfUnauthenticated(config) {
  if (config.apiKey) return;
  if (warnedUnauthenticated) return;
  warnedUnauthenticated = true;
  console.error('[debug-agent] WARNING: DEBUG_AGENT_API_KEY is not set - the agent UI and API are unauthenticated; ' +
    'anyone who can reach this port can drive the LLM and diagnostic tools (safe on localhost only).');
}

class DebugEngine {
  constructor(config) {
    this.config = config;
    this.llm = new LLMClient(config.llm);
    this.tools = registry;
    this.sessions = new Map();

    // Flight recorder: sampling begins when the agent is mounted (every mount
    // goes through the one shared engine; the first sample is taken at once and
    // the first start wins, so a later engine changes nothing). It only
    // observes and its timer is unref'd, so it never holds the process open.
    startMetricSampler(config.metricsIntervalSeconds);

    // Mutating tools are off unless the config opts in. Applied before the
    // system prompt is built so disabled tools never appear in it either.
    setAllowMutatingTools(!!config.allowMutatingTools);
    // Per-tool timeout backstop (default 30 s; DEBUG_AGENT_TOOL_TIMEOUT_SECONDS).
    setToolTimeout(config.toolTimeoutSeconds);
    // Budget for the tool-result string (default 12000; DEBUG_AGENT_TOOL_RESULT_MAX_CHARS).
    this.toolResultMaxChars = config.toolResultMaxChars || DEFAULT_TOOL_RESULT_MAX_CHARS;
    warnIfUnauthenticated(config);

    /** Builds and caches the system prompt dynamically from registered tools. */
    this.promptBuilder = new SystemPromptBuilder(this.tools);
    // Warm the cache on construction.
    this.promptBuilder.build();

    /** Compresses context when token count exceeds the limit. */
    this.contextCompressor = new ContextCompressor(
      this.llm,
      config.llm.model,
      config.llm.temperature,
      config.llm.contextWindowTokens,
      3
    );
  }

  /** Current cached system prompt (automatically refreshes if the registry changes). */
  get systemPrompt() {
    return this.promptBuilder.build();
  }

  /**
   * Process a user message with streaming output via callbacks.
   *
   * @param {string} userMessage
   * @param {string} sessionId
   * @param {object} callback - { onContent, onToolStart, onToolResult, onComplete, onError, onContextCompressed }
   */
  async chat(userMessage, sessionId, callback) {
    return this._chatWithCancel(userMessage, sessionId, callback, null);
  }

  /**
   * Package-internal entry point used by middleware to plumb a per-request
   * cancel flag (AbortSignal or predicate) into the tool loop without changing
   * the public 3-argument `chat()` signature.
   */
  async _chatWithCancel(userMessage, sessionId, callback, signal) {
    const hasCancel = Boolean(signal);
    const isCancelled = toCancelCheck(signal);
    try {
      const session = this._getOrCreateSession(sessionId);
      session.addMessage({ role: 'user', content: userMessage });

      await this._runToolLoop(session, callback, isCancelled, hasCancel);
    } catch (e) {
      if (!isCancelled()) {
        callback.onError('Internal error: ' + redactString(e && e.message ? e.message : String(e)));
      }
    }
  }

  /**
   * Clear a session's conversation history.
   */
  clearSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.clear();
    }
  }

  _getOrCreateSession(sessionId) {
    if (!sessionId) sessionId = 'default';
    if (this.sessions.has(sessionId)) {
      let session = this.sessions.get(sessionId);
      if (this._sessionExpired(session)) {
        // Idle beyond the TTL: drop the stale history and start over.
        session = this._newSession(sessionId);
        this.sessions.set(sessionId, session);
      }
      return session;
    }
    const session = this._newSession(sessionId);
    this.sessions.set(sessionId, session);
    this._evictOverflowSessions();
    return session;
  }

  _newSession(sessionId) {
    return new ChatSession(sessionId, { maxHistory: this.config.maxHistoryMessages });
  }

  _sessionExpired(session) {
    const ttl = this.config.sessionTtlSeconds;
    return ttl > 0 && Date.now() - session.lastActiveAt > ttl * 1000;
  }

  // Keep the session table within maxSessions by dropping the least-recently-
  // active session. 0 disables the cap.
  _evictOverflowSessions() {
    const max = this.config.maxSessions;
    if (max <= 0) return;
    if (this.sessions.size <= max) return;
    let oldestId = null;
    let oldest = Infinity;
    for (const [id, session] of this.sessions) {
      if (session.lastActiveAt < oldest) {
        oldestId = id;
        oldest = session.lastActiveAt;
      }
    }
    if (oldestId !== null) this.sessions.delete(oldestId);
  }

  // ==================== Core Tool-Calling Loop ====================

  async _runToolLoop(session, callback, isCancelled = () => false, hasCancel = false) {
    const maxRounds = this.config.llm.maxToolRounds;
    const llmConfig = this.config.llm;
    const systemPrompt = this.systemPrompt;
    const tools = this.tools.allSchemas();

    for (let round = 0; round < maxRounds; round++) {
      // Checkpoint 1 (C1.6): yield so pending disconnect I/O events fire before each model call.
      if (hasCancel) await yieldToEventLoop();
      if (isCancelled()) return;

      // ── Check if context compression is needed ──
      if (round > 0 && this.contextCompressor.needsCompression(session.getCurrentContextTokens())) {
        const result = await this.contextCompressor.compress(session);
        if (result) {
          callback.onContent('\n\n> [Context auto-compressed: ' +
            result.originalTokens + ' → ~' + result.compressedTokens + ' tokens' +
            ' (' + result.strategy + ')]\n\n');
          callback.onContextCompressed(
            result.originalTokens, result.compressedTokens, result.removedRounds);
        }
        if (hasCancel) await yieldToEventLoop();
        if (isCancelled()) return;
      }

      // ── Build the request ──
      const request = {
        model: llmConfig.model,
        temperature: llmConfig.temperature,
        maxTokens: llmConfig.maxTokens,
        toolChoice: 'auto',
        messages: [
          { role: 'system', content: systemPrompt },
          ...session.messages,
        ],
        tools,
      };

      // ── Stream the response (in-flight model call is not interrupted per C1.6) ──
      let contentBuilder = '';
      let toolCallHolder = [];
      let hadError = false;
      let usageHolder = null;

      await new Promise((resolve) => {
        const handler = new StreamHandler();
        handler.onContent = (content) => {
          contentBuilder += content;
          callback.onContent(content);
        };
        handler.onComplete = (toolCalls, finishReason, usage) => {
          toolCallHolder = toolCalls;
          usageHolder = usage;
          resolve();
        };
        handler.onError = (error) => {
          hadError = true;
          if (!isCancelled()) {
            callback.onError('LLM API error: ' + error.message);
          }
          resolve();
        };

        this.llm.chatCompletionStreamRaw(request, handler);
      });

      if (hadError) return;

      // ── Record token usage ──
      if (usageHolder) {
        session.recordTokenUsage(usageHolder);
      }

      const toolCalls = toolCallHolder;

      if (!toolCalls || toolCalls.length === 0) {
        // No tool calls → final answer is done (content was already streamed)
        session.addMessage({ role: 'assistant', content: contentBuilder, tool_calls: null });
        if (!isCancelled()) callback.onComplete();
        return;
      }

      // LLM wants to call tools → add the assistant message with tool calls.
      // Tool result messages must immediately follow assistant(tool_calls)
      // with no intervening messages.
      session.addMessage({ role: 'assistant', content: contentBuilder, tool_calls: toolCalls });

      const cancelled = await this._executeToolCalls(session, callback, toolCalls, isCancelled, hasCancel);
      if (cancelled) return;

      // Loop continues → LLM will analyze tool results in the next round
    }

    // Checkpoint 3 (C1.6): before the final summary.
    if (hasCancel) await yieldToEventLoop();
    if (isCancelled()) return;

    // ── Reached max rounds — force a final summary ──
    const finalRequest = {
      model: llmConfig.model,
      temperature: llmConfig.temperature,
      maxTokens: llmConfig.maxTokens,
      toolChoice: 'none',
      messages: [
        { role: 'system', content: systemPrompt },
        ...session.messages,
        {
          role: 'system',
          content: 'You have reached the maximum number of tool-calling rounds. ' +
            'Based on all the diagnostic data you have gathered so far, ' +
            'provide a comprehensive analysis and actionable recommendations NOW. ' +
            'Do not attempt to call more tools.',
        },
      ],
      tools: [],
    };

    await new Promise((resolve) => {
      const handler = new StreamHandler();
      handler.onContent = (content) => {
        callback.onContent(content);
      };
      handler.onComplete = (toolCalls, finishReason, usage) => {
        if (usage) session.recordTokenUsage(usage);
        if (!isCancelled()) callback.onComplete();
        resolve();
      };
      handler.onError = (error) => {
        if (!isCancelled()) {
          callback.onContent('\n\n*I\'ve gathered diagnostic data from multiple tools ' +
            'but reached the analysis limit. Please ask a more specific question ' +
            'about a particular component for deeper analysis.*');
          callback.onComplete();
        }
        resolve();
      };

      this.llm.chatCompletionStreamRaw(finalRequest, handler);
    });
  }

  /**
   * Run one tool call and return the string written into its tool message
   * (never throws). The redacted result is serialized, then formatted under the
   * tool-result budget: within budget it is the exact JSON string, over budget
   * it is trimmed by shape (never cut in the middle of the JSON).
   */
  async _runOneToolCall(toolName, args) {
    let result;
    try {
      result = await this.tools.execute(toolName, args);
    } catch (e) {
      result = { error: redactString(e && e.message ? e.message : String(e)) };
    }
    return formatToolResult(redactValue(result), this.toolResultMaxChars);
  }

  /**
   * Execute the model's tool calls. Contiguous read-only calls run
   * concurrently (at most MAX_CONCURRENT_READ_ONLY_TOOLS in flight) while
   * mutating calls run strictly serially. Callbacks (onToolStart /
   * onToolResult) and the tool messages appended to the session always follow
   * the original call order.
   */
  async _executeToolCalls(session, callback, toolCalls, isCancelled = () => false, hasCancel = false) {
    const parsed = toolCalls.map((tc) => {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
      return { tc, toolName: tc.function.name, args };
    });

    for (let i = 0; i < parsed.length;) {
      // Checkpoint 2 (C1.6 / C1.7): yield to the event loop so socket close
      // events are delivered even across fast synchronous-ish tools, then skip
      // remaining calls and pair them with {"error":"cancelled by user"}.
      if (hasCancel) await yieldToEventLoop();
      if (isCancelled()) {
        for (let j = i; j < parsed.length; j++) {
          session.addMessage({
            role: 'tool',
            tool_call_id: parsed[j].tc.id,
            content: CANCELLED_TOOL_RESULT,
          });
        }
        return true;
      }

      const first = parsed[i];

      if (this.tools.isToolCallMutating(first.toolName, first.args)) {
        // Mutating: strictly serial, one at a time.
        callback.onToolStart(first.toolName, first.tc.function.arguments);
        const resultStr = await this._runOneToolCall(first.toolName, first.args);
        callback.onToolResult(first.toolName, resultStr);
        session.addMessage({ role: 'tool', tool_call_id: first.tc.id, content: resultStr });
        i++;
        continue;
      }

      // Collect the contiguous run of read-only calls that follow.
      let end = i + 1;
      while (end < parsed.length && !this.tools.isToolCallMutating(parsed[end].toolName, parsed[end].args)) {
        end++;
      }

      const run = parsed.slice(i, end);
      if (run.length === 1) {
        callback.onToolStart(first.toolName, first.tc.function.arguments);
        const resultStr = await this._runOneToolCall(first.toolName, first.args);
        callback.onToolResult(first.toolName, resultStr);
        session.addMessage({ role: 'tool', tool_call_id: first.tc.id, content: resultStr });
        i = end;
        continue;
      }

      // Run concurrently with a bounded pool; keep each result at its call index.
      // Yield to the event loop before claiming each queued call so fast tools
      // do not starve libuv I/O polling (disconnect detection), without
      // interrupting any already-running tool (C1.6).
      const results = new Array(run.length);
      let next = 0;
      const worker = async () => {
        for (;;) {
          if (next >= run.length) break;
          if (hasCancel) await yieldToEventLoop();
          if (isCancelled() || next >= run.length) break;
          const idx = next++;
          callback.onToolStart(run[idx].toolName, run[idx].tc.function.arguments);
          results[idx] = await this._runOneToolCall(run[idx].toolName, run[idx].args);
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READ_ONLY_TOOLS, run.length) }, worker));

      // Emit and append in exact call order; any call skipped due to cancellation
      // gets the paired cancelled result (C1.7).
      for (let k = 0; k < run.length; k++) {
        if (results[k] === undefined) {
          session.addMessage({
            role: 'tool',
            tool_call_id: run[k].tc.id,
            content: CANCELLED_TOOL_RESULT,
          });
        } else {
          const resultStr = results[k];
          callback.onToolResult(run[k].toolName, resultStr);
          session.addMessage({ role: 'tool', tool_call_id: run[k].tc.id, content: resultStr });
        }
      }
      i = end;
    }

    if (hasCancel) await yieldToEventLoop();
    return isCancelled();
  }
}

// Read-only tool calls that follow each other run with at most this many in flight.
const MAX_CONCURRENT_READ_ONLY_TOOLS = 4;

// Tool result appended for tool calls the model issued that were not executed
// because the request was cancelled (C1.7), keeping history paired.
const CANCELLED_TOOL_RESULT = JSON.stringify({ error: 'cancelled by user' });

/**
 * Yield once to the Node.js event loop (check phase -> next poll phase) so
 * pending client-disconnect events on the HTTP response socket are observed
 * even when fast tools resolve back-to-back on the microtask queue.
 */
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Normalize an internal cancel flag into a zero-arg predicate.
 * Accepts an AbortSignal, a predicate `() => boolean`, or null/undefined.
 */
function toCancelCheck(signal) {
  if (!signal) return () => false;
  if (typeof signal === 'function') return () => !!signal();
  return () => !!signal.aborted;
}

module.exports = { DebugEngine };
