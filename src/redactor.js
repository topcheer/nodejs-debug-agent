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

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const HEADER_SECRET_RE = /(\b(?:Authorization|Set-Cookie|Cookie|X-API-Key)\s*:\s*)([^\r\n]+)/gi;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/g;
const CONN_STR_SECRET_RE = /(\b(?:Password|Pwd|AccountKey|SharedAccessKey)\s*=\s*)(?:"[^"]*"|'[^']*'|[^;\s\r\n]+)/gi;
const QUERY_PARAM_RE = /([?&])([^=&#\s]+)=([^&#\s]*)/g;
const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{6,})/gi;
const BASIC_RE = /\b(Basic)\s+([A-Za-z0-9+/=_-]{6,})/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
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
 * Redact secret patterns within a string. If the string parses as a JSON object
 * or array, recursively redact the parsed structure and re-serialize it.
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
          return JSON.stringify(redactValue(parsed, seen, depth + 1));
        }
      } catch {
        // Not valid JSON; fall through to pattern-based string redaction.
      }
    }
  }

  let s = value;
  s = s.replace(PEM_PRIVATE_KEY_RE, REDACTED);
  s = s.replace(PEM_PRIVATE_HEADER_RE, REDACTED);
  s = s.replace(HEADER_SECRET_RE, `$1${REDACTED}`);
  s = s.replace(URL_USERINFO_RE, `$1${REDACTED}@`);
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
  return s;
}

/**
 * Recursively redact any JS value (primitives, arrays, plain objects, Error,
 * Map, Set, nested JSON strings). Always returns a new structure without
 * mutating the input.
 */
function redactValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;

  const t = typeof value;
  if (t === 'string') return redactString(value, seen, depth);
  if (t !== 'object') return value;

  if (depth >= 32) return REDACTED;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (value instanceof Date) return value;
    if (value instanceof RegExp) return value;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message, seen, depth + 1),
      };
    }

    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen, depth + 1));
    }

    const safeHashed = value[SAFE_HASHED_KEYS];
    const safeContainers = value[SAFE_CONTAINER_KEYS];
    const out = {};

    for (const [key, val] of Object.entries(value)) {
      if (safeHashed && safeHashed.has(key) && typeof val === 'string' && HASH_8_HEX_RE.test(val)) {
        out[key] = val;
        continue;
      }

      if (safeContainers && safeContainers.has(key) && val !== null && typeof val === 'object') {
        out[key] = redactValue(val, seen, depth + 1);
        continue;
      }

      if (isSensitiveKey(key)) {
        if (val === null || val === undefined || typeof val === 'boolean') {
          out[key] = val;
        } else {
          // Rule 2: string/number -> [REDACTED]; object/array -> whole [REDACTED]
          out[key] = REDACTED;
        }
        continue;
      }

      out[key] = redactValue(val, seen, depth + 1);
    }

    if (safeHashed) markSafeHashedKeys(out, safeHashed);
    if (safeContainers) markSafeContainerKeys(out, safeContainers);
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
