import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { ALLOWANCE_IDS } from '../src/workflow/allowances.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop();
    rt.orchestrator.stop();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
    cleanup(dir);
  }
});

type Choice = { label: string; instruction: string } & Record<string, unknown>;
const unblock = (choice: Choice) => `Diagnosis.\n\`\`\`orqestria-unblock\n${JSON.stringify({ choices: [choice], serious: false, why: 'A technical point.' })}\n\`\`\``;
const rename = { label: 'Rename the helper', instruction: 'Rename the checksum helper and rerun the checks' };
const buy = { label: 'Buy a licence', instruction: 'Buy a licence for the PDF library' };

/** A blocked run whose task waits on the person with a `recovery_changed` card, and a scripted project lead. */
async function waiting(options: { autonomy?: 'autonomous' | 'auto' | 'approval'; choice?: Choice; choices?: Choice[]; paused?: boolean; full?: boolean; budgetUsed?: boolean; detail?: Record<string, unknown>; noHold?: boolean; acceptance?: string[];
  prepare?: (rt: Runtime, ids: { projectId: string; workItemId: string; taskId: string; runId: string }) => Promise<void> | void;
  respond?: (request: ExecutionRequest) => string | undefined;
  onExecution?: (request: ExecutionRequest) => void;
} = {}) {
  const dir = scratchDir();
  let choice = options.choice ?? rename;
  const backend = new ScriptedBackend({ script: async (req) => {
    if (req.phase === 'chat' && (req.prompt.includes('is stuck:') || req.prompt.includes('Now decide how the stuck work item'))) return { answer: options.respond?.(req) ?? unblock(choice) };
    if (req.phase !== 'chat') options.onExecution?.(req);
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    return { answer: 'Work evidence.' };
  } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ name: 'Retake', repoPath: await makeRepo(dir) }, 'test');
  const agent = rt.agents.create({ name: 'Owner', role: 'Project lead developer', provider: 'codex' }, 'test');
  const policy = rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0, ...(options.full ? { allowances: [...ALLOWANCE_IDS] } : {}) }, 'test').policy;
  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Retake', 'test', stamp, stamp);
  const item = rt.workItems.create({ projectId: project.id, title: 'Fix the checksum', description: 'Old rows lack a checksum', acceptance: options.acceptance ?? ['Old rows load'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
  const runId = randomUUID();
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,blocked_detail,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','blocked','{\"maxExecutions\":10}',?,'Review rejected the change',?,?,?)").run(runId, project.id, item.id, options.budgetUsed ? 10 : 1, options.detail ? JSON.stringify(options.detail) : null, stamp, stamp);
  rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,'implementation',1,'failed',?,'{}',?,?)").run(randomUUID(), runId, agent.id, stamp, stamp);
  rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: agent.id, originMessageId: null,
    title: 'Fix the checksum', summary: 'Old rows lack a checksum', consult: [], path: 'board', autonomy: options.autonomy ?? 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, projectLead: { agentId: agent.id, revision: policy.revision } } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id], status: 'awaiting_unblock', question: { kind: 'unblock', text: '"Fix the checksum" is stuck. How should it go on?', workItemId: item.id,
    title: 'Fix the checksum', speaker: 'Owner', choices: options.choices ?? [], serious: true, why: m.srv_chat_recovery_changed(), ...(options.noHold ? {} : { machineReason: options.budgetUsed ? { kind: 'budget_used' as const, max: 10 } : { kind: 'recovery_changed' as const } }),
    recovery: rt.orchestrator.recoveryReference(item.id) } }, 'test');
  if (options.paused) rt.projects.setPause(project.id, { workItemIds: [], at: stamp }, 'test');
  const retakes = () => rt.events.matching(project.id, 'project_lead.question_retaken', 'taskId', task.id).length;
  const stuckCalls = () => backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:')).length;
  const strategies = () => rt.events.matching(project.id, 'chat.recovery_strategy', 'workItemId', item.id).length;
  const check = async (times = 1) => { for (let i = 0; i < times; i++) { await rt.chat.supervise(); await rt.chat.idle(); } };
  await options.prepare?.(rt, { projectId: project.id, workItemId: item.id, taskId: task.id, runId });
  rt.chat.recover();
  await rt.chat.idle();
  return { rt, backend, project, agent, item, task, policy, retakes, stuckCalls, strategies, check, setChoice: (next: Choice) => { choice = next; } };
}

describe('the heartbeat takes back waiting questions the level lets the lead decide (lead-decides-by-level design §4)', () => {
  it.each(['live_data', 'privacy', 'asked'] as const)('keeps a structured %s decision with the person across supervisor ticks', async ownerField => {
    const { rt, task, backend, retakes, strategies, check } = await waiting({ noHold: true,
      choices: [{ label: 'Prepare the local fixture', instruction: 'Run the fixture setup and checks', reversible: true, environment: 'local' }],
      prepare: (runtime, ids) => {
        const current = runtime.chat.tasks.get(ids.taskId);
        if (current.question?.kind !== 'unblock') throw new Error('Expected an unblock fixture');
        runtime.chat.tasks.update(ids.taskId, { question: { ...current.question, ownerField, serious: false } }, 'person');
      },
    });
    const calls = backend.calls.length;
    await check(3);
    expect(retakes()).toBe(0);
    expect(strategies()).toBe(0);
    expect(backend.calls).toHaveLength(calls);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { ownerField } });
  });

  it('keeps exhausted recovery settled until the case or mandate changes', async () => {
    const { rt, project, agent, policy, task, retakes, check } = await waiting({ noHold: true,
      prepare: (runtime, ids) => {
        const current = runtime.chat.tasks.get(ids.taskId);
        if (current.question?.kind !== 'unblock') throw new Error('Expected unblock fixture');
        const caseKey = runtime.orchestrator.recoveryReference(ids.workItemId)?.caseKey ?? '';
        const revision = runtime.projectLead.get(ids.projectId)!.policy.revision;
        const recoveryExhaustedKey = createHash('sha256').update(`${caseKey}|${revision}|`).digest('hex');
        runtime.chat.tasks.update(ids.taskId, { question: { ...current.question, stopReason: 'recovery_exhausted', recoveryExhaustedKey } }, 'system');
      },
    });
    await check(3);
    expect(retakes()).toBe(0);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: 'Use the newly approved checksum method', expectedRevision: policy.revision }, 'person');
    await check();
    expect(retakes()).toBe(1);
  });

  it('asks the lead again for a person\'s decision whose ways went stale, and gives the person the fresh ways', async () => {
    // Seen live 2026-12-16: an owner's live-data question lost its two ways when the case changed, and the card
    // stayed empty with a generic text, because the lead may not take a person's decision back.
    const allow = { label: 'Allow the tests on their own scratch databases', instruction: 'Run npm run test in the work copy only', reversible: false, environment: 'local', ownerEffect: 'live_data' };
    const { rt, task, check } = await waiting({ choice: allow,
      prepare: (runtime, ids) => {
        const current = runtime.chat.tasks.get(ids.taskId);
        if (current.question?.kind !== 'unblock') throw new Error('Expected an unblock fixture');
        runtime.chat.tasks.update(ids.taskId, { question: { ...current.question, ownerField: 'live_data' } }, 'system');
      },
    });
    await check(2);
    const question = rt.chat.tasks.get(task.id).question;
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(question?.kind === 'unblock' ? question.choices.map((c) => c.label) : []).toContain(allow.label);
  });

  it('retakes a recovery_changed question at autonomous and goes on', async () => {
    const { retakes, strategies, check } = await waiting();
    await check();
    expect(retakes()).toBe(1);
    expect(strategies()).toBe(1);
  });

  it('retakes a question that held no host reason at the decision, not through a second diagnosis', async () => {
    const { backend, retakes, strategies, check } = await waiting({ noHold: true });
    await check();
    expect(retakes()).toBe(1);
    expect(strategies()).toBe(1);
    // The facts are the ones the first round diagnosed: one more turn decides, none diagnoses again.
    expect(backend.calls.filter((call) => call.prompt.includes('is stuck:'))).toHaveLength(0);
    expect(backend.calls.filter((call) => call.prompt.includes('Now decide how the stuck work item'))).toHaveLength(1);
  });

  it('does not call the person for a question the lead takes back at once, and calls them for one that is theirs', async () => {
    const { rt, item, task, retakes, check } = await waiting({ noHold: true });
    const needsYou = () => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === 'notice.posted'
      && (event.payload.notice as { type: string }).type === 'needs_you').length;
    const ask = (choice: Choice) => {
      rt.chat.tasks.update(task.id, { status: 'unblocking', question: null, unblock: { ...rt.chat.tasks.get(task.id).unblock, current: { workItemId: item.id, stage: 'decision' } as never } }, 'test');
      (rt.chat as unknown as { unblockNeedsPerson(id: string, decision: unknown, actor: string, options: unknown): void })
        .unblockNeedsPerson(task.id, { choices: [choice], serious: false, why: 'A technical point.' }, 'system', { workItemId: item.id });
    };
    // Seen live 2026-12-06: needs_you, then the lead took the question back 15 ms later with nobody asked.
    ask(rename);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(needsYou()).toBe(0);
    await check();
    expect(retakes()).toBe(1);
    // Money stays the person's at Autonomous: the lead would not take it back, so the person is called.
    ask(buy);
    expect(needsYou()).toBe(1);
  });

  it('retakes once per key', async () => {
    const { rt, project, agent, task, retakes, stuckCalls, strategies, check, policy } = await waiting({ choice: buy });
    await check();
    expect(retakes()).toBe(1);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    const calls = stuckCalls();
    await check(100);
    expect(stuckCalls()).toBe(calls);
    expect(retakes()).toBe(1);
    // Full autonomy: a new revision is a new key, and money is now the lead's.
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', allowances: [...ALLOWANCE_IDS], expectedRevision: policy.revision }, 'test');
    rt.chat.tasks.update(task.id, { settings: { ...rt.chat.tasks.get(task.id).settings, projectLead: { agentId: agent.id, revision: policy.revision + 1 } } }, 'test');
    await check();
    expect(retakes()).toBe(2);
    expect(strategies()).toBe(1);
  });

  it('waits while paused, retakes after resume', async () => {
    const { rt, project, retakes, stuckCalls, check } = await waiting({ paused: true });
    await check(3);
    expect(retakes()).toBe(0);
    expect(stuckCalls()).toBe(0);
    rt.projects.setPause(project.id, null, 'test');
    // The resume may refresh the card first; the refreshed card shows for one heartbeat before the retake.
    await check(2);
    expect(retakes()).toBe(1);
  });

  it('approval gets choices, still waits', async () => {
    const { rt, task, item, retakes, stuckCalls, check } = await waiting({ autonomy: 'approval' });
    await check();
    const question = rt.chat.tasks.get(task.id).question;
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(question?.kind === 'unblock' ? question.choices.map((c) => c.label) : []).toEqual(['Rename the helper']);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    const calls = stuckCalls();
    await check();
    expect(stuckCalls()).toBe(calls);
    expect(retakes()).toBe(1);
  });

  it('a person\'s answer beats a retake', async () => {
    const { rt, task, retakes, check } = await waiting();
    rt.chat.unblock(task.id, 'stop', 'person');
    await check();
    expect(retakes()).toBe(0);
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
  });

  it('keeps a money question with the person at autonomous', async () => {
    const { retakes, stuckCalls, check } = await waiting({ choices: [buy] });
    await check(3);
    expect(retakes()).toBe(0);
    expect(stuckCalls()).toBe(0);
  });
});

describe('verification recovery carries the actual host evidence', () => {
  const contextFrom = (prompt: string | undefined) => {
    if (!prompt) return null;
    const line = prompt.split('\n').find(value => value.startsWith('{"verification":'));
    return line ? JSON.parse(line) as {
      verification: { check: string; artifactId: string; attemptId: string; contentHash: string; report: string; truncated: boolean };
      launch: { source: string; envKeys: string[]; steps: Array<{ id: string; run: string[]; when?: string }> };
    } : null;
  };

  for (const { prerequisite, person } of [{ prerequisite: 'local database file', person: false }, { prerequisite: 'generated asset manifest', person: false }, { prerequisite: 'generated configuration', person: true }]) {
    it(`passes the owned ${prerequisite} failure to diagnosis and the repair lead${person ? ' with the person instruction' : ''}`, async () => {
      const secret = 'private-launch-value';
      const longReport = prerequisite === 'generated asset manifest';
      const checkKind = longReport ? 'roadmap' : 'preview';
      const report = `The app did not start.\nFailed prerequisite: ${prerequisite}.\n${longReport ? 'build output\n'.repeat(900) : ''}Exact host failure: input is absent.\nPrivate value: ${secret}`;
      let artifactId = '', attemptId = '', resume: ReturnType<typeof vi.spyOn>, runtime: Runtime, repair: ExecutionRequest | undefined;
      const instruction = 'Restore the original configuration loader and keep the existing fallback';
      const { rt, backend, strategies, check, task, item } = await waiting({
        ...(person ? { autonomy: 'approval' as const } : {}),
        async prepare(rt, ids) {
          runtime = rt;
          await rt.worktrees.create(ids.workItemId, { actor: 'test' });
          artifactId = randomUUID(); attemptId = randomUUID();
          const stamp = new Date().toISOString();
          rt.db.prepare("INSERT INTO artifacts (id,project_id,run_id,phase,kind,content,content_hash,created_at) VALUES (?,?,?,'preview','test_report',?,?,?)")
            .run(artifactId, ids.projectId, ids.runId, report, createHash('sha256').update(report).digest('hex'), stamp);
          rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,artifact_id,selection,created_at,updated_at) VALUES (?,?,'preview',1,'failed',NULL,?,'{}',?,?)")
            .run(attemptId, ids.runId, artifactId, stamp, stamp);
          rt.db.prepare("UPDATE runs SET phases='[\"implementation\",\"preview\"]',current_phase_index=1,blocked_detail=? WHERE id=?")
            .run(JSON.stringify({ code: 'verification_failed', check: checkKind, outcome: 'unavailable', reason: 'The verification could not start', artifactId }), ids.runId);
          rt.events.append({ projectId: ids.projectId, type: 'preview.finished', payload: { runId: ids.runId, workItemId: ids.workItemId, attemptId, artifactId, phase: 'preview', moment: 'end' }, actor: 'orchestrator' });
          rt.launch.saveRecipe(ids.projectId, { env: { TEST_CREDENTIAL: secret }, steps: [{ id: 'prepare-input', run: ['node', 'prepare-input.mjs', '--credential', secret], when: 'missing:generated/input.json' }], services: [] }, 'test');
          const task = rt.chat.tasks.get(ids.taskId);
          if (task.question?.kind === 'unblock') rt.chat.tasks.update(task.id, { question: { ...task.question, recovery: rt.orchestrator.recoveryReference(ids.workItemId) } }, 'test');
          resume = vi.spyOn(rt.orchestrator, 'resume');
        },
        respond(request) {
          const context = contextFrom(request.prompt);
          // The scripted decision consumes the runtime payload; absent host evidence cannot recover.
          return context?.verification.report.includes(`Failed prerequisite: ${prerequisite}`)
            ? unblock({ kind: 'repair_current', label: 'Prepare the missing input', instruction: 'Repair the reproducible local prerequisite and rerun the original verification', reversible: true, environment: 'local' })
            : 'The actual host report is unavailable.';
        },
        onExecution(request) {
          if (request.role === 'lead') { repair = request; runtime.orchestrator.stop(); }
        },
      });
      await check();
      if (person) {
        const question = rt.chat.tasks.get(task.id).question;
        rt.chat.unblock(task.id, { instruction }, 'person', { expectedRecovery: question?.kind === 'unblock' ? question.recovery : undefined });
        await rt.chat.idle();
      }
      await rt.orchestrator.waitForIdle();
      const diagnosis = backend.calls.find(call => call.phase === 'chat' && contextFrom(call.prompt));
      expect(diagnosis).toBeDefined();
      expect(diagnosis?.mode).toBe('read_only');
      const context = contextFrom(diagnosis!.prompt)!;
      expect(context.verification).toMatchObject({ check: checkKind, artifactId, attemptId, contentHash: createHash('sha256').update(report).digest('hex'), truncated: longReport });
      expect(context.verification.report).toContain('Exact host failure: input is absent.');
      expect(context.verification.report.length).toBeLessThanOrEqual(6050);
      expect(context.launch).toMatchObject({ source: 'settings', envKeys: ['TEST_CREDENTIAL'], steps: [{ id: 'prepare-input', when: 'missing:generated/input.json' }] });
      expect(JSON.stringify(context)).not.toContain(secret);
      expect(strategies()).toBe(1);
      const advice = resume!.mock.calls[0]?.[3]?.recoveryAdvice;
      expect(contextFrom(advice)).toEqual(context);
      expect(resume!.mock.calls[0]?.[3]?.personConfirmed).toBe(person);
      expect(repair?.mode).toBe('workspace_write');
      expect(contextFrom(repair?.prompt)).toEqual(context);
      expect(repair?.prompt).not.toContain(secret);
      if (person) {
        expect(repair?.prompt).toContain(instruction);
        const run = rt.orchestrator.latestRun(item.id)!;
        const repairAttempt = rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'implementation').at(-1)!;
        expect(repairAttempt.findings).toEqual(expect.arrayContaining([expect.objectContaining({ location: 'user', evidence: expect.stringContaining(instruction) })]));
      }
      resume!.mockRestore();
    });
  }

  for (const mismatch of ['other project', 'stale artifact', 'missing host receipt', 'invalid content hash']) {
    it(`does not use a ${mismatch} host report`, async () => {
      const marker = 'UNRELATED-VERIFICATION-CONTENT';
      const { backend, check } = await waiting({
        async prepare(rt, ids) {
          const projectId = mismatch === 'other project'
            ? (await rt.projects.register({ name: 'Unrelated verification', repoPath: await makeRepo(scratchDir()) }, 'test')).id : ids.projectId;
          const artifactId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
          rt.db.prepare("INSERT INTO artifacts (id,project_id,run_id,phase,kind,content,content_hash,created_at) VALUES (?,?,?,'preview','test_report',?,?,?)")
            .run(artifactId, projectId, ids.runId, marker, createHash('sha256').update(mismatch === 'invalid content hash' ? 'different report' : marker).digest('hex'), stamp);
          rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,artifact_id,selection,created_at,updated_at) VALUES (?,?,'preview',1,'failed',NULL,?,'{}',?,?)")
            .run(attemptId, ids.runId, mismatch === 'stale artifact' ? null : artifactId, stamp, stamp);
          rt.db.prepare("UPDATE runs SET phases='[\"implementation\",\"preview\"]',current_phase_index=1,blocked_detail=? WHERE id=?")
            .run(JSON.stringify({ code: 'verification_failed', check: 'preview', outcome: 'unavailable', reason: 'The verification could not start', artifactId }), ids.runId);
          if (mismatch !== 'missing host receipt') rt.events.append({ projectId, type: 'preview.finished', payload: { runId: ids.runId, workItemId: ids.workItemId, attemptId, artifactId, phase: 'preview', moment: 'end' }, actor: 'orchestrator' });
          const task = rt.chat.tasks.get(ids.taskId);
          if (task.question?.kind === 'unblock') rt.chat.tasks.update(task.id, { question: { ...task.question, recovery: rt.orchestrator.recoveryReference(ids.workItemId) } }, 'test');
        },
      });
      await check();
      const diagnosis = backend.calls.find(call => call.phase === 'chat')!;
      expect(diagnosis).toBeDefined();
      expect(contextFrom(diagnosis.prompt)).toBeNull();
      expect(diagnosis.prompt).not.toContain(marker);
    });
  }
});

describe('full autonomy keeps the work moving (lead-decides-by-level design §5)', () => {
  const aside = { step: 'Delete the legacy rows from the live database', why: 'It deletes live data' };
  const migrate = { label: 'Build the migration', instruction: 'Write and test the migration locally', setAside: aside };
  const sideItems = (rt: Runtime, projectId: string, itemId: string) => rt.workItems.list(projectId).filter((other) => other.id !== itemId);

  it('full sets aside the live step and goes on', async () => {
    const { rt, project, item, strategies, check } = await waiting({ full: true, choice: migrate });
    await check();
    expect(strategies()).toBe(1);
    const [side] = sideItems(rt, project.id, item.id);
    expect(side?.title).toMatch(/^Delete the legacy rows/);
    expect(rt.workItems.dependencies(side!.id).map((dep) => dep.id)).toEqual([item.id]);
    const sideTask = rt.chat.tasks.forWorkItem(side!.id)!;
    expect(sideTask).toMatchObject({ status: 'awaiting_start', question: { kind: 'start', reason: 'It deletes live data' } });
    rt.chat.answer(sideTask.id, 'yes', 'person');
    expect(rt.chat.tasks.get(sideTask.id).status).not.toBe('awaiting_start');
  });

  it('set-aside never launders a reserved continuation', async () => {
    const { rt, project, item, task, strategies, check } = await waiting({ full: true, choice: { ...migrate, instruction: 'Migrate and then drop the users table' } });
    await check();
    expect(strategies()).toBe(0);
    const question = rt.chat.tasks.get(task.id).question;
    expect(question?.kind === 'unblock' ? question.why : '').toContain(m.srv_chat_risk_data());
    expect(sideItems(rt, project.id, item.id)).toEqual([]);
  });

  it('a set-aside that is not the owner\'s is ignored', async () => {
    const { rt, project, item, strategies, check } = await waiting({ full: true, choice: { ...rename, setAside: { step: 'Rename the helper', why: 'Tidier' } } });
    await check();
    expect(strategies()).toBe(1);
    expect(sideItems(rt, project.id, item.id)).toEqual([]);
  });

  it('the lead never renews a used-up allowance: the run waits for the person', async () => {
    // Renewal rescued no run in the 60-run bench (docs/single-loop-bench-2026-11-25.hu.md); the person's Restart still gives a fresh one.
    const { rt, project, item, task, strategies, stuckCalls, check } = await waiting({ full: true, budgetUsed: true, choice: { ...rename, changeFromPrevious: 'Split the import into two steps' } });
    await check(3);
    expect(rt.events.matching(project.id, 'project_lead.budget_granted', 'workItemId', item.id)).toHaveLength(0);
    expect(strategies()).toBe(0);
    expect(stuckCalls()).toBe(0);
    expect(rt.orchestrator.latestRun(item.id)!.budget.maxExecutions).toBe(10);
    // The block stays with the person, with its reason, as today.
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { kind: 'unblock', workItemId: item.id } });
  });

  it('autonomous keeps the allowance with the person when nothing of the task moved', async () => {
    const { rt, project, item, stuckCalls, check } = await waiting({ budgetUsed: true, choice: { ...rename, changeFromPrevious: 'Split the import' } });
    await check(3);
    expect(stuckCalls()).toBe(0);
    expect(rt.events.matching(project.id, 'project_lead.budget_granted', 'workItemId', item.id)).toHaveLength(0);
  });

  it('auto keeps a used-up allowance with the person when nothing moved', async () => {
    const { rt, project, item, stuckCalls, check } = await waiting({ autonomy: 'auto', budgetUsed: true, choice: { ...rename, changeFromPrevious: 'Split the import' } });
    await check(3);
    expect(stuckCalls()).toBe(0);
    expect(rt.events.matching(project.id, 'project_lead.budget_granted', 'workItemId', item.id)).toHaveLength(0);
  });
});

describe('review fixes of 2026-11-05', () => {
  const aside = { step: 'Delete the legacy rows from the live database', why: 'It deletes live data' };
  const migrate = { label: 'Build the migration', instruction: 'Write and test the migration locally', setAside: aside };

  it('a full-autonomy diagnosis prompt explains the set-aside step to the real model', async () => {
    const { backend, check } = await waiting({ full: true });
    await check();
    const prompt = backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'))!.prompt;
    expect(prompt).toContain('setAside');
    expect(prompt).toContain('Full autonomy');
  });

  it('the set-aside step gets its own conversation and leaves the running task in view', async () => {
    const { rt, project, item, task, check } = await waiting({ full: true, choice: migrate });
    await check();
    const side = rt.workItems.list(project.id).find((other) => other.id !== item.id)!;
    const sideTask = rt.chat.tasks.forWorkItem(side.id)!;
    expect(sideTask.conversationId).not.toBe(task.conversationId);
    expect(rt.chat.tasks.get(task.id).dismissed).toBe(false);
    expect(sideTask.settings).not.toHaveProperty('leadBudget');
    expect(sideTask.settings).not.toHaveProperty('backlogCoordination');
  });

  it('the same set-aside step decided twice is one work item', async () => {
    const { rt, project, item, task, check } = await waiting({ full: true, choice: migrate });
    await check();
    (rt.chat as unknown as { setAsideStep(t: unknown, i: unknown, a: unknown, actor: string): string }).setAsideStep(rt.chat.tasks.get(task.id), rt.workItems.get(item.id), aside, 'test');
    expect(rt.workItems.list(project.id).filter((other) => other.id !== item.id)).toHaveLength(1);
  });

  it('a long set-aside step is titled up to a whole word, not cut inside one', async () => {
    // Seen on Orqestria Finance: the card and Telegram showed "…az adott munkapéldány elkülöní".
    const { rt, project, item, task, check } = await waiting({ full: true, choice: migrate });
    await check();
    const step = 'Az npm run test teljes futtatásához külön emberi jóváhagyás szükséges az adott munkapéldány elkülönített adatbázisaira';
    (rt.chat as unknown as { setAsideStep(t: unknown, i: unknown, a: unknown, actor: string): string }).setAsideStep(rt.chat.tasks.get(task.id), rt.workItems.get(item.id), { step, why: 'It drops tables' }, 'test');
    const titles = rt.workItems.list(project.id).filter((other) => other.id !== item.id).map((other) => other.title);
    expect(titles).toContain('Az npm run test teljes futtatásához külön emberi jóváhagyás szükséges az adott munkapéldány…');
  });

});
