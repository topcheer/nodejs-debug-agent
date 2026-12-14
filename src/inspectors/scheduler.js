'use strict';

const { debugTool } = require('../tool-registry');

// Registry of scheduled jobs and their execution history
const scheduledJobs = new Map();
const jobHistory = new Map(); // jobId -> array of { time, status, duration_ms, error? }
const MAX_HISTORY = 20;

/**
 * Register a scheduled/cron job for inspection.
 * @param {string} name - Identifier for this job
 * @param {string} schedule - Cron expression or interval description (e.g. every 30 min cron, '30s')
 * @param {object} jobObj - Job object or timer reference { id?, fn?, lastRun?, nextRun? }
 */
function registerScheduledJob(name, schedule, jobObj) {
  const entry = {
    name,
    schedule,
    registeredAt: new Date().toISOString(),
    lastRun: null,
    nextRun: null,
    runCount: 0,
    ...jobObj,
  };
  scheduledJobs.set(name, entry);
  if (!jobHistory.has(name)) jobHistory.set(name, []);
}

/**
 * Record a job execution in the history ring buffer.
 */
function recordJobExecution(name, status, durationMs, error) {
  if (!jobHistory.has(name)) jobHistory.set(name, []);
  const history = jobHistory.get(name);
  history.push({
    time: new Date().toISOString(),
    status,
    duration_ms: durationMs,
    error: error || undefined,
  });
  // Ring buffer: keep last MAX_HISTORY entries
  if (history.length > MAX_HISTORY) {
    history.splice(0, history.length - MAX_HISTORY);
  }

  // Update the job's runCount and lastRun
  const job = scheduledJobs.get(name);
  if (job) {
    job.runCount = (job.runCount || 0) + 1;
    job.lastRun = history[history.length - 1].time;
  }
}

// ── get_scheduled_jobs ────────────────────────────────────────────
debugTool('get_scheduled_jobs', 'List registered cron/scheduled jobs from node-cron, node-schedule, or custom timers. Shows schedule, run count, last/next run, and status.', {})(
  async function getScheduledJobs() {
    // Also auto-discover node-cron and node-schedule tasks
    autoDiscoverJobs();

    if (scheduledJobs.size === 0) {
      return { status: 'No scheduled jobs registered. Call registerScheduledJob(name, schedule, jobObj) first.' };
    }

    const jobs = [];
    for (const [name, job] of scheduledJobs) {
      const history = jobHistory.get(name) || [];
      const lastRun = history.length > 0 ? history[history.length - 1] : null;

      jobs.push({
        name,
        schedule: job.schedule,
        run_count: job.runCount || 0,
        last_run: job.lastRun || null,
        next_run: job.nextRun || null,
        status: job.status || (lastRun ? lastRun.status : 'idle'),
        registered_at: job.registeredAt,
        last_status: lastRun?.status || null,
        last_duration_ms: lastRun?.duration_ms || null,
      });
    }

    return {
      job_count: jobs.length,
      jobs,
    };
  }
);

// ── get_job_history ───────────────────────────────────────────────
// Status texts are kept as recorded, folded to the contract's three where they are
// a common spelling of them (success | failed | running).
function normalizeRunStatus(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'success' || s === 'ok' || s === 'completed') return 'success';
  if (s === 'failed' || s === 'fail' || s === 'error') return 'failed';
  if (s === 'running' || s === 'started' || s === 'start') return 'running';
  return status === undefined || status === null ? null : String(status);
}

function summarizeJobHistory(name, history, limit) {
  const newestFirst = [...history].reverse();
  const shown = newestFirst.slice(0, limit);
  const durations = history.filter((h) => typeof h.duration_ms === 'number').map((h) => h.duration_ms);
  const last = history.length > 0 ? history[history.length - 1] : null;
  return {
    job_name: name,
    total_runs: history.length,
    successful: history.filter((h) => normalizeRunStatus(h.status) === 'success').length,
    failed: history.filter((h) => normalizeRunStatus(h.status) === 'failed').length,
    avg_duration_ms: durations.length > 0 ? +(durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(2) : null,
    last_run: last ? last.time : null,
    last_status: last ? normalizeRunStatus(last.status) : null,
    last_error: last && last.error ? String(last.error) : null,
    entry_count: history.length,
    history: shown.map((h) => ({
      started_at: h.time,
      duration_ms: typeof h.duration_ms === 'number' ? h.duration_ms : null,
      status: normalizeRunStatus(h.status),
      error: h.error ? String(h.error) : null,
      time: h.time,
    })),
  };
}

debugTool('get_job_history', 'Recent runs of scheduled jobs: runs, successes, failures, average duration, last run and the newest history entries (newest first, at most limit)', {
  job_name: { type: 'string', description: 'Only this job. If omitted, every job with recorded history.', required: false },
  limit: { type: 'integer', description: 'History entries per job, newest first (1 to 500, default 50).', required: false },
})(
  async function getJobHistory({ job_name, limit }) {
    const asked = Number(limit);
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 500) : 50;
    const registered = [...scheduledJobs.keys()];

    if (job_name) {
      const history = jobHistory.get(job_name);
      if (!history) {
        const message = `Job "${job_name}" is not registered (registered: ${registered.length ? registered.join(', ') : 'none'}). Call registerScheduledJob(name, schedule, job) and recordJobExecution(name, status, durationMs, error) to record runs.`;
        return {
          error: `Job "${job_name}" not found`,
          registered_jobs: registered,
          job_count: 0,
          jobs: [],
          available: registered,
          message,
        };
      }
      const entry = summarizeJobHistory(job_name, history, cap);
      return {
        job_name,
        entry_count: history.length,
        history,
        job_count: 1,
        jobs: [entry],
        available: null,
        message: null,
      };
    }

    // All jobs
    const jobs = [];
    for (const [name, history] of jobHistory) {
      jobs.push(summarizeJobHistory(name, history, cap));
    }

    if (jobs.length === 0) {
      const message = 'No job execution history recorded yet. Call registerScheduledJob(name, schedule, job) and recordJobExecution(name, status, durationMs, error) to record runs.';
      return { status: 'No job execution history recorded yet.', job_count: 0, jobs: [], available: null, message };
    }

    return { job_count: jobs.length, jobs, available: null, message: null };
  }
);

// ── Auto-discovery ────────────────────────────────────────────────

function autoDiscoverJobs() {
  // Try node-cron
  try {
    const cron = require('node-cron');
    // node-cron doesn't expose registered tasks publicly, but we check require.cache
    for (const [id, mod] of Object.entries(require.cache)) {
      if (id.includes('node-cron') && mod.exports) {
        // Tasks are usually stored by the user; we can't introspect them directly
      }
    }
  } catch {}

  // Try node-schedule
  try {
    const schedule = require('node-schedule');
    if (schedule && typeof schedule.scheduledJobs === 'object') {
      for (const [name, job] of Object.entries(schedule.scheduledJobs)) {
        if (!scheduledJobs.has(name) && job) {
          scheduledJobs.set(name, {
            name,
            schedule: job.name || 'unknown',
            source: 'node-schedule',
            runCount: 0,
            lastRun: null,
            nextRun: job.nextInvocation ? safeNextInvocation(job) : null,
          });
          if (!jobHistory.has(name)) jobHistory.set(name, []);
        }
      }
    }
  } catch {}
}

function safeNextInvocation(job) {
  try {
    const next = typeof job.nextInvocation === 'function' ? job.nextInvocation() : null;
    return next ? next.toISOString() : null;
  } catch { return null; }
}

module.exports = { registerScheduledJob, recordJobExecution, scheduledJobs, jobHistory };
