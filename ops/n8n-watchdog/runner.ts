import { decideRestart, MIN_SQLITE_ERRORS, STALL_MINUTES, type Decision } from './decide.ts';

export const TARGET_CONTAINER_NAME = 'linkaro-mvp-n8n-1';
export const TARGET_COMPOSE_PROJECT = 'linkaro-mvp';
export const TARGET_COMPOSE_SERVICE = 'n8n';
export const DISCOVERY_WORKFLOW_ID = 'ugMCz3Ud55Oof5Qy';
export const STOP_TIMEOUT_SECONDS = 90;
export const HEALTH_TIMEOUT_MS = 120_000;
const MINUTE_MS = 60_000;

export interface ContainerIdentity {
  id: string;
  name: string;
  composeProject: string | null;
  composeService: string | null;
  running: boolean;
}

export interface N8nDbState {
  workflowActive: boolean;
  /** Start time (ms) of last successful scheduled run of the discovery runner, or null. */
  lastSuccessMs: number | null;
  activeExecutionCount: number;
}

export interface WatchdogState {
  lastRestartMs: number | null;
  previousRestartFailed: boolean;
  failedReason: string | null;
  failedAtMs: number | null;
  lastRestartResult: 'ok' | 'failed' | null;
  postRestartVerified: boolean;
}

export type LogEvent = Record<string, unknown> & { event: string };

export interface RunnerDeps {
  nowMs(): number;
  acquireLock(): boolean;
  releaseLock(): void;
  inspectContainer(name: string): Promise<ContainerIdentity | null>;
  readN8nState(containerId: string): Promise<N8nDbState>;
  countSqliteErrors(sinceMs: number): Promise<number>;
  stopContainer(containerId: string, timeoutSeconds: number): Promise<void>;
  startContainer(containerId: string): Promise<void>;
  waitHealthy(containerId: string, timeoutMs: number): Promise<boolean>;
  readState(): WatchdogState;
  writeState(state: WatchdogState): void;
  log(entry: LogEvent): void;
}

export interface RunOptions {
  dryRun: boolean;
}

export type RunResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'checked'; decision: Decision; restarted: boolean };

export function initialState(): WatchdogState {
  return {
    lastRestartMs: null,
    previousRestartFailed: false,
    failedReason: null,
    failedAtMs: null,
    lastRestartResult: null,
    postRestartVerified: false,
  };
}

/** Container must be exactly the linkaro n8n service; anything else is refused. */
export function isTargetContainer(identity: ContainerIdentity | null): identity is ContainerIdentity {
  return (
    identity !== null &&
    identity.name === TARGET_CONTAINER_NAME &&
    identity.composeProject === TARGET_COMPOSE_PROJECT &&
    identity.composeService === TARGET_COMPOSE_SERVICE
  );
}

/**
 * One watchdog check. Every unknown state (failed read, unverified container,
 * failed log scan) ends in "no restart". Restart is performed only after the
 * decision and a re-verification of the same container id immediately before stop.
 */
export async function runWatchdogCheck(deps: RunnerDeps, options: RunOptions): Promise<RunResult> {
  if (!deps.acquireLock()) {
    deps.log({ event: 'skipped', reason: 'lock_held' });
    return { outcome: 'skipped', reason: 'lock_held' };
  }
  try {
    return await checkAndMaybeRestart(deps, options);
  } finally {
    deps.releaseLock();
  }
}

async function checkAndMaybeRestart(deps: RunnerDeps, options: RunOptions): Promise<RunResult> {
  const now = deps.nowMs();
  const state = deps.readState();

  const identity = await deps.inspectContainer(TARGET_CONTAINER_NAME).catch(() => null);
  if (!isTargetContainer(identity)) {
    deps.log({ event: 'unknown_state', reason: 'container_not_verified' });
    return { outcome: 'skipped', reason: 'container_not_verified' };
  }

  let dbState: N8nDbState;
  try {
    dbState = await deps.readN8nState(identity.id);
  } catch {
    deps.log({ event: 'unknown_state', reason: 'n8n_state_unreadable', containerId: shortId(identity.id) });
    return { outcome: 'skipped', reason: 'n8n_state_unreadable' };
  }

  const errorWindowStart = Math.max(now - STALL_MINUTES * MINUTE_MS, state.lastRestartMs ?? 0);
  let sqliteErrorCount: number;
  try {
    sqliteErrorCount = await deps.countSqliteErrors(errorWindowStart);
  } catch {
    deps.log({ event: 'unknown_state', reason: 'logs_unreadable' });
    return { outcome: 'skipped', reason: 'logs_unreadable' };
  }

  if (state.lastRestartMs !== null && !state.postRestartVerified && dbState.lastSuccessMs !== null && dbState.lastSuccessMs > state.lastRestartMs) {
    deps.writeState({ ...state, postRestartVerified: true });
    deps.log({ event: 'post_restart_cycle_ok', lastSuccessMs: dbState.lastSuccessMs });
  }

  const decision = decideRestart({
    nowMs: now,
    workflowActive: dbState.workflowActive,
    lastSuccessMs: dbState.lastSuccessMs,
    sqliteErrorCount,
    activeExecutionCount: dbState.activeExecutionCount,
    lastRestartMs: state.lastRestartMs,
    previousRestartFailed: state.previousRestartFailed,
  });

  deps.log({
    event: 'check',
    containerId: shortId(identity.id),
    workflowActive: dbState.workflowActive,
    lastSuccessMs: dbState.lastSuccessMs,
    sqliteErrorCount,
    sqliteErrorThreshold: MIN_SQLITE_ERRORS,
    activeExecutionCount: dbState.activeExecutionCount,
    decision: decision.action,
    reason: decision.reason,
    dryRun: options.dryRun,
  });

  if (decision.action !== 'restart') {
    return { outcome: 'checked', decision, restarted: false };
  }
  if (options.dryRun) {
    deps.log({ event: 'dry_run_would_restart', containerId: shortId(identity.id) });
    return { outcome: 'checked', decision, restarted: false };
  }

  // Re-verify the exact same container right before stopping it.
  const recheck = await deps.inspectContainer(TARGET_CONTAINER_NAME).catch(() => null);
  if (!isTargetContainer(recheck) || recheck.id !== identity.id) {
    deps.log({ event: 'restart_aborted', reason: 'container_changed_before_stop' });
    return { outcome: 'checked', decision, restarted: false };
  }

  // Count the attempt first so a failing attempt still respects the hourly limit.
  deps.writeState({ ...state, lastRestartMs: now, postRestartVerified: false });
  deps.log({ event: 'restart_started', containerId: shortId(identity.id), stopTimeoutSeconds: STOP_TIMEOUT_SECONDS });

  try {
    await deps.stopContainer(identity.id, STOP_TIMEOUT_SECONDS);
    await deps.startContainer(identity.id);
    const healthy = await deps.waitHealthy(identity.id, HEALTH_TIMEOUT_MS);
    if (!healthy) throw new Error('healthz_not_ok_after_restart');
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'restart_failed';
    deps.writeState({
      ...deps.readState(),
      lastRestartMs: now,
      lastRestartResult: 'failed',
      previousRestartFailed: true,
      failedReason: reason.slice(0, 200),
      failedAtMs: deps.nowMs(),
    });
    deps.log({ event: 'restart_failed', reason: reason.slice(0, 200), action: 'no_retry_manual_reset_required' });
    return { outcome: 'checked', decision, restarted: false };
  }

  deps.writeState({
    ...deps.readState(),
    lastRestartMs: now,
    lastRestartResult: 'ok',
    previousRestartFailed: false,
    failedReason: null,
    failedAtMs: null,
  });
  deps.log({ event: 'restart_ok', containerId: shortId(identity.id), healthz: 'ok' });
  return { outcome: 'checked', decision, restarted: true };
}

export function shortId(id: string): string {
  return id.slice(0, 12);
}
