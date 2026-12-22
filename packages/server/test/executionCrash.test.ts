import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

// Retain crash evidence and database files; closing connections never removes fixtures.
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.orchestrator.waitForIdle(); rt.close(); }
});

it.each(['dispatch', 'effect', 'result_transaction', 'result', 'artifact'])('recovers after SIGKILL at %s without replaying a writing effect', async boundary => {
  const dir = scratchDir();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./fixtures/crashExecution.ts', import.meta.url)), dir, boundary], { stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 25_000);
  const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, killed) => killed ? resolve(killed) : reject(new Error(`Child exited ${code}: ${errors}`)));
  }).finally(() => clearTimeout(timer));
  expect(signal).toBe('SIGKILL');
  expect(readFileSync(join(dir, 'crash-boundary.txt'), 'utf8')).toBe(boundary);
  const { projectId, itemId } = JSON.parse(readFileSync(join(dir, 'crash-context.json'), 'utf8'));
  const backend = new ScriptedBackend({ script: request => {
    // Cut off before its CLI started, the lead had no effect and runs once more; any later cut-off is never replayed.
    if (boundary === 'dispatch' && request.role === 'lead') {
      appendFileSync(join(dir, 'external-effects.log'), 'effect\n');
      writeFileSync(join(request.cwd, 'import.txt'), 'validated\n');
      return { answer: 'The import is validated.' };
    }
    expect(request.role).toBe('reviewer');
    return { answer: JSON.stringify({ verdict: 'approved', summary: 'Checked', findings: [] }) };
  } });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  // The injected SQL trigger survives the killed process; disarm only its test callback.
  if (boundary === 'result_transaction') rt.db.function('crash_during_result', () => 0);
  const run = rt.orchestrator.latestRun(itemId)!;
  const receipt = rt.orchestrator.executions(run.id)[0]!;
  expect(receipt.state).toBe(['result', 'artifact'].includes(boundary) ? 'succeeded' : 'running');
  rt.orchestrator.recover();
  rt.orchestrator.reconcile(projectId);
  await rt.orchestrator.waitForIdle();
  const effects = existsSync(join(dir, 'external-effects.log')) ? readFileSync(join(dir, 'external-effects.log'), 'utf8').trim().split('\n') : [];
  expect(effects).toHaveLength(1);
  if (['effect', 'result_transaction'].includes(boundary)) {
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.recoveryRequired).toBe(true);
    expect(backend.calls).toHaveLength(0);
  } else {
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(backend.calls.filter(request => request.role === 'lead')).toHaveLength(boundary === 'dispatch' ? 1 : 0);
  }
  expect(rt.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
}, 40_000);


it('never invokes a provider when the dispatch receipt cannot be written', async () => {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: 'Should not run' }) });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  rt.agents.create({ name: 'Steward', role: 'Data processing', provider: 'codex' }, 'test');
  rt.agents.create({ name: 'Auditor', role: 'Review', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Verifier', role: 'Review', provider: 'antigravity' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate records' }, 'test');
  let attempted = false;
  rt.db.function('mark_dispatch_failure', () => { attempted = true; return 1; });
  rt.db.exec("CREATE TRIGGER fail_dispatch BEFORE INSERT ON executions BEGIN SELECT mark_dispatch_failure(); SELECT RAISE(ABORT, 'synthetic receipt write failure'); END");
  const run = await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  expect(attempted).toBe(true);
  expect(backend.calls).toHaveLength(0);
  expect(rt.orchestrator.executions(run.id)).toHaveLength(0);
  expect(rt.db.prepare('SELECT execution_count FROM runs WHERE id=?').get(run.id)).toEqual({ execution_count: 0 });
  expect(rt.events.matching(project.id, 'execution.started', 'runId', run.id)).toHaveLength(0);
});
