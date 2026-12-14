'use strict';

/**
 * Runtime switch: the process-wide on/off gate of the agent.
 *
 * Without the opt-in (AgentConfig.runtimeToggle / DEBUG_AGENT_RUNTIME_TOGGLE)
 * the gate is always open and the agent behaves exactly as before:
 * DEBUG_AGENT_ENABLED=false at start-up is a hard-off (nothing is mounted)
 * that nothing can undo while the process runs.
 *
 * With the opt-in the gate can be closed and opened while the process runs,
 * from two sources that drive the same gate:
 *
 *   - a switch file (AgentConfig.enabledFile / DEBUG_AGENT_ENABLED_FILE),
 *     polled once a second. Content is trimmed and case-insensitive:
 *     true/false, 1/0, yes/no, on/off, enabled/disabled. A missing, unreadable
 *     or unparsable file keeps the last state. The file decides the initial
 *     state as well, so create it with `false` before starting to start
 *     switched off.
 *   - setEnabled(), for applications that drive the switch from their own
 *     admin UI or config centre. The result sticks until the file CONTENT
 *     changes (the poller only applies content that differs from the last one
 *     applied, so an unchanged file does not override a programmatic call).
 *
 * While the gate is closed every agent entry point answers "not found" - before
 * CORS, auth, rate limiting and body limits, so nothing of the agent is
 * visible - and the flight recorder takes no sample. A request that already
 * passed the gate finishes; sessions, history and the ring buffers are kept.
 *
 * There is deliberately no HTTP endpoint for the switch: a switched-off agent
 * must offer nothing to probe.
 */

const fs = require('fs');

// How often the switch file is re-read.
const SWITCH_POLL_INTERVAL_MS = 1000;

// One switch per process. `open` starts true: tools may run without an agent
// ever being mounted. `toggleable` is set by the first mounted configuration
// and never changes afterwards (the first configuration wins, like the flight
// recorder).
const state = {
  toggleable: false,
  open: true,
  file: '', // switch file, '' = no file polling
  lastContent: '', // last content applied from the file
  warned: '', // kind of the last warning, logged once until a valid change
  timer: null,
  polling: false, // a poll read is in flight; the next tick does not stack another
};

function log(message) {
  console.error('[debug-agent] runtime switch: ' + message);
}

/**
 * Applies the opt-in and the switch file. Called when an agent is mounted,
 * before any component is created, so a file that says "false" already gates
 * the first sample of the flight recorder. Runs once per process: when a
 * configuration was applied before, this changes nothing - a later mount
 * neither re-reads the file nor reopens a closed gate.
 */
function configureRuntimeSwitch(cfg) {
  if (state.toggleable) return;
  state.toggleable = !!cfg.runtimeToggle;
  if (!state.toggleable || !cfg.enabledFile) return;
  state.file = cfg.enabledFile;
  // The file decides the initial state; when it cannot be read or parsed the
  // agent starts open (the operator asked for a toggle, not for "off").
  const content = readSwitchFile(state.file);
  if (content !== null) {
    const enabled = parseSwitchContent(content);
    if (enabled !== null) {
      state.lastContent = content;
      state.open = enabled;
    }
  }
  state.timer = setInterval(pollSwitchFile, SWITCH_POLL_INTERVAL_MS);
  // Observation only: the poller must never keep the process alive.
  if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
}

/** True while the agent serves requests and samples (the per-request check). */
function allows() {
  return state.open;
}

/** Reports whether the agent currently serves requests and samples. */
function isEnabled() {
  return state.open;
}

/**
 * Opens or closes the gate and reports whether the call had an effect. It is
 * a no-op (false) unless runtimeToggle was opted into, so a hard-off agent
 * (DEBUG_AGENT_ENABLED=false) can never be switched on from inside the
 * process either.
 */
function setEnabled(enabled) {
  if (!state.toggleable) return false;
  const want = !!enabled;
  if (state.open !== want) {
    state.open = want;
    log(`agent ${onOff(want)} (API)`);
  }
  return true;
}

/**
 * Applies the file only when its content changed since the last application,
 * so a programmatic setEnabled is not overwritten every second.
 *
 * M8: the read runs on the thread pool (fs.promises), not readFileSync on the
 * event loop once a second. The one-shot read at mount time stays synchronous
 * so the first gate state is decided before anything is served. A poll that is
 * still waiting for a slow file system (NFS, SMB) is not stacked by the next
 * tick. Returns a Promise that settles once the read was applied or skipped.
 */
function pollSwitchFile() {
  if (!state.file || state.polling) return Promise.resolve();
  state.polling = true;
  return fs.promises.readFile(state.file, 'utf8').then(
    (raw) => {
      state.polling = false;
      applySwitchContent(String(raw).trim());
    },
    () => {
      state.polling = false;
      warnOncePer('read', `switch file ${state.file} cannot be read; the last state is kept`);
    },
  );
}

/** Applies a (non-null) file content: unchanged content is ignored, bad content warned once. */
function applySwitchContent(content) {
  if (content === state.lastContent) return;
  const enabled = parseSwitchContent(content);
  if (enabled === null) {
    warnOncePer('parse', `switch file ${state.file} holds ${JSON.stringify(content)} (want true/false); the last state is kept`);
    return;
  }
  state.lastContent = content;
  state.warned = '';
  if (state.open !== enabled) {
    state.open = enabled;
    log(`agent ${onOff(enabled)} (file ${state.file})`);
  }
}

/** Logs each kind of problem once, until a valid change is applied. */
function warnOncePer(kind, message) {
  if (state.warned === kind) return;
  state.warned = kind;
  log(message);
}

/** Returns the trimmed content of the switch file, or null when it cannot be read. */
function readSwitchFile(path) {
  try {
    return fs.readFileSync(path, 'utf8').trim();
  } catch (e) {
    return null;
  }
}

/** Maps the trimmed file content onto true/false; null when unparsable. */
function parseSwitchContent(content) {
  switch (String(content).trim().toLowerCase()) {
    case 'true':
    case '1':
    case 'yes':
    case 'on':
    case 'enabled':
      return true;
    case 'false':
    case '0':
    case 'no':
    case 'off':
    case 'disabled':
      return false;
  }
  return null;
}

function onOff(enabled) {
  return enabled ? 'enabled' : 'disabled';
}

/** Restores the package state between tests (stops the poller). */
function resetForTest(toggleable, open = true) {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.file = '';
  state.lastContent = '';
  state.warned = '';
  state.polling = false;
  state.toggleable = !!toggleable;
  state.open = open !== false;
}

module.exports = {
  configureRuntimeSwitch,
  allows,
  isEnabled,
  setEnabled,
  parseSwitchContent,
  SWITCH_POLL_INTERVAL_MS,
  // Test hooks
  resetForTest,
  pollSwitchFile,
};
