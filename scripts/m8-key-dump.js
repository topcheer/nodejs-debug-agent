#!/usr/bin/env node
'use strict';

/**
 * M8 rule K9: key dump of every contracted tool (not shipped in the package).
 *
 *   M8_CONTRACTS=/path/to/contracts.json DEBUG_AGENT_KEYS_OUT=/path/to/nodejs-debug-agent.json \
 *     node scripts/m8-key-dump.js
 *
 * Runs every contract this port owns (contracts.json, "ports" includes
 * "nodejs-debug-agent") under the local name the contract gives the port (or its own
 * name), with the contract's `sample_args` (or `{}`), through the same path the engine
 * uses - registry.execute, M3 redaction and the M6 budget - and writes
 * `{"<tool name>": ["top-level key", ...]}` to DEBUG_AGENT_KEYS_OUT. A tool the port
 * does not offer, or that did not answer with an object, is `null`.
 *
 * Node built-ins and src/ only, so it runs on a `git archive` export (no node_modules)
 * and without the network. Nothing in the registry is changed by the run except what
 * the tools themselves do (start_cpu_profile starts a profile).
 */

const fs = require('fs');
const path = require('path');

const REPO = 'nodejs-debug-agent';
const ROOT = path.resolve(__dirname, '..');

const contractsPath = process.env.M8_CONTRACTS;
const outPath = process.env.DEBUG_AGENT_KEYS_OUT;
if (!contractsPath || !outPath) {
  process.stderr.write('usage: M8_CONTRACTS=<contracts.json> DEBUG_AGENT_KEYS_OUT=<out.json> node scripts/m8-key-dump.js\n');
  process.exit(2);
}

const contracts = JSON.parse(fs.readFileSync(contractsPath, 'utf8'));

// The package entry: it loads the built-in inspectors (engine.js alone does not),
// so the registry holds exactly the tools the agent offers.
const { AgentConfig, DebugEngine, ChatSession } = require(path.join(ROOT, 'src', 'index.js'));

// One engine like the middleware builds it (config from the environment, so
// DEBUG_AGENT_TOOL_RESULT_MAX_CHARS etc. apply exactly as in the agent).
const engine = new DebugEngine(new AgentConfig());
const noop = { onToolStart() {}, onToolResult() {}, onContent() {}, onError() {}, onComplete() {}, onContextCompressed() {} };

async function main() {
  const dump = {};
  for (const [name, contract] of Object.entries(contracts)) {
    if (name.startsWith('_') || !(contract.ports || []).includes(REPO)) continue;
    const toolName = (contract.aliases || {})[REPO] || name;
    const args = contract.sample_args || {};
    if (!engine.tools.get(toolName)) {
      // The port does not offer the tool: it cannot answer.
      dump[toolName] = null;
      continue;
    }
    const session = new ChatSession('m8-key-dump', { maxHistory: 100 });
    const call = [{
      id: 'call_m8_keys',
      type: 'function',
      function: { name: toolName, arguments: JSON.stringify(args) },
    }];
    let keys = null;
    try {
      // The engine's own path: _executeToolCalls -> _runOneToolCall -> the tool
      // message in the session (registry.execute, redaction, M6 budget included).
      await engine._executeToolCalls(session, noop, call);
      const content = session.messages[0] && session.messages[0].content;
      const parsed = JSON.parse(content);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) keys = Object.keys(parsed);
    } catch (e) {
      keys = null;
    }
    dump[toolName] = keys;
  }
  fs.writeFileSync(outPath, JSON.stringify(dump, null, 2) + '\n');
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`key dump failed: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
