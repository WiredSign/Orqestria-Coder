/**
 * Orqestria's own texts that the UI shows later are stored as a kind with its fields next to their
 * English: task notes, why a task failed, why a run is blocked. The English stays what it was
 * (fixtures/storedTexts.json, which the UI's test renders in every language too).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import { boardSnapshot } from '../src/board.ts';
import { blockReason, canStandIn, recoveryBlockDetail, type BlockDetail } from '../src/blockReasons.ts';
import { failureContent, noteContent, resumesByItself, restartable, type TaskFailure, type TaskNote } from '../src/chatTasks.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

interface Fixture<T> {
  stored: string;
  note?: T;
  failure?: T;
  detail?: T;
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'storedTexts.json'), 'utf8')) as {
  notes: Array<Fixture<TaskNote>>;
  failures: Array<Fixture<TaskFailure>>;
  blocks: Array<Fixture<BlockDetail>>;
};

describe('stored English of each kind', () => {
  it.each(fixture.notes.map((n) => [n.note!.kind, n] as const))('note %s', (_, n) => {
    expect(noteContent(n.note!)).toBe(n.stored);
  });

  it.each(fixture.failures.map((f) => [f.failure!.kind, f] as const))('task failure %s', (_, f) => {
    expect(failureContent(f.failure!)).toBe(f.stored);
  });

  it.each(fixture.blocks.map((b) => [b.detail!.code, b] as const))('block reason %s', (_, b) => {
    expect(blockReason(b.detail!)).toBe(b.stored);
  });

  it('keeps recovery diagnostics separate from permission to replay uncertain effects', () => {
    const detail = { code: 'recovery_required', phase: 'implementation', executions: [
      { state: 'failed', errorClass: 'permission_denied' },
      { state: 'failed', errorClass: 'quota_exhausted' },
      { state: 'interrupted', errorClass: 'timeout' },
    ] } as BlockDetail;
    const reason = blockReason(detail);
    expect(reason).toContain('Implementation');
    expect(reason).toContain('permission_denied');
    expect(reason).toContain('quota_exhausted');
    expect(reason).toContain('timeout');
    expect(reason).toMatch(/Check its results and any remaining process/);
    expect(resumesByItself(detail, reason)).toBe(false);
    expect(resumesByItself(detail, 'quota (quota_exhausted)')).toBe(false);
    expect(restartable(detail)).toBe(false);
  });

  it('bounds and sanitizes persisted recovery metadata without copying logs', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ state: 'failed', error_class: ['permission_denied', 'quota_exhausted', 'timeout', 'network', 'auth', 'unknown'][i % 6]!, log: 'secret-output' }));
    const detail = recoveryBlockDetail('implementation', rows);
    expect(detail.executions).toHaveLength(5);
    expect(JSON.stringify(detail)).not.toContain('secret-output');
    expect(recoveryBlockDetail('implementation', [{ state: 'secret-state', error_class: 'secret-error' }]).executions).toEqual([{ state: 'unknown', errorClass: 'unknown' }]);
    expect(blockReason(recoveryBlockDetail('implementation', []))).toContain('Check its results');
  });

  it('says what the run waits for, held or degraded', () => {
    expect(blockReason({
      code: 'waiting_providers',
      providers: [
        { provider: 'claude-code', hold: '5h window at 97% (hold at 95%)', until: '2026-10-19T12:00:00.000Z' },
        { provider: 'codex', hold: null, until: null },
      ],
    })).toBe('Waiting for providers — claude-code: 5h window at 97% (hold at 95%), until 2026-10-19T12:00:00.000Z; codex: its output stopped parsing, retried after a while');
  });

  it('says which CLIs cannot run an agent, and why', () => {
    expect(blockReason({
      code: 'no_engine',
      agent: 'Cleo',
      engines: [{ provider: 'claude-code', state: 'not_installed' }, { provider: 'codex', state: 'held' }, { provider: 'antigravity', state: 'signed_out' }],
    })).toBe('No CLI can run Cleo now — claude-code: not_installed; codex: held; antigravity: signed_out');
  });
});

describe('a blocked run keeps its reason as a code', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.close();
    if (dir) cleanup(dir);
    dir = undefined;
  });

  const cooperative: ScriptFn = async (req) => {
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    if (req.mode === 'workspace_write') {
      writeFileSync(join(req.cwd, `${req.phase}-${Math.random().toString(36).slice(2)}.txt`), `${req.phase}\n`);
      return { answer: 'changed files' };
    }
    return { answer: `# ${req.phase}\n\nContent.` };
  };

  it('on the run, its run.blocked event, the board card and the timeline; resuming clears it', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: cooperative }) });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: [process.execPath, '-e', 'process.exit(1)'] } }, 'test');
    rt.boardSettings.save(project.id, { maxReviewRounds: 1 }, 'test');
    for (const a of [{ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, { name: 'Maya', role: 'Code reviewer', provider: 'codex' }]) {
      rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
    }
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Always red' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const detail = { code: 'tests_rounds', rounds: 1 };
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run).toMatchObject({ state: 'blocked', blockedReason: 'Tests still fail after 1 fix rounds', blockedDetail: detail });
    const blocked = rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'run.blocked').at(-1)!;
    expect(blocked.payload).toMatchObject({ reason: 'Tests still fail after 1 fix rounds', detail });
    expect(boardSnapshot(rt, project.id).cards.find((c) => c.id === item.id)).toMatchObject({ blockedReason: 'Tests still fail after 1 fix rounds', blockedDetail: detail });
    expect(rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone' && e.block)).toEqual([
      expect.objectContaining({ body: 'Tests still fail after 1 fix rounds', block: detail }),
    ]);

    rt.orchestrator.resume(item.id, 'gabor');
    expect(rt.orchestrator.latestRun(item.id)).toMatchObject({ blockedReason: null, blockedDetail: null });
    rt.orchestrator.stop();
  });
});

describe('a stop that repeats in the timeline', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.close();
    if (dir) cleanup(dir);
    dir = undefined;
  });
  it('reads once with its count, while a different stop or a person between keeps its own lines', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Tidy old branches' }, 'gabor');
    const failed = { code: 'execution_failed', role: 'lead', agent: 'Otto', error: 'isolation_unavailable' };
    const add = (type: string, actor: string, payload: Record<string, unknown> = {}) =>
      rt.events.append({ projectId: project.id, type, actor, payload: { workItemId: item.id, ...payload } });
    add('run.blocked', 'orchestrator', { reason: 'Tests still fail', detail: { code: 'tests_rounds', rounds: 1 } });
    add('run.resumed', 'gabor');
    for (let i = 0; i < 4; i++) {
      add('run.blocked', 'orchestrator', { reason: 'lead execution failed (isolation_unavailable) for Otto', detail: failed });
      add('run.resumed', 'orchestrator');
    }
    add('run.blocked', 'orchestrator', { reason: 'lead execution failed (isolation_unavailable) for Otto', detail: failed });
    const lines = rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone').map((e) => e.title);
    expect(lines).toEqual([
      m.srv_work_milestone_run_blocked(), m.srv_work_milestone_run_resumed(),
      m.srv_work_milestone_run_blocked_repeated({ count: 5 }),
    ]);
    rt.orchestrator.stop();
  });
});

describe('a review standing in for tests', () => {
  const how = { criteria: [0], verification: 'Read the route and call it once' };
  it('stands in for tests that could not run, and for failed tests only when the protection refused them and the lead says that is why', () => {
    expect(canStandIn({ code: 'check_unavailable', check: 'tests', reason: 'timed_out', command: 'npm test' }, how)).toBe(true);
    const refused: BlockDetail = { code: 'tests_rounds', rounds: 1, blocked: ['read ~/Library/Caches/electron'] };
    expect(canStandIn(refused, { ...how, cause: 'protection' })).toBe(true);
    // A failure the lead does not put down to the protection is the code's.
    expect(canStandIn(refused, how)).toBe(false);
    // Without a refusal the host saw, the lead's word alone excuses nothing.
    expect(canStandIn({ code: 'tests_rounds', rounds: 1 }, { ...how, cause: 'protection' })).toBe(false);
    expect(canStandIn(refused, { criteria: [], verification: '', cause: 'protection' })).toBe(false);
  });
});
