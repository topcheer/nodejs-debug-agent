'use strict';

/**
 * Trusted-proxy client IP resolution (M4 shared contract).
 *
 * Determines the client address from the direct socket peer (`remoteAddress`)
 * and request headers (`X-Forwarded-For` only - `X-Real-IP`, `CF-Connecting-IP`,
 * etc. are ignored):
 *
 *   1. Default trusted proxies: loopback (`127.0.0.0/8`, `::1`) and private /
 *      link-local ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
 *      `fc00::/7`, `fe80::/10`), plus any IPs/CIDRs configured in
 *      `DEBUG_AGENT_TRUSTED_PROXIES`.
 *   2. If the direct peer is NOT trusted, all forwarding headers are ignored
 *      and the normalized direct peer address is returned.
 *   3. If the direct peer IS trusted, `X-Forwarded-For` entries are walked from
 *      right to left, skipping trusted proxies; the first untrusted address is
 *      returned. Parsing stops on the first invalid entry, returning the last
 *      valid address seen.
 *   4. IPv6 brackets, ports, and zone IDs (`[::1]:1234`, `fe80::1%eth0`) are
 *      stripped; IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are normalized
 *      to IPv4.
 */

const net = require('net');

const PARSED_TAG = Symbol('debugAgentTrustedProxies');

function ipv4ToBytes(ip) {
  const parts = ip.split('.');
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    out[i] = Number(parts[i]);
  }
  return out;
}

function parseIPv6Groups(segment) {
  if (!segment) return [];
  const parts = segment.split(':');
  const groups = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.includes('.')) {
      const v4 = ipv4ToBytes(part);
      groups.push((v4[0] << 8) | v4[1]);
      groups.push((v4[2] << 8) | v4[3]);
    } else {
      groups.push(parseInt(part, 16));
    }
  }
  return groups;
}

function ipv6ToBytes(ip) {
  const doubleIdx = ip.indexOf('::');
  let left = [];
  let right = [];
  if (doubleIdx >= 0) {
    left = parseIPv6Groups(ip.slice(0, doubleIdx));
    right = parseIPv6Groups(ip.slice(doubleIdx + 2));
  } else {
    left = parseIPv6Groups(ip);
  }
  const zeros = 8 - (left.length + right.length);
  const words = new Uint16Array(8);
  let pos = 0;
  for (let i = 0; i < left.length; i++) words[pos++] = left[i];
  for (let i = 0; i < zeros; i++) words[pos++] = 0;
  for (let i = 0; i < right.length; i++) words[pos++] = right[i];

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (words[i] >> 8) & 0xff;
    out[i * 2 + 1] = words[i] & 0xff;
  }
  return out;
}

function isIPv4MappedBytes(bytes) {
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function bytesToIPv4(bytes, offset = 0) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

/**
 * Parse and normalize a single IP address (stripping optional brackets, port,
 * and IPv6 zone ID; normalizing IPv4-mapped IPv6 to IPv4).
 *
 * @param {string|null|undefined} raw
 * @returns {{ ip: string, family: 4 | 6, bytes: Uint8Array } | null}
 */
function parseIP(raw) {
  if (raw === null || raw === undefined) return null;
  let host = String(raw).trim();
  if (!host) return null;

  let bracketed = false;
  if (host.startsWith('[')) {
    const match = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!match) return null;
    host = match[1];
    bracketed = true;
  }

  // Strip IPv6 zone ID (e.g. fe80::1%eth0 or fe80::1%25en0)
  const pct = host.indexOf('%');
  if (pct >= 0) {
    host = host.slice(0, pct);
  }

  let family = net.isIP(host);
  if (family === 0 && !bracketed) {
    // Check unbracketed IPv4:port
    const firstColon = host.indexOf(':');
    const lastColon = host.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      const ipPart = host.slice(0, firstColon);
      const portPart = host.slice(firstColon + 1);
      if (/^\d+$/.test(portPart) && net.isIP(ipPart) === 4) {
        host = ipPart;
        family = 4;
      }
    }
  }

  if (family === 4) {
    return { ip: host, family: 4, bytes: ipv4ToBytes(host) };
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(host);
    if (isIPv4MappedBytes(bytes)) {
      const v4 = bytesToIPv4(bytes, 12);
      return { ip: v4, family: 4, bytes: bytes.slice(12) };
    }
    return { ip: host.toLowerCase(), family: 6, bytes };
  }
  return null;
}

function parseCIDR(entry) {
  const slash = entry.indexOf('/');
  if (slash < 0) {
    const parsed = parseIP(entry);
    if (!parsed) return null;
    return { family: parsed.family, bytes: parsed.bytes, prefixLen: parsed.family === 4 ? 32 : 128 };
  }

  const addrPart = entry.slice(0, slash).trim();
  const prefixStr = entry.slice(slash + 1).trim();
  if (!addrPart || !/^\d+$/.test(prefixStr)) return null;
  const prefixLen = Number(prefixStr);

  // Strip optional brackets/zone on CIDR address part
  let cleanAddr = addrPart;
  if (cleanAddr.startsWith('[') && cleanAddr.endsWith(']')) {
    cleanAddr = cleanAddr.slice(1, -1);
  }
  const pct = cleanAddr.indexOf('%');
  if (pct >= 0) cleanAddr = cleanAddr.slice(0, pct);

  const family = net.isIP(cleanAddr);
  if (family === 4) {
    if (prefixLen < 0 || prefixLen > 32) return null;
    return { family: 4, bytes: ipv4ToBytes(cleanAddr), prefixLen };
  }
  if (family === 6) {
    if (prefixLen < 0 || prefixLen > 128) return null;
    const bytes = ipv6ToBytes(cleanAddr);
    if (isIPv4MappedBytes(bytes) && prefixLen >= 96) {
      return { family: 4, bytes: bytes.slice(12), prefixLen: prefixLen - 96 };
    }
    return { family: 6, bytes, prefixLen };
  }
  return null;
}

function matchesCIDR(parsed, cidr) {
  if (parsed.family !== cidr.family) return false;
  const fullBytes = Math.floor(cidr.prefixLen / 8);
  const remBits = cidr.prefixLen % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (parsed.bytes[i] !== cidr.bytes[i]) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((parsed.bytes[fullBytes] & mask) !== (cidr.bytes[fullBytes] & mask)) {
      return false;
    }
  }
  return true;
}

// Default trusted ranges: loopback + RFC1918 + IPv6 loopback/ULA/link-local.
const DEFAULT_TRUSTED_NETS = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
].map(parseCIDR);

function isTrusted(parsed, extraNets) {
  for (let i = 0; i < DEFAULT_TRUSTED_NETS.length; i++) {
    if (matchesCIDR(parsed, DEFAULT_TRUSTED_NETS[i])) return true;
  }
  if (extraNets) {
    for (let i = 0; i < extraNets.length; i++) {
      if (matchesCIDR(parsed, extraNets[i])) return true;
    }
  }
  return false;
}

/**
 * Split a comma-separated trusted-proxy setting (string or string[]) into
 * trimmed non-empty entry strings.
 *
 * @param {string|string[]|null|undefined} raw
 * @returns {string[]}
 */
function normalizeTrustedProxyEntries(raw) {
  if (raw === null || raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return items.map((s) => String(s).trim()).filter(Boolean);
}

/**
 * Parse `DEBUG_AGENT_TRUSTED_PROXIES` (comma-separated IPs/CIDRs or string[])
 * once at startup into a reusable matcher structure for `resolveClientIP`.
 * Invalid entries log a one-line warning and are ignored without throwing.
 *
 * @param {string|string[]|object|null|undefined} raw
 * @returns {{ extraNets: Array<{ family: 4|6, bytes: Uint8Array, prefixLen: number }> }}
 */
function parseTrustedProxies(raw) {
  if (raw && typeof raw === 'object' && raw[PARSED_TAG]) {
    return raw;
  }
  const entries = normalizeTrustedProxyEntries(raw);
  const extraNets = [];
  for (const entry of entries) {
    const cidr = parseCIDR(entry);
    if (!cidr) {
      console.warn(`[debug-agent] WARNING: ignoring invalid DEBUG_AGENT_TRUSTED_PROXIES entry: "${entry}"`);
      continue;
    }
    extraNets.push(cidr);
  }
  const parsed = { extraNets };
  Object.defineProperty(parsed, PARSED_TAG, { value: true, enumerable: false });
  return parsed;
}

// Startup-parsed default list from process.env.DEBUG_AGENT_TRUSTED_PROXIES
// (parsed once at module load; never re-parsed on the per-request hot path).
const DEFAULT_ENV_TRUSTED_PROXIES = parseTrustedProxies(process.env.DEBUG_AGENT_TRUSTED_PROXIES || '');

function getXForwardedFor(headers) {
  if (!headers || typeof headers !== 'object') return '';
  let val = headers['x-forwarded-for'];
  if (val === undefined) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'x-forwarded-for') {
        val = headers[k];
        break;
      }
    }
  }
  if (val === undefined || val === null) return '';
  return Array.isArray(val) ? val.join(',') : String(val);
}

/**
 * Resolve the effective client IP address from the direct socket peer address
 * (`req.socket.remoteAddress`) and request headers (`req.headers`).
 *
 * Only `X-Forwarded-For` is consulted, and ONLY when the direct peer is a
 * trusted proxy (loopback, RFC1918 private, IPv6 ULA/link-local/`::1`, or in
 * `trustedProxies`). Trusted proxy hops are skipped from right to left; the
 * first untrusted hop is returned. Invalid entries stop the walk and return
 * the last valid IP seen.
 *
 * Pass a pre-parsed matcher from `parseTrustedProxies()` for `trustedProxies`
 * on hot paths to avoid per-request string parsing. When omitted, uses the
 * startup-parsed `DEBUG_AGENT_TRUSTED_PROXIES` environment variable.
 *
 * @param {string|null|undefined} remoteAddress - Direct socket peer address (`req.socket.remoteAddress`)
 * @param {Record<string, string | string[] | undefined>|null|undefined} [headers] - Request headers object
 * @param {object|string|string[]|null|undefined} [trustedProxies] - Pre-parsed list from `parseTrustedProxies()`, or raw list
 * @returns {string} Resolved client IP address
 */
function resolveClientIP(remoteAddress, headers, trustedProxies) {
  const peer = parseIP(remoteAddress);
  if (!peer) {
    return String(remoteAddress || '').trim();
  }

  const list = trustedProxies === undefined || trustedProxies === null
    ? DEFAULT_ENV_TRUSTED_PROXIES
    : parseTrustedProxies(trustedProxies);
  const extraNets = list.extraNets;

  if (!isTrusted(peer, extraNets)) {
    return peer.ip;
  }

  const xff = getXForwardedFor(headers);
  if (!xff) {
    return peer.ip;
  }

  const parts = xff.split(',');
  let lastValid = peer.ip;
  for (let i = parts.length - 1; i >= 0; i--) {
    const hop = parseIP(parts[i]);
    if (!hop) {
      return lastValid;
    }
    if (!isTrusted(hop, extraNets)) {
      return hop.ip;
    }
    lastValid = hop.ip;
  }

  return lastValid;
}

module.exports = {
  resolveClientIP,
  parseTrustedProxies,
  normalizeTrustedProxyEntries,
  parseIP,
};
