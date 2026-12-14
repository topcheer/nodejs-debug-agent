'use strict';

const { debugTool } = require('../tool-registry');

// ── get_warnings (M8 step 3 contract) ─────────────────────────────
// The runtime warnings the process emitted and the agent captured: one
// process.on('warning') listener attached when the agent loads writes into a ring
// buffer. Node still prints warnings to stderr as before (a listener does not
// switch the default off), and with --no-warnings the event is still emitted, so
// the buffer is filled either way. The listener itself never throws.
const BUFFER_CAPACITY = 200;
const MAX_MESSAGE_CHARS = 2000;

const buffer = [];
let capturedSinceLoad = 0;
const listeningSince = new Date().toISOString();
let listenerAttached = false;

/** file and line of a warning: the properties when the runtime set them, else the first stack frame. */
function siteOf(warning) {
  if (typeof warning.file === 'string') {
    return { file: warning.file, line: typeof warning.line === 'number' ? warning.line : null };
  }
  const stack = typeof warning.stack === 'string' ? warning.stack : '';
  // The first frame can be Node's own emitWarning frame: the site is the first frame outside node internals.
  const frame = /(?:^|\n)\s+at\s[^\n]*\(([^()\n]+):(\d+):\d+\)\s*(?=\n|$)/g;
  const bare = /(?:^|\n)\s+at\s+([^()\n]+):(\d+):\d+\s*(?=\n|$)/g;
  const candidates = [];
  for (const re of [frame, bare]) {
    let m;
    while ((m = re.exec(stack)) !== null) candidates.push({ file: m[1], line: Number(m[2]) });
  }
  candidates.sort((a, b) => a.line - b.line);
  const outside = candidates.find((c) => !c.file.startsWith('node:'));
  return outside || (candidates[0] ? { file: candidates[0].file, line: candidates[0].line } : { file: null, line: null });
}

function onWarning(warning) {
  try {
    capturedSinceLoad++;
    const site = siteOf(warning);
    buffer.push({
      message: String(warning && warning.message !== undefined ? warning.message : warning).slice(0, MAX_MESSAGE_CHARS),
      category: String((warning && warning.name) || 'Warning'),
      file: site.file,
      line: site.line,
      timestamp: new Date().toISOString(),
      code: (warning && warning.code) || null,
    });
    while (buffer.length > BUFFER_CAPACITY) buffer.shift();
  } catch (e) {
    // The listener must never throw into the host's warning path.
  }
}

(function attachListener() {
  try {
    if (typeof process.on !== 'function') return;
    process.on('warning', onWarning);
    listenerAttached = true;
  } catch (e) {
    listenerAttached = false;
  }
})();

/** The three runtime switches; the properties exist only when the matching flag is set. */
function warningSettings() {
  return {
    noDeprecation: process.noDeprecation === true,
    throwDeprecation: process.throwDeprecation === true,
    traceDeprecation: process.traceDeprecation === true,
  };
}

debugTool('get_warnings', 'Runtime warnings captured since the agent loaded (deprecations, experimental use), newest last; limit and category filter the answer', {
  limit: { type: 'integer', description: 'Warnings to return, the newest ones (1 to 200, default 50).', required: false },
  category: { type: 'string', description: 'Only categories containing this text (case-insensitive).', required: false },
})(
  async function getWarnings({ limit, category }) {
    const asked = Number(limit);
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 200) : 50;
    const needle = typeof category === 'string' && category ? category.toLowerCase() : null;

    const matching = needle ? buffer.filter((w) => w.category.toLowerCase().includes(needle)) : buffer;
    // Newest last: the end of the buffer is the newest, so the newest ones are kept.
    const shown = matching.slice(Math.max(0, matching.length - cap));

    const kinds = {};
    for (const w of buffer) kinds[w.category] = (kinds[w.category] || 0) + 1;

    return {
      count: shown.length,
      total_captured: buffer.length,
      warnings: shown,
      filters: null,
      node: {
        kinds,
        buffer_capacity: BUFFER_CAPACITY,
        settings: warningSettings(),
        listening_since: listeningSince,
        listener_attached: listenerAttached,
        captured_since_load: capturedSinceLoad,
        message_chars_cap: MAX_MESSAGE_CHARS,
      },
    };
  }
);

module.exports = { buffer, onWarning };
