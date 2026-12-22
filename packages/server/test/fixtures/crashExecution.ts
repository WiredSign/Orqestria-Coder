/** Isolated scripted runtime killed at receipt boundaries. Its fixture database is retained. */
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ScriptedBackend } from '../../src/execution/backend.ts';
import { makeRepo, makeRuntime } from '../helpers.ts';

const [dir, boundary] = process.argv.slice(2) as [string, string];
const crash = () => {
  writeFileSync(join(dir, 'crash-boundary.txt'), boundary);
  process.kill(process.pid, 'SIGKILL');
};
const backend = new ScriptedBackend({ script: request => {
  if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Checked', findings: [] }) };
  if (request.mode === 'workspace_write') {
    // The CLI starts (a process group that goes with this process) before it has any effect.
    request.onSpawn?.(2_000_000_000);
    appendFileSync(join(dir, 'external-effects.log'), 'effect\n');
    writeFileSync(join(request.cwd, 'import.txt'), 'validated\n');
    if (boundary === 'effect') crash();
  }
  return { answer: 'The import is validated.' };
} });
const rt = makeRuntime(dir, {}, { backend });
const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { autoPullBacklog: false } }, 'test');
for (const [name, provider] of [['Steward', 'claude-code'], ['Auditor', 'codex'], ['Verifier', 'antigravity']] as const) {
  rt.agents.create({ name, role: name === 'Steward' ? 'Data processing' : 'Review', provider }, 'test');
}
const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate an import' }, 'test');
writeFileSync(join(dir, 'crash-context.json'), JSON.stringify({ projectId: project.id, itemId: item.id }));
rt.events.subscribe(event => {
  if (event.type === 'execution.started' && event.payload.role === 'lead' && boundary === 'dispatch') crash();
  if (event.type === 'execution.finished' && boundary === 'result') crash();
  if (event.type === 'artifact.frozen' && boundary === 'artifact') crash();
});
if (boundary === 'result_transaction') {
  rt.db.function('crash_during_result', () => { crash(); return 0; });
  rt.db.exec("CREATE TRIGGER crash_result BEFORE UPDATE OF state ON executions WHEN NEW.state='succeeded' BEGIN SELECT crash_during_result(); END");
}
await rt.orchestrator.start(item.id, 'test');
await rt.orchestrator.waitForIdle();
throw new Error(`Crash boundary not reached: ${boundary}`);
