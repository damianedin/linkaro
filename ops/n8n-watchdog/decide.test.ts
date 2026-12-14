import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideRestart, type WatchdogFacts } from './decide.ts';

const NOW = Date.parse('2026-12-07T02:00:00Z');
const min = (n: number): number => n * 60_000;

function facts(overrides: Partial<WatchdogFacts> = {}): WatchdogFacts {
  return {
    nowMs: NOW,
    workflowActive: true,
    lastSuccessMs: NOW - min(5),
    sqliteErrorCount: 0,
    activeExecutionCount: 0,
    lastRestartMs: null,
    previousRestartFailed: false,
    ...overrides,
  };
}

test('healthy schedule (last success 5 min ago) does nothing', () => {
  assert.deepEqual(decideRestart(facts({ sqliteErrorCount: 9 })).action, 'none');
});

test('one missed 15-minute cycle (last success 20 min ago) does not restart', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(20), sqliteErrorCount: 9 }));
  assert.equal(d.action, 'none');
  assert.equal(d.reason, 'schedule_within_threshold');
});

test('39 minutes without success is still below threshold', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(39), sqliteErrorCount: 9 }));
  assert.equal(d.action, 'none');
});

test('exactly 40 minutes without success plus repeated SQLite errors restarts', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(40), sqliteErrorCount: 3 }));
  assert.equal(d.action, 'restart');
});

test('long stall without repeated SQLite errors does not restart', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(90), sqliteErrorCount: 2 }));
  assert.equal(d.action, 'none');
  assert.equal(d.reason, 'no_repeated_sqlite_errors');
});

test('stall with active executions is deferred, never interrupted', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(60), sqliteErrorCount: 10, activeExecutionCount: 1 }));
  assert.equal(d.action, 'deferred');
});

test('restart time resets the stall clock: 30 min after restart does not restart again', () => {
  const d = decideRestart(
    facts({ lastSuccessMs: NOW - min(120), lastRestartMs: NOW - min(30), sqliteErrorCount: 10 }),
  );
  assert.equal(d.action, 'none');
});

test('second restart within one hour is blocked by the hourly limit', () => {
  const d = decideRestart(
    facts({ lastSuccessMs: NOW - min(90), lastRestartMs: NOW - min(50), sqliteErrorCount: 10 }),
  );
  assert.equal(d.action, 'blocked');
  assert.equal(d.reason, 'hourly_restart_limit_reached');
});

test('restart allowed again after an hour has passed since the last restart', () => {
  const d = decideRestart(
    facts({ lastSuccessMs: NOW - min(200), lastRestartMs: NOW - min(70), sqliteErrorCount: 10 }),
  );
  assert.equal(d.action, 'restart');
});

test('after a failed restart nothing is retried automatically', () => {
  const d = decideRestart(facts({ lastSuccessMs: NOW - min(200), sqliteErrorCount: 10, previousRestartFailed: true }));
  assert.equal(d.action, 'blocked');
  assert.equal(d.reason, 'previous_restart_failed_manual_reset_required');
});

test('inactive workflow is never restarted for', () => {
  const d = decideRestart(facts({ workflowActive: false, lastSuccessMs: NOW - min(200), sqliteErrorCount: 10 }));
  assert.equal(d.action, 'none');
  assert.equal(d.reason, 'workflow_inactive');
});

test('no recorded success does not trigger a restart', () => {
  const d = decideRestart(facts({ lastSuccessMs: null, sqliteErrorCount: 10 }));
  assert.equal(d.action, 'none');
});
