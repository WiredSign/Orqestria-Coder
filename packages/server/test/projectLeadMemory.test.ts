import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, type ChatTaskStatus } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import { recordRunExperience } from '../src/learning/experience.ts';
import { projectLeadContext } from '../src/projectLeadContext.ts';
import { ProjectLeadMemoryService, collectLeadEpisodes, leadMemorySnapshot } from '../src/projectLeadMemory.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string; release: () => void }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir, release } of fixtures.splice(0)) {
    rt.chat.stop();
    rt.orchestrator.stop();
    release();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
    cleanup(dir);
  }
});

async function fixture(script?: (request: ExecutionRequest) => Promise<Partial<ExecutionResult>> | Partial<ExecutionResult>) {
  const dir = scratchDir();
  const held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const backend = new ScriptedBackend({
    script: script ?? ((request) => new Promise((resolve) => { held.push({ request, resolve }); })),
  });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir, release: () => held.forEach((call) => call.resolve({ ok: false, cancelled: true })) });
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  const project = await rt.projects.register({ name: 'Editorial & Inventory Platform', repoPath: await makeRepo(dir) }, 'test');
  const orion = rt.agents.create({
    name: 'Orion',
    role: 'Project architect',
    provider: 'codex',
    fallbackEngines: [
      { provider: 'claude-code', model: 'sonnet', effort: 'medium' },
      { provider: 'antigravity', model: 'argon', effort: 'high' },
    ],
    persona: { mustDo: 'Own cross-session project continuity' },
  }, 'test');
  rt.projectLead.update(project.id, {
    agentId: orion.id,
    autonomy: 'autonomous',
    instructions: 'Keep editorial compliance and stock reservation invariants intact.',
    expectedRevision: rt.projectLead.get(project.id).policy.revision,
  }, 'test');

  const makeTask = (title = 'Coordinate editorial workflow', summary = 'Verify legal sign-off and stock allocation', status: ChatTaskStatus = 'specifying') => {
    const conversationId = randomUUID();
    const timestamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, title, 'test', timestamp, timestamp);
    return rt.chat.tasks.create({
      id: randomUUID(),
      conversationId,
      projectId: project.id,
      speakerAgentId: orion.id,
      originMessageId: null,
      title,
      summary,
      consult: [],
      path: 'chat',
      autonomy: 'autonomous',
      status,
      settings: {
        ...HUB_TASK_DEFAULTS,
        mergeAtEnd: false,
        projectLead: { agentId: orion.id, revision: rt.projectLead.get(project.id).policy.revision },
      },
    }, 'test');
  };

  return { rt, dir, backend, held, project, orion, makeTask };
}

describe('project lead episodic memory spine and quota failover', () => {
  it('builds a linked episodic chain across editorial, inventory and security domains while ignoring chat noise', async () => {
    const { rt, project, orion, makeTask } = await fixture();
    const editorialItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Editorial legal sign-off gate',
      description: 'Require two-step legal sign-off before publishing embargoed articles',
      priority: 'high',
    }, 'test');
    const inventoryItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Warehouse stock reservation lock',
      description: 'Prevent overselling during concurrent warehouse batch allocations',
      priority: 'high',
    }, 'test');

    // Noise events that must not clutter the episodic spine
    rt.events.append({ projectId: project.id, type: 'chat.message_posted', payload: { messageId: 'm1' }, actor: 'person' });
    rt.events.append({ projectId: project.id, type: 'comment.posted', payload: { workItemId: editorialItem.id, preview: 'hello' }, actor: 'person' });

    // 1. Decision recorded (with superseding chain)
    const firstDoc = rt.knowledge.writeDecisionRevision({
      projectId: project.id,
      canonicalKey: 'decision:editorial-embargo',
      docType: 'adr',
      title: 'Embargo storage policy',
      content: 'Initial embargo timestamp rule.',
      provenance: { source: 'hub_decision' },
      actor: orion.id,
    }, [{
      questionId: 'embargo-clock-source',
      class: 'technical_direction',
      basis: 'principle',
      choice: 'Use application server local time',
      why: 'Simpler initial setup',
      personConfirmed: false,
    }]);
    const oldDecision = rt.knowledge.decisions.list(project.id, { activeOnly: true })[0]!;
    rt.knowledge.writeDecisionRevision({
      projectId: project.id,
      canonicalKey: 'decision:editorial-embargo',
      docType: 'adr',
      title: 'Embargo storage policy',
      content: 'Updated UTC database clock rule.',
      provenance: { source: 'hub_decision' },
      actor: 'person',
    }, [{
      questionId: 'embargo-clock-source',
      class: 'technical_direction',
      basis: 'person',
      choice: 'Enforce UTC monotonic clock in PostgreSQL transaction',
      why: 'Regional editors across timezones caused premature embargo release',
      personConfirmed: true,
      supersedes: { decisionId: oldDecision.id, version: oldDecision.version },
    }]);

    // 2. Blocked run + experience observation in inventory domain
    const runId = randomUUID();
    const timestamp = new Date().toISOString();
    rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, current_phase_index, state, blocked_reason, blocked_detail, execution_count, created_at, updated_at)
      VALUES (?, ?, ?, 'task', '["implementation"]', 0, 'blocked', 'Deadlock on concurrent SKU row lock', '{"code":"tests_failed"}', 2, ?, ?)`).run(
      runId, project.id, inventoryItem.id, timestamp, timestamp,
    );
    recordRunExperience(rt.db, rt.knowledge, project.id, runId);
    rt.events.append({
      projectId: project.id,
      type: 'run.blocked',
      payload: { runId, workItemId: inventoryItem.id, reason: 'Deadlock on concurrent SKU row lock', detail: { code: 'tests_failed' } },
      actor: 'orchestrator',
    });

    // 3. Completed integration in editorial domain
    rt.knowledge.writeRevision({
      projectId: project.id,
      canonicalKey: `devlog:${editorialItem.id}`,
      docType: 'devlog',
      title: `Development log: ${editorialItem.title}`,
      content: 'Integrated legal sign-off state machine.\n\n## For agents\nChanged editorialGate.ts and migration 004.',
      provenance: { source: 'integration', workItemId: editorialItem.id, commitSha: '9f8e7d6c' },
      actor: 'orchestrator',
      workItemId: editorialItem.id,
    });
    rt.events.append({
      projectId: project.id,
      type: 'integration.completed',
      payload: { workItemId: editorialItem.id, targetBranch: 'main', mergeSha: '9f8e7d6c' },
      actor: 'orchestrator',
    });

    const episodes = collectLeadEpisodes(rt.db, project.id);
    expect(episodes.length).toBeGreaterThanOrEqual(3);
    // Verify strict prevSeq -> seq linking
    for (let i = 1; i < episodes.length; i++) {
      expect(episodes[i]!.prevSeq).toBe(episodes[i - 1]!.seq);
      expect(episodes[i]!.seq).toBeGreaterThan(episodes[i - 1]!.seq);
    }
    expect(episodes.some((e) => e.kind === 'run_blocked' && e.workItemId === inventoryItem.id && e.summary.includes('Deadlock on concurrent SKU row lock'))).toBe(true);
    expect(episodes.some((e) => e.kind === 'task_integrated' && e.workItemId === editorialItem.id && e.refs.commitSha === '9f8e7d6c')).toBe(true);

    const task = makeTask('Unblock warehouse stock reservation lock', 'Resolve concurrent warehouse batch allocations deadlock');
    const contextText = await projectLeadContext({
      db: rt.db,
      lead: rt.projectLead,
      agents: rt.agents,
      knowledge: rt.knowledge,
      providers: rt.providers,
      skills: rt.skills,
      monitor: rt.monitor,
    }, { taskId: task.id, agentId: orion.id, guest: false, decision: 'recovery' });

    const jsonLine = contextText.split('\n\n').at(-1)!;
    const parsed = JSON.parse(jsonLine) as {
      leadMemory: ReturnType<typeof leadMemorySnapshot>;
    };
    expect(parsed.leadMemory).toBeDefined();
    expect(parsed.leadMemory.recentChain.length).toBe(episodes.length);
    // Only the current (superseding) decision is active
    expect(parsed.leadMemory.activeDecisions).toHaveLength(1);
    expect(parsed.leadMemory.activeDecisions[0]!.choice).toBe('Enforce UTC monotonic clock in PostgreSQL transaction');
    expect(parsed.leadMemory.activeDecisions[0]!.supersedes).toBe(oldDecision.id);
    // Relevant experience for the warehouse lock task is surfaced
    expect(parsed.leadMemory.relevantExperiences.some((exp) => exp.title.includes('Warehouse stock reservation lock'))).toBe(true);
    expect( firstDoc.document.id).toBeTruthy();
  });

  it('compacts older episodes with cheapModel and fails over to the next provider when primary quota is exhausted', async () => {
    const calls: Array<{ provider: string; model: string | null; prompt: string }> = [];
    const { rt, project, orion, makeTask } = await fixture(async (request) => {
      calls.push({ provider: request.agent.provider, model: request.model, prompt: request.prompt });
      if (request.agent.provider === 'codex') {
        return {
          ok: false,
          errorClass: 'quota_exhausted',
          error: 'Codex usage limit reached',
          quota: [{
            provider: 'codex',
            window: 'five_hour',
            usedPercent: 100,
            status: 'quota_exhausted',
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
            source: 'codex',
            observedAt: new Date().toISOString(),
          }],
        };
      }
      return {
        ok: true,
        model: request.model ?? 'haiku',
        answer: [
          '## Progress & Milestones',
          '- Completed [workItem:w-1] through [workItem:w-6] across editorial and inventory services ([commit:sha-1]).',
          '## Blockers & Recovery Lessons',
          '- Avoid non-indexed lock retries on SKU reservations; batch lock ordering resolved the contention.',
          '## Settled Context',
          '- Keep UTC monotonic timestamps in PostgreSQL.',
        ].join('\n'),
      };
    });

    // Append 11 high-signal episodes so the oldest 5 exceed the hot window (6) and trigger compaction
    for (let i = 1; i <= 11; i++) {
      const item = rt.workItems.create({
        projectId: project.id,
        type: 'task',
        title: `Milestone step ${i}`,
        description: `Deliver capability ${i}`,
        priority: 'medium',
      }, 'test');
      rt.events.append({
        projectId: project.id,
        type: 'integration.completed',
        payload: { workItemId: item.id, targetBranch: 'main', mergeSha: `sha-${i}` },
        actor: 'orchestrator',
      });
    }

    const memory = new ProjectLeadMemoryService({
      db: rt.db,
      projects: rt.projects,
      projectLead: rt.projectLead,
      agents: rt.agents,
      knowledge: rt.knowledge,
      providers: rt.providers,
      monitor: rt.monitor,
      backend: rt.backend,
    });

    const compacted = await memory.compact(project.id);
    expect(compacted).toBe(true);
    // First tried primary provider (codex), got quota_exhausted, then automatically failed over to claude-code!
    expect(calls.length).toBe(2);
    expect(calls[0]!.provider).toBe('codex');
    expect(calls[1]!.provider).toBe('claude-code');
    expect(rt.monitor.isAvailable('codex')).toBe(false);

    const snap = leadMemorySnapshot(rt.db, project.id, rt.knowledge, { taskText: 'Next milestone' });
    expect(snap.compactedSpine.compactedEpisodes).toBe(5);
    expect(snap.compactedSpine.lastProvider).toBe('claude-code');
    expect(snap.compactedSpine.summary).toContain('## Progress & Milestones');
    // The newest 6 episodes remain in the hot window
    expect(snap.recentChain).toHaveLength(6);
    expect(snap.recentChain[0]!.seq).toBeGreaterThan(snap.compactedSpine.throughProjectSeq);

    // And when a new lead decision context is assembled while codex is held, it includes the compacted spine
    // and reports the provider failover readiness
    const task = makeTask('Plan milestone 12', 'Continue after codex quota hold');
    const contextText = await projectLeadContext({
      db: rt.db,
      lead: rt.projectLead,
      agents: rt.agents,
      knowledge: rt.knowledge,
      providers: rt.providers,
      skills: rt.skills,
      monitor: rt.monitor,
    }, { taskId: task.id, agentId: orion.id, guest: false, decision: 'planning' });

    const parsed = JSON.parse(contextText.split('\n\n').at(-1)!) as {
      leadMemory: ReturnType<typeof leadMemorySnapshot>;
    };
    expect(parsed.leadMemory.compactedSpine.summary).toContain('Completed [workItem:w-1]');
    expect(parsed.leadMemory.recentChain).toHaveLength(6);
    expect(parsed.leadMemory.providerContinuity.primaryProvider).toBe('codex');
    expect(parsed.leadMemory.providerContinuity.primaryAvailable).toBe(false);
    expect(parsed.leadMemory.providerContinuity.activeFallbackProvider).toBe('claude-code');
  });
});

describe('project lead memory keeps up with the project on its own', () => {
  const SPINE = '## Progress & Milestones\n- Folded.\n## Blockers & Recovery Lessons\n- None.\n## Settled Context\n- None.';
  const row = (rt: Runtime, projectId: string) => rt.db.prepare('SELECT summary_through_seq, compacted_episodes FROM project_lead_memory WHERE project_id = ?')
    .get(projectId) as { summary_through_seq: number; compacted_episodes: number } | undefined;
  const standalone = (rt: Runtime) => new ProjectLeadMemoryService({
    db: rt.db, projects: rt.projects, projectLead: rt.projectLead, agents: rt.agents,
    knowledge: rt.knowledge, providers: rt.providers, monitor: rt.monitor, backend: rt.backend,
  });
  /** `count` merged deliveries of a print shop's order desk, each its own work item. */
  function deliveries(rt: Runtime, projectId: string, count: number, title = (i: number) => `Order desk step ${i}`): void {
    for (let i = 1; i <= count; i++) {
      const item = rt.workItems.create({ projectId, type: 'task', title: title(i), description: `Deliver step ${i}`, priority: 'medium' }, 'test');
      rt.events.append({ projectId, type: 'integration.completed', payload: { workItemId: item.id, targetBranch: 'main', mergeSha: `sha-${i}` }, actor: 'orchestrator' });
    }
  }

  it('folds older episodes into the spine as the project moves, without waiting for a Hub task to end', async () => {
    const calls: ExecutionRequest[] = [];
    const { rt, project } = await fixture((request) => { calls.push(request); return { ok: true, answer: SPINE }; });
    rt.chat.recover();
    await rt.chat.idle();

    deliveries(rt, project.id, 11);
    await rt.chat.leadMemory.idle();

    expect(row(rt, project.id)?.compacted_episodes).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mode: 'read_only', webSearch: false });
  });

  it('spends no run on a project whose lead memory nobody reads, or before the server recovered its work', async () => {
    const calls: ExecutionRequest[] = [];
    const { rt, project } = await fixture((request) => { calls.push(request); return { ok: true, answer: SPINE }; });
    // A one-off command's runtime never recovers: it must not write the spine through its own backend.
    deliveries(rt, project.id, 11);
    await rt.chat.leadMemory.idle();
    expect(calls).toHaveLength(0);

    rt.chat.recover();
    await rt.chat.idle();
    // The person took the mandate back: no lead reads the spine any more.
    rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: rt.projectLead.get(project.id).policy.revision }, 'test');
    deliveries(rt, project.id, 6);
    await rt.chat.leadMemory.idle();
    expect(calls).toHaveLength(0);
    expect(row(rt, project.id)).toBeUndefined();
  });

  it('catches up on a long backlog in one go, pass after pass', async () => {
    const calls: ExecutionRequest[] = [];
    const { rt, project } = await fixture((request) => { calls.push(request); return { ok: true, answer: SPINE }; });
    deliveries(rt, project.id, 70);
    const memory = standalone(rt);

    memory.compactSoon(project.id);
    await memory.idle();

    expect(calls).toHaveLength(2);
    expect(row(rt, project.id)?.compacted_episodes).toBe(64);
    expect(leadMemorySnapshot(rt.db, project.id, rt.knowledge).recentChain).toHaveLength(6);
  });

  it('marks as folded only the episodes the summarizer was actually given', async () => {
    const calls: ExecutionRequest[] = [];
    const { rt, project } = await fixture((request) => { calls.push(request); return { ok: true, answer: SPINE }; });
    for (let i = 1; i <= 60; i++) {
      const item = rt.workItems.create({ projectId: project.id, type: 'task', title: `Proof ${i} ${'colour profile check '.repeat(8)}`.slice(0, 170), description: 'd', priority: 'medium' }, 'test');
      rt.events.append({ projectId: project.id, type: 'integration.tests_failed', payload: { workItemId: item.id, reason: `Plate ${i}: ${'registration marks drift on the second pass; '.repeat(6)}` }, actor: 'orchestrator' });
    }

    expect(await standalone(rt).compact(project.id)).toBe(true);

    const given = [...calls[0]!.prompt.matchAll(/^\[seq:(\d+)[<\]]/gm)].map((match) => Number(match[1]));
    const stored = row(rt, project.id)!;
    expect(given.length).toBeGreaterThan(4);
    expect(stored.compacted_episodes).toBe(given.length);
    expect(stored.summary_through_seq).toBe(given.at(-1));
    // What did not fit stays for the next pass.
    expect(collectLeadEpisodes(rt.db, project.id, stored.summary_through_seq, 80)).toHaveLength(60 - given.length);
  });

  it('shows the lead the newest episodes and current facts when the spine lags far behind', async () => {
    const { rt, project } = await fixture(() => ({ ok: false, errorClass: 'unknown' }));
    const plate = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Plate calibration', description: 'd', priority: 'medium' }, 'test');
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: plate.id, reason: 'Densitometer offline' }, actor: 'orchestrator' });
    for (let i = 1; i <= 255; i++) rt.events.append({ projectId: project.id, type: 'project.run_started', payload: { runId: `run-${i}`, budget: 5 }, actor: 'test' });
    rt.events.append({ projectId: project.id, type: 'integration.completed', payload: { workItemId: plate.id, targetBranch: 'main', mergeSha: 'sha-plate' }, actor: 'orchestrator' });

    const snap = leadMemorySnapshot(rt.db, project.id, rt.knowledge);

    expect(snap.recentChain).toHaveLength(12);
    expect(snap.recentChain.at(-1)).toMatchObject({ kind: 'task_integrated', workItemId: plate.id });
    expect(snap.episodesBetweenSpineAndChain).toBeGreaterThan(200);
    expect(snap.biTemporalFacts.active.find((fact) => fact.subjectId === plate.id)?.assertion).toContain('[task_integrated]');
  });
});
