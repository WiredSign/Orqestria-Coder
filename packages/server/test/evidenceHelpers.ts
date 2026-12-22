/** Shared setup for the evidence tests: a scripted team, a custom `small` workflow and a work item with acceptance criteria. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { git } from '../src/git.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

/** A reviewer's approval; `verified` names the acceptance criteria it checked (1-based), absent when it says nothing. */
export const approve = (verified?: number[]) => JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], ...(verified ? { verified } : {}) });

/** Reviewers answer `review`; the lead writes a file in a code step and a document otherwise. */
export const team = (review: string): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: review };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

export async function setup(script: ScriptFn, files: Record<string, string> = {}, deps: Parameters<typeof makeRuntime>[2] = {}) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { ...deps, backend });
  const repo = await makeRepo(dir);
  if (Object.keys(files).length) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'project files']);
  }
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const agents: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }> = [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ];
  for (const a of agents) rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, project, dir };
}

export const TWO = ['GET /health returns 200', 'The log says started'];

/** A copy of the built-in `small` workflow with these steps, and a work item with `acceptance` that runs it. */
export function item(rt: Runtime, projectId: string, steps: StepSettings[], acceptance: string[] = TWO, extra: { runPolicy?: { reviewRounds?: number; restarts?: number; weight?: 'light' | 'normal' | 'heavy' }; approvalPhases?: string[] } = {}) {
  const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
  rt.workflows.save(custom.key, { ...custom, steps }, custom.version, 'u');
  return rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance, template: custom.key, ...extra }, 'u');
}

export async function run(rt: Runtime, id: string) {
  await rt.orchestrator.start(id, 'u');
  await rt.orchestrator.waitForIdle();
  return rt.orchestrator.latestRun(id)!;
}

export const PASSING_SCRIPT = JSON.stringify({ scripts: { test: 'node -e "console.log(42 + \' tests passed\')"' } });
