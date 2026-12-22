import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionBackend, ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { actOnBoardDecision, listBoardDecisions } from '../src/workflow/boardDecisions.ts';
import { extractProposals, parseLeadPick, sameTitle } from '../src/chat/proposalParsers.ts';
import { createHttpServer } from '../src/http.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

const APPROVE_JSON = '```orqestria-review\n{"verdict":"approved","summary":"Turbine vibration check passed.","details":"Verified RPM envelope.","findings":[],"verified":[1]}\n```';

function okResult(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    ok: true,
    processStarted: true,
    exitCode: 0,
    cancelled: false,
    timedOut: false,
    quota: [],
    log: '',
    durationMs: 5,
    answer: 'Implemented vibration check.',
    ...overrides,
  };
}

describe('Phase 3A — Extracted cohesive modules preserve public parser & tournament contracts', () => {
  it('exposes proposal & lead-pick parsers cleanly from src/chat/proposalParsers.ts', () => {
    const parsed = extractProposals('Plan ready.\n```orqestria-work-items\n[{"title":"Calibrate wind turbine yaw sensor","type":"task","priority":"high","description":"Align nacelle encoder.","acceptance":["Encoder zeroed"]}]\n```');
    expect(parsed.content).toBe('Plan ready.');
    expect(parsed.proposals).toHaveLength(1);
    expect(parsed.proposals[0]!.title).toBe('Calibrate wind turbine yaw sensor');
    expect(sameTitle('Calibrate wind turbine yaw sensor.', '"calibrate wind turbine yaw sensor"')).toBe(true);
    expect(parseLeadPick('[{"lead":"Leo","dependsOn":[],"context":[{"message":1,"why":"spec"}]}]', [0], 1, 2)).toEqual([
      { lead: 'Leo', dependsOn: [], context: [{ message: 1, why: 'spec' }] },
    ]);
  });
});

describe('Phase 3B — Unified Board ↔ Agent Hub Decision & Task Bridge (single engine)', () => {
  it('keeps a child being recovered out of generic user decisions while unrelated blocked work stays visible', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const parent = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Collect field observations' }, 't');
    const child = rt.workItems.create({ projectId: project.id, parentId: parent.id, type: 'subtask', title: 'Reconcile sensor readings' }, 't');
    const other = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Confirm research participants' }, 't');
    for (const item of [child, other]) rt.workItems.transition(item.id, 'blocked', { actor: 't', reason: 'Missing evidence' });
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('recovery-chat', ?, NULL, 'Field study', 't', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')").run(project.id);
    rt.chat.tasks.create({ id: 'recover-child', conversationId: 'recovery-chat', projectId: project.id,
      speakerAgentId: null, originMessageId: null, title: parent.title, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'unblocking', settings: rt.chat.hubSettings(project.id) }, 't');
    rt.chat.tasks.update('recover-child', { workItemIds: [parent.id], unblock: { decided: [], current: { workItemId: child.id, stage: 'diagnosis', ask: [], next: 0, reason: 'Missing evidence' } } }, 't');
    const items = await listBoardDecisions(rt, project.id);
    expect(items.map((item) => item.workItemId)).toEqual([other.id]);
    rt.chat.tasks.update('recover-child', { status: 'awaiting_unblock' }, 't');
    expect((await listBoardDecisions(rt, project.id)).map((item) => item.workItemId)).toContain(child.id);
    // Between recovery steps (a wait for other work, open points) the task runs again: its blocked part is still its own.
    rt.chat.tasks.update('recover-child', { status: 'running', unblock: { decided: [child.id], current: null } }, 't');
    expect((await listBoardDecisions(rt, project.id)).map((item) => item.workItemId)).toEqual([other.id]);
  });

  it('projects board-started approval, blocked, merge, and running tasks without duplicating active conversation tasks, and executes canonical engine actions over HTTP', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    let failFirstBlockedItem = true;

    const backend: ExecutionBackend = {
      name: 'phase3-unified-engine',
      async run(req) {
        if (req.prompt.includes('Inspect substation transformer oil') && failFirstBlockedItem && req.role === 'lead' && req.mode === 'workspace_write') {
          failFirstBlockedItem = false;
          return okResult({ ok: false, processStarted: false, exitCode: 1, answer: undefined, errorClass: 'unknown', log: 'sensor bus unreachable' });
        }
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, `grid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.ts`), 'export const gridOk = true;\n');
          return okResult({ model: req.model ?? undefined });
        }
        if (req.role === 'reviewer') return okResult({ answer: APPROVE_JSON, model: req.model ?? undefined });
        return okResult({ answer: APPROVE_JSON, model: req.model ?? undefined });
      },
    };

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({
      name: 'WindFarmGrid',
      repoPath: repo,
      settings: { testCommand: ['node', '-e', 'process.exit(0)'] },
    }, 't');

    const leo = rt.agents.create({ name: 'Leo', role: 'Grid firmware engineer', provider: 'claude-code' }, 't');
    rt.agents.create({ name: 'Maya', role: 'Safety reviewer', provider: 'codex' }, 't');
    rt.agents.create({ name: 'Nora', role: 'Grid QA reviewer', provider: 'claude-code' }, 't');

    // 1. Board-started item waiting for human approval on `implementation`
    const approvalItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Approve inverter frequency ride-through curve',
      description: 'Grid code compliance gate.',
      acceptance: ['Curve validated'],
      preferredLeadAgentId: leo.id,
      approvalPhases: ['implementation'],
    }, 't');
    await rt.orchestrator.start(approvalItem.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(approvalItem.id).state).toBe('waiting_approval');

    // 2. Board-started item blocked on an execution error
    const blockedItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Inspect substation transformer oil telemetry',
      description: 'Read dissolved gas sensor.',
      acceptance: ['Telemetry parsed'],
      preferredLeadAgentId: leo.id,
      runPolicy: { restarts: 0 },
    }, 't');
    await rt.orchestrator.start(blockedItem.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(blockedItem.id).state).toBe('blocked');

    // 3. Board-started item that is done on its branch and awaiting merge into main
    const mergeItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Export SCADA reactive power metrics',
      description: 'Add reactive power counter.',
      acceptance: ['Counter exported'],
      preferredLeadAgentId: leo.id,
    }, 't');
    await rt.orchestrator.start(mergeItem.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(mergeItem.id).state).toBe('done');

    // Direct service projection check
    const items = await listBoardDecisions(rt, project.id);
    expect(items.map((x) => x.kind).sort()).toEqual(['approval', 'blocked', 'merge']);

    expect(items.find((x) => x.workItemId === mergeItem.id)!.mergeFailure).toBeNull();
    // 2026-12-15: a merge that failed its checks kept the card asking "Merge it?" as if nothing had happened.
    rt.db.prepare(`INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, created_at)
      VALUES ('int-failed', ?, ?, 'tests_failed', 'main', 'a', 'b', '2099-01-01T00:00:00Z')`).run(project.id, mergeItem.id);
    const afterFailure = await listBoardDecisions(rt, project.id);
    expect(afterFailure.find((x) => x.workItemId === mergeItem.id)!.mergeFailure).toBe('tests_failed');

    const approvalDecision = items.find((x) => x.workItemId === approvalItem.id)!;
    expect(approvalDecision.kind).toBe('approval');
    expect(approvalDecision.approvalId).toBeTruthy();
    expect(approvalDecision.leadName).toBe('Leo');

    // Deduplication check: if an active ChatTask in conversation `conv-1` already tracks a work item (`chatOwnedItem`), it is omitted for `conv-1`
    const chatOwnedItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Inspect wind vane heater relay',
      description: 'De-icing relay check.',
      acceptance: ['Relay energized'],
      preferredLeadAgentId: leo.id,
    }, 't');
    rt.workItems.transition(chatOwnedItem.id, 'blocked', { actor: 't', reason: 'Relay open circuit' });
    rt.db.prepare(`
      INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at)
      VALUES ('conv-1', ?, NULL, 'Grid ops', 't', '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z')
    `).run(project.id);
    rt.chat.tasks.create({
      id: 'ct-1',
      conversationId: 'conv-1',
      projectId: project.id,
      speakerAgentId: null,
      originMessageId: 'm-origin',
      title: chatOwnedItem.title,
      summary: chatOwnedItem.description,
      consult: [],
      path: 'chat',
      autonomy: 'auto',
      status: 'awaiting_unblock',
      settings: { onTask: 'ask', planningOpinions: 0, reviewRounds: 2, restarts: 0, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
    }, 't');
    const chatTask = rt.chat.tasks.list('conv-1')[0]!;
    rt.chat.tasks.update(chatTask.id, { workItemIds: [chatOwnedItem.id] }, 't');

    const deduped = await listBoardDecisions(rt, project.id, { excludeConversationId: 'conv-1' });
    expect(deduped.some((x) => x.workItemId === chatOwnedItem.id)).toBe(false);
    expect(deduped.some((x) => x.workItemId === approvalItem.id)).toBe(true);
    expect(deduped.some((x) => x.workItemId === blockedItem.id)).toBe(true);

    // HTTP endpoint round-trip check: approve `approvalItem`, resume `blockedItem` with instruction, integrate `mergeItem`
    const token = 'phase3-secret-token';
    const server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    };

    try {
      const listed = await api('GET', `/api/projects/${project.id}/board-decisions?excludeConversationId=conv-1`);
      expect(listed.status).toBe(200);
      expect((listed.json as { items: Array<{ workItemId: string }> }).items).toHaveLength(3);
      expect((listed.json as { paused: boolean }).paused).toBe(false);

      // Act 1: Approve `approvalItem` from Agent Hub bridge -> canonical orchestrator finishes it!
      const approvedRes = await api('POST', `/api/projects/${project.id}/board-decisions/${approvalItem.id}/action`, {
        action: 'approve',
        approvalId: approvalDecision.approvalId,
      });
      expect(approvedRes.status).toBe(200);
      await rt.orchestrator.waitForIdle();
      expect(rt.workItems.get(approvalItem.id).state).toBe('done');

      // Act 2: Resume `blockedItem` with human guidance -> canonical orchestrator resumes and completes it!
      const resumedRes = await api('POST', `/api/projects/${project.id}/board-decisions/${blockedItem.id}/action`, {
        action: 'resume',
        instruction: 'Use backup RS-485 bus B for the dissolved gas sensor.',
      });
      expect(resumedRes.status).toBe(200);
      await rt.orchestrator.waitForIdle();
      const resumedRun = rt.orchestrator.latestRun(blockedItem.id);
      expect({ state: rt.workItems.get(blockedItem.id).state, reason: resumedRun?.blockedReason }).toEqual({ state: 'done', reason: null });

      // Act 3: Merge `mergeItem` into default branch -> canonical IntegrationService merges it and removes it from pending merge list!
      await actOnBoardDecision(rt, project.id, mergeItem.id, { action: 'integrate' }, 't');
      const afterMerge = await listBoardDecisions(rt, project.id);
      expect(afterMerge.some((x) => x.workItemId === mergeItem.id)).toBe(false);

      // A paused project says so with its cards: nothing on it continues until the person resumes it.
      await rt.orchestrator.pauseProject(project.id, 't');
      const whilePaused = await api('GET', `/api/projects/${project.id}/board-decisions`);
      expect((whilePaused.json as { paused: boolean }).paused).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
