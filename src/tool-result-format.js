'use strict';

/**
 * Budgeted, shape-aware formatting of tool results (M6 shared contract).
 *
 * Replaces the old hard cut (`resultStr.slice(0, 12000)`), which could hand the
 * model half a JSON document. The budget is measured on the final string the
 * engine writes into the tool message (after M3 redaction), in this language's
 * own string length (UTF-16 units for JavaScript).
 *
 *   - Within budget: the exact JSON.stringify string, untouched (no keys added).
 *   - Over budget: rounds with array keep K = 20, 10, 5, 2, each starting from
 *     the ORIGINAL result. A round trims, recursively at every level: arrays
 *     with more than 50 items (keeping K and adding `<field>_truncated`), string
 *     values longer than 2000 characters, and containers at level 7 or deeper.
 *     The first round whose output fits wins.
 *   - Still over budget after K = 2 (or when a round changes nothing): the
 *     fallback object {"error": "result too large", "chars": N, "preview": "..."}.
 *
 * The tool's result object is never mutated; only paths that were actually
 * trimmed are rebuilt.
 */

const DEFAULT_TOOL_RESULT_MAX_CHARS = 12000;
const MIN_TOOL_RESULT_MAX_CHARS = 1000;
const MAX_TOOL_RESULT_MAX_CHARS = 100000;
const ARRAY_LIMIT = 50;
const STRING_LIMIT = 2000;
const DEPTH_LIMIT = 6; // the top-level container is level 1; level 7+ is replaced
const KEEPS = [20, 10, 5, 2];
const DEPTH_MARK = '[object, depth limit]';
const ELLIPSIS = '\u2026'; // the single-character horizontal ellipsis the shared suffix requires

/**
 * Parse the tool result budget (characters) from DEBUG_AGENT_TOOL_RESULT_MAX_CHARS.
 * Unset, empty or not an integer (floats included) -> 12000; integers are
 * clamped to 1000..100000 (0 and negatives become 1000).
 *
 * An integer is exactly an optional `+` or `-` followed by ASCII digits, with no
 * trimming: ` 500 `, `1_000`, `1.0`, `1e3` and non-ASCII digits are NOT integers.
 * `+500` and `0500` are the integer 500.
 *
 * @param {string|number|null|undefined} raw
 * @returns {number}
 */
function parseToolResultBudget(raw) {
  if (raw === null || raw === undefined) return DEFAULT_TOOL_RESULT_MAX_CHARS;
  const text = String(raw);
  if (!/^[+-]?[0-9]+$/.test(text)) return DEFAULT_TOOL_RESULT_MAX_CHARS;
  const n = Number(text);
  if (!Number.isSafeInteger(n)) return DEFAULT_TOOL_RESULT_MAX_CHARS;
  return Math.min(Math.max(n, MIN_TOOL_RESULT_MAX_CHARS), MAX_TOOL_RESULT_MAX_CHARS);
}

function truncateSuffix(original) {
  return `${ELLIPSIS} [truncated, total ${original.length} chars]`;
}

/** First `n` units of `s`, stepping back one unit when that would split a surrogate pair. */
function cutString(s, n) {
  if (n >= s.length) return s;
  let end = n;
  // A low surrogate at `end` means the pair started at end - 1: never split it.
  if (end > 0) {
    const code = s.charCodeAt(end);
    if (code >= 0xdc00 && code <= 0xdfff) end -= 1;
  }
  return s.slice(0, end);
}

/**
 * One trimming round. `level` is the level of this value (top-level container is 1).
 * Returns a rebuilt value only where something was trimmed; `st.changed` reports it.
 */
function trimValue(value, level, keep, st) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > STRING_LIMIT) {
      st.changed = true;
      return cutString(value, STRING_LIMIT) + truncateSuffix(value);
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (level > DEPTH_LIMIT) {
      st.changed = true;
      return DEPTH_MARK;
    }
    // An array with no containing object (top-level, or directly inside another
    // array) has no field name to carry `<field>_truncated`.
    if (value.length > ARRAY_LIMIT) {
      st.changed = true;
      return {
        items: value.slice(0, keep).map((item) => trimValue(item, level + 1, keep, st)),
        items_truncated: value.length - keep,
      };
    }
    return value.map((item) => trimValue(item, level + 1, keep, st));
  }

  // Plain object (or class instance): rebuild only where something is trimmed.
  if (level > DEPTH_LIMIT) {
    st.changed = true;
    return DEPTH_MARK;
  }

  // Copy-on-write: children that were not trimmed keep their original reference;
  // a new object is allocated only once something actually changes.
  let out = null;
  const keys = Object.keys(value);

  const write = (key, next, index) => {
    if (!out) out = copyPrefix(value, keys, index);
    out[key] = next;
  };

  const addedValues = new Map(); // `<field>_truncated` -> omitted count, written by this round

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const child = value[key];
    let next;

    if (Array.isArray(child)) {
      const childLevel = level + 1;
      if (childLevel > DEPTH_LIMIT) {
        next = DEPTH_MARK;
        st.changed = true;
      } else if (child.length > ARRAY_LIMIT) {
        next = child.slice(0, keep).map((item) => trimValue(item, childLevel + 1, keep, st));
        addedValues.set(`${key}_truncated`, child.length - keep);
        st.changed = true;
      } else {
        next = child.map((item) => trimValue(item, childLevel + 1, keep, st));
      }
    } else {
      next = trimValue(child, level + 1, keep, st);
    }

    if (next !== child) {
      write(key, next, i);
    } else if (out) {
      // An earlier child was trimmed: carry this one over unchanged.
      out[key] = child;
    }
  }

  if (out) {
    // Keys this round adds are written last so a same-named key the tool itself
    // had never wins (rule 13: after trimming the formatter's value wins).
    for (const [name, omitted] of addedValues) out[name] = omitted;
  }
  return out || value;
}

/** A shallow copy of `value` holding its first `count` keys unchanged. */
function copyPrefix(value, keys, count) {
  const out = {};
  for (let j = 0; j < count; j++) out[keys[j]] = value[keys[j]];
  return out;
}

/**
 * Apply one round to a whole result. Returns { value, changed }.
 * `changed` is true only when something was actually trimmed.
 */
function trimRound(result, keep) {
  const st = { changed: false };

  if (Array.isArray(result)) {
    if (result.length > ARRAY_LIMIT) {
      st.changed = true;
      return {
        value: {
          items: result.slice(0, keep).map((item) => trimValue(item, 2, keep, st)),
          items_truncated: result.length - keep,
          truncated: true,
        },
        changed: true,
      };
    }
    const items = result.map((item) => trimValue(item, 2, keep, st));
    if (st.changed) return { value: { items, truncated: true }, changed: true };
    return { value: result, changed: false };
  }

  if (typeof result === 'string') {
    if (result.length > STRING_LIMIT) {
      return { value: { result: cutString(result, STRING_LIMIT) + truncateSuffix(result), truncated: true }, changed: true };
    }
    return { value: result, changed: false };
  }

  if (result !== null && typeof result === 'object') {
    const out = trimValue(result, 1, keep, st);
    if (st.changed) {
      out.truncated = true; // the formatter's value wins (rule 13)
      return { value: out, changed: true };
    }
  }

  return { value: result, changed: false };
}

/**
 * Format a tool result for the conversation under `budget` characters.
 *
 * Within budget the exact `JSON.stringify(result)` string is returned untouched.
 * Over budget the shape rules are applied round by round (array keep 20, 10, 5,
 * 2), each from the original result; the first round that fits wins. When
 * nothing fits (or nothing can be trimmed) the fallback object is returned.
 * The result object is never mutated.
 *
 * @param {*} result - the (already redacted) tool result
 * @param {number} budget - maximum characters of the returned string
 * @returns {string} the final string to write into the tool message
 */
function formatToolResult(result, budget) {
  const limit = parseToolResultBudget(budget);
  const original = JSON.stringify(result);
  if (original.length <= limit) return original;

  for (let i = 0; i < KEEPS.length; i++) {
    const round = trimRound(result, KEEPS[i]);
    if (!round.changed) break; // nothing left to trim; later rounds would be the same
    const text = JSON.stringify(round.value);
    if (text.length <= limit) return text;
  }

  // Fallback. Escaping can expand the preview (a quote or a newline becomes two
  // characters), so build the object, and if it still exceeds the budget halve
  // the preview and rebuild, repeating until it fits.
  const chars = original.length;
  let previewLen = limit >= 2400 ? 2000 : limit - 400;
  if (previewLen < 1) previewLen = 1;

  for (;;) {
    const text = JSON.stringify({
      error: 'result too large',
      chars,
      preview: cutString(original, previewLen) + ELLIPSIS,
    });
    if (text.length <= limit || previewLen <= 1) return text;
    previewLen = Math.floor(previewLen / 2);
  }
}

module.exports = {
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  MIN_TOOL_RESULT_MAX_CHARS,
  MAX_TOOL_RESULT_MAX_CHARS,
  parseToolResultBudget,
  formatToolResult,
};
