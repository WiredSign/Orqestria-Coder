import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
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

type Choice = { label: string; instruction: string; reversible?: boolean };
type Decision = { outcome?: 'recover' | 'human'; ownerField?: string; serious?: boolean; reconciled?: boolean; choices: Choice[]; why: string };
const diagnosis = (choices: Choice[], why: string, extra: Partial<Decision> = {}) => `Diagnosis.\n\`\`\`orqestria-unblock\n${JSON.stringify({ choices, serious: false, why, ...extra })}\n\`\`\``;
const buy = { label: 'Buy a licence', instruction: 'Buy a licence for the PDF library' };
const rename = { label: 'Rename the column', instruction: 'Rename the column in the report query and rerun the checks' };

/**
 * A running task of two work items: the first is blocked and its recovery runs out of technical ways, the second
 * has not finished. The one gate (goal execution design §2.2–2.3): only a business question or a needed sign-in
 * reaches the person; a technical dead end is set aside with a report while the rest of the task goes on.
 */
async function stuck(options: { autonomy?: 'autonomous' | 'auto' | 'approval'; choices?: Choice[]; decision?: Decision; secondWaitsOnFirst?: boolean; secondBlockedWithAWay?: boolean; answer?: (prompt: string) => string | undefined; interrupted?: string; checkInFlight?: 'stored' | 'missing' } = {}) {
  const prompts: string[] = [];
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async (req) => {
    if (req.phase === 'chat') prompts.push(req.prompt);
    const scripted = req.phase === 'chat' ? options.answer?.(req.prompt) : undefined;
    if (scripted !== undefined) return { answer: scripted };
    if (req.phase === 'chat' && req.prompt.includes('is stuck:')) {
      if (options.secondBlockedWithAWay && req.prompt.includes('Show the stock report')) return { answer: diagnosis([rename], 'The report query names an old column.') };
      if (options.decision) return { answer: diagnosis(options.decision.choices, options.decision.why, options.decision) };
      return { answer: diagnosis(options.choices ?? [], 'The fixture keeps failing the same way after three tries.') };
    }
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    return { answer: 'Work evidence.' };
  } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ name: 'Parking', repoPath: await makeRepo(dir) }, 'test');
  const agent = rt.agents.create({ name: 'Owner', role: 'Project lead developer', provider: 'codex' }, 'test');
  const policy = rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test').policy;
  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Parking', 'test', stamp, stamp);
  const first = rt.workItems.create({ projectId: project.id, title: 'Import the old orders', description: 'Old rows lack a checksum', acceptance: ['Old rows load'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
  const second = rt.workItems.create({ projectId: project.id, title: 'Show the stock report', description: 'A report of stock in kg', acceptance: ['The report lists stock in kg'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
  if (options.secondWaitsOnFirst) rt.workItems.addDependency(second.id, first.id);
  const runId = randomUUID();
  const phase = options.checkInFlight ? 'preview' : 'implementation';
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,created_at,updated_at) VALUES (?,?,?,'small',?,'blocked','{\"maxExecutions\":10}',1,'Tests keep failing on the import fixture after three tries',?,?)").run(runId, project.id, first.id, JSON.stringify([phase]), stamp, stamp);
  const attemptId = randomUUID(), executionId = randomUUID();
  // A check the try-out was running when the runtime restarted: no execution of its own, so no log (orchestrator runPreview).
  const inFlight = () => {
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Orders', committed: true }, 'test');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Old rows load with a checksum.', 'test');
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [{ criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/import/orders', json: { batch: 'legacy' }, expectStatus: 201 }] }], 'test', first.id, { runId, criterionVersions: { [criterion.id]: criterion.version } });
    if (options.checkInFlight === 'missing') rt.db.prepare('DELETE FROM roadmap_checks WHERE id = ?').run(saved!.id);
    return { recoveryRequired: true, interruptedExecutionIds: [], roadmapChecksInFlight: [saved!.id] };
  };
  // An execution with an external tool that the runtime interrupted: its outcome is unknown (recoveryHold.ts).
  const selection = options.checkInFlight ? inFlight() : options.interrupted === undefined ? {} : { recoveryRequired: true, interruptedExecutionIds: [executionId], externalToolExecutions: [executionId] };
  rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,?,1,'failed',?,?,?,?)").run(attemptId, runId, phase, agent.id, JSON.stringify(selection), stamp, stamp);
  if (options.interrupted !== undefined) rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,log,started_at,finished_at) VALUES (?,?,?,?,?,'lead','codex','workspace_write','implementation:1','interrupted',?,?,?)")
    .run(executionId, project.id, runId, attemptId, agent.id, options.interrupted, stamp, stamp);
  rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(first.id);
  if (options.secondBlockedWithAWay) {
    const secondRun = randomUUID();
    rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','blocked','{\"maxExecutions\":10}',1,'The report test fails',?,?)").run(secondRun, project.id, second.id, stamp, stamp);
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,'implementation',1,'failed',?,'{}',?,?)").run(randomUUID(), secondRun, agent.id, stamp, stamp);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(second.id);
  }
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: agent.id, originMessageId: null,
    title: 'Order system', summary: 'Orders and stock', consult: [], path: 'board', autonomy: options.autonomy ?? 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, projectLead: { agentId: agent.id, revision: policy.revision } } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [first.id, second.id] }, 'test');
  const notes = (kind: string) => (rt.db.prepare("SELECT note FROM chat_messages WHERE task_id = ? AND json_extract(note, '$.kind') = ?").all(task.id, kind) as Array<{ note: string }>).map((row) => JSON.parse(row.note) as Record<string, unknown>);
  const check = async () => { await rt.chat.supervise(); await rt.chat.idle(); };
  rt.chat.recover();
  await rt.chat.idle();
  await check();
  const strategies = () => rt.events.matching(project.id, 'chat.recovery_strategy', 'workItemId', first.id).map((event) => event.payload);
  const accepted = () => (JSON.parse((rt.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string }).selection) as { recoveryAccepted?: { reason?: string; previewRetryAttemptId?: string } }).recoveryAccepted;
  return { rt, task, first, second, notes, check, strategies, prompts, accepted, runId, attemptId };
}

describe('a technical dead end becomes a report, not a question (goal execution design §2.3)', () => {
  it('sets the stuck part aside with a report and keeps the task running while other work can still move', async () => {
    const { rt, task, first, notes } = await stuck();
    const stored = rt.chat.tasks.get(task.id);
    expect(stored.status).toBe('running');
    expect(stored.question).toBeNull();
    expect(stored.unblock.parked?.map((part) => part.workItemId)).toEqual([first.id]);
    expect(notes('parked')).toEqual([expect.objectContaining({ title: 'Import the old orders', why: expect.stringContaining('three tries') })]);
    expect(rt.orchestrator.latestRun(first.id)!.state).toBe('blocked');
  });

  it('keeps the set-aside part while another part goes on with its own way forward', async () => {
    const { rt, task, first, second } = await stuck({ secondBlockedWithAWay: true });
    expect(rt.chat.tasks.get(task.id).unblock.parked?.map((part) => part.workItemId)).toEqual([first.id]);
    expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', second.id).length).toBe(1);
    // Its own resumed run may stop again; with nothing else left to move, that question is about the second part.
    const question = rt.chat.tasks.get(task.id).question;
    expect(question?.kind === 'unblock' ? question.workItemId : second.id).toBe(second.id);
  });

  it('asks the person once nothing else can move, with the agents\' reason', async () => {
    const { rt, task, first, second, check } = await stuck();
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(second.id);
    await check();
    const stored = rt.chat.tasks.get(task.id);
    expect(stored.status).toBe('awaiting_unblock');
    expect(stored.question?.kind === 'unblock' ? stored.question.workItemId : null).toBe(first.id);
    expect(stored.question?.kind === 'unblock' ? stored.question.why : null).toContain('three tries');
    expect(stored.unblock.parked ?? []).toEqual([]);
  });

  it('forgets a set-aside part that was finished from the board, and asks nothing about it', async () => {
    const { rt, task, first, second, check } = await stuck();
    rt.db.prepare("UPDATE runs SET state = 'completed', blocked_reason = NULL WHERE work_item_id = ?").run(first.id);
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(first.id);
    rt.db.prepare("UPDATE work_items SET state = 'running' WHERE id = ?").run(second.id);
    await check();
    const stored = rt.chat.tasks.get(task.id);
    expect(stored.status).toBe('running');
    expect(stored.unblock.parked ?? []).toEqual([]);
  });

  it('asks at once when the rest waits on the stuck part', async () => {
    const { rt, task, first, notes } = await stuck({ secondWaitsOnFirst: true });
    const stored = rt.chat.tasks.get(task.id);
    expect(stored.status).toBe('awaiting_unblock');
    expect(stored.question?.kind === 'unblock' ? stored.question.workItemId : null).toBe(first.id);
    expect(notes('parked')).toEqual([]);
  });

  it('keeps a money question with the person', async () => {
    const { rt, task, notes } = await stuck({ choices: [buy] });
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(notes('parked')).toEqual([]);
  });

  it.each(['auto', 'approval'] as const)('asks as before at %s, the level the owner chose to be asked at', async (autonomy) => {
    const { rt, task, notes } = await stuck({ autonomy });
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(notes('parked')).toEqual([]);
  });
});

const checksum = { label: 'Recompute the checksums', instruction: 'Recompute the missing checksums while importing and rerun the import tests', reversible: true };
const rewrite = { label: 'Rewrite the importer', instruction: 'Replace the importer with a new streaming one', reversible: false };

describe('the speaker\'s own flags reach the person only through the gate (goal execution design §2.2)', () => {
  it('takes the reversible way of a human outcome that names no business field, as an assumption', async () => {
    const { rt, task, strategies } = await stuck({ decision: { outcome: 'human', choices: [checksum], why: 'Either fix would do; someone should pick.' } });
    // The resumed run may stop again in this fixture; the first stop went on with the agents' way, not a question.
    expect(strategies()[0]).toMatchObject({ label: checksum.label, assumed: true });
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
  });

  it('keeps a stop with the person when the speaker names a business field', async () => {
    const { rt, task, first, notes, strategies } = await stuck({ decision: { outcome: 'human', ownerField: 'legal', choices: [checksum], why: 'The wording of the terms page is the owner\'s call.' } });
    const stored = rt.chat.tasks.get(task.id);
    expect(stored.status).toBe('awaiting_unblock');
    expect(stored.question?.kind === 'unblock' ? stored.question.workItemId : null).toBe(first.id);
    expect(strategies()).toEqual([]);
    expect(notes('parked')).toEqual([]);
  });

  it('goes the reversible way of a serious decision when there is one', async () => {
    const { strategies } = await stuck({ decision: { serious: true, choices: [rewrite, checksum], why: 'A rewrite is risky.' } });
    expect(strategies()[0]).toMatchObject({ label: checksum.label, assumed: true });
  });

  it('sets a serious decision with no reversible way aside with a report', async () => {
    const { rt, task, notes, strategies } = await stuck({ decision: { serious: true, choices: [rewrite], why: 'Only a rewrite is left.' } });
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(notes('parked')).toEqual([expect.objectContaining({ title: 'Import the old orders' })]);
    expect(strategies()).toEqual([]);
  });

  it('asks as before at Auto', async () => {
    const { rt, task, strategies } = await stuck({ autonomy: 'auto', decision: { outcome: 'human', choices: [checksum], why: 'Either fix would do; someone should pick.' } });
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(strategies()).toEqual([]);
  });
});

const unreadable = `Diagnosis.\n\`\`\`orqestria-unblock\n${JSON.stringify({ choices: [{ ...checksum, risk: 'low' }], serious: false, why: 'Recompute them.' })}\n\`\`\``;
const retried = (prompt: string) => prompt.includes('did not end with a usable `orqestria-unblock` block');

describe('an unreadable recovery block goes back to the speaker once (goal execution design §2.4, step 3)', () => {
  it('asks the speaker again with the exact problem and goes on with the block it writes then', async () => {
    let diagnoses = 0;
    const { rt, task, strategies, prompts } = await stuck({ answer: (prompt) => retried(prompt) ? diagnosis([checksum], 'Recompute them.')
      : prompt.includes('is stuck:') ? (diagnoses++ ? diagnosis([rename], 'Rename it.') : unreadable) : undefined });
    expect(prompts.filter(retried)).toHaveLength(1);
    expect(prompts.find(retried)).toContain('risk');
    expect(strategies()[0]).toMatchObject({ label: checksum.label });
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
  });

  it('asks only once, then says plainly that the decision could not be read', async () => {
    const { rt, task, notes, prompts } = await stuck({ answer: (prompt) => retried(prompt) || prompt.includes('is stuck:') ? unreadable : undefined });
    expect(prompts.filter(retried)).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(notes('parked')).toEqual([expect.objectContaining({ why: expect.stringContaining('could not be read') })]);
  });
});

const wholeLog = 'codex exec: read src/import.ts; ran npm test (3 failed); edited src/import.ts; stopped by the runtime';

describe('an interrupted execution is reconciled from its own log (goal execution design §2.4, step 5)', () => {
  it('shows the speaker the log and lets it settle an outcome the whole log proves local', async () => {
    const { strategies, prompts, accepted } = await stuck({ interrupted: wholeLog, decision: { reconciled: true, choices: [checksum], why: 'The log shows only local reads, tests and edits.' } });
    expect(prompts.find((prompt) => prompt.includes('is stuck:'))).toContain(wholeLog);
    expect(accepted()).toMatchObject({ reason: 'log_reconciled' });
    expect(strategies()[0]).toMatchObject({ label: checksum.label });
  });

  it('asks the person at once when the log lost its start, whatever the speaker says', async () => {
    const { rt, task, strategies, accepted, notes } = await stuck({ interrupted: 'x'.repeat(64 * 1024), decision: { reconciled: true, choices: [checksum], why: 'Looks local.' } });
    expect(accepted()).toBeUndefined();
    expect(strategies()).toEqual([]);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(notes('parked')).toEqual([]);
  });

  it('asks the person when the speaker does not say it reconciled the log', async () => {
    const { rt, task, strategies, accepted } = await stuck({ interrupted: wholeLog, decision: { choices: [checksum], why: 'Recompute them.' } });
    expect(accepted()).toBeUndefined();
    expect(strategies()).toEqual([]);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });
});

describe('a check a restart cut off is reconciled from its own definition', () => {
  it('shows the speaker the check and lets it settle one that only acts on this machine', async () => {
    const { rt, strategies, prompts, accepted, runId, attemptId } = await stuck({ checkInFlight: 'stored', decision: { reconciled: true, choices: [checksum], why: 'The check only posts to the task\'s own local preview.' } });
    expect(prompts.find((prompt) => prompt.includes('is stuck:'))).toContain('/import/orders');
    expect(accepted()).toMatchObject({ reason: 'checks_reconciled' });
    expect(strategies()[0]).toMatchObject({ label: checksum.label });
    // The retry is bound to the settled check, so the try-out may send it again (wouldRepeatPreviewEffect).
    const retry = rt.orchestrator.attempts(runId).find((attempt) => attempt.phase === 'preview' && attempt.id !== attemptId);
    expect(accepted()?.previewRetryAttemptId).toBe(retry?.id);
  });

  it('asks the person when the check it was running is no longer known', async () => {
    const { rt, task, strategies, accepted } = await stuck({ checkInFlight: 'missing', decision: { reconciled: true, choices: [checksum], why: 'Looks local.' } });
    expect(accepted()).toBeUndefined();
    expect(strategies()).toEqual([]);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });

  it('asks the person when the speaker does not say it reconciled the check', async () => {
    const { rt, task, strategies, accepted } = await stuck({ checkInFlight: 'stored', decision: { choices: [checksum], why: 'Retry it.' } });
    expect(accepted()).toBeUndefined();
    expect(strategies()).toEqual([]);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });
});

describe('a question that waits for the person does not hold another part\'s block', () => {
  const terms = { outcome: 'human' as const, ownerField: 'legal', choices: [checksum], why: 'The wording of the terms page is the owner\'s call.' };

  /** The second part stops on a failing test of its own, after the first part's question already waits for the person. */
  const blockSecond = (rt: Runtime, task: { projectId: string; speakerAgentId: string | null }, secondId: string) => {
    const run = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','blocked','{\"maxExecutions\":10}',1,'The report test fails',?,?)").run(run, task.projectId, secondId, stamp, stamp);
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,'implementation',1,'failed',?,'{}',?,?)").run(randomUUID(), run, task.speakerAgentId, stamp, stamp);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(secondId);
  };
  const needsYou = (rt: Runtime) => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === 'notice.posted' && (event.payload.notice as { type: string }).type === 'needs_you').length;
  const report = (prompt: string) => prompt.includes('The work item "Show the stock report"') && prompt.includes('is stuck:') ? diagnosis([rename], 'The report query names an old column.') : undefined;

  it('lets the lead handle the other part while the question is open, then shows the question again as it was', async () => {
    const { rt, task, first, second, check } = await stuck({ decision: terms, answer: report });
    const before = rt.chat.tasks.get(task.id).question;
    expect(before).toMatchObject({ kind: 'unblock', workItemId: first.id, stopReason: 'owner_decision' });
    blockSecond(rt, task, second.id);
    await check();
    expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', second.id).map((event) => event.payload)).toEqual([expect.objectContaining({ label: rename.label })]);
    const after = rt.chat.tasks.get(task.id);
    expect(after.status).toBe('awaiting_unblock');
    expect(after.question).toEqual(before);
    expect(after.unblock.queued ?? []).toEqual([]);
    // The person was told once: putting the question back is no second call.
    expect(needsYou(rt)).toBe(1);
  });

  it('asks a second question of the person after the first, and loses neither', async () => {
    const licence = (prompt: string) => prompt.includes('The work item "Show the stock report"') && prompt.includes('is stuck:')
      ? diagnosis([buy], 'The chart library needs a paid licence.', { outcome: 'human', ownerField: 'money' }) : undefined;
    const { rt, task, first, second, check } = await stuck({ decision: terms, answer: licence });
    const before = rt.chat.tasks.get(task.id).question;
    blockSecond(rt, task, second.id);
    await check();
    const swapped = rt.chat.tasks.get(task.id);
    expect(swapped.question).toMatchObject({ kind: 'unblock', workItemId: second.id, choices: [expect.objectContaining({ label: buy.label })] });
    expect(swapped.unblock.queued).toEqual([before]);
    expect(needsYou(rt)).toBe(2);
    // A sweep while the second question is open leaves both where they are.
    await check();
    expect(rt.chat.tasks.get(task.id).question).toEqual(swapped.question);
    rt.chat.unblock(task.id, 0, 'test');
    await rt.chat.idle();
    const back = rt.chat.tasks.get(task.id);
    expect(back.question).toEqual(before);
    expect(back.unblock.queued ?? []).toEqual([]);
    expect(first.id).toBe(before?.kind === 'unblock' ? before.workItemId : null);
    expect(needsYou(rt)).toBe(2);
  });
});
