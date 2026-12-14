import { execFile } from 'node:child_process';
import { promises as fs, openSync, closeSync, unlinkSync, statSync, writeSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DISCOVERY_WORKFLOW_ID,
  TARGET_CONTAINER_NAME,
  initialState,
  runWatchdogCheck,
  type ContainerIdentity,
  type LogEvent,
  type N8nDbState,
  type RunnerDeps,
  type WatchdogState,
} from './runner.ts';
import { STALL_MINUTES } from './decide.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = path.join(here, 'state');
const logDir = path.join(here, 'logs');
const statePath = path.join(stateDir, 'state.json');
const logPath = path.join(logDir, 'watchdog.log');
const lockPath = path.join(stateDir, 'watchdog.lock');
const LOCK_STALE_MS = 15 * 60_000;
const DOCKER_TIMEOUT_MS = 180_000;
const HEALTH_POLL_MS = 5_000;

interface ExecResult {
  stdout: string;
  stderr: string;
}

function docker(args: string[], timeout = DOCKER_TIMEOUT_MS, maxBuffer = 64 * 1024 * 1024): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { timeout, maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args[0]} failed (exit ${(error as { code?: number }).code ?? '?'})`));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Read-only query executed inside the n8n container with Node's built-in SQLite (readOnly). No secrets. */
const N8N_STATE_SCRIPT = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
const id = '${DISCOVERY_WORKFLOW_ID}';
const wf = db.prepare('select active from workflow_entity where id = ?').get(id);
const last = db.prepare("select max(strftime('%s', startedAt)) as t from execution_entity where workflowId = ? and status = 'success' and mode = 'trigger'").get(id);
const act = db.prepare("select count(*) as c from execution_entity where status in ('running','new','waiting')").get();
console.log(JSON.stringify({
  workflowFound: wf !== undefined,
  workflowActive: wf !== undefined && wf.active === 1,
  lastSuccessSec: last.t === null ? null : Number(last.t),
  activeExecutionCount: Number(act.c),
}));
`;

async function inspectContainer(name: string): Promise<ContainerIdentity | null> {
  try {
    const { stdout } = await docker([
      'inspect',
      '-f',
      '{{.Id}}|{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Running}}',
      name,
    ], 30_000);
    const [id, rawName, project, service, running] = stdout.trim().split('|');
    if (!id || !rawName) return null;
    return {
      id,
      name: rawName.replace(/^\//, ''),
      composeProject: project || null,
      composeService: service || null,
      running: running === 'true',
    };
  } catch {
    return null;
  }
}

async function readN8nState(containerId: string): Promise<N8nDbState> {
  const { stdout } = await docker(['exec', containerId, 'node', '-e', N8N_STATE_SCRIPT], 30_000);
  const parsed = JSON.parse(stdout.trim()) as {
    workflowFound: boolean;
    workflowActive: boolean;
    lastSuccessSec: number | null;
    activeExecutionCount: number;
  };
  if (!parsed.workflowFound) throw new Error('discovery_workflow_not_found');
  return {
    workflowActive: parsed.workflowActive,
    lastSuccessMs: parsed.lastSuccessSec === null ? null : parsed.lastSuccessSec * 1000,
    activeExecutionCount: parsed.activeExecutionCount,
  };
}

async function countSqliteErrors(sinceMs: number): Promise<number> {
  const since = new Date(sinceMs).toISOString();
  const { stdout, stderr } = await docker(['logs', '--since', since, TARGET_CONTAINER_NAME], 60_000);
  const pattern = /Timeout waiting for lock|tick dropped/i;
  return (stdout + stderr).split('\n').filter((line) => pattern.test(line)).length;
}

async function waitHealthy(containerId: string, timeoutMs: number): Promise<boolean> {
  const script = "fetch('http://localhost:5678/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await docker(['exec', containerId, 'node', '-e', script], 20_000);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
    }
  }
  return false;
}

async function readStateFile(): Promise<WatchdogState> {
  if (!existsSync(statePath)) return initialState();
  // A corrupt state file throws: the watchdog then refuses to act (fail-safe).
  return JSON.parse(await fs.readFile(statePath, 'utf8')) as WatchdogState;
}

function acquireLock(): boolean {
  try {
    const fd = openSync(lockPath, 'wx');
    writeSync(fd, `${process.pid} ${new Date().toISOString()}`);
    closeSync(fd);
    return true;
  } catch {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs < LOCK_STALE_MS) return false;
    unlinkSync(lockPath);
    return acquireLock();
  }
}

function releaseLock(): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // already removed
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(logDir, { recursive: true });

  const log = (entry: LogEvent): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    void fs.appendFile(logPath, line + '\n');
  };

  let state: WatchdogState;
  try {
    state = await readStateFile();
  } catch {
    log({ event: 'unknown_state', reason: 'state_file_unreadable_no_action' });
    process.exitCode = 0;
    return;
  }

  const deps: RunnerDeps = {
    nowMs: () => Date.now(),
    acquireLock,
    releaseLock,
    inspectContainer,
    readN8nState,
    countSqliteErrors,
    stopContainer: async (id, timeoutSeconds) => {
      await docker(['stop', '--time', String(timeoutSeconds), id], (timeoutSeconds + 60) * 1000);
    },
    startContainer: async (id) => {
      await docker(['start', id], 120_000);
    },
    waitHealthy,
    readState: () => state,
    writeState: (next) => {
      state = next;
      writeFileSync(statePath, JSON.stringify(next, null, 2));
    },
    log,
  };

  log({ event: 'run_start', dryRun, stallMinutes: STALL_MINUTES });
  try {
    const result = await runWatchdogCheck(deps, { dryRun });
    log({ event: 'run_end', outcome: result.outcome, ...(result.outcome === 'checked' ? { decision: result.decision.action, restarted: result.restarted } : { reason: result.reason }) });
    process.exitCode = 0;
  } catch (error) {
    log({ event: 'watchdog_error', reason: (error instanceof Error ? error.message : 'unknown').slice(0, 200) });
    process.exitCode = 1;
  }
}

await main();
