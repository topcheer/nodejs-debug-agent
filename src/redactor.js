'use strict';

/**
 * Unified secret redaction for nodejs-debug-agent (M3 contract).
 *
 * Defense in depth:
 *   1. Exit layer (engine + tool registry) runs every tool result and tool
 *      error through `redactValue` / `redactString` before anything reaches
 *      the LLM or SSE stream.
 *   2. Source inspectors also call these helpers directly so secrets never
 *      leave their source even when called programmatically.
 *
 * There is intentionally NO flag, parameter, or environment variable to turn
 * redaction off.
 */

const crypto = require('crypto');

const REDACTED = '[REDACTED]';

// Internal non-enumerable symbols used ONLY by first-party inspectors that
// already transformed a sensitive field at the source (e.g. get_active_sessions
// hashing session_id to 8 hex chars, or get_api_keys returning a container of
// metadata entries whose `key` field is already "[REDACTED]"). Symbols cannot
// be forged through JSON, so untrusted data can never bypass redaction.
const SAFE_HASHED_KEYS = Symbol('debugAgentSafeHashedKeys');
const SAFE_CONTAINER_KEYS = Symbol('debugAgentSafeContainerKeys');

const METADATA_WORDS = new Set([
  'count', 'size', 'length', 'enabled', 'present', 'type', 'name',
  'ttl', 'expiry', 'max', 'min', 'limit', 'timeout', 'age', 'status',
  'policy', 'algorithm', 'configured', 'required', 'rotation',
]);

// Single-word sensitive roots (matched against tokenized words, incl. plurals).
const SINGLE_WORD_ROOTS = new Set([
  'password', 'passwords',
  'passwd',
  'pwd',
  'secret', 'secrets',
  'token', 'tokens',
  'credential', 'credentials',
  'authorization',
  'cookie', 'cookies',
  'jwt', 'jwts',
  'bearer',
  'dsn', 'dsns',
]);

// Multi-word / compound roots matched against the separator-stripped lowercase key
// (covers camelCase, snake_case, kebab-case, spaces, and glued forms like apikey).
const COMPACT_ROOTS = [
  'password', 'passwd', 'secret', 'token', 'credential', 'authorization',
  'setcookie', 'cookie', 'sessionid', 'jwt', 'bearer', 'connectionstring',
  'clientsecret', 'apikey', 'accesskey', 'privatekey', 'signingkey',
  'encryptionkey', 'accountkey', 'sharedaccesskey',
];

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_BEGIN_MARK = '-----BEGIN ';
const HEADER_SECRET_RE = /(\b(?:Authorization|Set-Cookie|Cookie|X-API-Key)\s*:\s*)([^\r\n]+)/gi;
// Anchored on the literal '://' through a lookbehind (M8 rule R): a leading
// greedy scheme class re-scanned the tail from every position of a long string
// without userinfo (quadratic: 1.5 s at 50,000 characters). The match now starts
// after '://', so the replacement carries no scheme group. Same matches as
// /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@]*:[^/\s@]+@/ on every input.
const URL_USERINFO_RE = /(?<=[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/g;
const CONN_STR_SECRET_RE = /(\b(?:Password|Pwd|AccountKey|SharedAccessKey)\s*=\s*)(?:"[^"]*"|'[^']*'|[^;\s\r\n]+)/gi;
const QUERY_PARAM_RE = /([?&])([^=&#\s]+)=([^&#\s]*)/g;
const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{6,})/gi;
const BASIC_RE = /\b(Basic)\s+([A-Za-z0-9+/=_-]{6,})/gi;
// Rule R7 (revised 2026-12-14): eyJ + at least 4 base64url characters, then two or
// more dot-separated segments, every further segment included; a segment after the
// first may be empty (an encrypted token whose key is not in it). \b stands in for
// the no-lookaround rule "not next to a letter, digit or underscore on either side".
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){2,}\b/g;
const SECRET_PREFIX_RE = /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[a-zA-Z]*-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{8,}|hvs\.[A-Za-z0-9_.-]{8,})/g;

const HASH_8_HEX_RE = /^[0-9a-f]{8}$/;

/**
 * Split a key into lowercase words: handles camelCase, PascalCase, ACRONYMWord,
 * hyphens, underscores, spaces, dots, slashes, and colons.
 */
function tokenizeKey(key) {
  if (typeof key !== 'string' || !key) return [];
  const spaced = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return spaced
    .toLowerCase()
    .split(/[-_\s./:]+/)
    .filter(Boolean);
}

/**
 * Determine whether a key name represents a secret (not metadata about a secret).
 */
function isSensitiveKey(key) {
  const words = tokenizeKey(key);
  if (words.length === 0) return false;

  // Metadata exemptions: keys starting with has/is or containing metadata nouns
  // (password_policy, token_count, has_secret, cookie_max_age, jwt_algorithm, ...).
  if (words[0] === 'has' || words[0] === 'is') return false;
  for (const w of words) {
    if (METADATA_WORDS.has(w)) return false;
  }

  for (const w of words) {
    if (SINGLE_WORD_ROOTS.has(w)) return true;
  }

  const compact = words.join('');
  for (const root of COMPACT_ROOTS) {
    if (compact.includes(root)) return true;
  }

  return false;
}

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function looksLikeBasicBase64Cred(cred) {
  if (!/^[a-z]+$/.test(cred)) return true;
  try {
    const decoded = Buffer.from(cred, 'base64').toString('utf8');
    return /^[\x20-\x7e]+:[\x20-\x7e]+$/.test(decoded);
  } catch {
    return false;
  }
}

/**
 * Mask PEM private-key blocks in one left-to-right pass (M8 item 6). Each BEGIN
 * header takes the nearest END header after it; a BEGIN with no END after it
 * masks the rest of the string. This is exactly the result of the two
 * substitutions it replaces (complete blocks first, then every BEGIN left
 * without an END to the end of the string), whose lazy `[\s\S]*?` rescanned the
 * rest of the string for every BEGIN it could not close - quadratic, about 4 x
 * per doubling on a flood of headers.
 */
function redactPem(text) {
  if (text.indexOf(PEM_BEGIN_MARK) < 0) return text;
  let out = '';
  let copied = 0; // everything before this offset is already in `out`
  let from = 0; // where the next BEGIN search starts
  for (;;) {
    PEM_BEGIN_RE.lastIndex = from;
    const begin = PEM_BEGIN_RE.exec(text);
    if (begin === null) break;
    out += text.slice(copied, begin.index) + REDACTED;
    PEM_END_RE.lastIndex = begin.index + begin[0].length;
    const end = PEM_END_RE.exec(text);
    if (end === null) {
      copied = text.length; // no END: everything after this BEGIN is masked
      break;
    }
    copied = end.index + end[0].length;
    from = copied;
  }
  if (copied < text.length) out += text.slice(copied);
  return out;
}

/**
 * Redact secret patterns within a string. If the string parses as a JSON object
 * or array and any nested value is redacted, return the re-serialized redacted
 * JSON; otherwise return the original string verbatim (no decode/re-encode).
 */
function redactString(value, seen, depth = 0) {
  if (typeof value !== 'string') return value;
  if (value.length === 0 || value === REDACTED) return value;

  if (depth < 32) {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          const redacted = redactValue(parsed, seen, depth + 1);
          if (redacted === parsed) {
            return value;
          }
          return JSON.stringify(redacted);
        }
      } catch {
        // Not valid JSON; fall through to pattern-based string redaction.
      }
    }
  }

  let s = redactPem(value);
  s = s.replace(HEADER_SECRET_RE, `$1${REDACTED}`);
  s = s.replace(URL_USERINFO_RE, `${REDACTED}@`);
  s = s.replace(CONN_STR_SECRET_RE, `$1${REDACTED}`);
  s = s.replace(QUERY_PARAM_RE, (match, sep, rawKey, rawVal) => {
    if (rawVal && isSensitiveKey(decodeSafe(rawKey))) {
      return `${sep}${rawKey}=${REDACTED}`;
    }
    return match;
  });
  s = s.replace(BEARER_RE, `$1 ${REDACTED}`);
  s = s.replace(BASIC_RE, (match, scheme, cred) => {
    return looksLikeBasicBase64Cred(cred) ? `${scheme} ${REDACTED}` : match;
  });
  s = s.replace(JWT_RE, REDACTED);
  s = s.replace(SECRET_PREFIX_RE, REDACTED);
  return s === value ? value : s;
}

function redactError(err, seen, depth) {
  const nextMsg = typeof err.message === 'string'
    ? redactString(err.message, seen, depth + 1)
    : err.message;
  const nextStack = typeof err.stack === 'string'
    ? redactString(err.stack, seen, depth + 1)
    : err.stack;
  const hasCause = Object.prototype.hasOwnProperty.call(err, 'cause');
  const nextCause = hasCause ? redactValue(err.cause, seen, depth + 1) : undefined;

  let changed = !Object.is(nextMsg, err.message)
    || !Object.is(nextStack, err.stack)
    || (hasCause && !Object.is(nextCause, err.cause));

  const keys = Object.keys(err);
  let nextProps = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = err[key];
    let next;
    if (isSensitiveKey(key)) {
      next = (val === null || val === undefined || typeof val === 'boolean') ? val : REDACTED;
    } else {
      next = redactValue(val, seen, depth + 1);
    }
    if (!Object.is(next, val)) {
      if (!nextProps) nextProps = new Map();
      nextProps.set(key, next);
      changed = true;
    }
  }

  if (!changed) return err;

  const clone = Object.create(Object.getPrototypeOf(err));
  for (const name of Object.getOwnPropertyNames(err)) {
    const desc = Object.getOwnPropertyDescriptor(err, name);
    if (!desc) continue;
    if (name === 'message') {
      Object.defineProperty(clone, name, { ...desc, value: nextMsg });
    } else if (name === 'stack') {
      Object.defineProperty(clone, name, { ...desc, value: nextStack });
    } else if (name === 'cause' && hasCause) {
      Object.defineProperty(clone, name, { ...desc, value: nextCause });
    } else if (nextProps && nextProps.has(name)) {
      Object.defineProperty(clone, name, { ...desc, value: nextProps.get(name) });
    } else {
      Object.defineProperty(clone, name, desc);
    }
  }
  for (const sym of Object.getOwnPropertySymbols(err)) {
    const desc = Object.getOwnPropertyDescriptor(err, sym);
    if (desc) Object.defineProperty(clone, sym, desc);
  }
  return clone;
}

/**
 * Recursively redact any JS value (primitives, arrays, plain objects, class
 * instances, Error, Map, Set, nested JSON strings).
 *
 * Identity-preserving copy-on-write: any subtree with no redacted values is
 * returned as the exact original reference (preserving runtime types,
 * prototypes, methods, Map/Set, Date, Buffer, Symbol keys, and shared
 * references). Only affected paths are cloned; inputs are never mutated.
 */
function redactValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;

  const t = typeof value;
  if (t === 'string') return redactString(value, seen, depth);
  if (t !== 'object') return value;

  if (
    value instanceof Date ||
    value instanceof RegExp ||
    Buffer.isBuffer(value) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }

  if (depth >= 32) return REDACTED;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (value instanceof Error) {
      return redactError(value, seen, depth);
    }

    if (Array.isArray(value)) {
      let changed = false;
      let out = null;
      for (let i = 0; i < value.length; i++) {
        const orig = value[i];
        const next = redactValue(orig, seen, depth + 1);
        if (!Object.is(next, orig)) {
          if (!changed) {
            changed = true;
            out = value.slice(0, i);
          }
        }
        if (changed) {
          out[i] = next;
        }
      }
      return changed ? out : value;
    }

    if (value instanceof Map) {
      let changed = false;
      const entries = [];
      for (const [k, v] of value.entries()) {
        const nextKey = typeof k === 'string'
          ? redactString(k, seen, depth + 1)
          : redactValue(k, seen, depth + 1);
        let nextVal;
        if (typeof k === 'string' && isSensitiveKey(k)) {
          nextVal = (v === null || v === undefined || typeof v === 'boolean') ? v : REDACTED;
        } else {
          nextVal = redactValue(v, seen, depth + 1);
        }
        if (!Object.is(nextKey, k) || !Object.is(nextVal, v)) {
          changed = true;
        }
        entries.push([nextKey, nextVal]);
      }
      return changed ? new Map(entries) : value;
    }

    if (value instanceof Set) {
      let changed = false;
      const items = [];
      for (const item of value.values()) {
        const next = redactValue(item, seen, depth + 1);
        if (!Object.is(next, item)) {
          changed = true;
        }
        items.push(next);
      }
      return changed ? new Set(items) : value;
    }

    const safeHashed = value[SAFE_HASHED_KEYS];
    const safeContainers = value[SAFE_CONTAINER_KEYS];
    const keys = Object.keys(value);
    let changed = false;
    let outValues = null;

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const val = value[key];
      let next;

      if (safeHashed && safeHashed.has(key) && typeof val === 'string' && HASH_8_HEX_RE.test(val)) {
        next = val;
      } else if (safeContainers && safeContainers.has(key) && val !== null && typeof val === 'object') {
        next = redactValue(val, seen, depth + 1);
      } else if (isSensitiveKey(key)) {
        if (val === null || val === undefined || typeof val === 'boolean') {
          next = val;
        } else {
          // Rule 2: string/number -> [REDACTED]; object/array -> whole [REDACTED]
          next = REDACTED;
        }
      } else {
        next = redactValue(val, seen, depth + 1);
      }

      if (!Object.is(next, val)) {
        if (!changed) {
          changed = true;
          outValues = new Array(keys.length);
          for (let j = 0; j < i; j++) {
            outValues[j] = value[keys[j]];
          }
        }
      }
      if (changed) {
        outValues[i] = next;
      }
    }

    if (!changed) return value;

    const proto = Object.getPrototypeOf(value);
    const out = proto === Object.prototype ? {} : Object.create(proto);
    for (let i = 0; i < keys.length; i++) {
      out[keys[i]] = outValues[i];
    }
    // Preserve any non-enumerable own string properties (except those already copied)
    for (const prop of Object.getOwnPropertyNames(value)) {
      if (!Object.prototype.propertyIsEnumerable.call(value, prop)) {
        const desc = Object.getOwnPropertyDescriptor(value, prop);
        if (desc) Object.defineProperty(out, prop, desc);
      }
    }
    // Preserve own Symbol properties (including SAFE_HASHED_KEYS / SAFE_CONTAINER_KEYS)
    for (const sym of Object.getOwnPropertySymbols(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (desc) Object.defineProperty(out, sym, desc);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Hash a raw session identifier to the first 8 lowercase hex characters of its
 * SHA-256 digest so raw session tokens never leave the process.
 */
function hashSessionId(sid) {
  if (sid === null || sid === undefined || sid === '') return null;
  return crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 8);
}

function markSafeHashedKeys(obj, keys) {
  Object.defineProperty(obj, SAFE_HASHED_KEYS, {
    value: keys instanceof Set ? new Set(keys) : new Set(keys),
    enumerable: false,
    configurable: true,
  });
  return obj;
}

function markSafeContainerKeys(obj, keys) {
  Object.defineProperty(obj, SAFE_CONTAINER_KEYS, {
    value: keys instanceof Set ? new Set(keys) : new Set(keys),
    enumerable: false,
    configurable: true,
  });
  return obj;
}

module.exports = {
  REDACTED,
  isSensitiveKey,
  redactString,
  redactValue,
  hashSessionId,
  markSafeHashedKeys,
  markSafeContainerKeys,
};
