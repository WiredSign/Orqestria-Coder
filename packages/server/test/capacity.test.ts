/** The attempt loop's capacity (docs/superpowers/plans/2026-10-30-capacity-and-metrics.md): from the provider slots, not a fixed two. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

const slow: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
  writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
  return { answer: 'LEAD-SELF-SUMMARY: changed files' };
};

/** Three independent work items started at once; how many attempts were in flight at the same time. */
async function inFlight(maxConcurrency?: number): Promise<number> {
  const dir = scratchDir();
  // Each execution lasts long enough that the three overlap even when a loaded machine slows their preparation.
  const backend = new ScriptedBackend({ script: slow, delayMs: 1200 });
  const rt = makeRuntime(dir, {}, { backend, ...(maxConcurrency ? { maxConcurrency } : {}) });
  open.push({ rt, dir });
  // Parallel starts need a fresh quota reading (providerMonitor.ts, quotaFreshness).
  rt.monitor.recordProbe((['claude-code', 'codex'] as const).map((provider) => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date().toISOString(), usedPercent: 0 })));
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const team: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }> = [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
  ];
  for (const a of team) rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
  rt.workflows.save(custom.key, { ...custom, steps: [{ type: 'implementation' }] }, custom.version, 'u');
  const items = ['A', 'B', 'C'].map((title) => rt.workItems.create({ projectId: project.id, type: 'subtask', title, template: custom.key }, 'u'));
  for (const item of items) await rt.orchestrator.start(item.id, 'u');
  await rt.orchestrator.waitForIdle();
  // The most executions running at once, from the event order: each attempt prepares (worktree,
  // reuse check) before its first execution, so no fixed moment after the starts sees them all.
  let running = 0;
  let most = 0;
  for (const e of rt.events.readAfter({ projectId: project.id, limit: 5000 })) {
    if (e.type === 'execution.started') most = Math.max(most, ++running);
    if (e.type === 'execution.finished') running -= 1;
  }
  return most;
}

describe('the attempt capacity', () => {
  it('runs independent work items in parallel up to the provider slots', async () => {
    expect(await inFlight()).toBe(3);
  }, 20_000);

  it('keeps an explicit limit', async () => {
    expect(await inFlight(1)).toBe(1);
  }, 20_000);
});
