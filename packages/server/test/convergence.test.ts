import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatUnified, lineDiff } from '../src/diff.ts';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { aggregate, type Finding, type StoredReview } from '../src/workflow/reviews.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

/**
 * Review rounds that converge: no scope invented from a title, revisions that edit the previous
 * version, reviews that check the previous round's findings, and no finding dropped on the way.
 */

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const reviewWith = (...findings: Finding[]) => JSON.stringify({ verdict: 'changes_requested', summary: 'see findings', findings });

/** Write phases change a file, documents echo the phase, reviewers approve. */
const defaults: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    return { answer: 'changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent for ${req.phase}.` };
};

async function setup(script: ScriptFn) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture' });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  // Shipped roles carry the role kinds Auto allocation ranks by (roleKinds.ts): Maya leads a specification.
  for (const agent of [
    { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Product innovation and opportunity strategist', provider: 'codex' },
    { name: 'Nova', role: 'Tester, reviewer, researcher', provider: 'antigravity' },
  ]) rt.agents.create({ ...agent, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, backend, project };
}

const calls = (b: ScriptedBackend, role: ExecutionRequest['role'], phase: string) => b.calls.filter((c) => c.role === role && c.phase === phase);

/** The text of one fenced data block of a prompt, or null when the prompt has none. */
function block(prompt: string, label: string): string | null {
  const start = prompt.indexOf(`<<<${label}`);
  if (start === -1) return null;
  const end = prompt.indexOf(`>>>END ${label}`, start);
  return prompt.slice(start, end);
}

describe('Input gate', () => {
  it('does not specify a work item from its title alone, and does once a person says what to build', async () => {
    const { rt, backend, project } = await setup(defaults);
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Teszt2' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain('only a title');
    expect(backend.calls).toHaveLength(0);

    rt.workItems.update(item.id, { description: 'Show a weekly summary of the finished tasks.' }, 'gabor');
    rt.orchestrator.resume(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'lead', 'specification')[0]!.prompt).toContain('Show a weekly summary of the finished tasks.');
    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'specification').map((a) => a.state)).toEqual(['failed', 'complete']);
  });

  it('accepts acceptance criteria without a description, and never gates a phase that builds from the item', async () => {
    const { rt, backend, project } = await setup(defaults);
    const specified = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Weekly summary', acceptance: ['The summary lists last week\'s finished tasks'] }, 'gabor');
    await rt.orchestrator.start(specified.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'lead', 'specification')).toHaveLength(1);

    const small = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Rename the helper' }, 'gabor');
    await rt.orchestrator.start(small.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(small.id).state).toBe('done');
  });
});

describe('Revisions build on the previous version', () => {
  it('revises a document from its previous version, and reviews the revision against the previous round', async () => {
    let leads = 0;
    let reviews = 0;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.phase !== 'specification') return defaults(req);
      if (req.role === 'lead') return { answer: `# Spec\n\nScope: the weekly summary.\n\nAC-1: version ${++leads}.` };
      reviews++;
      if (reviews > 2) return { answer: APPROVE };
      return {
        answer: reviews % 2
          ? reviewWith({ severity: 'major', location: 'AC-1', evidence: 'AC-1 "version 1" cannot be tested', fix: 'Say what is observed' })
          : reviewWith({ severity: 'minor', location: 'Scope', evidence: 'The scope could name the page', fix: '' }),
      };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Weekly summary', description: 'Show a weekly summary of the finished tasks.' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'specification').map((a) => a.state)).toEqual(['revision_requested', 'complete']);

    // The lead edits the version the findings are about, and gets the minor finding too, apart.
    const [first, second] = calls(backend, 'lead', 'specification').map((c) => c.prompt);
    expect(block(first!, 'PREVIOUS VERSION')).toBeNull();
    expect(second).toContain('Revise the previous version below (attempt 1)');
    expect(block(second!, 'PREVIOUS VERSION (attempt 1)')).toContain('AC-1: version 1.');
    expect(block(second!, 'REVIEW FINDINGS')).toContain('cannot be tested');
    expect(block(second!, 'REVIEW FINDINGS')).not.toContain('could name the page');
    expect(block(second!, 'SMALLER ISSUES')).toContain('could name the page');

    // First-round reviewers review in full; second-round reviewers check the findings and the changes.
    const reviewerPrompts = calls(backend, 'reviewer', 'specification').map((c) => c.prompt);
    expect(reviewerPrompts.slice(0, 2).every((p) => block(p, 'FINDINGS FROM THE PREVIOUS ROUND') === null)).toBe(true);
    for (const prompt of reviewerPrompts.slice(2)) {
      const previous = block(prompt, 'FINDINGS FROM THE PREVIOUS ROUND')!;
      expect(previous.indexOf('Had to be fixed:')).toBeLessThan(previous.indexOf('cannot be tested'));
      expect(previous.indexOf('Smaller issues (not blocking):')).toBeLessThan(previous.indexOf('could name the page'));
      const changes = block(prompt, 'CHANGES SINCE THE PREVIOUS VERSION')!;
      expect(changes).toContain('-AC-1: version 1.');
      expect(changes).toContain('+AC-1: version 2.');
      expect(changes).not.toContain('-Scope: the weekly summary.');
      expect(prompt).toContain('not the whole artifact again from scratch');
    }
  });

  it('builds a change revision on the worktree, and shows its reviewers what the revision changed', async () => {
    let leads = 0;
    let reviews = 0;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.phase !== 'implementation') return defaults(req);
      if (req.role === 'lead') {
        writeFileSync(join(req.cwd, 'greet.ts'), `export const greeting = 'v${++leads}';\n`);
        return { answer: 'changed greet.ts' };
      }
      // A subtask's small workflow has one reviewer: the first round asks for changes.
      return { answer: ++reviews <= 1 ? reviewWith({ severity: 'major', location: 'greet.ts:1', evidence: 'The greeting is a version number', fix: 'Greet' }) : APPROVE };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Greeting' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');

    const second = calls(backend, 'lead', 'implementation')[1]!.prompt;
    expect(second).toContain("The worktree already holds the previous attempt's changes");
    expect(block(second, 'PREVIOUS VERSION')).toBeNull();
    const changes = block(calls(backend, 'reviewer', 'implementation')[1]!.prompt, 'CHANGES SINCE THE PREVIOUS VERSION')!;
    expect(changes).toContain("-export const greeting = 'v1';");
    expect(changes).toContain("+export const greeting = 'v2';");
  });
});

describe('Reviewers see what every reviewer said in earlier rounds', () => {
  it("shows a revision round's reviewer all reviewers' earlier findings, never another reviewer's current-round review", async () => {
    let leads = 0;
    let leoDone: () => void = () => {};
    const leoRound2 = new Promise<void>((resolve) => { leoDone = resolve; });
    let novaRound2Calls = 0;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.phase !== 'specification') return defaults(req);
      if (req.role === 'lead') return { answer: `# Spec\n\nScope: the weekly summary.\n\nAC-1: version ${++leads}.` };
      const leo = req.agent.name === 'Leo';
      if (leads === 1) {
        return { answer: leo
          ? reviewWith({ severity: 'major', location: 'AC-1', evidence: 'ROUND1-LEO AC-1 cannot be tested', fix: 'Say what is observed' })
          : reviewWith({ severity: 'minor', location: 'Scope', evidence: 'ROUND1-NOVA the scope could name the page', fix: '' }) };
      }
      if (leads === 2) {
        if (leo) {
          setTimeout(leoDone, 50);
          return { answer: reviewWith({ severity: 'major', location: 'AC-2', evidence: 'ROUND2-LEO AC-2 is missing', fix: 'Add it' }) };
        }
        // Nova's first try ends after Leo's review of this round is stored, so its retry's prompt is built then.
        if (++novaRound2Calls === 1) {
          await leoRound2;
          return { ok: false, errorClass: 'permission_denied' };
        }
        return { answer: reviewWith({ severity: 'major', location: 'AC-3', evidence: 'ROUND2-NOVA AC-3 is vague', fix: 'Be exact' }) };
      }
      return { answer: APPROVE };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Weekly summary', description: 'Show a weekly summary of the finished tasks.' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'specification').map((a) => a.state)).toEqual(['revision_requested', 'revision_requested', 'complete']);

    const prompts = calls(backend, 'reviewer', 'specification').map((c) => ({ name: c.agent.name, prompt: c.prompt }));
    expect(prompts).toHaveLength(7);
    const [r1a, r1b, ...rest] = prompts;
    for (const p of [r1a!, r1b!]) expect(block(p.prompt, 'EARLIER REVIEW ROUNDS')).toBeNull();
    const round2 = rest.slice(0, 3);
    const round3 = rest.slice(3);
    for (const { name, prompt } of round2) {
      const history = block(prompt, 'EARLIER REVIEW ROUNDS')!;
      // (a) every reviewer's earlier findings, by name
      expect(history).toContain('Leo');
      expect(history).toContain('ROUND1-LEO');
      expect(history).toContain('Nova');
      expect(history).toContain('ROUND1-NOVA');
      expect(history).toContain(`${name} (you`);
      // (b) nothing of this round's reviews, even once one of them is stored
      expect(prompt).not.toContain('ROUND2-LEO');
      expect(prompt).not.toContain('ROUND2-NOVA');
    }
    expect(round2.filter((p) => p.name === 'Nova')).toHaveLength(2);
    for (const { prompt } of round3) {
      const history = block(prompt, 'EARLIER REVIEW ROUNDS')!;
      expect(history.indexOf('ROUND2-NOVA')).toBeLessThan(history.indexOf('ROUND1-LEO'));
      expect(history).toContain('ROUND2-LEO');
    }
  });
});

describe('Findings reach the next attempt', () => {
  it('gives a retried phase the findings it was blocked with', async () => {
    let reviews = 0;
    let resumed = false;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.role !== 'reviewer' || req.phase !== 'implementation') return defaults(req);
      if (resumed) return { answer: APPROVE };
      // One reviewer per round in a subtask's small workflow.
      const round = ++reviews;
      return { answer: reviewWith({ severity: 'major', location: 'implementation.txt:1', evidence: `round ${round}: still wrong`, fix: 'Fix it' }) };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Stubborn' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const reason = rt.orchestrator.latestRun(item.id)!.blockedReason!;
    expect(reason).toContain('after 3 revision rounds and an alternative lead');
    // The card names the reviewers, not their ids.
    expect(reason).toMatch(/finding\(s\) from (Leo|Maya|Nova)/);
    expect(reason).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    resumed = true;
    rt.orchestrator.resume(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const leads = calls(backend, 'lead', 'implementation');
    expect(leads).toHaveLength(6);
    expect(leads[5]!.prompt).toContain('round 5: still wrong');
    expect(leads[5]!.prompt).not.toContain('round 4: still wrong');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('carries the non-blocking findings of every valid review, at most 20', () => {
    const review = (reviewerAgentId: string, verdict: StoredReview['verdict'], findings: Finding[]): StoredReview => ({ reviewerAgentId, provider: reviewerAgentId, verdict, summary: '', findings, artifactHash: 'h' });
    const outcome = aggregate([
      review('a', 'approved', [{ severity: 'minor', location: 'a.ts', evidence: 'a nit', fix: '' }]),
      review('b', 'changes_requested', [
        { severity: 'major', location: 'b.ts', evidence: 'returns 500', fix: '' },
        { severity: 'major', location: 'c.ts', evidence: '', fix: '' },
        ...Array.from({ length: 25 }, (_, i): Finding => ({ severity: 'suggestion', location: `s${i}.ts`, evidence: 'maybe', fix: '' })),
      ]),
      review('c', 'invalid', [{ severity: 'minor', location: 'ignored.ts', evidence: 'x', fix: '' }]),
    ], 3);
    expect(outcome.findings.map((f) => f.location)).toEqual(['b.ts']);
    expect(outcome.smaller).toHaveLength(20);
    expect(outcome.smaller.slice(0, 3).map((f) => f.location)).toEqual(['a.ts', 'c.ts', 's0.ts']);
    expect(outcome.smaller.some((f) => f.location === 'ignored.ts')).toBe(false);
  });
});

describe('Alternative lead', () => {
  it('keeps every round with a manually chosen lead, which nobody replaces', async () => {
    let attempts = 0;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: reviewWith({ severity: 'major', location: 'implementation.txt:1', evidence: 'still wrong', fix: 'Fix it' }) };
      // Every revision changes the file, so the round limit is reached rather than a stagnant revision.
      if (req.role === 'lead' && req.phase === 'implementation') {
        writeFileSync(join(req.cwd, 'implementation.txt'), `attempt ${++attempts}\n`);
        return { answer: 'changed files' };
      }
      return defaults(req);
    });
    const [leo, maya, nova] = rt.agents.list();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Manual' }, 'gabor');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo!.id, reviewerAgentIds: [maya!.id, nova!.id] } }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'lead', 'implementation').map((c) => c.agent.name)).toEqual(['Leo', 'Leo', 'Leo', 'Leo']);
    expect(rt.orchestrator.latestRun(item.id)!.blockedReason).toMatch(/after 3 revision rounds: /);
  });
});

describe('Review rubric and severities', () => {
  it('asks about approved project knowledge only when there is some, and gives reviewers what the lead read', async () => {
    const { rt, backend, project } = await setup(defaults);
    const first = rt.workItems.create({ projectId: project.id, type: 'task', title: 'First', description: 'The first feature.' }, 'gabor');
    await rt.orchestrator.start(first.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const rubricItem = 'No contradictions with approved project knowledge';
    for (const c of [...calls(backend, 'lead', 'specification'), ...calls(backend, 'reviewer', 'specification')]) expect(c.prompt).not.toContain(rubricItem);

    backend.calls.length = 0;
    rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'House rules', content: 'Weeks start on Monday.' }, 'gabor');
    const second = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Second', description: 'The weekly view.' }, 'gabor');
    await rt.orchestrator.start(second.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'lead', 'specification')[0]!.prompt).toContain(rubricItem);
    const reviewers = calls(backend, 'reviewer', 'specification');
    expect(reviewers).toHaveLength(2);
    for (const reviewer of reviewers) {
      expect(reviewer.prompt).toContain(rubricItem);
      expect(reviewer.prompt).toContain('Approved project knowledge the author worked from');
      expect(reviewer.prompt).toContain('Weeks start on Monday.');
      expect(reviewer.prompt).toContain('You may read files in the current directory to check what it says about the code');
      expect(reviewer.prompt).toContain('- major: the next phase would build or ship the wrong thing');
      expect(reviewer.prompt).toContain('a typo you can quote is still minor');
    }
  });
});

describe('formatUnified', () => {
  it('prints hunks as unified-diff text', () => {
    expect(formatUnified(lineDiff('a\nb\nc', 'a\nB\nc', 1))).toBe('@@ -1 +1 @@\n a\n-b\n+B\n c');
    expect(formatUnified(lineDiff('same', 'same'))).toBe('');
  });
});
