export const STALL_MINUTES = 40;
export const MIN_SQLITE_ERRORS = 3;
export const MAX_RESTARTS_PER_HOUR = 1;

const MINUTE_MS = 60_000;

export interface WatchdogFacts {
  nowMs: number;
  workflowActive: boolean;
  /** Start time (ms) of the last successful scheduled (trigger) run, or null if none recorded. */
  lastSuccessMs: number | null;
  /** Count of SQLite lock/tick errors in the log window. */
  sqliteErrorCount: number;
  /** Executions still running, new or waiting in n8n. */
  activeExecutionCount: number;
  /** Time of the last automatic restart performed by the watchdog, or null. */
  lastRestartMs: number | null;
  /** True after a restart failed; automatic restarts stay blocked until a person clears it. */
  previousRestartFailed: boolean;
}

export type Decision =
  | { action: 'none'; reason: string }
  | { action: 'deferred'; reason: string }
  | { action: 'blocked'; reason: string }
  | { action: 'restart'; reason: string };

/**
 * Pure decision: is the schedule stalled badly enough to restart n8n?
 * Restart requires ALL of: workflow active, no success for >= STALL_MINUTES
 * (counted from the later of last success and last restart), repeated SQLite
 * errors in the same window, no active executions, and the hourly limit not reached.
 */
export function decideRestart(facts: WatchdogFacts): Decision {
  if (!facts.workflowActive) {
    return { action: 'none', reason: 'workflow_inactive' };
  }
  if (facts.previousRestartFailed) {
    return { action: 'blocked', reason: 'previous_restart_failed_manual_reset_required' };
  }
  if (facts.lastSuccessMs === null) {
    return { action: 'none', reason: 'no_success_recorded' };
  }

  const stallStartMs = Math.max(facts.lastSuccessMs, facts.lastRestartMs ?? 0);
  const stalledMs = facts.nowMs - stallStartMs;
  if (stalledMs < STALL_MINUTES * MINUTE_MS) {
    return { action: 'none', reason: 'schedule_within_threshold' };
  }
  if (facts.sqliteErrorCount < MIN_SQLITE_ERRORS) {
    return { action: 'none', reason: 'no_repeated_sqlite_errors' };
  }
  if (facts.activeExecutionCount > 0) {
    return { action: 'deferred', reason: 'active_executions_in_progress' };
  }
  if (
    facts.lastRestartMs !== null &&
    facts.nowMs - facts.lastRestartMs < (60 / MAX_RESTARTS_PER_HOUR) * MINUTE_MS
  ) {
    return { action: 'blocked', reason: 'hourly_restart_limit_reached' };
  }
  return { action: 'restart', reason: 'schedule_stalled_with_sqlite_errors' };
}
