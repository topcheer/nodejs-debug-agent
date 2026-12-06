'use strict';

const { AgentConfig } = require('./config');
const { registry, debugTool, debugMutatingTool, ToolParam,
  setAllowMutatingTools, mutatingToolsAllowed, isSafeHttpMethod } = require('./tool-registry');
const { LLMClient, StreamHandler } = require('./llm-client');
const { DebugEngine } = require('./engine');
const { ChatSession } = require('./chat-session');
const { SystemPromptBuilder } = require('./system-prompt-builder');
const { ContextCompressor, CompressionResult } = require('./context-compressor');
const { createExpressRouter, createFastifyPlugin, createHttpHandler, createKoaMiddleware } = require('./middleware');
const { recordRequest, beginRequest } = require('./inspectors/http-tracker');

// Load built-in inspectors
require('./inspectors');

module.exports = {
  AgentConfig,
  debugTool,
  debugMutatingTool,
  ToolParam,
  registry,
  setAllowMutatingTools,
  mutatingToolsAllowed,
  isSafeHttpMethod,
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
  // HTTP tracker: record finished requests, and track requests still in flight
  // (read back through get_recent_requests / get_active_requests).
  recordRequest,
  beginRequest,
};
