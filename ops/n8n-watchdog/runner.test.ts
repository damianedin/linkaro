import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialState,
  runWatchdogCheck,
  TARGET_COMPOSE_PROJECT,
  TARGET_COMPOSE_SERVICE,
  TARGET_CONTAINER_NAME,
  type ContainerIdentity,
  type LogEvent,
  type N8nDbState,
  type RunnerDeps,
  type WatchdogState,
} from './runner.ts';

const NOW = Date.parse('2026-12-07T02:00:00Z');
const min = (n: number): number => n * 60_000;
const TARGET_ID = 'b72dbd43cc65fc3fbb6a84f24618bcff999d6f13c105b647d5934731fd6d611c';

interface Harness {
  deps: RunnerDeps;
  calls: string[];
  logs: LogEvent[];
  state: () => WatchdogState;
}

interface Scenario {
  identity?: ContainerIdentity | null;
  identityAfter?: ContainerIdentity | null;
  db?: N8nDbState | 'unreadable';
  sqliteErrors?: number | 'unreadable';
  state?: Partial<WatchdogState>;
  lockHeld?: boolean;
  stopFails?: boolean;
  healthy?: boolean;
}

function identity(overrides: Partial<ContainerIdentity> = {}): ContainerIdentity {
  return {
    id: TARGET_ID,
    name: TARGET_CONTAINER_NAME,
    composeProject: TARGET_COMPOSE_PROJECT,
    composeService: TARGET_COMPOSE_SERVICE,
    running: true,
    ...overrides,
  };
}

/** Stalled schedule: last success 45 min ago, nothing running. */
function stalledDb(overrides: Partial<N8nDbState> = {}): N8nDbState {
  return { workflowActive: true, lastSuccessMs: NOW - min(45), activeExecutionCount: 0, ...overrides };
}

function harness(s: Scenario): Harness {
  const calls: string[] = [];
  const logs: LogEvent[] = [];
  let state: WatchdogState = { ...initialState(), ...s.state };
  let inspectCount = 0;
  const deps: RunnerDeps = {
    nowMs: () => NOW,
    acquireLock: () => {
      calls.push('acquireLock');
      return !s.lockHeld;
    },
    releaseLock: () => {
      calls.push('releaseLock');
    },
    inspectContainer: async () => {
      inspectCount += 1;
      calls.push('inspect');
      const value = inspectCount === 1 ? s.identity : (s.identityAfter ?? s.identity);
      if (value === undefined) return identity();
      return value;
    },
    readN8nState: async () => {
      calls.push('readN8nState');
      if (s.db === 'unreadable') throw new Error('db');
      return s.db ?? stalledDb();
    },
    countSqliteErrors: async () => {
      calls.push('countSqliteErrors');
      if (s.sqliteErrors === 'unreadable') throw new Error('logs');
      return s.sqliteErrors ?? 5;
    },
    stopContainer: async () => {
      calls.push('stop');
      if (s.stopFails) throw new Error('stop_failed');
    },
    startContainer: async () => {
      calls.push('start');
    },
    waitHealthy: async () => {
      calls.push('healthz');
      return s.healthy ?? true;
    },
    readState: () => state,
    writeState: (next) => {
      calls.push('writeState');
      state = next;
    },
    log: (entry) => {
      logs.push(entry);
    },
  };
  return { deps, calls, logs, state: () => state };
}

const LIVE = { dryRun: false };

test('healthy schedule (last success 5 min ago): no restart', async () => {
  const h = harness({ db: stalledDb({ lastSuccessMs: NOW - min(5) }), sqliteErrors: 9 });
  const r = await runWatchdogCheck(h.deps, LIVE);
  assert.equal(r.outcome === 'checked' && r.restarted, false);
  assert.ok(!h.calls.includes('stop'));
});

test('one missed cycle (20 min) does not restart', async () => {
  const h = harness({ db: stalledDb({ lastSuccessMs: NOW - min(20) }), sqliteErrors: 9 });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
});

test('40+ min stall with repeated SQLite errors and no active runs restarts the exact container', async () => {
  const h = harness({});
  const r = await runWatchdogCheck(h.deps, LIVE);
  assert.equal(r.outcome === 'checked' && r.restarted, true);
  assert.deepEqual(h.calls.filter((c) => ['stop', 'start', 'healthz'].includes(c)), ['stop', 'start', 'healthz']);
  assert.equal(h.state().lastRestartResult, 'ok');
  assert.equal(h.state().previousRestartFailed, false);
});

test('stall without repeated SQLite errors (2 lines) does not restart', async () => {
  const h = harness({ sqliteErrors: 2 });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
});

test('active executions defer the restart and nothing is interrupted', async () => {
  const h = harness({ db: stalledDb({ activeExecutionCount: 1 }) });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
  assert.equal(h.logs.find((l) => l.event === 'check')?.decision, 'deferred');
});

test('unreadable n8n state (unknown execution state) never restarts', async () => {
  const h = harness({ db: 'unreadable' });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
  assert.ok(h.logs.some((l) => l.event === 'unknown_state' && l.reason === 'n8n_state_unreadable'));
});

test('unreadable container logs never restarts', async () => {
  const h = harness({ sqliteErrors: 'unreadable' });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
});

test('container with a different name is never touched', async () => {
  const h = harness({ identity: identity({ name: 'n8n-linkaro' }) });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
  assert.ok(!h.calls.includes('readN8nState'));
});

test('container from another compose service or project is refused', async () => {
  const h1 = harness({ identity: identity({ composeService: 'api' }) });
  const h2 = harness({ identity: identity({ composeProject: 'linkaro-nocodb' }) });
  await runWatchdogCheck(h1.deps, LIVE);
  await runWatchdogCheck(h2.deps, LIVE);
  assert.ok(!h1.calls.includes('stop'));
  assert.ok(!h2.calls.includes('stop'));
});

test('missing container (inspect failed) is refused', async () => {
  const h = harness({ identity: null });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
});

test('dry-run evaluates the same decision but never stops or starts anything', async () => {
  const h = harness({});
  const r = await runWatchdogCheck(h.deps, { dryRun: true });
  assert.equal(r.outcome === 'checked' && r.restarted, false);
  assert.ok(!h.calls.includes('stop') && !h.calls.includes('start'));
  assert.ok(h.logs.some((l) => l.event === 'dry_run_would_restart'));
});

test('container id changed between check and stop: restart aborted', async () => {
  const h = harness({ identityAfter: identity({ id: 'a'.repeat(64) }) });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
  assert.ok(h.logs.some((l) => l.event === 'restart_aborted'));
});

test('failed stop: recorded, no automatic retry afterwards', async () => {
  const h = harness({ stopFails: true });
  await runWatchdogCheck(h.deps, LIVE);
  assert.equal(h.state().previousRestartFailed, true);
  assert.equal(h.state().lastRestartResult, 'failed');
  const second = harness({ state: h.state() });
  await runWatchdogCheck(second.deps, LIVE);
  assert.ok(!second.calls.includes('stop'));
  assert.equal(second.logs.find((l) => l.event === 'check')?.reason, 'previous_restart_failed_manual_reset_required');
});

test('healthz not OK after restart: marked failed, no retry', async () => {
  const h = harness({ healthy: false });
  await runWatchdogCheck(h.deps, LIVE);
  assert.equal(h.state().previousRestartFailed, true);
  assert.match(h.state().failedReason ?? '', /healthz_not_ok/);
});

test('second restart within one hour is blocked', async () => {
  const h = harness({ db: stalledDb({ lastSuccessMs: NOW - min(120) }), state: { lastRestartMs: NOW - min(50) } });
  await runWatchdogCheck(h.deps, LIVE);
  assert.ok(!h.calls.includes('stop'));
  assert.equal(h.logs.find((l) => l.event === 'check')?.reason, 'hourly_restart_limit_reached');
});

test('overlapping run (lock held) does nothing', async () => {
  const h = harness({ lockHeld: true });
  const r = await runWatchdogCheck(h.deps, LIVE);
  assert.equal(r.outcome, 'skipped');
  assert.ok(!h.calls.includes('readN8nState'));
  assert.ok(!h.calls.includes('releaseLock'));
});

test('lock is released even when a restart fails', async () => {
  const h = harness({ stopFails: true });
  await runWatchdogCheck(h.deps, LIVE);
  assert.equal(h.calls[h.calls.length - 1], 'releaseLock');
});

test('restart attempt counts toward the hourly limit even if it fails', async () => {
  const h = harness({ stopFails: true });
  await runWatchdogCheck(h.deps, LIVE);
  assert.equal(h.state().lastRestartMs, NOW);
});
