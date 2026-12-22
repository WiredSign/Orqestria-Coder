/**
 * Before a new plan the project's lead learns of work that was left unfinished, why it was stopped, and may read its
 * folder: it decides itself whether to go on with it, reuse a part or set it aside.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { UNFINISHED_WORK_RULE } from '../src/roadmap/unfinished.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime | undefined;
afterEach(async () => {
  if (rt) { await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
  rt = dir = undefined;
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const at = '2026-12-20T00:00:00.000Z';

async function setup() {
  dir = scratchDir();
  const steps: ExecutionRequest[] = [];
  const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => {
    if (req.prompt.includes('Now write the specification')) {
      steps.push(req);
      return { answer: `Plan.${fence('orqestria-task-spec', { workflow: 'small', title: 'Import bank statements', description: 'Reads the bank file.',
        acceptance: ['A statement is imported'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], reason: '', visualDesign: 'none' })}` };
    }
    if (req.prompt.includes('asks for your view before writing its specification')) {
      steps.push(req);
      return { answer: 'Use one staging table.' };
    }
    return { answer: `Understood.${fence('orqestria-task', { title: 'Import bank statements', summary: 'Bank statements into the ledger', consult: ['Maya'] })}` };
  } });
  rt = makeRuntime(dir, {}, { backend });
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Ledger' }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Database engineer', provider: 'codex' }, 'test');
  rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
  vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);

  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Ledger tables for bank imports' }, 'test');
  const path = join(dir, 'worktrees', 'ledger-tables');
  await git(repo, ['worktree', 'add', '-q', path, '-b', 'orq/ledger-tables']);
  writeFileSync(join(path, 'schema.sql'), 'create table bank_import (id int);\n');
  rt.db.prepare(`INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'orq/ledger-tables', 'main', 'x', 'active', ?, ?)`).run(randomUUID(), project.id, item.id, path, at, at);
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, lead_agent_id, budget, execution_count, created_at, updated_at)
    VALUES (?, ?, ?, 'small', '["implementation"]', 'active', 0, ?, '{"maxExecutions":5}', 1, ?, ?)`).run(randomUUID(), project.id, item.id, leo.id, at, at);
  for (const to of ['ready', 'running'] as const) rt.workItems.transition(item.id, to, { actor: 'test' });
  const plan = async () => {
    const sent = await rt!.chat.send(project.id, { message: 'Import the bank statements', autonomy: 'autonomous' }, 'test');
    for (let i = 0; i < 300 && !steps.some(step => step.prompt.includes('Now write the specification')); i++) {
      await rt!.chat.idle();
      await new Promise((r) => setTimeout(r, 10));
    }
    return sent;
  };
  return { rt, item, path, steps, plan };
}

describe('unfinished work before a new plan', () => {
  it('tells the lead and the expert what was stopped and why, and lets both read its folder', async () => {
    const { rt, item, path, steps, plan } = await setup();
    // A reading from just before the stop does not hide it.
    await rt.roadmapLeftovers.get(item.projectId);
    rt.orchestrator.cancel(item.id, 'user', 'The tables mixed two currencies in one column.');
    await plan();
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step.prompt).toContain('Ledger tables for bank imports');
      expect(step.prompt).toContain('The tables mixed two currencies in one column.');
      expect(step.prompt).toContain(path);
      expect(step.mcp?.readDirs).toContain(path);
      expect(step.mode).toBe('read_only');
    }
    // Only the lead decides what happens to it.
    expect(steps[1]!.prompt).toContain(UNFINISHED_WORK_RULE);
    expect(steps[0]!.prompt).not.toContain(UNFINISHED_WORK_RULE);
  });

  it('says so when no reason was given instead of leaving the lead to guess', async () => {
    const { rt, item, steps, plan } = await setup();
    rt.orchestrator.cancel(item.id, 'user');
    await plan();
    expect(steps.at(-1)!.prompt).toContain('"why":"no reason was recorded"');
  });

  it('leaves work in progress out, and its folder closed', async () => {
    const { path, steps, plan } = await setup();
    await plan();
    expect(steps.at(-1)!.prompt).not.toContain(UNFINISHED_WORK_RULE);
    expect(steps.at(-1)!.mcp?.readDirs ?? []).not.toContain(path);
  });

  it('keeps the reason in the timeline of the stopped work', async () => {
    const { rt, item } = await setup();
    rt.orchestrator.cancel(item.id, 'user', 'Wrong supplier.');
    expect(rt.conversation.timeline(item.id)).toContainEqual(expect.objectContaining({ kind: 'milestone', body: 'Wrong supplier.' }));
  });
});
