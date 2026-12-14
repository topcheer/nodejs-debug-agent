'use strict';

const fs = require('fs');
const path = require('path');
const { debugTool } = require('../tool-registry');

// get_fd_info — open file descriptor count and system limits
debugTool('get_fd_info', 'Get open file descriptor count and system limits (RLIMIT_NOFILE). Works on Linux via /proc/self/fd and macOS via process methods.', {})(
  async function getFdInfo() {
    const info = {
      platform: process.platform,
      open_fds: null,
      soft_limit: null,
      hard_limit: null,
    };

    // Get RLIMIT_NOFILE
    try {
      // Node.js doesn't have a direct API for rlimit, try using process resource info
      if (typeof process.resourceUsage === 'function') {
        info.resource_usage_available = true;
      }
    } catch (e) {}

    // Try to get open FDs count (M8: readdir on the thread pool, not readdirSync)
    try {
      if (process.platform === 'linux') {
        // Linux: read /proc/self/fd
        const fdDir = '/proc/self/fd';
        const fds = await fs.promises.readdir(fdDir);
        info.open_fds = fds.length;
        info.method = '/proc/self/fd';
      } else if (process.platform === 'darwin') {
        // macOS: use lsof or estimate from active handles
        // Try process._getActiveHandles as an approximation
        const handles = process._getActiveHandles ? process._getActiveHandles() : [];
        const fdCount = handles.filter(h => h && h.fd !== undefined && h.fd !== null).length;
        info.open_fds = fdCount;
        info.estimated = true;
        info.method = 'active_handles (approximation)';
        info.note = 'macOS does not expose exact FD count directly; this is an approximation from active handles';
      } else {
        info.open_fds = null;
        info.method = 'unsupported platform';
        info.note = `FD counting not supported on platform: ${process.platform}`;
      }
    } catch (e) {
      info.error = e.message;
    }

    // Try to get soft/hard limits. M8: this used to be two execSync('ulimit')
    // shell spawns (about 10 ms of blocked event loop, up to the 2 s timeout on
    // a stuck shell). Linux reads the process's own limits file; elsewhere the
    // same shell command runs asynchronously on the thread pool.
    if (process.platform === 'linux') {
      const limits = await readProcSelfLimits();
      if (limits) {
        info.soft_limit = limits.soft;
        info.hard_limit = limits.hard;
      }
    }
    if (info.soft_limit === null && (process.platform === 'linux' || process.platform === 'darwin')) {
      const limits = await readUlimitAsync();
      if (limits) {
        info.soft_limit = limits.soft;
        info.hard_limit = limits.hard;
      }
    }
    return info;
  }
);

/** "Max open files  soft hard" from /proc/self/limits; null when unavailable. */
async function readProcSelfLimits() {
  try {
    const text = await fs.promises.readFile('/proc/self/limits', 'utf8');
    for (const line of text.split('\n')) {
      if (!line.startsWith('Max open files')) continue;
      const fields = line.trim().split(/\s+/);
      return { soft: parseLimit(fields[3]), hard: parseLimit(fields[4]) };
    }
  } catch (e) {}
  return null;
}

/** `ulimit -n` and `ulimit -Hn` in one asynchronous shell; null on failure. */
function readUlimitAsync() {
  return new Promise((resolve) => {
    let execFile;
    try {
      ({ execFile } = require('child_process'));
    } catch (e) {
      resolve(null);
      return;
    }
    execFile('/bin/sh', ['-c', 'ulimit -n; ulimit -Hn'], { timeout: 2000, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(null);
      const [soft, hard] = String(stdout).trim().split(/\s+/);
      resolve({ soft: parseLimit(soft), hard: parseLimit(hard) });
    });
  });
}

/** A numeric rlimit, or null for "unlimited" / unparsable text. */
function parseLimit(text) {
  return parseInt(text, 10) || null;
}
