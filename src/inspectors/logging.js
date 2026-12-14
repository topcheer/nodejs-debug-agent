'use strict';

const { debugTool, debugMutatingTool } = require('../tool-registry');
const { redactValue } = require('../redactor');

// --- In-memory ring buffer for captured logs ---
const MAX_LOGS = 100;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'];
const logBuffer = [];

function captureLog(level, args) {
  try {
    const err = args.find((a) => a instanceof Error);
    const entry = {
      timestamp: new Date().toISOString(),
      timestamp_ms: Date.now(),
      level,
      source: null, // console capture has no logger name
      message: args.map(a => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch (e) {
          return String(a);
        }
      }).join(' '),
      exception: err ? (err.stack || err.message) : null,
    };
    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOGS) logBuffer.shift();
  } catch (e) {
    // Never let logging capture crash the app
  }
}

// --- Auto-capture console.log/warn/error ---
let _patched = false;
function patchConsole() {
  if (_patched) return;
  _patched = true;

  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  console.log = function (...args) {
    captureLog('info', args);
    return origLog.apply(console, args);
  };
  console.warn = function (...args) {
    captureLog('warn', args);
    return origWarn.apply(console, args);
  };
  console.error = function (...args) {
    captureLog('error', args);
    return origError.apply(console, args);
  };
}

// Patch immediately on load
patchConsole();

// --- Registered loggers registry ---
const loggers = new Map();

/**
 * Register a logger instance for inspection.
 * Supports winston, pino, bunyan, and custom loggers.
 */
function registerLogger(name, logger) {
  loggers.set(name, logger);
}

/**
 * Detect logger type and extract relevant info.
 */
function getLoggerInfo(name, logger) {
  const info = { name, type: 'unknown' };

  try {
    // Winston detection
    if (logger && typeof logger.level === 'string' && typeof logger.transports !== 'undefined') {
      info.type = 'winston';
      info.level = logger.level;
      info.transports = (Array.isArray(logger.transports) ? logger.transports : []).map(t => {
        const tInfo = { type: t.constructor ? t.constructor.name : 'unknown' };
        if (t.level) tInfo.level = t.level;
        return tInfo;
      });
    }
    // Pino detection
    else if (logger && typeof logger.level === 'string' && typeof logger.child === 'function') {
      info.type = 'pino';
      info.level = logger.level;
      info.transports = ['pino destination'];
    }
    // Bunyan detection
    else if (logger && typeof logger.level === 'function' && typeof logger.streams !== 'undefined') {
      info.type = 'bunyan';
      info.level = logger.level();
      info.streams = (logger.streams || []).map(s => ({
        type: s.type || 'stream',
        level: s.level,
      }));
    }
    // Generic fallback
    else {
      info.level = typeof logger.level === 'string' ? logger.level :
        typeof logger.level === 'function' ? safeCall(logger, 'level') : 'unknown';
    }
  } catch (e) {
    info.error = e.message;
  }

  return info;
}

function safeCall(obj, method) {
  try {
    return obj[method]();
  } catch (e) {
    return undefined;
  }
}

// get_log_buffer — return recent log entries from the ring buffer (M8 contract)
debugTool('get_log_buffer', 'Recent log entries from the built-in ring buffer (console.log/warn/error capture), newest first, filtered by level, source, text and age', {
  limit: { type: 'integer', description: 'Entries to return, newest first (1 to 200, default 20).', required: false },
  level: { type: 'string', description: 'The lowest level to return: debug, info, warn, error, fatal.', required: false },
  source: { type: 'string', description: 'Only this logger (its name). Console capture has no logger name.', required: false },
  contains: { type: 'string', description: 'Only entries whose message holds this text (case-insensitive).', required: false },
  since_seconds: { type: 'integer', description: 'Only entries newer than this many seconds.', required: false },
})(
  async function getLogBuffer({ limit, level, source, contains, since_seconds }) {
    const asked = Number(limit);
    // Default 20 (contract, corrected 2026-12-14): 20 entries keep a typical answer inside the M6 budget.
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 200) : 20;
    const lowest = typeof level === 'string' && level ? level.toLowerCase() : null;
    const lowestRank = LOG_LEVELS.indexOf(lowest);
    const text = typeof contains === 'string' && contains ? contains.toLowerCase() : null;
    const seconds = Number(since_seconds);
    const cutoff = Number.isFinite(seconds) && seconds >= 0 && since_seconds !== undefined && since_seconds !== null
      ? Date.now() - seconds * 1000
      : null;

    let entries = [...logBuffer].reverse(); // most recent first
    entries = entries.filter((e) => {
      if (lowest) {
        if (lowestRank >= 0 ? LOG_LEVELS.indexOf(e.level) < lowestRank : e.level !== lowest) return false;
      }
      if (source && e.source !== source) return false;
      if (text && !String(e.message).toLowerCase().includes(text)) return false;
      if (cutoff !== null && !(e.timestamp_ms > cutoff)) return false;
      return true;
    });
    entries = entries.slice(0, cap);
    return {
      total: logBuffer.length,
      total_captured: logBuffer.length,
      returned: entries.length,
      entries: redactValue(entries),
      filters: { level: lowest, source: source || null, contains: contains || null, since_seconds: cutoff !== null ? seconds : null, limit: cap },
    };
  }
);

// get_log_level — get current log level for registered loggers
debugTool('get_log_level', 'Get current log level for registered loggers (winston, pino, bunyan). Shows logger name, level, and transports.', {
  logger_name: { type: 'string', description: 'Specific logger name (omit to list all)', required: false },
})(
  async function getLogLevel({ logger_name }) {
    if (logger_name) {
      const logger = loggers.get(logger_name);
      if (!logger) {
        return { error: `No logger registered with name: ${logger_name}` };
      }
      return getLoggerInfo(logger_name, logger);
    }

    const all = [];
    for (const [name, logger] of loggers) {
      all.push(getLoggerInfo(name, logger));
    }
    return {
      logger_count: all.length,
      loggers: all,
    };
  }
);

// set_log_level — dynamically change log level (mutating: changes host logger state)
debugMutatingTool('set_log_level', 'Dynamically change the log level of a registered logger', {
  logger_name: { type: 'string', description: 'Name of the registered logger', required: true },
  level: { type: 'string', description: 'New log level (debug, info, warn, error)', required: true },
})(
  async function setLogLevel({ logger_name, level }) {
    const logger = loggers.get(logger_name);
    if (!logger) {
      return { error: `No logger registered with name: ${logger_name}` };
    }

    const validLevels = ['trace', 'debug', 'verbose', 'info', 'warn', 'warning', 'error', 'fatal', 'silent', 'none'];
    const normalized = String(level).toLowerCase();
    if (!validLevels.includes(normalized)) {
      return { error: `Invalid level: ${level}. Valid levels: ${validLevels.join(', ')}` };
    }

    try {
      // Winston
      if (typeof logger.level === 'string' || typeof logger.level === 'function') {
        logger.level = normalized;
        return { success: true, logger: logger_name, level: normalized };
      }
      // Pino / Bunyan
      if (typeof logger.level === 'function') {
        logger.level(normalized);
        return { success: true, logger: logger_name, level: normalized };
      }

      return { error: `Cannot determine how to set level on logger: ${logger_name}` };
    } catch (e) {
      return { error: e.message };
    }
  }
);

// get_log_transports — list configured transports/handlers
debugTool('get_log_transports', 'List configured transports/handlers for registered loggers', {
  logger_name: { type: 'string', description: 'Specific logger name (omit to list all)', required: false },
})(
  async function getLogTransports({ logger_name }) {
    function extractTransports(name, logger) {
      const info = getLoggerInfo(name, logger);
      return { name, type: info.type, transports: info.transports || [] };
    }

    if (logger_name) {
      const logger = loggers.get(logger_name);
      if (!logger) {
        return { error: `No logger registered with name: ${logger_name}` };
      }
      return extractTransports(logger_name, logger);
    }

    const result = [];
    for (const [name, logger] of loggers) {
      result.push(extractTransports(name, logger));
    }
    return { logger_count: result.length, loggers: result };
  }
);

module.exports = { registerLogger, captureLog };
