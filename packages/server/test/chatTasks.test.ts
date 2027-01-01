/**
 * Agent Hub tasks end to end: the speaker recognises a task, the chat asks "board or chat?", the
 * teammates give planning views, the speaker writes the specification and assigns the work, the
 * work items run on the board's engine with the task settings, and the work is merged.
 */
import { ALLOWANCE_IDS } from '../src/workflow/allowances.ts';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { DomainError } from '../src/errors.ts';
import { EXECUTION_POLICY_RULES, OWN_RUN_RULE, PERSON_QUESTION_RULE, PLAIN_SUMMARY_RULE } from '../src/executionPolicy.ts';
import { LiveVoiceChat } from '../src/liveVoiceChat.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { DISCOVERY_BRIEF, LAUNCH_SETUP_BRIEF } from '../src/launch/agentTry.ts';
import { REAL_LIMITS_RULE } from '../src/executionPolicy.ts';
import { FOUNDATION_LEAD_RULE } from '../src/workflow/prompts.ts';
import { CONCEPT_RULE, EXPERT_REVIEW_RULE, extractDecisions, extractGoals, extractSpec, extractTask, extractUnblock, HUB_TASK_DEFAULTS, noteContent, opinionPrompt, riskyInstruction, SPEC_BLOCK, specPrompt, taskRule, unblockDecisionRules } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { landFinishedParts } from '../src/chat/openMerges.ts';
import { git } from '../src/git.ts';
import { GOALS_KEY } from '../src/knowledge.ts';
import { withLocale } from '../src/locale.ts';
import { ownerCard } from '../src/chat/ownerQuestion.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { extractLeadQuestion, MAX_LEAD_QUESTIONS } from '../src/workflow/leadQuestion.ts';
import { decidedPointsBlock, projectDecidedAnswer, recordHubDecisions } from '../src/workflow/reviewDecisions.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir, type FixtureProtocols } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;

interface Script {
  task?: Record<string, unknown>;
  spec: Record<string, unknown>;
  /** Replies to the first specification requests, before the one with `spec`. */
  badSpecs?: string[];
  /** A teammate's planning view, instead of the usual one. */
  opinion?: ScriptFn;
  /** The first workflow run's reply, instead of the usual one. */
  firstRun?: Awaited<ReturnType<ScriptFn>>;
  /** Asked first: its reply (at once or once it is ready), or undefined for the usual one. */
  before?: (req: ExecutionRequest) => ReturnType<ScriptFn> | Awaited<ReturnType<ScriptFn>> | Promise<Awaited<ReturnType<ScriptFn>> | undefined> | undefined;
}

/** The chat replies by what it is asked; the workflow phases change a file and get approved. */
function scripted(script: Script): ScriptFn {
  const badSpecs = [...(script.badSpecs ?? [])];
  let firstRun = script.firstRun;
  return async (req: ExecutionRequest) => {
    const first = await script.before?.(req);
    if (first) return first;
    if (req.phase !== 'chat' && firstRun) {
      const reply = firstRun;
      firstRun = undefined;
      return reply;
    }
    if (req.phase === 'chat') {
      if (req.prompt.includes('Now write the specification')) return { answer: badSpecs.shift() ?? `Here is the plan.${fence('orqestria-task-spec', script.spec)}` };
      if (req.prompt.includes('asks for your view before writing its specification')) return script.opinion ? script.opinion(req) : { answer: `${req.agent.name}: split it in two and test the edge cases.` };
      return { answer: `Understood: a health endpoint.${fence('orqestria-task', script.task ?? { title: 'Add a health endpoint', summary: 'GET /health returns 200', consult: ['Orion'] })}` };
    }
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode === 'workspace_write') {
      writeFileSync(join(req.cwd, `${req.phase}-${Math.random().toString(36).slice(2)}.txt`), `${req.phase}\n`);
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    }
    return { answer: `# ${req.phase}\n\nContent.` };
  };
}

async function setup(script: Script, options: { cooldownMs?: number; supervisionIntervalMs?: number; testTimeoutMs?: number } & Pick<FixtureProtocols, 'reuseProtocol'> = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: scripted(script) });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'live', options: adapter.modelOptions([...adapter.knownModels]),
  });
  const rt = makeRuntime(dir, options.supervisionIntervalMs !== undefined ? { supervisionIntervalMs: options.supervisionIntervalMs } : {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }), reuseProtocol: options.reuseProtocol, ...(options.cooldownMs ? { cooldownMs: options.cooldownMs } : {}), ...(options.testTimeoutMs ? { testTimeoutMs: options.testTimeoutMs } : {}) });
  runtimes.push(rt);
  // Workflow concurrency fixtures assume measured quota; unknown-quota admission has separate tests.
  rt.monitor.recordProbe((['claude-code','codex','antigravity'] as const).map(provider=>({provider,window:'synthetic',source:'test',usedPercent:0,observedAt:new Date().toISOString()})));
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  for (const [name, role, provider] of [['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex'], ['Orion', 'Software architect and planner', 'claude-code']] as const) {
    rt.agents.create({ name, role, provider }, 'test');
  }
  return { rt, backend, project };
}

/** Lets the chat steps, the runs and the merge settle. */
async function settle(rt: Runtime, until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Waits without waiting for the replies, for a reply that only ends when it is stopped. */
async function waitFor(until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setTimeout(r, 10));
}

/** A planning view that never comes: the CLI runs until it is stopped. */
const hangs: ScriptFn = (req) => new Promise((resolve) => {
  req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
});

const specRequests = (backend: ScriptedBackend) => backend.calls.filter((c) => c.prompt.includes('Now write the specification'));

const SPEC = {
  workflow: 'small', // Explicit fixed-phase fixture; unspecified chat work defaults to Dynamic.
  title: 'Add a health endpoint',
  description: 'A GET /health route for the load balancer.',
  acceptance: ['GET /health returns 200 with {"ok":true}'],
  lead: { agent: 'Leo' },
  reviewers: [{ agent: 'Maya' }],
  subtasks: [],
  askBeforeStart: false,
  askBeforeMerge: false,
  reason: '',
};

describe('Agent Hub tasks', () => {
  it('runs task planning and opinions with goals while ordinary replies and format repairs stay bounded', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, badSpecs: ['A plan without its required block.'] });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Plan the health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    expect(rt.chat.tasks.list(sent.conversation.id)[0]?.status).toBe('awaiting_start');
    expect(backend.calls[0]!.goal).toBeUndefined();
    const opinions = backend.calls.filter(call => call.prompt.includes('asks for your view before writing its specification'));
    expect(opinions.length).toBeGreaterThan(0);
    expect(opinions.every(call => Boolean(call.goal) && call.mode === 'read_only')).toBe(true);
    const specs = specRequests(backend);
    expect(specs).toHaveLength(2);
    expect(specs[0]!.goal).toBeDefined();
    expect(specs[1]!.goal).toBeUndefined();
  });
  it.each(['ready','trust_repair','revoked_owner','missing_budget','exhausted_budget'] as const)('installs a missing teammate through isolated lead planning and resumes after human trust repair (%s)', async scenario => {
    const needsTrust = scenario !== 'ready';
    const source = makeRuntime(scratchDir()); runtimes.push(source);
    const avatar = await source.avatars.save(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
    const expert = source.agents.create({ name: 'Storage specialist', role: 'Storage engineer', provider: 'claude-code', avatarUrl: avatar.url }, 'test');
    if (needsTrust) {
      const skill = source.skills.create({ name:'Storage verification method', description:'Checks persistent data', body:'Verify saved data survives reload.' },'person');
      source.skills.assign({ skillId:skill.id,agentId:expert.id,mode:'mandatory' },'person');
    }
    const bundle = await source.catalog.export({ kind: 'agent', id: expert.id, package: { id: 'storage-specialist', version: '1.0.0', name: 'Storage specialist', description: 'Storage expertise', readme: '', requirements: [] } });
    let runtime: Runtime, specs = 0;
    const { rt, project, backend } = await setup({ spec: { ...SPEC, lead: { agent: 'Storage specialist' }, blockingQuestion: 'Confirm the test handoff', blockingField: 'asked' }, before: async req => {
      if (req.phase !== 'chat' || !req.prompt.includes('Now write the specification')) return;
      specs++;
      const definitions = req.mcp?.claude?.definitions ?? {};
      expect(Object.keys(definitions)).toEqual(['orqestria_catalog']);
      if (specs !== 1) return;
      const token = (definitions.orqestria_catalog as { headers: { Authorization: string } }).headers.Authorization.replace('Bearer ', '');
      const ctx = runtime.catalogAgent.contextFor(token)!;
      const preview = await runtime.catalogAgent.call(ctx, 'preview_catalog_package', { slug: 'storage-specialist', version: '1.0.0' }) as { previewId: string };
      return { answer: fence('orqestria-catalog-install', { previewId: preview.previewId, reason: 'The accepted storage task needs expertise absent from the existing team.' }) };
    } });
    runtime = rt; rt.catalogAgent.listening(4317);
    const realPreview = rt.catalog.preview.bind(rt.catalog);
    vi.spyOn(rt.catalog, 'preview').mockImplementation(input => realPreview('slug' in input && input.slug === 'storage-specialist' ? { bundle } : input));
    const owner = rt.agents.list().find(a => a.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: owner.id, message: 'Implement the accepted storage task', autonomy: 'autonomous' }, 'test');
    if (needsTrust) {
      await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_unblock');
      const waiting = rt.chat.tasks.list(sent.conversation.id)[0]!;
      expect(waiting).toMatchObject({status:'awaiting_unblock',workItemIds:[],question:{workItemId:null,resumePlanning:'specifying'}});
      const before = waiting.settings.leadBudget!;
      const calls = backend.calls.length;
      if (scenario === 'revoked_owner' || scenario === 'missing_budget') {
        if (scenario === 'revoked_owner') rt.agents.update(owner.id,{active:false},'person');
        else rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget') WHERE id=?").run(waiting.id);
        expect(()=>rt.chat.unblock(waiting.id,'retry','person')).toThrow(scenario === 'missing_budget' ? /accounting/i : /changed/i);
        await rt.chat.idle();
        expect(backend.calls).toHaveLength(calls);
        expect(rt.chat.tasks.get(waiting.id).status).toBe('awaiting_unblock');
        expect(rt.chat.tasks.get(waiting.id).settings.leadBudget).toEqual(scenario === 'missing_budget' ? undefined : before);
        return;
      }
      if (scenario === 'exhausted_budget') {
        const {reserveLeadExecution} = await import('../src/projectLeadResources.ts');
        for(let n=before.spent;n<before.originalLimit;n++)expect(reserveLeadExecution(rt.db,waiting.id,'other-dispatch-'+n)).toBe('reserved');
      }
      const pending = rt.skills.list({projectId:project.id}).filter(skill=>!skill.usable);
      expect(pending.map(skill=>skill.name)).toContain('Storage verification method');
      for (const skill of pending) rt.skills.setTrust(skill.id,'trusted','person');
      expect(()=>rt.chat.unblock(waiting.id,'more_runs','person')).toThrow();
      rt.chat.unblock(waiting.id,'retry','person');
      await rt.chat.idle();
      if (scenario === 'exhausted_budget') {
        expect(backend.calls).toHaveLength(calls);
        expect(rt.chat.tasks.get(waiting.id)).toMatchObject({status:'awaiting_unblock',question:{machineReason:{kind:'budget_used'}},settings:{leadBudget:{originalLimit:before.originalLimit,granted:before.granted,spent:before.originalLimit}}});
        return;
      }
      expect(rt.chat.tasks.get(waiting.id).settings.leadBudget).toMatchObject({originalLimit:before.originalLimit,granted:before.granted,spent:before.spent+1});
    }
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('awaiting_start');
    expect(specs).toBe(2);
    const installed = rt.agents.listForProject(project.id).find(a => a.name === 'Storage specialist')!;
    expect(installed).toBeDefined();
    expect(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId).toBe(installed.id);
    expect(specRequests(backend)[1]!.prompt).toContain('Storage specialist');
    expect(rt.catalog.library().installations).toHaveLength(1);
  });

  it('persists named lead phase recommendations separately from exact task choices and supplies all candidates', async () => {
    const allocation = { default: { provider: 'claude-code', model: 'sonnet', effort: null, reason: 'Ordinary implementation', evidence: ['catalog:claude-code'] }, phases: { design: { provider: 'claude-code', model: 'opus', effort: null, reason: 'Architecture uncertainty', evidence: ['task:acceptance'] } } };
    const { rt, backend, project } = await setup({ spec: { ...SPEC, type: 'bug', lead: { agent: 'Leo', allocation }, askBeforeStart: true } });
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const list = await models(provider);
      if (provider !== 'codex') return list;
      const extras = Array.from({ length: 12 }, (_, i) => ({ id: `unseen-candidate-${i}`, label: `Unseen ${i}`, efforts: ['high'], defaultEffort: 'high' }));
      return { ...list, models: [...list.models, ...extras.map(model => model.id)], options: [...(list.options ?? []), ...extras] };
    });
    const owner = rt.agents.list().find(a => a.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: owner.id, message: 'Fix the health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const item = rt.workItems.get(task.workItemIds[0]!);
    expect(item.type).toBe('bug');
    expect(item.runPolicy.models).toBeUndefined();
    expect(item.runPolicy.leadAllocations?.[item.preferredLeadAgentId!]).toMatchObject({ ...allocation, taskId: task.id, leadAgentId: owner.id, revision: 1, workVersion: expect.any(Number), decisionId: expect.any(String) });
    expect(specRequests(backend)[0]!.prompt).toContain('Selectable model candidates');
    expect(specRequests(backend)[0]!.prompt).toContain('verifiedQuality');
    expect(specRequests(backend)[0]!.prompt).toContain('unseen-candidate-11');
  });

  it('does not silently assign a replacement when a named capability is unavailable', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, lead: { agent: 'Missing specialist' } } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Implement the bounded change', autonomy: 'approval' }, 'test');
    await rt.chat.idle();
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.workItemIds).toEqual([]);
    expect(task.status).toBe('failed');
  });

  it('staffs a teammate the lead names whom the system left out of the project, never one the person turned off', async () => {
    for (const [by, created] of [['system', true], ['person', false]] as const) {
      const { rt, project } = await setup({ spec: { ...SPEC, lead: { agent: 'Leo' } } });
      const leo = rt.agents.list().find(a => a.name === 'Leo')!;
      rt.agents.deactivateInProject(project.id, leo.id, by, by === 'system' ? { bySystem: true } : {});
      rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
      const sent = await rt.chat.send(project.id, { message: 'Implement the bounded change', autonomy: 'approval' }, 'test');
      await rt.chat.idle();
      const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
      if (created) {
        expect(task.workItemIds).toHaveLength(1);
        expect(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId).toBe(leo.id);
        expect(rt.agents.listForProject(project.id).map(a => a.id)).toContain(leo.id);
      } else {
        expect(task.workItemIds).toEqual([]);
        expect(task.status).toBe('failed');
        expect(rt.agents.listForProject(project.id).map(a => a.id)).not.toContain(leo.id);
      }
    }
  });

  // The same team, two ways to start work: a hub plan names its lead, a board item made by hand names none.
  it('lets the lead a hub plan names lead its run, while a board item with no lead goes by the role kinds', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, lead: { agent: 'Leo' } } });
    const agent = (name: string) => rt.agents.list().find(a => a.name === name)!;
    // Leo only writes, Orion develops: Auto allocation would never give Leo the code.
    rt.agents.update(agent('Leo').id, { roleKinds: ['writer'] }, 'test');
    rt.agents.update(agent('Orion').id, { roleKinds: ['developer'] }, 'test');
    rt.agents.update(agent('Maya').id, { roleKinds: ['reviewer'] }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Implement the bounded change', autonomy: 'autonomous' }, 'test');
    const firstLead = (workItemId: string) => {
      const run = rt.orchestrator.latestRun(workItemId);
      return run ? rt.orchestrator.attempts(run.id)[0]?.leadAgentId ?? null : null;
    };
    await settle(rt, () => { const id = rt.chat.tasks.list(sent.conversation.id)[0]?.workItemIds[0]; return Boolean(id && firstLead(id)); });
    const planned = rt.chat.tasks.list(sent.conversation.id)[0]!.workItemIds[0]!;
    expect(firstLead(planned)).toBe(agent('Leo').id);

    const byHand = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add a health endpoint', template: 'small' }, 'person');
    await rt.orchestrator.start(byHand.id, 'person');
    await settle(rt, () => Boolean(firstLead(byHand.id)));
    expect(firstLead(byHand.id)).toBe(agent('Orion').id);
  });

  it('rejects unsupported types and duplicate work instead of silently changing the plan', () => {
    const parse = (value: unknown) => extractSpec(fence('orqestria-task-spec', value));
    expect(parse({ ...SPEC, type: 'subbug' }).spec).toBeNull();
    expect(parse({ ...SPEC, subtasks: [{ ...SPEC }, { ...SPEC }] }).spec).toBeNull();
    expect(parse({ ...SPEC, type: 'spike' }).spec?.type).toBe('spike');
  });

  it.each([false, true])('defaults chat work to Dynamic with a frozen contract (split: %s)', async (split) => {
    const unspecified = { ...SPEC, workflow: undefined, askBeforeStart: true };
    const spec = { ...unspecified, subtasks: split ? [{ ...unspecified, title: 'Child task' }] : [] };
    const { rt, backend, project } = await setup({ spec });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const items = task.workItemIds.map(id => rt.workItems.get(id));
    expect(items).toHaveLength(split ? 2 : 1);
    expect(items.map(item => item.template)).toEqual(split ? ['epic', 'dynamic'] : ['dynamic']);
    expect(items[0]?.dynamicContract?.rootItemId).toBe(items[0]?.id);
    const prompt = specRequests(backend)[0]!.prompt;
    expect(prompt).toContain('default: "dynamic"');
    expect(prompt).toContain('Only choose another workflow');
  });

  it('supplies existing source to the Hub specification before work is split', async () => {
    const { rt, backend, project } = await setup({ spec: { ...SPEC, askBeforeStart: true } });
    writeFileSync(join(project.repoPath, 'health.ts'), 'export function health() { return { ok: true }; }\n');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const prompt = specRequests(backend)[0]!.prompt;
    expect(prompt).toContain('EXISTING SOURCE CANDIDATES');
    expect(prompt).toContain('health.ts');
    expect(prompt).toContain('export function health');
    expect(rt.chat.tasks.list(sent.conversation.id)[0]!.status).toBe('awaiting_start');
  });
  it('applies existing-board prerequisites to every child and keeps owner approval ahead of dependency wake-ups', async () => {
    const spec = { ...SPEC, dependsOnWorkItemIds: [] as string[], subtasks: [{ ...SPEC, title: 'First child' }, { ...SPEC, title: 'Second child' }] };
    const { rt, backend, project } = await setup({ spec });
    const otherParent = rt.workItems.create({ projectId: project.id, title: 'Other parent', type: 'epic' }, 'test');
    const prerequisite = rt.workItems.create({ projectId: project.id, parentId: otherParent.id, title: 'Existing child prerequisite', type: 'subtask' }, 'test');
    spec.dependsOnWorkItemIds.push(prerequisite.id);
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint after the existing prerequisite', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('awaiting_start');
    expect(task.workItemIds).toHaveLength(3);
    expect(specRequests(backend)[0]?.prompt).toContain(prerequisite.id);
    for (const id of task.workItemIds) expect(rt.workItems.dependencies(id).map(dep => dep.id)).toEqual([prerequisite.id]);
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(prerequisite.id, state, { actor: 'test' });
    rt.orchestrator.itemFinished(prerequisite.id);
    rt.orchestrator.reconcile(project.id); await rt.orchestrator.waitForIdle();
    for (const id of task.workItemIds) expect(rt.orchestrator.latestRun(id)).toBeNull();
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_start');
  });
  it('builds a quick request with at most one view, no start question, one reviewer, one revision round and the team\'s skills', async () => {
    const spec: Record<string, unknown> = { ...SPEC, reviewers: [{ agent: 'Maya' }, { agent: 'Orion' }] };
    const { rt, backend, project } = await setup({ spec, task: { title: 'Add a health endpoint', summary: 'GET /health returns 200', consult: ['Orion', 'Maya'] } });
    const maya = rt.agents.list().find((a) => a.name === 'Maya')!;
    const skill = rt.skills.create({ name: 'endpoint-craft', description: 'How endpoints are built here', body: 'ENDPOINT CRAFT BODY', agentIds: [maya.id], projectId: project.id }, 'test');
    spec.skillIds = [skill.id];
    // The Hub's default asks "how should I carry it through?"; a quick request does not.
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous', workMode: 'quick' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    expect(backend.calls[0]!.prompt).toContain('Work mode: Quick');
    expect(backend.calls.filter((c) => c.prompt.includes('asks for your view before writing its specification'))).toHaveLength(1);
    expect(specRequests(backend)[0]!.prompt).toContain('Work mode: Quick');
    const item = rt.workItems.get(task.workItemIds[0]!);
    expect(item.manualReviewerIds).toHaveLength(1);
    expect(item.runPolicy).toMatchObject({ reviewRounds: 1, skillsFromTeam: true, skillIds: [skill.id] });
    const lead = backend.calls.find((c) => c.mode === 'workspace_write')!;
    expect(lead.agent.name).toBe('Leo');
    expect(lead.prompt).toContain('ENDPOINT CRAFT BODY');
  });

  it('builds a large quick request as subtasks one after another, each with its own run and one reviewer', async () => {
    // 2027-01-01: a whole product asked for in Quick became one task, and its one run reached the token limit in the fourth round of reviews.
    const step = (title: string, dependsOn: number[], acceptance: string[]) => ({ ...SPEC, title, acceptance, acceptanceChecks: undefined, dependsOn, reviewers: [{ agent: 'Maya' }, { agent: 'Orion' }] });
    const spec = { ...SPEC, acceptanceChecks: undefined, splitBySize: true, subtasks: [step('Lending records', [], ['A loan is kept']), step('Overdue letters', [0], ['A letter is written']), step('Yearly report', [1], SPEC.acceptance)] };
    const { rt, backend, project } = await setup({ spec });
    const sent = await rt.chat.send(project.id, { message: 'Build the whole library system', autonomy: 'autonomous', workMode: 'quick' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status, JSON.stringify(task.question ?? task.error)).toBe('done');
    expect(specRequests(backend)[0]!.prompt).toContain('"splitBySize": true');
    const items = task.workItemIds.map((id) => rt.workItems.get(id));
    const parts = ['Lending records', 'Overdue letters', 'Yearly report'].map((title) => items.find((item) => item.title === title)!);
    expect(items.find((item) => item.type === 'epic')?.id).toBe(parts[0]!.parentId);
    for (const part of parts) expect(part).toMatchObject({ state: 'done', parentId: parts[0]!.parentId, manualReviewerIds: [expect.any(String)] });
    // Each starts only once the one before it is finished.
    const startOf = (id: string) => rt.orchestrator.latestRun(id)!.createdAt;
    expect(startOf(parts[1]!.id) >= rt.orchestrator.latestRun(parts[0]!.id)!.updatedAt).toBe(true);
    expect(startOf(parts[2]!.id) >= rt.orchestrator.latestRun(parts[1]!.id)!.updatedAt).toBe(true);
  }, 60_000);

  it('gives a voice request the quick path when the person picked the quick work mode', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    const bridge = new LiveVoiceChat(rt, { projectId: project.id, agentId: rt.agents.list().find(a => a.name === 'Leo')!.id, actor: 'test', autonomy: 'autonomous', workMode: 'quick' });
    bridge.record(crypto.randomUUID(), 'user', 'Add a health endpoint');
    await settle(rt, () => Boolean(bridge.conversationId && ['done', 'failed', 'awaiting_unblock'].includes(rt.chat.tasks.list(bridge.conversationId)[0]?.status ?? '')));
    const task = rt.chat.tasks.list(bridge.conversationId!)[0]!;
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    expect(task.settings.quick).toBe(true);
    expect(backend.calls[0]!.prompt).toContain('Work mode: Quick');
    bridge.close();
  });

  it('keeps the team\'s full path for a message without the quick work mode', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).not.toContain('Work mode: Quick');
  });

  it('executes a voice request through the existing coding workflow and returns its merged result', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const bridge = new LiveVoiceChat(rt, { projectId: project.id, agentId: rt.agents.list().find(a => a.name === 'Leo')!.id, actor: 'test', autonomy: 'autonomous' });
    bridge.record(crypto.randomUUID(), 'user', 'Add a health endpoint');
    await settle(rt, () => Boolean(bridge.conversationId && ['done', 'failed', 'awaiting_unblock'].includes(rt.chat.tasks.list(bridge.conversationId)[0]?.status ?? '')));
    const task = rt.chat.tasks.list(bridge.conversationId!)[0]!;
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    expect(backend.calls[0]!.agent.provider).toBe('codex');
    expect(backend.calls.some(call => call.mode === 'workspace_write')).toBe(true);
    expect(notesOf(rt, bridge.conversationId!).find(note => note.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: 'main' } });
    expect(bridge.poll().join('')).toContain('merged');
    expect(bridge.poll()).toEqual([]);
    bridge.close();
  });

  it.each(['main', 'master', 'trunk'])('autonomous completion integrates into %s and removes only its own task branches', async (defaultBranch) => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    if (defaultBranch !== 'main') {
      await git(project.repoPath, ['branch', '-m', defaultBranch]);
      rt.db.prepare('UPDATE projects SET default_branch = ? WHERE id = ?').run(defaultBranch, project.id);
    }
    await git(project.repoPath, ['branch', 'develop']);
    await git(project.repoPath, ['branch', 'someone-elses-work']);
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false, mergeBranch: 'develop' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: defaultBranch } });
    const wt = rt.worktrees.forWorkItem(task.workItemIds[0]!)!;
    expect(wt.status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    expect((await git(project.repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${wt.branch}`], { allowFailure: true })).exitCode).not.toBe(0);
    expect((await git(project.repoPath, ['show-ref', '--verify', '--quiet', 'refs/heads/someone-elses-work'])).exitCode).toBe(0);
    expect(await rt.worktrees.commits(wt.id)).not.toHaveLength(0);
    expect(backend.calls.every((call) => call.prompt.includes('Shared execution policy'))).toBe(true);
  });

  // A merged task once waited for a person who could not answer it ("sort out the leftover files": pnpm's own
  // index.db under vendor/). Work on the default branch is done; its folder is kept and cleaned up later.
  it('finishes merged autonomous work whose workspace cleanup fails, keeps the folder and cleans it up later without another merge', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const stuck = new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { paths: ['storage/logs/laravel.log'] });
    const finalizer = vi.spyOn(rt.worktrees, 'finalizeIntegrated').mockRejectedValueOnce(stuck).mockRejectedValueOnce(stuck);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: 'main' } });
    const wt = rt.worktrees.forWorkItem(task.workItemIds[0]!)!;
    expect(wt.status).toBe('active');
    expect(existsSync(wt.path)).toBe(true);
    // The record says which file held the cleanup up, not only that something did.
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'chat.cleanup_blocked').map((e) => e.payload.details)).toEqual([{ paths: ['storage/logs/laravel.log'] }]);
    const integrate = vi.spyOn(rt.integration, 'integrate');
    try {
      // The next start reconciles Done tasks: the cleanup is tried again, the merge is not.
      await rt.chat.reconcileCompletion(task.id);
      expect(rt.worktrees.get(wt.id).status).toBe('removed');
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(integrate).not.toHaveBeenCalled();
      expect(finalizer).toHaveBeenCalledTimes(3);
    } finally { integrate.mockRestore(); finalizer.mockRestore(); }
  });

  // Principle 4: a kept folder is not left for the next start. The heartbeat tries again, less often each time, even when
  // the project has nothing else open.
  it('tries a kept merged workspace\'s cleanup again on the heartbeat, less often each time, without a restart or another merge', async () => {
    const { rt, project } = await setup({ spec: SPEC }, { supervisionIntervalMs: 20 });
    // A running server: its start's reconcile is behind it, the heartbeat ticks.
    rt.chat.recover(); await rt.chat.supervise();
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const stuck = new DomainError('conflict', m.srv_core_worktree_finalize_ignored(), { paths: ['storage/logs/laravel.log'] });
    // The finish tries twice and the first later try twice again; the try after that goes through.
    const finalizer = vi.spyOn(rt.worktrees, 'finalizeIntegrated').mockRejectedValueOnce(stuck).mockRejectedValueOnce(stuck)
      .mockRejectedValueOnce(stuck).mockRejectedValueOnce(stuck);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    const wt = rt.worktrees.forWorkItem(task.workItemIds[0]!)!;
    expect(wt.status).toBe('active');
    const blocked = () => rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'chat.cleanup_blocked').length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    const heartbeats = () => new Promise((resolve) => setTimeout(resolve, 150));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
    try {
      await heartbeats(); await rt.chat.idle();
      expect(finalizer).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await waitFor(() => blocked() === 2); await rt.chat.idle();
      expect(blocked()).toBe(2);
      expect(rt.worktrees.get(wt.id).status).toBe('active');
      // The wait doubles: eleven minutes after the second failure is not yet time.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await heartbeats(); await rt.chat.idle();
      expect(finalizer).toHaveBeenCalledTimes(4);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await waitFor(() => rt.worktrees.get(wt.id).status === 'removed');
      expect(rt.worktrees.get(wt.id).status).toBe('removed');
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(integrate).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); integrate.mockRestore(); finalizer.mockRestore(); }
  });

  it('still holds a task whose cleanup fails when its merged work is no longer on the default branch', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const finalizer = vi.spyOn(rt.worktrees, 'finalizeIntegrated').mockImplementation(async (id) => {
      // Someone moves main back past the task's merge while it is being cleaned up.
      await git(project.repoPath, ['update-ref', 'refs/heads/main', rt.worktrees.get(id).baseSha]);
      throw new DomainError('conflict', m.srv_core_worktree_finalize_not_integrated());
    });
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
      await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
      expect(rt.chat.tasks.list(sent.conversation.id)[0]).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'completion_merge' } } });
    } finally { finalizer.mockRestore(); }
  });

  it('finishes by itself a merged task an earlier version held on its cleanup alone', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const why = m.srv_chat_completion_cleanup({ title: task.title });
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: why, workItemId: task.workItemIds[0]!, title: task.title,
      speaker: 'Leo', choices: [], serious: true, why, machineReason: { kind: 'completion_cleanup', title: task.title } } }, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'done', question: null });
  });

  it('tries a merged workspace\'s cleanup once more by itself before it asks the person', async () => {
    // Coffee run 14: twice the first cleanup right after stopping a worktree's leftover processes kept one file, and the person's
    // Retry a minute later went through at once.
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const finalizer = vi.spyOn(rt.worktrees, 'finalizeIntegrated').mockRejectedValueOnce(new DomainError('conflict', m.srv_core_worktree_finalize_ignored()));
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
      await settle(rt, () => ['done', 'awaiting_unblock'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
      expect(rt.chat.tasks.list(sent.conversation.id)[0]!.status).toBe('done');
      expect(finalizer).toHaveBeenCalledTimes(2);
    } finally { finalizer.mockRestore(); }
  });

  it.each(['not_started', 'unsafe', 'failed'])('does not retain Done when stored test evidence says %s', async (result) => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const attempt = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'testing').at(-1)!;
    expect(attempt.artifactId).toBeTruthy();
    rt.events.append({ projectId: project.id, type: 'tests.finished', payload: { artifactId: attempt.artifactId, result, passed: true }, actor: 'test' });
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { serious: true, machineReason: { kind: 'completion_evidence' } } });
  });

  async function doneTaskWithStaleProof() {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const attempt = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'testing').at(-1)!;
    const staleProof = () => rt.events.append({ projectId: project.id, type: 'tests.finished', payload: { artifactId: attempt.artifactId, result: 'failed', passed: false }, actor: 'test' });
    return { rt, project, task, staleProof };
  }

  it('leaves a Done task alone while the person has its project paused, and judges it again once resumed', async () => {
    const { rt, project, task, staleProof } = await doneTaskWithStaleProof();
    staleProof();
    rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'test');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    rt.projects.setPause(project.id, null, 'test');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'completion_evidence' } } });
  });

  it('does not take a Done task up again because its finished work went to the archive', async () => {
    const { rt, project, task, staleProof } = await doneTaskWithStaleProof();
    // Open work elsewhere keeps the project under supervision.
    rt.workItems.create({ projectId: project.id, title: 'Plan the next step', description: 'Open work', acceptance: ['Planned'], type: 'task', source: 'user' }, 'test');
    rt.chat.recover(); await rt.chat.supervise();
    staleProof();
    rt.workItems.archive(task.workItemIds[0]!, 'system');
    await rt.chat.supervise();
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it('keeps Done when the final reviews asked for changes the orchestrator weighed as notes and approved', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const attempt = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation').at(-1)!;
    expect(attempt.state).toBe('complete');
    // The review step approved the artifact although a seat wrote "changes requested" with nothing substantiated (reviews.ts aggregate).
    const changed = rt.db.prepare("UPDATE reviews SET verdict = 'changes_requested', findings = '[]' WHERE attempt_id = ?").run(attempt.id).changes;
    expect(changed).toBeGreaterThan(0);
    rt.db.prepare("UPDATE phase_attempts SET outcome = 'approved (Permit: changes_requested)' WHERE id = ?").run(attempt.id);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it('retries a completion held before the merge by continuing where the completion stopped', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    // The evidence gate refuses once, before any merge; the person retries once the reason is gone.
    const gate = vi.spyOn(rt.chat as unknown as { completionReason: (task: unknown) => unknown }, 'completionReason')
      .mockReturnValueOnce({ kind: 'completion_evidence', title: 'Add a health endpoint' });
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
      await settle(rt, () => ['awaiting_unblock', 'done', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
      const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
      expect(task).toMatchObject({ status: 'awaiting_unblock', question: { serious: true, machineReason: { kind: 'completion_evidence' } } });
      expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'handoff')).toBeUndefined();
      rt.chat.unblock(task.id, 'retry', 'test');
      await settle(rt, () => ['done', 'failed'].includes(rt.chat.tasks.get(task.id).status));
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: 'main' } });
    } finally { gate.mockRestore(); }
  });

  it.each(['before_merge', 'already_merged'] as const)('revalidates a resolved autonomous completion proof hold without replaying completed work: %s', async stage => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    let held = stage === 'before_merge';
    const original = (rt.chat as unknown as { completionReason(task: ChatTask): unknown }).completionReason.bind(rt.chat);
    const gate = vi.spyOn(rt.chat as unknown as { completionReason(task: ChatTask): unknown }, 'completionReason')
      .mockImplementation(task => held ? { kind: 'completion_evidence', title: SPEC.title } : original(task));
    const integrate = vi.spyOn(rt.integration, 'integrate');
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
      await settle(rt, () => ['done', 'awaiting_unblock'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
      const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
      if (stage === 'already_merged') rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: 'Old proof hold', why: 'Old proof hold', title: task.title, speaker: 'Leo', workItemId: task.workItemIds[0]!, choices: [], serious: true, machineReason: { kind: 'completion_evidence', title: task.title } } }, 'test');
      else expect(task.status).toBe('awaiting_unblock');
      const calls = backend.calls.length, merges = integrate.mock.calls.length;
      held = false;
      rt.chat.recover();
      await rt.chat.supervise();
      await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(backend.calls).toHaveLength(calls);
      expect(integrate.mock.calls.length - merges).toBe(stage === 'before_merge' ? 1 : 0);
      await rt.chat.supervise();
      expect(integrate.mock.calls.length - merges).toBe(stage === 'before_merge' ? 1 : 0);
    } finally { gate.mockRestore(); integrate.mockRestore(); }
  });

  it.each(['approval', 'paused', 'unknown_merge'] as const)('keeps completion recovery within its existing authority: %s', async heldBy => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', autonomy: heldBy === 'approval' ? 'approval' : 'autonomous',
      question: { kind: 'unblock', text: 'Held completion', why: 'Held completion', title: task.title, workItemId: task.workItemIds[0]!, speaker: 'Leo', choices: [], serious: true,
        machineReason: heldBy === 'unknown_merge' ? { kind: 'completion_merge' } : { kind: 'completion_preview', title: task.title } } }, 'test');
    if (heldBy === 'paused') rt.projects.setPause(project.id, { workItemIds: task.workItemIds, at: new Date().toISOString() }, 'test');
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    rt.chat.recover();
    await rt.chat.supervise();
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(backend.calls).toHaveLength(calls);
    expect(integrate).not.toHaveBeenCalled();
  });

  it('reads current merge authority after the target ancestry lookup', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, askBeforeMerge: true } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_merge');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.tasks.update(task.id, { autonomy: 'autonomous' }, 'test');
    let release!: (landed: boolean) => void;
    const held = new Promise<boolean>(resolve => { release = resolve; });
    const internals = rt.chat as unknown as { integratedOn(): Promise<boolean>; merge(taskId: string, actor: string, automatic: boolean): Promise<void> };
    const ancestry = vi.spyOn(internals, 'integratedOn').mockReturnValue(held);
    const integrate = vi.spyOn(rt.integration, 'integrate');
    const merging = internals.merge(task.id, 'test', true);
    await waitFor(() => ancestry.mock.calls.length > 0);
    rt.chat.tasks.update(task.id, { autonomy: 'approval' }, 'test');
    release(false);
    await merging;
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_merge', autonomy: 'approval' });
    expect(integrate).not.toHaveBeenCalled();
    ancestry.mockRestore();
  });

  it('continues a partially integrated task and skips only a leaf Git proves is on the target', async () => {
    const spec = { ...SPEC, askBeforeMerge: true, subtasks: [
      { ...SPEC, title: 'First export', dependsOn: [] }, { ...SPEC, title: 'Second export', dependsOn: [0] },
    ] };
    const { rt, backend, project } = await setup({ spec });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add two exports', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_merge');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('awaiting_merge');
    const leaves = task.workItemIds.map(id => rt.workItems.get(id)).filter(item => item.type !== 'epic');
    await git(project.repoPath, ['branch', 'untouched-target', 'main']);
    const first = await rt.integration.integrate(leaves[0]!.id, 'test', { targetBranch: 'main' });
    expect(first.state).toBe('completed');
    const completion = rt.chat as unknown as { integratedOn(task: ChatTask, branch: string, ids: string[]): Promise<boolean> };
    expect(await completion.integratedOn(task, 'main', [leaves[0]!.id])).toBe(true);
    rt.db.prepare('UPDATE integrations SET target_branch = ? WHERE id = ?').run('untouched-target', first.id);
    expect(await completion.integratedOn(task, 'untouched-target', [leaves[0]!.id])).toBe(false);
    rt.db.prepare('UPDATE integrations SET target_branch = ? WHERE id = ?').run('main', first.id);
    await rt.worktrees.finalizeIntegrated(rt.worktrees.forWorkItem(leaves[0]!.id)!.id, { actor: 'test' });
    rt.chat.tasks.update(task.id, { autonomy: 'autonomous', status: 'awaiting_unblock', question: { kind: 'unblock', text: 'Old proof hold', why: 'Old proof hold', title: task.title,
      workItemId: leaves[0]!.id, speaker: 'Leo', choices: [], serious: true, machineReason: { kind: 'completion_preview', title: leaves[0]!.title } } }, 'test');
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(integrate.mock.calls.map(call => call[0])).toEqual([leaves[1]!.id]);
    expect(backend.calls).toHaveLength(calls);
  });

  it('tells the person when a seat ran on another CLI because its own could not run', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("UPDATE chat_tasks SET status = 'running' WHERE id = ?").run(task.id);
    rt.events.append({ projectId: project.id, type: 'execution.engine_skipped', payload: {
      workItemId: task.workItemIds[0], attemptId: 'a1', agentId: 'x', agentName: 'Atlas', role: 'reviewer', phase: 'implementation',
      skipped: [{ provider: 'antigravity', state: 'held' }], ranOn: 'codex',
    }, actor: 'test' });
    await settle(rt, () => notesOf(rt, sent.conversation.id).some((note) => note.kind === 'engine_skipped'));
    expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'engine_skipped')).toMatchObject({ agent: 'Atlas', skipped: [{ provider: 'antigravity', state: 'held' }], ranOn: 'codex' });
    // Said once while it stays so (2026-12-15: the same line came seven times in one conversation); a change is news again.
    const skippedOn = (ranOn: string, agentName = 'Atlas') => rt.events.append({ projectId: project.id, type: 'execution.engine_skipped', payload: {
      workItemId: task.workItemIds[0], attemptId: 'a2', agentId: 'x', agentName, role: 'reviewer', phase: 'implementation',
      skipped: [{ provider: 'antigravity', state: 'held' }], ranOn,
    }, actor: 'test' });
    skippedOn('codex'); skippedOn('codex');
    skippedOn('claude-code');
    skippedOn('codex', 'Nova');
    await settle(rt, () => notesOf(rt, sent.conversation.id).filter((note) => note.kind === 'engine_skipped').length >= 3);
    expect(notesOf(rt, sent.conversation.id).filter((note) => note.kind === 'engine_skipped').map((note) => `${note.agent}:${note.ranOn}`))
      .toEqual(['Atlas:codex', 'Atlas:claude-code', 'Nova:codex']);
  });

  it('tells the person when a block stayed unusable after its retry and the work went on without it', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("UPDATE chat_tasks SET status = 'running' WHERE id = ?").run(task.id);
    rt.events.append({ projectId: project.id, type: 'phase_attempt.block_skipped', payload: {
      workItemId: task.workItemIds[0], attemptId: 'a1', phase: 'implementation', attempt: 1, role: 'lead', agentId: 'x', agentName: 'Leo',
      block: 'orqestria-roadmap-changes', problem: 'src/scaffold.ts has no part',
    }, actor: 'test' });
    await settle(rt, () => notesOf(rt, sent.conversation.id).some((note) => note.kind === 'block_skipped'));
    const title = rt.workItems.get(task.workItemIds[0]!).title;
    expect(notesOf(rt, sent.conversation.id).find((note) => note.kind === 'block_skipped')).toEqual({ kind: 'block_skipped', title, agent: 'Leo', block: 'orqestria-roadmap-changes' });
  });

  it('asks board or chat, gathers a planning view, specifies, runs, and merges into main', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await rt.chat.idle();
    const convo = sent.conversation.id;
    let [task] = rt.chat.tasks.list(convo) as [ChatTask];
    expect(task).toMatchObject({ status: 'choosing', title: 'Add a health endpoint', consult: ['Orion'], autonomy: 'auto', speakerAgentId: null });
    // The block is the chat's: the person sees the sentence, with the task on the same message.
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ content: 'Understood: a health endpoint.', taskId: task.id });
    expect(backend.calls[0]!.prompt).toContain('```orqestria-task');

    rt.chat.choose(task.id, 'auto', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    task = rt.chat.tasks.get(task.id);
    expect(task.status).toBe('done');

    const { messages } = rt.chat.get(convo);
    const orion = messages.find((m) => m.author === 'Orion')!;
    expect(orion).toMatchObject({ invitedBy: 'Cortex', taskId: task.id, content: 'Orion: split it in two and test the edge cases.' });
    const specReply = messages.find((m) => m.content === 'Here is the plan.')!;
    expect(specReply).toMatchObject({ author: 'Cortex', taskId: task.id });
    expect(backend.calls.find((c) => c.prompt.includes('Now write the specification'))!.prompt).toContain('Orion (guest): Orion: split it in two');
    const opinionCall = backend.calls.find((c) => c.agent.name === 'Orion')!;
    const specCall = backend.calls.find((c) => c.prompt.includes('Now write the specification'))!;
    for (const step of [opinionCall, specCall]) {
      expect(step.prompt).not.toContain('How you lead the conversation:');
      expect(step.prompt).not.toContain('Options and questions:');
    }
    expect(task.spec).toMatchObject({ title: 'Add a health endpoint', acceptance: ['GET /health returns 200 with {"ok":true}'] });

    const item = rt.workItems.get(task.workItemIds[0]!);
    expect(item).toMatchObject({ type: 'task', source: 'chat', template: 'small', chatConversationId: convo, state: 'done', allocationMode: 'manual' });
    expect(item.runPolicy).toEqual({ reviewRounds: 3, restarts: 1, strictness: 'balanced' });
    expect(rt.agents.get(item.preferredLeadAgentId!).name).toBe('Leo');
    expect(item.manualReviewerIds.map((id) => rt.agents.get(id).name)).toEqual(['Maya']);
    expect(backend.calls.filter((c) => c.phase === 'implementation' && c.role === 'lead').every((c) => c.agent.name === 'Leo')).toBe(true);

    const notes = messages.filter((m) => m.kind === 'note').map((m) => m.content);
    expect(notes[0]).toMatch(/^On the board \(carried through here\): "Add a health endpoint"/);
    expect(notes).toContain('▶ "Add a health endpoint" started: Leo leads, Maya reviews.');
    expect(notes).toContain('✓ "Add a health endpoint" is done. A GET /health route for the load balancer. No part is open: the task is closing.');
    expect(notes).toContain('"Add a health endpoint": no automated tests in this project, nothing was run.');
    expect(notes.at(-2)).toBe('Merged into main.');
    // The hand-off closes the task: what was built, where it is, how to try it, what was checked, who worked on it.
    const head = (await git(project.repoPath, ['rev-parse', 'main'])).stdout.trim();
    expect(messages.filter((m) => m.kind === 'note').at(-1)!.note).toEqual({
      kind: 'handoff',
      title: 'Add a health endpoint',
      summary: 'GET /health returns 200',
      end: { state: 'merged', branch: 'main' },
      live: null,
      steps: ['GET /health returns 200 with {"ok":true}'],
      moreSteps: 0,
      screens: [],
      tests: [{ result: 'none', command: null }],
      tryout: null,
      reviewers: ['Maya'],
      limits: [],
      workItemId: task.workItemIds[0],
      gitItemId: task.workItemIds[0],
      commit: head,
      tokens: null,
      people: ['Leo', 'Maya', 'Cortex', 'Orion'],
    });
    expect(notes.at(-1)).toMatch(/^Ready for you: "Add a health endpoint"\. GET \/health returns 200\nMerged into main\./);
    // Each note carries its kind and fields for the UI's language, with its English as the content.
    const kinds = messages.filter((m) => m.kind === 'note');
    expect(kinds.every((m) => m.note && noteContent(m.note) === m.content)).toBe(true);
    expect(kinds.map((m) => m.note)).toEqual(expect.arrayContaining([
      { kind: 'on_board', path: 'chat', titles: ['Add a health endpoint'] },
      { kind: 'started', title: 'Add a health endpoint', lead: 'Leo', reviewers: ['Maya'] },
      { kind: 'done', title: 'Add a health endpoint', did: 'A GET /health route for the load balancer.', left: [] },
      { kind: 'tests', title: 'Add a health endpoint', result: 'none', command: null },
      { kind: 'merged', branch: 'main' },
    ]));
    // Messages that are not notes have none.
    expect(messages.filter((m) => m.kind !== 'note').every((m) => m.note === null)).toBe(true);
    expect((await git(project.repoPath, ['log', '--oneline', '-1', 'main'])).stdout).toContain('Integrate: Add a health endpoint');
  });

  it('asks before starting and before merging when the person wants to approve', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    // No reason from the speaker: the UI asks in its own language, the text is for everyone else.
    // One work item is carried through here (an epic would be board tasks).
    expect(task).toMatchObject({ path: 'chat', status: 'awaiting_start', question: { kind: 'start', text: 'Start the work now?', reason: null } });
    expect(rt.workItems.get(task!.workItemIds[0]!).state).toBe('backlog');

    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'awaiting_merge');
    expect(rt.chat.tasks.get(task!.id).question).toEqual({ kind: 'merge', text: 'All done and reviewed. Merge it into main?', branch: 'main' });
    rt.chat.answer(task!.id, 'no', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'done');
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes.at(-2)!.content).toMatch(/^Not merged/);
    expect(notes.at(-1)!.note).toMatchObject({ kind: 'handoff', end: { state: 'not_merged' }, live: null, commit: null });
    expect((await git(project.repoPath, ['log', '--oneline', 'main'])).stdout).not.toContain('Integrate:');
  });

  it('tells the speaker that a planned task waits for the start card, so a reply to an approval in words keeps its plan', async () => {
    // Coffee run 12: the plan was ready after the second message; the third approved a database and "the work"; the reply gave a narrower task, which replaced the six-item plan.
    const { rt, backend, project } = await setup({
      spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => req.phase === 'chat' && req.prompt.includes('waits for the person to start it') ? { answer: 'Noted; the start card starts it.' } : undefined,
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    expect(backend.calls[0]!.prompt).not.toContain('waits for the person to start it');
    const asked = backend.calls.length;
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Approved: only the in-memory test database may be reset. The work can start.', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.get(sent.conversation.id).messages.at(-1)?.status === 'done');
    const prompt = backend.calls.slice(asked).find((c) => c.phase === 'chat')!.prompt;
    expect(prompt).toContain('The task "Add a health endpoint" is planned and waits for the person to start it on its card.');
    expect(prompt).toContain('A new orqestria-task block replaces it and drops its plan');
    expect(rt.chat.tasks.list(sent.conversation.id)).toHaveLength(1);
    expect(rt.chat.tasks.get(task!.id).status).toBe('awaiting_start');
  });

  it('hands the work off when its merge does not go through, saying what stopped it', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'awaiting_merge');
    // The person's unsaved work in a file the merge changes: the merge never touches it.
    const unsaved = await unsavedInMergedFile(rt, project.repoPath, task!.workItemIds[0]!);
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'failed');
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes.at(-2)!.note).toMatchObject({ kind: 'merge_problems', branch: 'main' });
    expect(notes.at(-1)!.note).toMatchObject({
      kind: 'handoff',
      // Without the task's own summary, the description's first paragraph says what was built.
      summary: 'A GET /health route for the load balancer.',
      end: { state: 'merge_problems', branch: 'main', problems: [{ title: 'Add a health endpoint', state: 'checkout_dirty' }] },
      commit: null,
    });
  });

  it('finishes a task whose failed merge the person then completed from the board', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'awaiting_merge');
    const unsaved = await unsavedInMergedFile(rt, project.repoPath, task!.workItemIds[0]!);
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'failed');
    // A running server supervises its tasks (main.ts); the failed task is left alone until something changes.
    rt.chat.recover();
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'failed');
    // The person puts the checkout right and merges the item from the board (POST /api/work-items/:id/integrate).
    await unsaved.putRight();
    const result = await rt.integration.integrate(task!.workItemIds[0]!, 'person', { targetBranch: 'main' });
    expect(result.state).toBe('completed');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'done');
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note').map((m) => m.note);
    expect(notes.find((n) => n?.kind === 'merged')).toMatchObject({ kind: 'merged', branch: 'main' });
    // The one hand-off card is rewritten in place: it says merged now, with the merge commit.
    expect(notes.filter((n) => n?.kind === 'handoff')).toHaveLength(1);
    expect(notes.find((n) => n?.kind === 'handoff')).toMatchObject({ kind: 'handoff', end: { state: 'merged', branch: 'main' }, commit: result.mergeSha });
    expect(rt.chat.tasks.get(task!.id).failure).toBeNull();
  });

  it('lets Cortex do the work itself on a model it picks, and splits a large task into ordered subtasks', async () => {
    const spec = {
      ...SPEC,
      title: 'Health and readiness',
      roadmap: { kind: 'not_product', reason: 'Synthetic orchestration fixture for model selection and ordered child execution.' },
      subtasks: [
        { title: 'Health endpoint', description: 'GET /health', acceptance: SPEC.acceptance, lead: { agent: 'Cortex', provider: 'codex', model: 'gpt-6-sol', effort: 'high' }, reviewers: [{ agent: 'Maya' }], dependsOn: [] },
        { title: 'Readiness endpoint', description: 'GET /ready', acceptance: ['200 when ready'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Cortex', provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low' }], dependsOn: [0] },
      ],
    };
    const { rt, backend, project } = await setup({ spec, task: { title: 'Health and readiness', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', strictness: 'strict', reviewRounds: 2, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add health and readiness endpoints' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');

    const [epic, first, second] = task!.workItemIds.map((id) => rt.workItems.get(id));
    expect(epic).toMatchObject({ type: 'epic', source: 'chat', title: 'Health and readiness' });
    expect(first).toMatchObject({ parentId: epic!.id, title: 'Health endpoint', state: 'done' });
    expect(rt.workItems.dependencies(second!.id).map((d) => d.id)).toEqual([first!.id]);
    const cortex = rt.agents.cortex();
    expect(first!.preferredLeadAgentId).toBe(cortex.id);
    expect(first!.runPolicy).toEqual({ reviewRounds: 2, restarts: 0, strictness: 'strict', models: { [cortex.id]: { provider: 'codex', model: 'gpt-6-sol', effort: 'high' } } });
    expect(second!.manualReviewerIds).toEqual([cortex.id]);
    // Cortex led the first on Codex and reviewed the second on Claude Code at low effort.
    expect(backend.calls.filter((c) => c.agent.name === 'Cortex' && c.role === 'lead' && c.phase !== 'chat').every((c) => c.agent.provider === 'codex' && c.model === 'gpt-6-sol' && c.effort === 'high')).toBe(true);
    expect(backend.calls.filter((c) => c.agent.name === 'Cortex' && c.role === 'reviewer').every((c) => c.agent.provider === 'claude-code' && c.effort === 'low')).toBe(true);
    expect(backend.calls.find((c) => c.role === 'reviewer')!.prompt).toContain('Strictness for this work item: strict');
    // Every agent run searches the web: Hub replies, specifications, reviews and runs that write code.
    expect(backend.calls.some((c) => c.mode === 'workspace_write')).toBe(true);
    expect(backend.calls.filter((c) => c.webSearch !== true).map((c) => [c.agent.name, c.phase, c.mode, c.webSearch])).toEqual([]);
    // The readiness work waited for the health work.
    const started = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'run.started').map((e) => e.payload.workItemId);
    expect(started).toEqual([first!.id, second!.id]);
    expect((await git(project.repoPath, ['log', '--oneline', 'main'])).stdout.match(/Integrate:/g)).toHaveLength(2);
    // The epic never ran: it closed when its subtasks were done.
    expect(rt.orchestrator.latestRun(epic!.id)).toBeNull();
    expect(rt.workItems.get(epic!.id).state).toBe('done');
  });

  it('leaves the merge to the person when merging at the end is off, and keeps the pinned task until closed', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes.at(-2)!.content).toMatch(/^All done\. Merging at the end is off/);
    expect(notes.at(-2)!.note).toEqual({ kind: 'all_done_no_merge' });
    expect(notes.at(-1)!.note).toMatchObject({ kind: 'handoff', end: { state: 'no_merge' }, commit: null });
    expect(task!.dismissed).toBe(false);
    expect(rt.chat.dismiss(task!.id, 'test').dismissed).toBe(true);
  });

  it('asks for the specification again when its block is not valid JSON, and goes on with the corrected one', async () => {
    const broken = 'Here is the plan.\n```orqestria-task-spec\n{"title": "Add a health endpoint", "description": "Returns "ok"",}\n```';
    const { rt, backend, project } = await setup({ spec: SPEC, badSpecs: [broken], task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    expect(task!.spec).toMatchObject({ title: 'Add a health endpoint', acceptance: SPEC.acceptance });
    // The second request says what was wrong with the first block and how to write it.
    const [first, second, ...more] = specRequests(backend);
    expect(more).toEqual([]);
    expect(first!.prompt).not.toContain('did not end with a usable');
    expect(second!.prompt).toMatch(/Your last reply did not end with a usable `orqestria-task-spec` block: its JSON does not parse \(.+\)\./);
    expect(second!.prompt).toContain('strict JSON');
    expect(second!.prompt).toContain(SPEC_BLOCK.example);
    // The broken reply stays in the conversation, followed by a note that the speaker writes it again.
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes[0]).toMatchObject({ note: { kind: 'spec_retry', speaker: 'Cortex', attempt: 1, of: 2 } });
    expect(notes[0]!.content).toBe(noteContent(notes[0]!.note!));
    expect(notes.some((m) => m.note?.kind === 'failed')).toBe(false);
  });

  it('uses the existing specification retry when an overall criterion has not been assigned to a child', async () => {
    const missing = { ...SPEC, subtasks: [{ ...SPEC, title: 'Partial route', acceptance: ['Only the unit route responds'] }] };
    const { rt, backend, project } = await setup({ spec: SPEC, badSpecs: [fence('orqestria-task-spec', missing)], task: { title: SPEC.title, summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    expect(specRequests(backend)).toHaveLength(2);
    expect(specRequests(backend)[1]!.prompt).toContain('no responsible subtask');
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(rt.chat.tasks.list(sent.conversation.id)[0]?.spec?.subtasks).toHaveLength(0);
  });

  it('fails the task with a note when the specification is still missing after two more tries', async () => {
    const { rt, backend, project } = await setup({ spec: {}, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'failed');
    expect(task!.error).toMatch(/specification block was missing/);
    expect(specRequests(backend)).toHaveLength(3);
    expect(specRequests(backend)[2]!.prompt).toContain('block: its JSON has no "title".');
    // The failure's kind for the UI's language, in the task and in its note.
    expect(task!.failure).toEqual({ kind: 'spec_invalid' });
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes.map((m) => m.note)).toEqual([
      { kind: 'spec_retry', speaker: 'Cortex', attempt: 1, of: 2 },
      { kind: 'spec_retry', speaker: 'Cortex', attempt: 2, of: 2 },
      { kind: 'failed', failure: { kind: 'spec_invalid' } },
    ]);
    expect(notes.at(-1)!.content).toBe(task!.error);
  });

  it('plans a task that a consult round\'s answer gives from the round\'s views, without asking for them again', async () => {
    const draft = `Mine first.${fence('orqestria-consult', [{ agent: 'Maya', question: 'How do we review it?' }])}`;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      before: (req) => {
        if (req.phase !== 'chat' || req.prompt.includes('Now write the specification')) return undefined;
        if (req.agent.name === 'Maya') return { answer: 'Maya: review the status codes.' };
        if (req.agent.name === 'Cortex') return { answer: req.prompt.includes('You asked') ? `Understood.${fence('orqestria-task', { title: 'Add a health endpoint', summary: 'GET /health', consult: ['Orion'] })}` : draft };
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await settle(rt, () => specRequests(backend).length > 0);
    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    expect(task.consult).toEqual([]);
    expect(backend.calls.some((c) => c.prompt.includes('asks for your view before writing its specification'))).toBe(false);
    const spec = specRequests(backend)[0]!.prompt;
    expect(spec).toContain('PLANNING VIEWS');
    expect(spec).toContain('Maya: review the status codes.');
  });

  it('uses the next engine when a planning engine stops making progress', async () => {
    const { rt, backend, project } = await setup({ spec: { ...SPEC, askBeforeStart: true }, opinion: req =>
      req.agent.provider === 'claude-code' ? hangs(req) : { answer: 'Fallback planning evidence.' } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    rt.chat.consultTimeoutMs = 100;
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const calls = backend.calls.filter(c => c.prompt.includes('asks for your view before writing its specification'));
    expect(calls.map(c => c.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(rt.chat.get(sent.conversation.id).messages.find(m => m.author === 'Orion')).toMatchObject({ status: 'done', provider: 'codex', content: 'Fallback planning evidence.' });
    expect(specRequests(backend)[0]!.prompt).toContain('Fallback planning evidence.');
  });

  it('keeps a planning engine working beyond its initial idle deadline while new evidence arrives', async () => {
    const { rt, backend, project } = await setup({ spec: { ...SPEC, askBeforeStart: true }, opinion: req => new Promise(resolve => {
      let count = 0;
      const tick = setInterval(() => req.onProgress?.('evidence-' + ++count), 25);
      const end = setTimeout(() => { clearInterval(tick); resolve({ answer: 'Long but productive planning.' }); }, 250);
      req.signal.addEventListener('abort', () => { clearInterval(tick); clearTimeout(end); resolve({ ok: false, cancelled: true }); }, { once: true });
    }) });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    rt.chat.consultTimeoutMs = 100;
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    expect(backend.calls.filter(c => c.prompt.includes('asks for your view before writing its specification'))).toHaveLength(1);
    expect(rt.chat.get(sent.conversation.id).messages.find(m => m.author === 'Orion')).toMatchObject({ status: 'done', content: 'Long but productive planning.' });
  });

  it('goes on without a planning view that exhausts all engines without progress', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, opinion: hangs });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    // The overall ceiling also includes durable host preparation for all three engines.
    // Keep idle fallback fast without racing that work against a 300 ms wall-clock ceiling.
    rt.chat.consultTimeoutMs = 500;
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    const { messages } = rt.chat.get(sent.conversation.id);
    expect(messages.find((m) => m.author === 'Orion')).toMatchObject({ status: 'failed', taskId: task!.id, failure: { kind: 'timeout' } });
    const note = messages.find((m) => m.note?.kind === 'opinion_skipped')!;
    expect(note.note).toEqual({ kind: 'opinion_skipped', agent: 'Orion', reason: 'failed' });
    expect(note.content).toBe(noteContent(note.note!));
    expect(backend.calls.find((c) => c.agent.name === 'Orion')!.signal.aborted).toBe(true);
    expect(backend.calls.filter(c => c.prompt.includes('asks for your view before writing its specification')).map(c => c.agent.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(specRequests(backend)).toHaveLength(1);
  });

  it('goes on without a planning view the person stops, instead of cancelling the task', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, opinion: hangs });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    const convo = sent.conversation.id;
    const orion = () => rt.chat.get(convo).messages.find((m) => m.author === 'Orion');
    await waitFor(() => orion()?.status === 'running' && backend.calls.some((c) => c.agent.name === 'Orion'));
    rt.chat.cancel(orion()!.id, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(convo)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    expect(orion()!.status).toBe('cancelled');
    const note = rt.chat.get(convo).messages.find((m) => m.note?.kind === 'opinion_skipped')!;
    expect(note.note).toEqual({ kind: 'opinion_skipped', agent: 'Orion', reason: 'stopped' });
    expect(note.content).toBe(noteContent(note.note!));
  });

  it('goes on without a planning view whose CLI fails, and says so', async () => {
    const { rt, project } = await setup({ spec: SPEC, opinion: () => ({ ok: false, errorClass: 'invalid_output' }) });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    expect(notes[0]!.note).toEqual({ kind: 'opinion_skipped', agent: 'Orion', reason: 'failed' });
  });

  it('cancels the whole task during a planning view that hangs: its CLI run stops and no specification is asked for', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, opinion: hangs });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    const convo = sent.conversation.id;
    const orion = () => rt.chat.get(convo).messages.find((m) => m.author === 'Orion');
    await waitFor(() => orion()?.status === 'running' && backend.calls.some((c) => c.agent.name === 'Orion'));
    const [task] = rt.chat.tasks.list(convo) as [ChatTask];
    expect(task.status).toBe('consulting');

    expect(rt.chat.cancelTask(task.id, 'test')).toMatchObject({ status: 'cancelled', question: null });
    await settle(rt, () => orion()?.status !== 'running');
    expect(orion()!.status).toBe('cancelled');
    expect(backend.calls.find((c) => c.agent.name === 'Orion')!.signal.aborted).toBe(true);
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(specRequests(backend)).toHaveLength(0);
    // One note, and not the one for a planning view that is skipped while the task goes on.
    const notes = rt.chat.get(convo).messages.filter((m) => m.kind === 'note');
    expect(notes.map((m) => m.note)).toEqual([{ kind: 'task_cancelled', onBoard: false }]);
    expect(notes[0]!.content).toBe(noteContent(notes[0]!.note!));
    expect(rt.workItems.list(project.id)).toEqual([]);
  });

  it('cancels a task that waits for the choice, and then refuses the choice', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await rt.chat.idle();
    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    expect(task.status).toBe('choosing');
    expect(rt.chat.cancelTask(task.id, 'test').status).toBe('cancelled');
    expect(() => rt.chat.choose(task.id, 'approval', 'test')).toThrowError(expect.objectContaining({ code: 'conflict' }));
  });

  it('cancels a task that waits for the go, and leaves its work items on the board unstarted', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, askBeforeStart: true }, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    expect(rt.chat.cancelTask(task!.id, 'test')).toMatchObject({ status: 'cancelled', question: null });
    expect(() => rt.chat.answer(task!.id, 'yes', 'test')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    await rt.chat.idle();
    expect(rt.workItems.get(task!.workItemIds[0]!).state).toBe('backlog');
    expect(rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note').at(-1)!.note).toEqual({ kind: 'task_cancelled', onBoard: true });
  });

  it('refuses to cancel a task once its work has started', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, askBeforeStart: true }, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    expect(rt.chat.tasks.get(task!.id).status).not.toBe('awaiting_start');
    expect(() => rt.chat.cancelTask(task!.id, 'test')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    expect(rt.chat.get(sent.conversation.id).messages.some((m) => m.note?.kind === 'task_cancelled')).toBe(false);
    await settle(rt, () => ['awaiting_merge', 'done'].includes(rt.chat.tasks.get(task!.id).status));
  });

  it('says once in the chat that a run which waited for a quota continues', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] }, firstRun: { ok: false, errorClass: 'quota_exhausted' } }, { cooldownMs: 300 });
    // The server takes the runs over (main.ts): from then on a release resumes the runs waiting for it.
    rt.orchestrator.recover();
    // Keep fallback CLIs held until the blocked event is observed, rather than racing a
    // 300ms fallback hold against task planning on a busy machine.
    const fallbackQuota = (usedPercent: number) => (['codex', 'antigravity'] as const).map(provider => ({
      provider, window: 'fixture', usedPercent, source: 'test', observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    rt.monitor.recordQuota(fallbackQuota(100), null);
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => rt.chat.messages(sent.conversation.id).some(message => message.note?.kind === 'blocked'));
    expect(rt.chat.messages(sent.conversation.id).some(message => message.note?.kind === 'blocked')).toBe(true);
    rt.monitor.recordQuota(fallbackQuota(0), null);
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');

    const notes = rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note');
    const kinds = notes.map((m) => m.note!.kind);
    expect(kinds.filter((k) => k === 'resumed')).toHaveLength(1);
    expect(kinds.indexOf('resumed')).toBe(kinds.indexOf('blocked') + 1);
    const resumed = notes.find((m) => m.note!.kind === 'resumed')!;
    expect(resumed).toMatchObject({ note: { kind: 'resumed', title: 'Add a health endpoint' }, content: '▶ "Add a health endpoint" continues' });
  });

  it('says a run goes on only when the chat last saw it blocked', async () => {
    const { rt, project } = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    const workItemId = task!.workItemIds[0]!;
    const run = async (type: string, payload: Record<string, unknown> = {}) => {
      rt.events.append({ projectId: project.id, type, payload: { workItemId, ...payload }, actor: 'orchestrator' });
      await new Promise((r) => setTimeout(r, 20));
    };
    const kinds = () => rt.chat.get(sent.conversation.id).messages.filter((m) => m.kind === 'note').map((m) => m.note!.kind);
    const before = kinds();

    // A run goes on after an approval too: nothing to say.
    await run('run.resumed');
    expect(kinds()).toEqual(before);
    await run('run.blocked', { reason: 'Waiting for providers — claude-code: rate limited', detail: null });
    await run('run.resumed');
    await run('run.resumed');
    expect(kinds()).toEqual([...before, 'blocked', 'resumed']);
  });
});

const REJECT = JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: 'health.ts:1', evidence: 'the checksum check fails on old rows', fix: 'handle old rows' }] });
const FIX = 'Skip the checksum check for rows written before the migration';
const DECISION = { choices: [{ label: 'Skip old rows', instruction: FIX }, { label: 'Backfill old rows', instruction: 'Compute the checksum of the old rows once' }], serious: false, why: '' };

interface StuckScript {
  /** The speaker's diagnosis of the stuck work item. */
  diagnosis: string | ScriptFn;
  /** Its decision after the views, when the diagnosis consulted. */
  decision?: string;
  /** The reviewer approves once a lead saw this instruction; never when absent. */
  fixedBy?: string;
}

/** A task whose reviewer rejects the work until its lead is given the fix: the work item gets stuck. */
async function stuckSetup(script: StuckScript, settings: Partial<Parameters<Runtime['chat']['updateHubSettings']>[1]> = {}) {
  let fixed = false;
  const env = await setup({
    spec: SPEC,
    task: { title: 'Add a health endpoint', summary: '', consult: [] },
    before: (req) => {
      if (req.phase === 'chat') {
        if (req.prompt.includes('is stuck:')) return typeof script.diagnosis === 'function' ? script.diagnosis(req) : { answer: script.diagnosis };
        if (req.prompt.includes('is deciding how the stuck work item')) return { answer: `${req.agent.name}: skip the old rows, never rewrite them.` };
        if (req.prompt.includes('Now decide how the stuck work item')) return { answer: script.decision ?? 'No decision.' };
        return undefined;
      }
      if (req.role === 'lead' && script.fixedBy && req.prompt.includes(script.fixedBy)) fixed = true;
      if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: fixed ? APPROVE : REJECT };
      return undefined;
    },
  });
  env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0, ...settings }, 'test');
  return env;
}

/** A task whose test command never finishes here: the run stops on a check that cannot run, with the speaker's way forward. */
async function unrunnableTests(choice: Record<string, unknown>) {
  const env = await setup({
    spec: SPEC,
    task: { title: 'Add a health endpoint', summary: '', consult: [] },
    before: (req) => {
      if (req.phase === 'chat' && req.prompt.includes('is stuck:')) return { answer: `The suite never finishes here.${fence('orqestria-unblock', { choices: [choice], serious: false, why: '' })}` };
      if (req.role === 'reviewer') return { answer: APPROVE };
      return undefined;
    },
  }, { testTimeoutMs: 500 });
  env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
  env.rt.projects.update(env.project.id, { settings: { ...env.rt.projects.get(env.project.id).settings, testCommand: [process.execPath, '-e', 'setTimeout(()=>{},60000)'] } }, 'test');
  return env;
}

describe('a check that cannot run here', () => {
  const STAND_IN = { kind: 'review_stands_in', label: 'A reviewer verifies it', instruction: 'Verify the health route instead of the suite', criteria: [0], verification: 'Read the route and call it once', changeFromPrevious: 'The suite cannot finish within the time limit', environment: 'local', reversible: true };

  it('in Autonomous mode lets the project lead have an independent review stand in, and the task finishes', async () => {
    const { rt, project } = await unrunnableTests(STAND_IN);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.some((e) => e.type === 'tests.stood_in')).toBe(true);
    expect(events.filter((e) => e.type === 'tests.finished').at(-1)!.payload).toMatchObject({ result: 'stood_in' });
    expect(neededYou(rt)).toEqual([]);
  });

  it('never lets a review stand in without the criteria it verifies and how', async () => {
    const { rt, project } = await unrunnableTests({ ...STAND_IN, criteria: [], verification: '' });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('awaiting_unblock');
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'tests.stood_in')).toBe(false);
    // The refused way forward is no button, and the card says what stopped the work, not why the host refused it.
    const question = task!.question!;
    expect(question.kind === 'unblock' ? [question.choices, question.why, question.block?.code] : null).toEqual([[], null, 'check_unavailable']);
  });

  it('never offers a stand-in on a card whose block it cannot answer', async () => {
    // A rejected review is the code's to fix: no review may stand in for it, wherever the speaker lists that way.
    const [skip] = DECISION.choices;
    const { rt, project } = await stuckSetup({ diagnosis: fence('orqestria-unblock', { choices: [skip, STAND_IN], serious: true, why: '' }) });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    const question = task!.question!;
    expect(question.kind === 'unblock' ? question.choices.map((choice) => choice.label) : null).toEqual(['Skip old rows']);
  });
});

describe('the ways forward a card offers', () => {
  it.each([
    ['names a lead nobody is', { kind: 'reassign_allowed', label: 'Hand it to Nobody', instruction: 'Let Nobody finish it', lead: 'Nobody' }],
    ['asks an expert nobody is', { kind: 'consult_existing', label: 'Ask Nobody', instruction: 'Can old rows be skipped?', lead: 'Nobody' }],
    ['replans an item that has no plan to revise', { kind: 'replan', label: 'Plan it again', instruction: 'Order the work again' }],
  ])('leaves out one that %s, so no button is bound to fail', async (_case, bad) => {
    const [skip] = DECISION.choices;
    const { rt, project } = await stuckSetup({ diagnosis: fence('orqestria-unblock', { choices: [skip, bad], serious: true, why: '' }) });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    const question = task!.question!;
    expect(question.kind === 'unblock' ? question.choices.map((choice) => choice.label) : null).toEqual(['Skip old rows']);
  });
});

const notesOf = (rt: Runtime, conversationId: string) => rt.chat.get(conversationId).messages.filter((m) => m.kind === 'note').map((m) => m.note!);
const neededYou = (rt: Runtime) => rt.events.readAfter({ limit: 10_000 })
  .filter((e) => e.type === 'notice.posted').map((e) => e.payload.notice as { type: string; what?: string }).filter((n) => n.type === 'needs_you');

describe('the tests note', () => {
  it('says in one line what the tests did', () => {
    const note = (result: 'passed' | 'failed' | 'none' | 'unsafe', command: string | null) => noteContent({ kind: 'tests', title: 'T', result, command });
    expect(note('passed', 'npm run test')).toBe('Tests of "T" passed (npm run test).');
    expect(note('failed', 'npm run test')).toBe('Tests of "T" failed (npm run test); it goes back to the developer.');
    expect(note('none', null)).toBe('"T": no automated tests in this project, nothing was run.');
    expect(note('unsafe', 'php artisan test')).toBe('"T": tests found (php artisan test) but not run, they would reset a database.');
  });
});

describe('completion evidence', () => {
  it.each(['workDone', 'merge'] as const)('requires approval when project leadership is removed while %s awaits Git', async (path) => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const owner = rt.agents.list().find((agent) => agent.name === 'Orion')!;
    const policy = rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test').policy;
    rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('all_done_no_merge', 'handoff')").run(task.id);
    rt.chat.tasks.update(task.id, { status: 'running', settings: { ...task.settings, mergeAtEnd: true, projectLead: { agentId: owner.id, revision: policy.revision } } }, 'test');
    let release!: (branch: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const completion = rt.chat as unknown as { mergeBranch(): Promise<string>; workDone(taskId: string): Promise<void>; merge(taskId: string, actor: string, automatic: boolean): Promise<void> };
    const branch = vi.spyOn(completion, 'mergeBranch').mockReturnValue(gate);
    const integrate = vi.spyOn(rt.integration, 'integrate');
    try {
      const pending = path === 'merge' ? completion.merge(task.id, 'orchestrator', true) : completion.workDone(task.id);
      await waitFor(() => branch.mock.calls.length > 0);
      rt.projectLead.update(project.id, { ...policy, agentId: null, expectedRevision: policy.revision }, 'person');
      release('main'); await pending;
      expect(integrate).not.toHaveBeenCalled();
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_merge', autonomy: 'approval', question: { kind: 'merge', branch: 'main' } });
    } finally { release('main'); branch.mockRestore(); integrate.mockRestore(); }
  });

  it('reconciles a persisted off policy before automatically merging completed work after restart', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('all_done_no_merge', 'handoff')").run(task.id);
    rt.chat.tasks.update(task.id, { status: 'running', settings: { ...task.settings, mergeAtEnd: true } }, 'test');
    // The policy commit survived but its event was lost while this runtime was down.
    rt.db.prepare('UPDATE projects SET settings = ? WHERE id = ?').run(JSON.stringify({ ...rt.projects.get(project.id).settings, projectLead: { agentId: null, autonomy: 'autonomous', instructions: '', revision: 1 } }), project.id);
    rt.close(); runtimes.splice(runtimes.indexOf(rt), 1);
    const backend = new ScriptedBackend();
    const next = makeRuntime(dir!, { supervisionIntervalMs: 0 }, { backend }); runtimes.push(next);
    const integrate = vi.spyOn(next.integration, 'integrate');
    try {
      next.orchestrator.recover(); next.chat.recover(); await next.chat.supervise();
      expect(next.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_merge', autonomy: 'approval' });
      expect(integrate).not.toHaveBeenCalled();
      expect(backend.calls).toHaveLength(0);
    } finally { integrate.mockRestore(); }
  });

  it('holds a legacy split task when an overall acceptance criterion has no responsible child', async () => {
    const split = { ...SPEC, subtasks: [{ ...SPEC, title: 'Health endpoint' }] };
    const { rt, backend, project } = await setup({ spec: split });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.tasks.update(task.id, { spec: { ...task.spec!, acceptance: [...task.spec!.acceptance, 'The whole flow survives a service restart'] } }, 'test');
    const calls = backend.calls.length;
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [], serious: true, machineReason: { kind: 'completion_requirements', title: SPEC.title } } });
    expect(backend.calls).toHaveLength(calls);
  });

  it('refreshes stale handoff evidence in the same card without another model call or integration', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const old = rt.chat.get(sent.conversation.id).messages.find((message) => message.note?.kind === 'handoff')!;
    rt.chat.noteGoLive(task.workItemIds, { kind: 'published', environment: 'live', url: 'https://example.test/health', sha: 'a'.repeat(40), subject: SPEC.title, by: 'rules' });
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const test = rt.orchestrator.attempts(run.id).filter((attempt) => attempt.phase === 'testing').at(-1)!;
    rt.events.append({ projectId: project.id, type: 'tests.finished', payload: { workItemId: task.workItemIds[0], artifactId: test.artifactId, result: 'passed', command: ['npm', 'test'] }, actor: 'test' });
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    try {
      await rt.chat.reconcileCompletion(task.id);
      const cards = rt.chat.get(sent.conversation.id).messages.filter((message) => message.note?.kind === 'handoff');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ id: old.id, note: { tests: [{ result: 'passed', command: 'npm test' }], live: { state: 'published', url: 'https://example.test/health' } } });
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(backend.calls).toHaveLength(calls);
      expect(integrate).not.toHaveBeenCalled();
      const events = rt.events.lastId();
      await rt.chat.reconcileCompletion(task.id);
      expect(rt.events.lastId()).toBe(events);
    } finally {
      integrate.mockRestore();
    }
  });

  it.each(['workDone', 'merge', 'reconcileCompletion'] as const)('does not continue %s after shutdown while the merge branch is resolving', async (path) => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('all_done_no_merge', 'handoff')").run(task.id);
    rt.db.prepare('UPDATE chat_tasks SET settings = ? WHERE id = ?').run(JSON.stringify({ ...task.settings, mergeAtEnd: true }), task.id);
    rt.chat.tasks.update(task.id, { status: path === 'reconcileCompletion' ? 'merging' : 'running' }, 'test');
    let release!: (branch: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const completion = rt.chat as unknown as {
      mergeBranch(): Promise<string>;
      workDone(taskId: string): Promise<void>;
      merge(taskId: string, actor: string): Promise<void>;
    };
    const branch = vi.spyOn(completion, 'mergeBranch').mockReturnValue(gate);
    const integrate = vi.spyOn(rt.integration, 'integrate').mockRejectedValue(new Error('integration must not start after shutdown'));
    let read: { mockRestore(): void } | undefined;
    try {
      const pending = path === 'reconcileCompletion' ? rt.chat.reconcileCompletion(task.id)
        : path === 'merge' ? completion.merge(task.id, 'test') : completion.workDone(task.id);
      await waitFor(() => branch.mock.calls.length > 0);
      expect(branch).toHaveBeenCalledTimes(1);
      if (path === 'reconcileCompletion') rt.close();
      else rt.chat.stop();
      read = vi.spyOn(rt.chat.tasks, 'get');
      release('main');
      await expect(pending).resolves.toBe(path === 'reconcileCompletion' ? true : undefined);
      expect(integrate).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally {
      release('main');
      branch.mockRestore();
      integrate.mockRestore();
      read?.mockRestore();
    }
  });

  it('uses the completed run configuration for a stored workflow that explicitly has no reviewers', async () => {
    const spec = { ...SPEC, workflow: '' };
    const { rt, backend, project } = await setup({ spec });
    // A review-free workflow still needs proof for its criteria: the project's own tests give it.
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(42)"' } }));
    await git(project.repoPath, ['add', '-A']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'tests']);
    const workflow = rt.workflows.create({ fromKey: 'small', name: 'Stored review-free workflow' }, 'test');
    // Existing persisted workflows can predate today's editor validation.
    rt.db.prepare('UPDATE workflows SET steps = ? WHERE key = ?').run(JSON.stringify(workflow.steps.map((step) => ({ ...step, reviewerCount: 0 }))), workflow.key);
    spec.workflow = workflow.key;
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('done');
    expect(backend.calls.some((call) => call.role === 'reviewer')).toBe(false);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it('does not preserve completion when a required work item was deleted', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare('UPDATE work_items SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), task.workItemIds[0]!);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [], serious: true } });
  });

  it('recovers a recorded merge after restart without invoking integration again', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('merged', 'handoff')").run(task.id);
    rt.chat.tasks.update(task.id, { status: 'merging' }, 'test');
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    try {
      await rt.chat.reconcileCompletion(task.id);
      expect(rt.chat.tasks.get(task.id).status).toBe('done');
      expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: 'main' } });
      expect(integrate).not.toHaveBeenCalled();
      expect(backend.calls).toHaveLength(calls);
      // This fixture erases merge history; its newly dependent Roadmap history must go first.
      rt.db.prepare('DELETE FROM roadmap_changesets WHERE work_item_id = ?').run(task.workItemIds[0]!);
      rt.db.prepare('DELETE FROM integrations WHERE work_item_id = ?').run(task.workItemIds[0]!);
      rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('merged', 'handoff')").run(task.id);
      rt.chat.tasks.update(task.id, { status: 'merging' }, 'test');
      await rt.chat.reconcileCompletion(task.id);
      expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
      expect(integrate).not.toHaveBeenCalled();
    } finally {
      integrate.mockRestore();
    }
  });
  it('cannot commit Done when saving the handoff fails', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.answer(task.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'awaiting_merge');
    const writer = rt.chat as unknown as { handoff(taskId: string): void };
    const fail = vi.spyOn(writer, 'handoff').mockImplementation(() => { throw new Error('storage unavailable'); });
    try {
      rt.chat.answer(task.id, 'no', 'test');
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [], serious: true } });
      expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'handoff')).toHaveLength(0);
    } finally {
      fail.mockRestore();
    }
    rt.chat.unblock(task.id, 'retry', 'test');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'handoff')).toMatchObject({ end: { state: 'not_merged' } });
    expect((rt.db.prepare('SELECT count(*) AS n FROM integrations').get() as { n: number }).n).toBe(0);
  });

  it('reopens a task marked done without a completed run instead of emitting a handoff', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await rt.chat.idle();
    const [task] = rt.chat.tasks.list(sent.conversation.id);
    rt.chat.choose(task!.id, 'approval', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'awaiting_start');
    rt.chat.tasks.update(task!.id, { status: 'done', question: null }, 'test');
    await rt.chat.reconcileCompletion(task!.id);
    expect(rt.chat.tasks.get(task!.id).status).not.toBe('done');
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'handoff')).toEqual([]);
  });

  it.each(['acceptance', 'description'] as const)('checks current requirements after a changed %s and does not trust an old completed run', async (field) => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const item = rt.workItems.get(task.workItemIds[0]!);
    rt.workItems.update(item.id, field === 'acceptance'
      ? { acceptance: [...item.acceptance, 'Also return a signed request id'] }
      : { description: `${item.description} Also return a signed request id.` }, 'test');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'completion_requirements' } } });
  });

  it('completes a verified library with an empty checks-only preview but preserves required or uncertain checks', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, askBeforeMerge: true } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Validate the local parsing library', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_merge');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!, itemId = task.workItemIds[0]!;
    const run = rt.orchestrator.latestRun(itemId)!;
    const timestamp = new Date().toISOString(), attemptId = `empty-preview-${task.id}`;
    const steps = { ...run.steps, preview: { checksWithoutApp: true } };
    rt.db.prepare('UPDATE runs SET phases = ?, steps = ? WHERE id = ?').run(JSON.stringify([...run.phases, 'preview']), JSON.stringify(steps), run.id);
    rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,outcome,selection,created_at,updated_at) VALUES (?,?,'preview',1,'complete',?,'{}',?,?)")
      .run(attemptId, run.id, 'no Roadmap check that runs without the app', timestamp, timestamp);
    const completion = rt.chat as unknown as { completionReason(task: ChatTask): unknown };
    const reason = () => completion.completionReason(rt.chat.tasks.get(task.id));
    expect(reason()).toBeNull();
    for (const selection of [{ roadmapChecksInFlight: ['unsettled'] }, { recoveryRequired: true }, { roadmapCheckResults: [] }]) {
      rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), attemptId);
      expect(reason()).not.toBeNull();
    }
    rt.db.prepare("UPDATE phase_attempts SET selection = '{}' WHERE id = ?").run(attemptId);
    rt.db.prepare('UPDATE runs SET steps = ? WHERE id = ?').run(JSON.stringify({ ...steps, preview: { checksWithoutApp: false } }), run.id);
    expect(reason()).not.toBeNull();
    rt.db.prepare('UPDATE runs SET steps = ? WHERE id = ?').run(JSON.stringify(steps), run.id);
    expect(reason()).toBeNull();
    rt.db.prepare('UPDATE work_items SET acceptance_checks = ? WHERE id = ?').run(JSON.stringify([[{ kind: 'preview' }]]), itemId);
    expect(reason()).not.toBeNull();
  });

  it('accepts only the current artifact-bound legacy command-only preview batch', async () => {
    const { rt, backend, project } = await setup({ spec: { ...SPEC, askBeforeMerge: true } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Validate the XML export', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_merge');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!, itemId = task.workItemIds[0]!;
    expect(task.status).toBe('awaiting_merge');
    const run = rt.orchestrator.latestRun(itemId)!;
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'XML export', committed: true }, 'test');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'The XML report validates', 'test');
    rt.roadmap.link(project.id, part.id, itemId, 'test');
    const source = (await git(rt.worktrees.forWorkItem(itemId)!.path, ['rev-parse', 'HEAD'])).stdout.trim();
    const definition = { criterionId: criterion.id, kind: 'command' as const, argv: [process.execPath, '-e', "process.stdout.write('<report/>')"], expectStdout: '<report/>' };
    const [check] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'orchestrator', itemId, { runId: run.id, commit: source, criterionVersions: { [criterion.id]: criterion.version } });
    const timestamp = new Date().toISOString(), artifactId = `checks-preview-${task.id}`, attemptId = `checks-attempt-${task.id}`;
    rt.db.prepare('UPDATE runs SET phases = ?, steps = ? WHERE id = ?').run(JSON.stringify([...run.phases, 'preview']), JSON.stringify({ ...run.steps, preview: { checksWithoutApp: true } }), run.id);
    rt.db.prepare("INSERT INTO artifacts(id,project_id,run_id,phase,kind,content,content_hash,created_at) VALUES (?,?,?,'preview','test_report','XML check passed','xml-report',?)").run(artifactId, project.id, run.id, timestamp);
    const receipt = { checkId: check!.id, result: 'passed', artifactId };
    const selection = { checkedRevision: 'checked-source', roadmapChecksInFlight: [], roadmapCheckResults: [receipt] };
    rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,artifact_id,selection,created_at,updated_at) VALUES (?,?,'preview',1,'complete',?,?,?,?)").run(attemptId, run.id, artifactId, JSON.stringify(selection), check!.createdAt, timestamp);
    rt.roadmapEvidence.record(project.id, { criterionId: criterion.id, checkId: check!.id, kind: 'command', result: 'passed', stage: 'branch', by: 'orchestrator', evidence: { log: ['XML validates'], pictures: [], failedStep: null, reason: null, commit: null, workItemId: itemId } });
    rt.db.prepare('UPDATE phase_attempts SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), attemptId);
    rt.events.append({ projectId: project.id, type: 'preview.finished', payload: { runId: run.id, attemptId, workItemId: itemId, artifactId, moment: 'end', skipped: false, shots: 0, failed: 0, error: null }, actor: 'orchestrator' });
    const completion = rt.chat as unknown as { completionReason(task: ChatTask): unknown };
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toBeNull();
    rt.db.prepare("UPDATE roadmap_checks SET scope = 'default' WHERE id = ?").run(check!.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toBeNull();
    rt.db.prepare("UPDATE roadmap_checks SET scope = 'branch' WHERE id = ?").run(check!.id);
    const legacyEvidence = (rt.db.prepare('SELECT evidence FROM roadmap_verifications WHERE check_id = ?').get(check!.id) as { evidence: string }).evidence;
    const completedExecution = { state: 'completed', timedOut: false, cancelled: false, exitCode: 0 };
    rt.db.prepare('UPDATE roadmap_verifications SET evidence = ? WHERE check_id = ?').run(JSON.stringify({ ...JSON.parse(legacyEvidence), execution: completedExecution }), check!.id);
    rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify({ ...selection, roadmapCheckResults: [{ ...receipt, execution: { ...completedExecution, timedOut: true } }] }), attemptId);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    rt.db.prepare('UPDATE roadmap_verifications SET evidence = ? WHERE check_id = ?').run(legacyEvidence, check!.id);
    rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), attemptId);
    const [later] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'orchestrator', itemId, { runId: run.id, commit: source, criterionVersions: { [criterion.id]: criterion.version } });
    const afterArtifact = new Date(Date.now() + 10_000).toISOString();
    rt.db.prepare('UPDATE roadmap_checks SET created_at = ? WHERE id = ?').run(afterArtifact, later!.id);
    rt.db.prepare('UPDATE roadmap_checks SET superseded_at = ? WHERE id = ?').run(afterArtifact, check!.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toBeNull();
    // A missing member of the artifact's own batch is not hidden by its peer's pass.
    rt.db.prepare('UPDATE roadmap_checks SET created_at = ? WHERE id = ?').run(check!.createdAt, later!.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    rt.db.prepare('UPDATE roadmap_checks SET created_at = ?, superseded_at = ? WHERE id = ?').run(afterArtifact, afterArtifact, later!.id);
    rt.db.prepare('UPDATE roadmap_checks SET superseded_at = NULL WHERE id = ?').run(check!.id);
    rt.db.prepare('UPDATE roadmap_criteria SET version = version + 1 WHERE id = ?').run(criterion.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    rt.db.prepare('UPDATE roadmap_criteria SET version = version - 1 WHERE id = ?').run(criterion.id);
    for (const patch of [
      { roadmapCheckResults: [] },
      { roadmapCheckResults: [{ ...receipt, result: 'failed' }] },
      { roadmapCheckResults: [{ ...receipt, result: 'not_run' }] },
      { roadmapCheckResults: [{ ...receipt, artifactId: 'another-report' }] },
      { roadmapChecksInFlight: [check!.id] },
      { roadmapCheckResults: [{ ...receipt, execution: { state: 'uncertain' } }] },
    ]) {
      rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify({ ...selection, ...patch }), attemptId);
      expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    }
    rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), attemptId);
    rt.db.prepare('UPDATE roadmap_checks SET source_run_id = NULL WHERE id = ?').run(check!.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    rt.db.prepare('UPDATE roadmap_checks SET source_run_id = ? WHERE id = ?').run(run.id, check!.id);
    rt.db.prepare("UPDATE roadmap_verifications SET invalidated_at = ? WHERE check_id = ?").run(new Date().toISOString(), check!.id);
    expect(completion.completionReason(rt.chat.tasks.get(task.id))).toMatchObject({ kind: 'completion_preview' });
    // The actual completion gate holds before any merge. Restoring the missing proof permits the
    // already authorized autonomous finish; the heartbeat must not call a model or rerun a check.
    rt.chat.tasks.update(task.id, { status: 'running', autonomy: 'autonomous', question: null }, 'test');
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'completion_preview' } } });
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    rt.db.prepare('UPDATE roadmap_verifications SET invalidated_at = NULL WHERE check_id = ?').run(check!.id);
    rt.chat.recover();
    await rt.chat.supervise();
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(integrate).toHaveBeenCalledTimes(1);
    expect(rt.roadmapEvidence.currentChecks(project.id).map(check => check.id)).toContain(check!.id);
    expect(notesOf(rt, sent.conversation.id).find(note => note.kind === 'handoff')).toMatchObject({ end: { state: 'merged', branch: 'main' } });
    expect(backend.calls).toHaveLength(calls);
    expect((await git(project.repoPath, ['log', '--oneline', '-1', 'main'])).stdout).toContain('Integrate:');
    await rt.chat.supervise();
    expect(integrate).toHaveBeenCalledTimes(1);
  });

  it('does not report missing screenshots for an explicit screen-free verification, including recovered handoffs', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Validate the local XML parser', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!, itemId = task.workItemIds[0]!;
    const run = rt.orchestrator.latestRun(itemId)!;
    const timestamp = new Date().toISOString(), artifactId = `no-screen-report-${task.id}`, attemptId = `no-screen-attempt-${task.id}`;
    rt.db.prepare("INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, created_at) VALUES (?, ?, ?, 'preview', 'test_report', 'Parser checks passed', 'parser-checks', ?)").run(artifactId, project.id, run.id, timestamp);
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, artifact_id, created_at, updated_at) VALUES (?, ?, 'preview', 1, 'complete', ?, ?, ?)").run(attemptId, run.id, artifactId, timestamp, timestamp);
    const screenshotsMissing = () => notesOf(rt, sent.conversation.id).filter(note => note.kind === 'no_screenshots');
    rt.chat.tasks.update(task.id, { status: 'running' }, 'test');
    const before = screenshotsMissing().length;
    const payload = { runId: run.id, attemptId, workItemId: itemId, artifactId, moment: 'end', shots: 0, failed: 0, error: null, skipped: false, screensRequired: false };
    rt.events.append({ projectId: project.id, type: 'preview.finished', payload, actor: 'orchestrator' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(screenshotsMissing()).toHaveLength(before);
    const handoff = rt.chat as unknown as { handoff(taskId: string, end: { state: 'no_merge' }, actor: string): void };
    handoff.handoff(task.id, { state: 'no_merge' }, 'test');
    expect(notesOf(rt, sent.conversation.id).filter(note => note.kind === 'handoff').at(-1)).toMatchObject({ tryout: null });
    // Older runtimes already stored a misleading warning. Keep its historical note,
    // but rebuild the current handoff from the exact screen-free host receipt.
    const legacy = rt.chat as unknown as { note(task: ChatTask, note: { kind: 'no_screenshots'; title: string; error: null }, actor: string): void };
    legacy.note(task, { kind: 'no_screenshots', title: rt.workItems.get(itemId).title, error: null }, 'test');
    const saved = rt.chat.get(sent.conversation.id).messages.find(message => message.note?.kind === 'handoff')!;
    rt.events.append({ projectId: project.id, type: 'chat.handoff_verified', payload: { messageId: saved.id, fingerprint: 'legacy-handoff-format' }, actor: 'test' });
    handoff.handoff(task.id, { state: 'no_merge' }, 'test');
    expect(notesOf(rt, sent.conversation.id).filter(note => note.kind === 'handoff').at(-1)).toMatchObject({ tryout: null });
    expect(screenshotsMissing()).toHaveLength(before + 1);
    for (const patch of [{ screensRequired: true }, { screensRequired: undefined }, { error: 'Capture failed' }, { failed: 1 }]) {
      const count = screenshotsMissing().length;
      rt.events.append({ projectId: project.id, type: 'preview.finished', payload: { ...payload, ...patch }, actor: 'orchestrator' });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(screenshotsMissing()).toHaveLength(count + 1);
    }
  });

  it('requires a preview that was requested, while allowing an explicit no-screen result', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const itemId = task.workItemIds[0]!;
    const run = rt.orchestrator.latestRun(itemId)!;
    const timestamp = new Date().toISOString();
    const artifactId = `preview-${task.id}`;
    const attemptId = `preview-attempt-${task.id}`;
    rt.db.prepare('UPDATE runs SET phases = ? WHERE id = ?').run(JSON.stringify([...run.phases, 'preview']), run.id);
    rt.db.prepare("INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, created_at) VALUES (?, ?, ?, 'preview', 'test_report', 'No screenshots', 'preview-hash', ?)").run(artifactId, project.id, run.id, timestamp);
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, artifact_id, created_at, updated_at) VALUES (?, ?, 'preview', 1, 'complete', ?, ?, ?)").run(attemptId, run.id, artifactId, timestamp, timestamp);
    const preview = (skipped: boolean) => rt.events.append({ projectId: project.id, type: 'preview.finished', payload: { attemptId, workItemId: itemId, artifactId, moment: 'end', shots: 0, failed: 0, skipped }, actor: 'test' });
    const calls = backend.calls.length;
    preview(true);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    preview(false);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [], serious: true } });
    expect(backend.calls).toHaveLength(calls);
  });

  it('does not accept a completed item whose reviewed artifact proof is missing', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const implementation = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'implementation')!;
    rt.db.prepare('DELETE FROM reviews WHERE attempt_id = ?').run(implementation.id);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(() => rt.chat.unblock(task.id, 'retry', 'test')).toThrow();
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });

  it('recovers a missing handoff once without another model call or merge', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: false }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.db.prepare("DELETE FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') IN ('handoff', 'tests')").run(task.id);
    const calls = backend.calls.length;
    await Promise.all([rt.chat.reconcileCompletion(task.id), rt.chat.reconcileCompletion(task.id)]);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'handoff')).toHaveLength(1);
    expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'handoff')).toMatchObject({ tests: [{ result: 'none', command: null }] });
    expect(backend.calls).toHaveLength(calls);
  });
});

describe('specification recovery', () => {
  it('stops starting later roots when a commitment is cancelled during an awaited start', async () => {
    const split = { ...SPEC, subtasks: [{ ...SPEC, title: 'First' }, { ...SPEC, title: 'Second' }] };
    const { rt, project } = await setup({ spec: split });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const start = vi.spyOn(rt.orchestrator, 'startOrQueue').mockImplementation(async (id) => {
      await gate;
      return { queued: true, workItem: rt.workItems.get(id) };
    });
    try {
      rt.chat.answer(task.id, 'yes', 'person');
      await waitFor(() => start.mock.calls.length > 0);
      rt.chat.tasks.update(task.id, { status: 'cancelled', question: null }, 'test');
      release();
      await rt.chat.idle();
      expect(start).toHaveBeenCalledTimes(1);
      expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    } finally {
      release();
      start.mockRestore();
    }
  });

  it('resumes persisted work items and preserves the start approval without writing another specification', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_start');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    const calls = backend.calls.length;
    rt.chat.tasks.update(task.id, { status: 'specifying', question: null }, 'test');
    rt.chat.recover();
    await rt.chat.supervise();
    await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_start', workItemIds: task.workItemIds, question: { kind: 'start' } });
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(backend.calls).toHaveLength(calls);
  });

  it('keeps a parsed specification durable and does not race model selection with another specification', async () => {
    const { rt, backend, project } = await setup({ spec: { ...SPEC, lead: { agent: 'Cortex', provider: 'codex' } } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    let release!: (choice: { provider: 'codex'; model: null; effort: null }) => void;
    const gate = new Promise<{ provider: 'codex'; model: null; effort: null }>((resolve) => { release = resolve; });
    const chooser = rt.chat as unknown as { cortexChoice(): Promise<{ provider: 'codex'; model: null; effort: null }> };
    const blocked = vi.spyOn(chooser, 'cortexChoice').mockReturnValue(gate);
    rt.chat.recover();
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
      await waitFor(() => blocked.mock.calls.length > 0);
      const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
      expect(task.spec).toMatchObject({ title: SPEC.title });
      await Promise.all([rt.chat.supervise(), rt.chat.supervise()]);
      expect(specRequests(backend)).toHaveLength(1);
      expect(rt.workItems.list(project.id)).toHaveLength(0);
      release({ provider: 'codex', model: null, effort: null });
      await settle(rt, () => rt.chat.tasks.get(task.id).status === 'awaiting_start');
      expect(rt.workItems.list(project.id)).toHaveLength(1);
    } finally {
      release({ provider: 'codex', model: null, effort: null });
      blocked.mockRestore();
    }
  });

  it('rolls back all work item creation when a later subtask cannot be stored', async () => {
    const split = { ...SPEC, subtasks: [{ ...SPEC, title: 'First' }, { ...SPEC, title: 'Second' }] };
    const { rt, project } = await setup({ spec: split });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const original = rt.workItems.create.bind(rt.workItems);
    let calls = 0;
    const create = vi.spyOn(rt.workItems, 'create').mockImplementation((...args) => {
      if (++calls === 3) throw new Error('storage unavailable');
      return original(...args);
    });
    try {
      const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
      await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'failed');
      expect((rt.db.prepare('SELECT count(*) AS n FROM work_items WHERE project_id = ?').get(project.id) as { n: number }).n).toBe(0);
      expect(rt.chat.tasks.list(sent.conversation.id)[0]?.workItemIds).toEqual([]);
    } finally {
      create.mockRestore();
    }
  });
});

describe('the project goals draft', () => {
  const GOALS_DRAFT = { goals: '## Siker\nA rendelések beérkeznek.' };

  it('asks the speaker for a goals draft when the project has none, saves it once and tells the person', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, badSpecs: [`Plan.${fence('orqestria-goals', GOALS_DRAFT)}${fence('orqestria-task-spec', SPEC)}`] });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    expect(rt.chat.tasks.list(sent.conversation.id)[0]!.status).toBe('done');
    expect(specRequests(backend)[0]!.prompt).toContain('no goals document');
    const goals = rt.knowledge.goals(project.id)!;
    expect(goals).toMatchObject({ content: GOALS_DRAFT.goals, document: { canonicalKey: GOALS_KEY, docType: 'spec', humanProtected: false } });
    expect(notesOf(rt, sent.conversation.id)).toContainEqual({ kind: 'goals_drafted', speaker: 'Cortex', documentId: goals.document.id });
    // The person reads the plan without the block.
    expect(rt.chat.get(sent.conversation.id).messages.find((m) => m.content.startsWith('Plan'))!.content).toBe('Plan.');
  });

  it('titles the draft in the language of the request that gave the task', async () => {
    const { rt, project } = await setup({ spec: SPEC, badSpecs: [`Plan.${fence('orqestria-goals', GOALS_DRAFT)}${fence('orqestria-task-spec', SPEC)}`] });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await withLocale('hu', () => rt.chat.send(project.id, { message: 'Adj hozzá egy health végpontot', autonomy: 'autonomous' }, 'test'));
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    expect(rt.chat.tasks.get(rt.chat.tasks.list(sent.conversation.id)[0]!.id).settings.locale).toBe('hu');
    expect(rt.knowledge.goals(project.id)!.document.title).toBe('A projekt céljai');
  });

  it('does not ask for goals when the project has them', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC });
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: '## Success\nOrders arrive.', provenance: { source: 'agent_draft' }, actor: 'Orion' });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    expect(specRequests(backend)[0]!.prompt).not.toContain('no goals document');
    expect(rt.knowledge.goals(project.id)).toMatchObject({ content: '## Success\nOrders arrive.', document: { currentVersion: 1 } });
    expect(notesOf(rt, sent.conversation.id).some((note) => note.kind === 'goals_drafted')).toBe(false);
  });

  it('saves the draft once when the specification block is retried', async () => {
    const { rt, backend, project } = await setup({ spec: SPEC, badSpecs: [`Here is the plan.${fence('orqestria-goals', GOALS_DRAFT)}`] });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'done');
    expect(specRequests(backend)).toHaveLength(2);
    expect(specRequests(backend)[0]!.prompt).toContain('no goals document');
    // The retry does not ask for a second draft: the first one is saved.
    expect(specRequests(backend)[1]!.prompt).not.toContain('no goals document');
    expect(rt.knowledge.goals(project.id)).toMatchObject({ content: GOALS_DRAFT.goals, document: { currentVersion: 1 } });
    expect(notesOf(rt, sent.conversation.id).filter((note) => note.kind === 'goals_drafted')).toHaveLength(1);
  });

  it('ignores a goals block that does not parse', async () => {
    const { rt, project } = await setup({ spec: SPEC, badSpecs: [`Plan.\n\`\`\`orqestria-goals\n{not json\n\`\`\`${fence('orqestria-task-spec', SPEC)}`] });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    expect(rt.chat.tasks.list(sent.conversation.id)[0]!.status).toBe('done');
    expect(rt.knowledge.goals(project.id)).toBeNull();
    expect(notesOf(rt, sent.conversation.id).some((note) => note.kind === 'goals_drafted')).toBe(false);
  });
});

describe('stuck work items', () => {
  it('asks the configured project lead before spending an automatic restart', async () => {
    const { rt, backend, project } = await stuckSetup({ diagnosis: fence('orqestria-unblock', { ...DECISION, serious: true, why: 'The project lead must decide before retrying.' }) }, { restarts: 1 });
    const owner = rt.agents.list().find(agent => agent.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'auto', instructions: '', expectedRevision: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_unblock');
    expect(notesOf(rt, sent.conversation.id).filter(note => note.kind === 'restarted')).toEqual([]);
    expect(backend.calls.find(call => call.prompt.includes('is stuck:'))?.agent.name).toBe('Orion');
  });

  it('retries the project lead once on permission_denied during unblock diagnosis instead of leaving the task stuck', async () => {
    let diagnosisCalls = 0;
    const { rt, backend, project } = await stuckSetup({
      diagnosis: (req) => {
        diagnosisCalls += 1;
        if (diagnosisCalls === 1) return { ok: false, errorClass: 'permission_denied', log: 'Antigravity stopped on a tool that needs approval in a read-only run' };
        expect(req.prompt).toContain('Your previous attempt ended because it tried an action that needs approval');
        return { answer: `Old rows have no checksum.${fence('orqestria-unblock', DECISION)}` };
      },
      fixedBy: FIX,
    });
    const owner = rt.agents.list().find(agent => agent.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(diagnosisCalls).toBe(2);
    const diagnoses = backend.calls.filter(call => call.phase === 'chat' && call.prompt.includes('is stuck:'));
    expect(diagnoses).toHaveLength(2);
    expect(diagnoses[0]!.prompt).not.toContain('Your previous attempt');
    expect(diagnoses[1]!.prompt).toContain('Your previous attempt ended because it tried an action that needs approval');
  });

  it.each(['autonomous', 'auto', 'approval'] as const)('routes exhausted reuse searches to the project lead before the person in %s mode', async (autonomy) => {
    let searches = 0;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) return { answer: fence('orqestria-unblock', {
          choices: [{ label: 'Inspect the failed check', instruction: 'Inspect the current evidence and return a supported decision.' }],
          serious: true, why: 'The project lead reviewed the failure and needs an owner decision.',
        }) };
        if (req.prompt.includes('REUSE DECISION REQUIRED')) return { answer: JSON.stringify({ queries: [`additional health search ${++searches}`] }) };
        return undefined;
      },
    }, { reuseProtocol: 'script' });
    writeFileSync(join(project.repoPath, 'health.ts'), 'export const health = 200;\n');
    await git(project.repoPath, ['add', 'health.ts']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Health source']);
    const scope = autonomy === 'auto' ? vi.spyOn(rt.orchestrator, 'recoveryScopeCurrent').mockReturnValue(false) : null;
    // Historical runs stored this failure as text without a block code.
    const latestRun = rt.orchestrator.latestRun.bind(rt.orchestrator);
    const legacy = autonomy !== 'autonomous' ? vi.spyOn(rt.orchestrator, 'latestRun').mockImplementation((id) => {
      const run = latestRun(id);
      return run?.state === 'blocked' ? { ...run, blockedDetail: autonomy === 'approval' ? { code: 'lead_question' as const, agent: 'Orion', question: 'Does this source assessment need an owner decision?', class: 'owner' as const } : null } : run;
    }) : null;
    const owner = rt.agents.list().find(agent => agent.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy, instructions: '', expectedRevision: 0 }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go', restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy }, 'test');
    await settle(rt, () => ['awaiting_start', 'awaiting_unblock'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    let task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    if (task.status === 'awaiting_start') rt.chat.answer(task.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    task = rt.chat.tasks.get(task.id);
    const diagnoses = backend.calls.filter(call => call.phase === 'chat' && call.prompt.includes('is stuck:'));
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0]!.agent.name).toBe('Orion');
    expect(task.question).toMatchObject({ kind: 'unblock', why: autonomy === 'auto' ? m.srv_chat_recovery_changed() : 'The project lead reviewed the failure and needs an owner decision.' });
    expect(task.unblock.decided).toEqual([]);
    legacy?.mockRestore();
    scope?.mockRestore();
  });

  it('lets Orion repair exhausted reuse searches without asking the person in Autonomous mode', async () => {
    let searches = 0;
    const { rt, backend, project } = await setup({ spec: SPEC, before: (req) => {
      if (req.phase === 'chat' && req.prompt.includes('is stuck:')) return { answer: fence('orqestria-unblock', {
        choices: [{ label: 'Finish the source assessment', instruction: 'Read the supplied source and return an evidenced reuse decision instead of more search queries.' }], serious: false,
      }) };
      if (req.prompt.includes('REUSE DECISION REQUIRED')) {
        if (++searches <= 3) return { answer: JSON.stringify({ queries: [`health source search ${searches}`] }) };
        const report = JSON.parse(req.prompt.split('\n').find(line => line.startsWith('{"available"'))!);
        return { answer: JSON.stringify({ mode: report.candidates.length ? 'extend' : 'new', reason: 'Extend the existing health source to provide the requested route.',
          candidates: report.candidates.map((candidate: { id: string }) => ({ id: candidate.id, action: 'extend', reason: 'This existing health source owns the requested endpoint behaviour.' })),
          limitations: 'Bounded source inspection; execution still needs independent validation.' }) };
      }
      return undefined;
    } }, { reuseProtocol: 'script' });
    writeFileSync(join(project.repoPath, 'health.ts'), 'export const health = 200;\n');
    await git(project.repoPath, ['add', 'health.ts']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Health source']);
    const owner = rt.agents.list().find(agent => agent.name === 'Orion')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go', restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['awaiting_merge', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.workItemIds.length, JSON.stringify({ status: task.status, failure: task.failure, error: task.error, question: task.question, searches })).toBeGreaterThan(0);
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.state).toBe('completed');
    expect(task.unblock.decided).toEqual([task.workItemIds[0]]);
    expect(notesOf(rt, sent.conversation.id)).toContainEqual(expect.objectContaining({ kind: 'unblock_chosen', speaker: 'Orion', choice: 'Finish the source assessment' }));
    const prompts = backend.calls.filter(call => call.prompt.includes('REUSE DECISION REQUIRED'));
    expect(prompts[2]!.prompt).toContain('FINAL SEARCH ROUND');
    expect(backend.calls.find(call => call.prompt.includes('is stuck:'))!.agent.name).toBe('Orion');
  });

  it('in Autonomous mode asks a teammate, takes its recommended way and carries the task through', async () => {
    const consult = `The old rows have no checksum, so every start fails.${fence('orqestria-consult', [{ agent: 'Orion', question: 'Skip or backfill the old rows?' }])}`;
    const { rt, backend, project } = await stuckSetup({ diagnosis: consult, decision: `Skip them: it is quick and touches no old data.${fence('orqestria-unblock', DECISION)}`, fixedBy: FIX });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');

    const messages = rt.chat.get(sent.conversation.id).messages;
    // The diagnosis keeps its words for the person; its block went to the round.
    expect(messages.find((m) => m.content.startsWith('The old rows have no checksum'))).toMatchObject({ content: 'The old rows have no checksum, so every start fails.', taskId: task!.id });
    expect(messages.find((m) => m.author === 'Orion' && m.invitedBy === 'Cortex')!.content).toBe('Orion: skip the old rows, never rewrite them.');
    expect(backend.calls.find((c) => c.agent.name === 'Orion')!.prompt).toContain('asks you: Skip or backfill the old rows?');
    expect(messages.find((m) => m.content.startsWith('Skip them'))!.content).toBe('Skip them: it is quick and touches no old data.');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes).toContainEqual({ kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Skip old rows', speaker: 'Cortex', notChosen: ['Backfill old rows'] });
    expect(notes.at(-2)).toEqual({ kind: 'merged', branch: 'main' });
    // The hand-off tells the person what the speaker decided in their place.
    expect(notes.at(-1)).toMatchObject({ kind: 'handoff', limits: [], decided: [{ title: 'Add a health endpoint', choice: 'Skip old rows', why: null, assumed: false, by: 'Cortex' }] });
    // The lead got the way forward, with room for more agent runs; nobody was asked or told.
    expect(backend.calls.some((c) => c.role === 'lead' && c.prompt.includes(FIX))).toBe(true);
    expect(neededYou(rt)).toEqual([]);
    expect(rt.chat.tasks.get(task!.id).unblock.decided).toEqual([task!.workItemIds[0]]);
  });

  it('asks the person with the ways forward, counts and tells it, and goes on with the one they pick', async () => {
    // In Auto the speaker decides what is neither serious nor assumed: an assumed choice is the person's.
    const why = 'Nothing here says which rows matter';
    const { rt, backend, project } = await stuckSetup({ diagnosis: `Old rows have no checksum.${fence('orqestria-unblock', { ...DECISION, assumed: true, why })}`, fixedBy: 'Compute the checksum of the old rows once' }, { restarts: 1 });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    // The automatic restart came first: the round started only once it was used.
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.findIndex((n) => n.kind === 'restarted')).toBeLessThan(notes.findLastIndex((n) => n.kind === 'blocked'));
    expect(backend.calls.filter((c) => c.prompt.includes('is stuck:'))).toHaveLength(1);
    expect(task!.question).toEqual({
      kind: 'unblock', text: '"Add a health endpoint" is stuck. How should it go on?', workItemId: task!.workItemIds[0], title: 'Add a health endpoint', speaker: 'Cortex',
      choices: DECISION.choices, serious: false, why,
      stopReason: 'owner_decision',
      recovery: rt.orchestrator.recoveryReference(task!.workItemIds[0]!),
    });
    expect(neededYou(rt)).toEqual([expect.objectContaining({ what: 'stuck', agent: 'Cortex', title: 'Add a health endpoint' })]);
    expect(rt.chat.activity(project.id)).toEqual({ waiting: 1, working: 0 });
    expect(rt.chat.list(project.id)[0]).toMatchObject({ waiting: true });
    expect(() => rt.chat.answer(task!.id, 'yes', 'test')).toThrow('This task has no open question');
    expect(() => rt.chat.unblock(task!.id, 5, 'test')).toThrow('This task has no such way forward');

    rt.chat.unblock(task!.id, 1, 'test');
    expect(rt.chat.activity(project.id)).toEqual({ waiting: 0, working: 1 });
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'done');
    expect(rt.chat.tasks.get(task!.id).status).toBe('done');
    expect(notesOf(rt, sent.conversation.id)).toContainEqual({ kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Backfill old rows', speaker: null, why });
    expect(() => rt.chat.unblock(task!.id, 0, 'test')).toThrow('This task is not waiting at a stuck work item');
  });

  it('in Autonomous mode asks the person when the recommended way would delete data, whatever the speaker says', async () => {
    const risky = { ...DECISION, choices: [{ label: 'Rebuild the table', instruction: 'Drop the orders table and recreate it from the seed' }, DECISION.choices[1]!], serious: false, why: 'Fastest' };
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows.${fence('orqestria-unblock', risky)}` });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', serious: true, hostReason: { kind: 'owner_decision', reason: 'live_data' }, choices: [{ label: 'Rebuild the table' }, { label: 'Backfill old rows' }] });
    const asked = task!.question;
    expect(asked && asked.kind === 'unblock' ? asked.why ?? '' : '').toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_data() }));
    expect(task!.unblock.decided).toEqual([]);
  });

  it('carries the exact selected label and person attribution into the resumed work', async () => {
    const label = 'Invoice display currency: EUR';
    const decision = { choices: [{ label, instruction: 'Record the selected display currency and finish the original work.' }], serious: true, why: 'The display currency is the owner’s choice.' };
    const { rt, backend, project } = await stuckSetup({ diagnosis: fence('orqestria-unblock', decision), fixedBy: label });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_unblock');
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    rt.chat.unblock(task.id, 0, 'test');
    const resumed = rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!).at(-1);
    expect(resumed?.payload.note).toContain(label);
    expect(resumed?.payload.note).toContain('The person selected');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(backend.calls.some(call => call.role === 'lead' && call.prompt.includes(label))).toBe(true);
  });

  it('in Autonomous mode still asks when the speaker finds it serious, and stops the task when told to', async () => {
    const serious = { ...DECISION, serious: true, why: 'Backfilling rewrites rows that cannot be restored' };
    const { rt, project } = await stuckSetup({ diagnosis: `It touches old data.${fence('orqestria-unblock', serious)}` });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', serious: true, why: 'Backfilling rewrites rows that cannot be restored' });
    expect(task!.unblock.decided).toEqual([]);

    rt.chat.unblock(task!.id, 'stop', 'test');
    expect(rt.chat.tasks.get(task!.id).status).toBe('cancelled');
    expect(notesOf(rt, sent.conversation.id).at(-1)).toEqual({ kind: 'unblock_stopped', title: 'Add a health endpoint' });
    expect(rt.workItems.get(task!.workItemIds[0]!).state).toBe('blocked');
  });

  it('in Auto mode asks the person once the work item stalled, after one automatic way forward', async () => {
    let ways = 0;
    let findings = 0;
    const { rt, project, backend } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') {
          if (req.prompt.includes('is stuck:')) {
            ways += 1;
            return { answer: `Still stuck.${fence('orqestria-unblock', { choices: [{ label: `Way ${ways}`, instruction: `Try way ${ways}` }], serious: false, why: `Reason ${ways}`, ifUndecided: 'The team carries on by itself.' })}` };
          }
          return undefined;
        }
        // A new finding every round, so neither a repeated finding nor a stagnant review blocks: only the rounds do.
        if (req.role === 'reviewer' && req.phase === 'implementation') {
          findings += 1;
          return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: `health.ts:${findings}`, evidence: `Problem ${findings}`, fix: `Fix ${findings}` }] }) };
        }
        // The lead never changes its work: every way forward ends in the same artifact.
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    // One automatic way forward, then the work stalled: the second block retains the speaker's
    // reason and carries the host's exhausted-recovery classification separately.
    expect(task!.unblock.decided).toHaveLength(1);
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [{ label: 'Way 2' }], why: 'Reason 2', stopReason: 'recovery_exhausted' });
    // Nothing goes on by itself after the host ruled the recovery exhausted: the lead's promise that it would is not shown.
    expect(task!.question).not.toHaveProperty('ifUndecided');
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)!.progress!.stall).toBeGreaterThanOrEqual(2);
    const notices = () => rt.events.readAfter({ after: 0, projectId: project.id, limit: 10_000 })
      .filter(event => event.type === 'notice.posted' && (event.payload.notice as { what?: string })?.what === 'stuck');
    const before = notices().length;
    const calls = backend.calls.length;
    for (let tick = 0; tick < 3; tick++) { await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); }
    expect(notices()).toHaveLength(before);
    expect(backend.calls).toHaveLength(calls);

  });

  it('in Auto mode hears at once when a stalled run is not restarted', async () => {
    let ways = 0;
    const { rt, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') {
          if (req.prompt.includes('is stuck:')) {
            ways += 1;
            return { answer: `Still stuck.${fence('orqestria-unblock', { choices: [{ label: `Way ${ways}`, instruction: `Try way ${ways}` }], serious: false, why: `Reason ${ways}` })}` };
          }
          return undefined;
        }
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: APPROVE };
        // The lead never changes its work, and the project's tests fail every round: the run stalls on send-backs.
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    // The lead's change fails the tests; the commit it started from passes them.
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(require(\'fs\').existsSync(\'health.ts\') ? 1 : 0)"' } }));
    await git(project.repoPath, ['add', '-A']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'failing tests']);
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 2 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    // One restart was given while the counter was low; the second block found the run stalled: no restart, and the person hears now, not after the safety timer.
    expect(task!.status).toBe('awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', serious: false, choices: [{ label: 'Way 1' }] });
    expect(task!.unblock.decided).toEqual([]);
    const run = rt.orchestrator.latestRun(task!.workItemIds[0]!)!;
    expect(run.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(Number(run.budget.restartsUsed ?? 0)).toBe(1);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'run.restart_skipped')).toBe(true);
  });

  it('in Autonomous mode carries out an assumed choice and shows it as an assumption', async () => {
    const why = 'The brief says speed matters more than old data';
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows have no checksum.${fence('orqestria-unblock', { ...DECISION, assumed: true, why })}`, fixedBy: FIX });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    expect(notesOf(rt, sent.conversation.id)).toContainEqual({ kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Skip old rows', speaker: 'Cortex', why, assumed: true, notChosen: ['Backfill old rows'] });
    expect(neededYou(rt)).toEqual([]);
  });

  it('in Auto mode carries out a choice that is neither serious nor assumed', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows have no checksum.${fence('orqestria-unblock', DECISION)}`, fixedBy: FIX });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'unblock_chosen')).toEqual([{ kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Skip old rows', speaker: 'Cortex', notChosen: ['Backfill old rows'] }]);
  });

  it('in Auto mode asks the person about an assumed choice', async () => {
    const why = 'The brief says speed matters';
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows have no checksum.${fence('orqestria-unblock', { ...DECISION, assumed: true, why })}`, fixedBy: FIX });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: DECISION.choices });
    expect(task!.unblock.decided).toEqual([]);
  });

  it('an assumption on which a serious change hangs is asked, not carried out', async () => {
    const why = 'Backfilling rewrites rows that cannot be restored';
    const { rt, project } = await stuckSetup({ diagnosis: `It touches old data.${fence('orqestria-unblock', { ...DECISION, assumed: true, serious: true, why })}` });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.status).toBe('awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', serious: true, why });
    expect(task!.unblock.decided).toEqual([]);
    expect(notesOf(rt, sent.conversation.id).some((note) => note.kind === 'unblock_chosen')).toBe(false);
  });

  /**
   * A split task whose "First" subtask stays blocked (its reviewer rejects) while "Second" is
   * approved; the speaker finds the block serious. "Second"'s lead changes its file only once the
   * task has recorded First as blocked, so the test observes whether the sibling continues.
   */
  async function siblingsSetup(second: Record<string, unknown>, prepare: (rt: Runtime) => void = () => undefined) {
    let waiting = () => false;
    const env = await setup({
      spec: { ...SPEC, subtasks: [{ ...SPEC, title: 'First' }, { ...SPEC, ...second, title: 'Second' }] },
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) return { answer: `It touches old data.${fence('orqestria-unblock', { ...DECISION, serious: true, why: 'Rewrites rows' })}` };
        // Shared project experiences may name First while reviewing another task.
        if (req.role === 'reviewer') return { answer: /^Work item \([^\n]+\): First$/m.test(req.prompt) ? REJECT : APPROVE };
        if (req.phase === 'merge_resolution') {
          writeFileSync(join(req.cwd, 'second-implementation.txt'), 'both\n');
          return { answer: 'LEAD-SELF-SUMMARY: kept both sides' };
        }
        if (req.role === 'lead' && req.mode === 'workspace_write' && req.prompt.includes('Second')) {
          return (async () => {
            for (let i = 0; i < 1000 && !waiting(); i++) await new Promise((r) => setTimeout(r, 10));
            writeFileSync(join(req.cwd, `second-${req.phase}.txt`), 'second\n');
            return { answer: 'LEAD-SELF-SUMMARY: changed files' };
          })();
        }
        return undefined;
      },
    });
    env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    prepare(env.rt);
    const sent = await env.rt.chat.send(env.project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    waiting = () => {
      const task = env.rt.chat.tasks.list(sent.conversation.id)[0];
      // Independent work continues before the final owner question: wait for the recorded
      // block, not that question (which intentionally waits until the sibling finishes).
      return task?.status === 'awaiting_unblock' || (task?.unblock.parked?.length ?? 0) > 0;
    };
    let task: ChatTask | undefined;
    await settle(env.rt, () => (task = env.rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    const byTitle = (title: string) => task!.workItemIds.find((id) => env.rt.workItems.get(id).title === title)!;
    return { ...env, sent, task: task!, firstId: byTitle('First'), secondId: byTitle('Second') };
  }

  it('keeps the other work items moving while one waits for the person', async () => {
    const { rt, sent, task, firstId, secondId } = await siblingsSetup({});
    expect(task.question).toMatchObject({ kind: 'unblock', workItemId: firstId, title: 'First', serious: true });
    await settle(rt, () => rt.orchestrator.latestRun(secondId)?.state === 'completed');
    expect(rt.orchestrator.latestRun(secondId)!.state).toBe('completed');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes).toContainEqual({ kind: 'done', title: 'Second', did: 'A GET /health route for the load balancer.', left: ['First'] });
    // Second finished after First blocked: the wait did not stop it.
    expect(notes.findIndex((n) => n.kind === 'done' && n.title === 'Second')).toBeGreaterThan(notes.findIndex((n) => n.kind === 'blocked' && n.title === 'First'));
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');

    rt.chat.unblock(task.id, 'stop', 'test');
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(rt.workItems.get(firstId).state).toBe('blocked');
    expect(rt.workItems.get(secondId).state).toBe('done');
  });

  it('merges a finished work item of an autonomous task at once, while another still waits', async () => {
    const { rt, project, task, secondId } = await siblingsSetup({});
    await settle(rt, () => rt.integration.list(secondId).some((i) => i.state === 'completed'));
    expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['completed']);
    expect((await git(project.repoPath, ['show', 'main:second-implementation.txt'])).stdout).toBe('second\n');
    // The task itself goes on waiting for its other item; only the finished work landed.
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  }, 20_000);

  // A finished part had one chance to land while its task went on: what stopped that one merge held it for as long as
  // the task waited for the person. Now the heartbeat brings it in.
  describe('a finished part whose first merge did not go in, while the task waits for the person', () => {
    const COMMIT = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm'];

    async function firstMergeMeets(problem: (rt: Runtime, repoPath: string) => Promise<void>) {
      const env = await siblingsSetup({}, (rt) => {
        rt.chat.recover();
        const integrate = rt.integration.integrate.bind(rt.integration);
        let met = false;
        vi.spyOn(rt.integration, 'integrate').mockImplementation(async (id, actor, options) => {
          if (!met && rt.workItems.get(id).title === 'Second') {
            met = true;
            await problem(rt, rt.projects.get(rt.workItems.get(id).projectId).repoPath);
          }
          return integrate(id, actor, options);
        });
      });
      await settle(env.rt, () => env.rt.integration.list(env.secondId).length > 0);
      return env;
    }
    const beats = async (rt: Runtime, until: () => boolean) => {
      for (let i = 0; i < 40 && !until(); i++) { await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); }
    };

    it('resolves its conflict with its own run, once, and lands it', async () => {
      const { rt, project, task, secondId } = await firstMergeMeets(async (_rt, repoPath) => {
        writeFileSync(join(repoPath, 'second-implementation.txt'), 'main\n');
        await git(repoPath, ['add', '-A']);
        await git(repoPath, [...COMMIT, 'main moves']);
      });
      expect(rt.integration.list(secondId)[0]?.state).toBe('conflict');
      const landed = () => rt.integration.list(secondId).at(-1)?.state === 'completed';
      await beats(rt, landed);
      expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['conflict', 'completed']);
      expect((await git(project.repoPath, ['show', 'main:second-implementation.txt'])).stdout).toBe('both\n');
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { title: 'First' } });
      const runs = () => rt.events.matching(project.id, 'run.started', 'workItemId', secondId).length;
      expect(runs()).toBe(2);
      for (let i = 0; i < 3; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
      expect(runs()).toBe(2);
      expect(rt.integration.list(secondId)).toHaveLength(2);
    }, 40_000);

    it('waits for a dirty project folder without repeating the checks, and lands once it is clean', async () => {
      let readme = '';
      const { rt, project, secondId } = await firstMergeMeets(async (_rt, repoPath) => {
        writeFileSync(join(repoPath, 'second-implementation.txt'), 'the person is writing this\n');
        readme = join(repoPath, 'second-implementation.txt');
        await git(repoPath, ['add', '-A']);
      });
      expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['checkout_dirty']);
      for (let i = 0; i < 3; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
      expect(rt.integration.list(secondId)).toHaveLength(1);
      await git(project.repoPath, ['rm', '-qf', '--', readme]);
      await beats(rt, () => rt.integration.list(secondId).at(-1)?.state === 'completed');
      expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['checkout_dirty', 'completed']);
    }, 40_000);

    it('still lands when another task of the sweep cannot be read', async () => {
      const { rt, secondId } = await firstMergeMeets(async (rt, repoPath) => {
        const columns = (rt.db.prepare('PRAGMA table_info(chat_tasks)').all() as Array<{ name: string }>).map((c) => c.name);
        const own: Record<string, string> = { id: "'broken'", status: "'awaiting_unblock'", updated_at: "'2000-01-01T00:00:00.000Z'" };
        rt.db.prepare(`INSERT INTO chat_tasks (${columns.join(',')}) SELECT ${columns.map((c) => own[c] ?? c).join(',')} FROM chat_tasks LIMIT 1`).run();
        const get = rt.chat.tasks.get.bind(rt.chat.tasks);
        vi.spyOn(rt.chat.tasks, 'get').mockImplementation((id) => { if (id === 'broken') throw new Error('the disk is not attached'); return get(id); });
        writeFileSync(join(repoPath, 'second-implementation.txt'), 'main\n');
        await git(repoPath, ['add', '-A']);
        await git(repoPath, [...COMMIT, 'main moves']);
      });
      for (let i = 0; i < 100 && rt.integration.list(secondId).at(-1)?.state !== 'completed'; i++) {
        await landFinishedParts(rt.chat).catch(() => undefined);
        await rt.orchestrator.waitForIdle();
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['conflict', 'completed']);
    }, 40_000);

    it('tries a merge that died without a result once per state of the default branch', async () => {
      const env = await siblingsSetup({}, (rt) => {
        rt.chat.recover();
        vi.spyOn(rt.integration, 'integrate').mockRejectedValue(new Error('the merge died'));
      });
      const { rt, project, secondId } = env;
      await settle(rt, () => rt.events.matching(project.id, 'chat.early_merge_skipped', 'workItemId', secondId).length > 0);
      const tries = () => rt.events.matching(project.id, 'chat.early_merge_skipped', 'workItemId', secondId).length;
      for (let i = 0; i < 4; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
      expect(tries()).toBe(2);
      vi.restoreAllMocks();
      await git(project.repoPath, [...COMMIT, 'main moves', '--allow-empty']);
      await beats(rt, () => rt.integration.list(secondId).length > 0);
      expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['completed']);
    }, 40_000);
  });

  it('does not start a work item that depends on the one waiting for the person', async () => {
    const { rt, sent, task, firstId, secondId } = await siblingsSetup({ dependsOn: [0] });
    expect(task.question).toMatchObject({ kind: 'unblock', workItemId: firstId, title: 'First' });
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(secondId);
    expect(run === null || run.state !== 'active').toBe(true);
    expect(notesOf(rt, sent.conversation.id).some((note) => note.kind === 'started' && note.title === 'Second')).toBe(false);
    expect(rt.workItems.get(secondId).state).not.toBe('done');
  });

  /** First stays blocked for the person; Second builds on Third, which finishes meanwhile. */
  async function dependentSetup(prepare: (rt: Runtime) => void = () => undefined) {
    let waiting = () => false;
    const { rt, project } = await setup({
      spec: { ...SPEC, subtasks: [{ ...SPEC, title: 'First' }, { ...SPEC, title: 'Third' }, { ...SPEC, title: 'Second', dependsOn: [1] }] },
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) return { answer: `It touches old data.${fence('orqestria-unblock', { ...DECISION, serious: true, ownerField: 'live_data', why: 'Rewrites rows' })}` };
        // Historical task names are not the identity of the current review target.
        if (req.role === 'reviewer') return { answer: /^Work item \([^\n]+\): First$/m.test(req.prompt) ? REJECT : APPROVE };
        if (req.role === 'lead' && req.mode === 'workspace_write' && req.prompt.includes('Third')) {
          return (async () => {
            for (let i = 0; i < 1000 && !waiting(); i++) await new Promise((r) => setTimeout(r, 10));
            writeFileSync(join(req.cwd, `third-${req.phase}.txt`), 'third\n');
            return { answer: 'LEAD-SELF-SUMMARY: changed files' };
          })();
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    prepare(rt);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    waiting = () => rt.chat.tasks.list(sent.conversation.id)[0]?.status === 'awaiting_unblock';
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    const byTitle = (title: string) => task!.workItemIds.find((id) => rt.workItems.get(id).title === title)!;
    const firstId = byTitle('First');
    const secondId = byTitle('Second');
    expect(task!.question).toMatchObject({ kind: 'unblock', workItemId: firstId, title: 'First' });
    await settle(rt, () => rt.orchestrator.latestRun(secondId)?.state === 'completed');
    return { rt, project, sent, task, firstId, secondId, thirdId: byTitle('Third') };
  }

  it('starts a work item whose dependency finishes while another waits for the person', async () => {
    const { rt, sent, task, firstId, secondId } = await dependentSetup();
    expect(rt.orchestrator.latestRun(secondId)!.state).toBe('completed');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.some((note) => note.kind === 'started' && note.title === 'Second')).toBe(true);
    expect(notes).toContainEqual({ kind: 'done', title: 'Second', did: 'A GET /health route for the load balancer.', left: ['First'] });
    expect(rt.chat.tasks.get(task!.id).status).toBe('awaiting_unblock');
    expect(rt.workItems.get(firstId).state).toBe('blocked');
  });

  // Orqestria Finance 2026-12-20: a part hit a merge conflict, the part built on it resolved it in its own branch, and
  // was still held back without a word because the first one had not landed by itself.
  it('merges a work item that carries the finished dependency whose own merge hit a conflict', async () => {
    const { rt, project, secondId, thirdId } = await dependentSetup((rt) => {
      const integrate = rt.integration.integrate.bind(rt.integration);
      vi.spyOn(rt.integration, 'integrate').mockImplementation(async (id, actor, options) => {
        if (rt.workItems.get(id).title !== 'Third') return integrate(id, actor, options);
        rt.db.prepare(`INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at)
          VALUES (?, ?, ?, 'conflict', 'main', 'base', 'branch', NULL, '{}', ?)`).run(`conflict-${id}`, rt.workItems.get(id).projectId, id, new Date().toISOString());
        return rt.integration.list(id).at(-1)!;
      });
    });
    await settle(rt, () => rt.integration.list(secondId).length > 0);
    expect(rt.integration.list(thirdId).map((i) => i.state)).toEqual(['conflict']);
    expect(rt.integration.list(secondId).map((i) => i.state)).toEqual(['completed']);
    expect((await git(project.repoPath, ['show', 'main:third-implementation.txt'])).stdout).toBe('third\n');
  });

  it('decides on its own once per work item: the same work item stuck again asks the person', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows have no checksum.${fence('orqestria-unblock', DECISION)}` });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.filter((n) => n.kind === 'unblock_chosen')).toEqual([{ kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Skip old rows', speaker: 'Cortex', notChosen: ['Backfill old rows'] }]);
    expect(notes.filter((n) => n.kind === 'blocked')).toHaveLength(2);
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: DECISION.choices });
  });

  it('pivots autonomously when a work item blocks again on a new issue and the speaker proposes a different way forward', async () => {
    const SECOND_FIX = 'Seed the fallback config before running the migration';
    const SECOND_DECISION = { choices: [{ label: 'Seed fallback config', instruction: SECOND_FIX }, { label: 'Disable migration check', instruction: 'Skip migration check' }], serious: false, why: '' };
    // The second block is the same cause: the recovery ladder asks for another class, so the speaker consults Orion first.
    const CONSULT = { choices: [{ kind: 'consult_existing', label: 'Ask Orion', instruction: 'Orion reads the migration and says what to seed', lead: 'Orion' }], serious: false, why: '' };
    let blockCount = 0;
    let fixed = false;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) {
          blockCount += 1;
          const dec = blockCount === 1 ? DECISION : CONSULT;
          return { answer: `Step ${blockCount}.${fence('orqestria-unblock', dec)}` };
        }
        if (req.phase === 'chat' && req.prompt.includes('is deciding how the stuck work item')) return { answer: 'Orion: seed the fallback config before the migration runs.' };
        if (req.phase === 'chat' && req.prompt.includes('Now decide how the stuck work item')) return { answer: `Decided.${fence('orqestria-unblock', SECOND_DECISION)}` };
        if (req.role === 'lead' && req.prompt.includes(SECOND_FIX)) fixed = true;
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: fixed ? APPROVE : REJECT };
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'done');
    expect(task!.status).toBe('done');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.filter((n) => n.kind === 'unblock_chosen')).toEqual([
      { kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Skip old rows', speaker: 'Cortex', notChosen: ['Backfill old rows'] },
      { kind: 'unblock_chosen', title: 'Add a health endpoint', choice: 'Seed fallback config', speaker: 'Cortex', notChosen: ['Disable migration check'] },
    ]);
    // The second diagnosis prompt explicitly told the speaker what was already tried so it could pivot.
    const secondPrompt = backend.calls.filter((c) => c.phase === 'chat' && c.prompt.includes('is stuck:'))[1]!.prompt;
    expect(secondPrompt).toContain('"Skip old rows"');
  });

  it('leaves an exhausted budget to the person without silently increasing it on retry', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: 'unused' });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 1 } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'blocked')).toMatchObject({ block: { code: 'budget_used', max: 1 } });
    // The card says what stopped it; its explicit way on is the person's restart.
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], serious: true, why: expect.any(String), machineReason: { kind: 'budget_used', max: 1 } });
    expect(rt.chat.get(sent.conversation.id).messages.some((m) => m.content === 'unused')).toBe(false);

    expect(() => rt.chat.unblock(task!.id, 'retry', 'test')).toThrow();
    const run = rt.orchestrator.latestRun(task!.workItemIds[0]!)!;
    expect(run.budget.maxExecutions).toBe(1);
    expect(rt.chat.tasks.get(task!.id).status).toBe('awaiting_unblock');
    expect(notesOf(rt, sent.conversation.id).some((note) => note.kind === 'unblock_chosen')).toBe(false);
    // Coffee run 13: in the Hub the explicit way is the card's own restart, as the board's Restart: a fresh allowance of the starting size.
    rt.chat.unblock(task!.id, 'more_runs', 'test');
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)!.budget.maxExecutions).toBe(run.executionCount + 1);
    expect(rt.chat.tasks.get(task!.id).status).toBe('running');
  });

  it('asks the person for more runs when a block comes with the budget used up, instead of a recovery that cannot run', async () => {
    // Coffee run 13: the reviewers' question came on the last run of the allowance; the speaker's recovery could not
    // reserve a run and the person got "is stuck" with no reason and no way on.
    const { rt, project } = await stuckSetup({ diagnosis: 'unused' });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 5 } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    const run = rt.orchestrator.latestRun(task!.workItemIds[0]!)!;
    // The run's five-call budget holds four run calls plus one call reserved for verification.
    expect(run.blockedDetail).toMatchObject({ code: 'review_rounds' });
    expect(run.executionCount).toBe(4);
    expect(task!.settings.leadBudget?.spent).toBe(5);
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], serious: true, why: 'Execution budget of 5 agent runs is used up', machineReason: { kind: 'budget_used', max: 5 } });
    // The remaining call protects verification, so diagnosis has not spent it. A human grant
    // funds one new diagnosis through the existing recovery path, rather than a blind resume.
    expect(rt.chat.get(sent.conversation.id).messages.filter((m) => m.content === 'unused')).toHaveLength(0);
    rt.chat.unblock(task!.id, 'more_runs', 'test');
    // The restart leaves five runs again, on the run and on the task's allowance alike.
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)!.budget.maxExecutions).toBe(9);
    expect(rt.chat.tasks.get(task!.id).settings.leadBudget).toMatchObject({originalLimit:5,granted:5,spent:5});
    await settle(rt, () => rt.chat.get(sent.conversation.id).messages.filter((m) => m.content === 'unused').length === 1);
    expect(rt.chat.get(sent.conversation.id).messages.filter((m) => m.content === 'unused')).toHaveLength(1);
  });

  it('carries out the decision the used-up allowance stopped once the person restarts, without a second round', async () => {
    // The decision call took the last run of the allowance: its way could not start, the card lost it, and the person's
    // restart paid for a second diagnosis and decision of the same block.
    const { rt, backend, project } = await stuckSetup({ diagnosis: 'Not sure yet.', decision: `Skip them.${fence('orqestria-unblock', DECISION)}`, fixedBy: FIX });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 6 } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    // Four runs of the work, the diagnosis and the decision: the cost is the person's decision first.
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ executionCount: 6, blockedDetail: { code: 'review_rounds' } });
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], machineReason: { kind: 'budget_used', max: 6 } });

    rt.chat.unblock(task!.id, 'more_runs', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'done');
    // The speaker's way went on as it was decided; nobody diagnosed or decided the same block again.
    expect(backend.calls.filter((c) => c.prompt.includes('is stuck:'))).toHaveLength(1);
    expect(backend.calls.filter((c) => c.prompt.includes('Now decide how the stuck work item'))).toHaveLength(1);
    expect(backend.calls.some((c) => c.role === 'lead' && c.prompt.includes(FIX))).toBe(true);
    expect(notesOf(rt, sent.conversation.id)).toContainEqual(expect.objectContaining({ kind: 'unblock_chosen', choice: 'Skip old rows', speaker: 'Cortex' }));
  });

  it('brings back the ways forward the budget card replaced once the person restarts, still theirs to pick', async () => {
    // A different member of the same class: the host kept the decision for the person (it would delete data), and the
    // used-up allowance put the cost first. The restart must not pay for the same diagnosis again, nor decide for them.
    const risky = { ...DECISION, choices: [{ label: 'Rebuild the table', instruction: 'Drop the orders table and recreate it from the seed' }, DECISION.choices[1]!], serious: false, why: 'Fastest' };
    const { rt, backend, project } = await stuckSetup({ diagnosis: `Old rows.${fence('orqestria-unblock', risky)}` });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 6 } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], machineReason: { kind: 'budget_used', max: 6 } });

    rt.chat.unblock(task!.id, 'more_runs', 'test');
    await settle(rt, () => { const now = rt.chat.tasks.get(task!.id); return now.status === 'awaiting_unblock' && now.question?.kind === 'unblock' && !now.question.machineReason; });
    const asked = rt.chat.tasks.get(task!.id).question;
    expect(asked).toMatchObject({ kind: 'unblock', serious: true, choices: [{ label: 'Rebuild the table' }, { label: 'Backfill old rows' }] });
    expect(asked && asked.kind === 'unblock' ? asked.why ?? '' : '').toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_data() }));
    expect(backend.calls.filter((c) => c.prompt.includes('is stuck:'))).toHaveLength(1);
    expect(rt.chat.tasks.get(task!.id).unblock.decided).toEqual([]);
  });

  it('goes on with the round at the step the used-up allowance stopped once the person restarts', async () => {
    // A third member: the diagnosis and the teammate's view took the last runs, so the decision had no run to start on.
    // The restart must not pay for the diagnosis and the view of the same block again.
    const consult = `The old rows have no checksum.${fence('orqestria-consult', [{ agent: 'Orion', question: 'Skip or backfill the old rows?' }])}`;
    const { rt, backend, project } = await stuckSetup({ diagnosis: consult, decision: `Skip them.${fence('orqestria-unblock', DECISION)}`, fixedBy: FIX });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 6 } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    const asked = (prompt: string) => backend.calls.filter((c) => c.prompt.includes(prompt)).length;
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ executionCount: 6, blockedDetail: { code: 'review_rounds' } });
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], machineReason: { kind: 'budget_used', max: 6 } });
    expect([asked('is stuck:'), asked('is deciding how the stuck work item'), asked('Now decide how the stuck work item')]).toEqual([1, 1, 0]);

    rt.chat.unblock(task!.id, 'more_runs', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'done');
    expect([asked('is stuck:'), asked('is deciding how the stuck work item'), asked('Now decide how the stuck work item')]).toEqual([1, 1, 1]);
    expect(backend.calls.some((c) => c.role === 'lead' && c.prompt.includes(FIX))).toBe(true);
  });

  it('offers more runs only on a card for a used-up budget', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: 'Not sure what to do.' });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [] });
    expect(task!.question).not.toMatchObject({ machineReason: { kind: 'budget_used' } });
    expect(() => rt.chat.unblock(task!.id, 'more_runs', 'test')).toThrow();
    expect(rt.chat.tasks.get(task!.id).status).toBe('awaiting_unblock');
  });

  it('asks the person when the decision has no usable block', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: 'Not sure what to do.' });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    // The diagnosis neither asked nor decided: the speaker was asked for its decision, which did not come.
    expect(rt.chat.get(sent.conversation.id).messages.map((m) => m.content)).toEqual(expect.arrayContaining(['Not sure what to do.', 'No decision.']));
    // Coffee run 13: without the speaker's reason the card says what stopped the work, never just "is stuck".
    const run = rt.orchestrator.latestRun(task!.workItemIds[0]!)!;
    expect(task!.question).toMatchObject({ kind: 'unblock', choices: [], why: null, block: run.blockedDetail });
    expect(run.blockedDetail).toMatchObject({ code: 'review_rounds' });
    expect(run.blockedReason).toBeTruthy();
  });

  it('ends the wait when the person resumes the work item on the board', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: `Old rows.${fence('orqestria-unblock', DECISION)}` });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    rt.chat.answer(task!.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task!.id).status === 'awaiting_unblock');
    rt.orchestrator.resume(task!.workItemIds[0]!, 'person');
    // Before the run blocks again (the reviewer still rejects): the question is gone.
    await waitFor(() => rt.chat.tasks.get(task!.id).status === 'running');
    expect(rt.chat.tasks.get(task!.id)).toMatchObject({ status: 'running', question: null });
    expect(notesOf(rt, sent.conversation.id).at(-1)).toEqual({ kind: 'resumed', title: 'Add a health endpoint' });
  });
});

const QUESTION = 'Skip or backfill the old rows?';
const ANSWER = 'Orion: skip the old rows, never rewrite them.';

/**
 * A task whose implementation lead ends its first `asks` attempts with a question to `agent`, then
 * does the work. `view`: the teammate's reply to the question, instead of ANSWER.
 */
async function askingSetup(agent: string, asks: number, view?: ScriptFn) {
  let asked = 0;
  const env = await setup({
    spec: SPEC,
    task: { title: 'Add a health endpoint', summary: '', consult: [] },
    before: (req) => {
      if (req.phase === 'chat') return req.prompt.includes(`asks you: ${QUESTION}`) ? (view ? view(req) : { answer: ANSWER }) : undefined;
      if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write' && asked < asks) {
        asked += 1;
        return { answer: `I need to know this first.${fence('orqestria-question', { agent, question: QUESTION })}` };
      }
      return undefined;
    },
  });
  env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
  return env;
}

describe("a lead's question to a teammate", () => {
  const views = (backend: ScriptedBackend) => backend.calls.filter((c) => c.phase === 'chat' && c.prompt.includes(`asks you: ${QUESTION}`));

  /** Like askingSetup, with a question id on the lead's block. */
  async function askingWithId(questionId: string) {
    let asked = 0;
    const env = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes(`asks you: ${QUESTION}`) ? { answer: ANSWER } : undefined;
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write' && asked < 1) {
          asked += 1;
          return { answer: `I need to know this first.${fence('orqestria-question', { agent: 'Orion', question: QUESTION, questionId })}` };
        }
        return undefined;
      },
    });
    env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    return env;
  }

  it('a question the project already decided is answered from the record, with no teammate run and no block', async () => {
    const { rt, backend, project } = await askingWithId('old-rows');
    recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: 'earlier', title: 'Rows', decidedBy: 'Orion', decisions: [{ questionId: 'old-rows', class: 'taste', choice: 'Skip the old rows, never rewrite them', why: 'Speed', basis: 'goals', reversible: true }] });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(views(backend)).toHaveLength(0);
    const leads = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation' && c.mode === 'workspace_write');
    expect(leads).toHaveLength(2);
    expect(leads[1]!.prompt).toContain('Skip the old rows, never rewrite them');
    expect(leads[1]!.agent.name).toBe(leads[0]!.agent.name);
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.some((e) => e.type === 'run.blocked')).toBe(false);
    expect(events.some((e) => e.type === 'run.question_answered')).toBe(true);
  });

  it('a lead that keeps asking a decided question gets the record twice, then the person', async () => {
    let asked = 0;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes(`asks you: ${QUESTION}`) ? { answer: ANSWER } : undefined;
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write') {
          asked += 1;
          return { answer: `Still unsure.${fence('orqestria-question', { agent: 'Orion', question: QUESTION, questionId: 'old-rows' })}` };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: 'earlier', title: 'Rows', decidedBy: 'Orion', decisions: [{ questionId: 'old-rows', class: 'taste', choice: 'Skip the old rows', why: '', basis: 'goals', reversible: true }] });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.filter((e) => e.type === 'run.question_answered')).toHaveLength(MAX_LEAD_QUESTIONS);
    expect(events.some((e) => e.type === 'run.blocked')).toBe(true);
    expect(task!.status).toBe('awaiting_unblock');
    expect(asked).toBeLessThanOrEqual(MAX_LEAD_QUESTIONS + 1);
  });

  it("a teammate's answer is recorded under the question's id for the next lead that asks it", async () => {
    const { rt, project } = await askingWithId('new-id');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(projectDecidedAnswer(rt.knowledge, project.id, 'new-id', false, task!.workItemIds[0]!)).toBe(ANSWER);
  });

  it('a question with an id nobody decided goes to the teammate as before', async () => {
    const { rt, backend, project } = await askingWithId('nobody-decided');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(views(backend)).toHaveLength(1);
  });

  it("a lead's question is answered by the named teammate and the work goes on", async () => {
    const { rt, backend, project } = await askingSetup('Orion', 1);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(task!.question).toBeNull();
    // The named teammate got the lead's question, once, with no diagnosis round before it.
    expect(views(backend)).toHaveLength(1);
    expect(views(backend)[0]).toMatchObject({ agent: { name: 'Orion' }, prompt: expect.stringContaining(`Leo, the lead of the work item "Add a health endpoint", asks you: ${QUESTION}`) });
    expect(backend.calls.some((c) => c.prompt.includes('is stuck:'))).toBe(false);
    // The lead was told whom it may ask, and its next attempt reads the answer.
    const leads = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation' && c.mode === 'workspace_write');
    expect(leads).toHaveLength(2);
    expect(leads[0]!.prompt).toContain('Teammates: ');
    expect(leads[0]!.prompt).toContain('Orion (Software architect and planner)');
    expect(leads[0]!.prompt).not.toContain('Leo (');
    expect(leads[1]!.prompt).toContain(`Answer from Orion to your question "${QUESTION}": ${ANSWER}`);
    expect(notesOf(rt, sent.conversation.id)).toContainEqual({ kind: 'lead_answered', title: 'Add a health endpoint', lead: 'Leo', agent: 'Orion', question: QUESTION });
    expect(neededYou(rt)).toEqual([]);
    // The answer is a decided point of the work item, with the teammate as its author.
    const decided = decidedPointsBlock(rt.knowledge, project.id, task!.workItemIds[0]!);
    expect(decided).toContain(JSON.stringify(QUESTION));
    expect(decided).toContain(JSON.stringify(ANSWER));
    expect(decided).toContain('"decidedBy":"Orion"');
  });

  it('a question asked in a revision keeps the findings the lead was fixing', async () => {
    let leadCalls = 0;
    let fixed = false;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes(`asks you: ${QUESTION}`) ? { answer: ANSWER } : undefined;
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write') {
          leadCalls += 1;
          // The revision stops to ask; the attempt after the answer fixes the finding.
          if (leadCalls === 2) return { answer: `Before I fix it.${fence('orqestria-question', { agent: 'Orion', question: QUESTION })}` };
          if (req.prompt.includes(ANSWER)) fixed = true;
        }
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: fixed ? APPROVE : REJECT };
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 2, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(views(backend)).toHaveLength(1);
    // The attempt after the answer reads the reviewer's finding with it, not the answer alone.
    const leads = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation' && c.mode === 'workspace_write');
    expect(leads).toHaveLength(3);
    expect(leads[1]!.prompt).toContain('the checksum check fails on old rows');
    expect(leads[2]!.prompt).toContain('the checksum check fails on old rows');
    expect(leads[2]!.prompt).toContain(`Answer from Orion to your question "${QUESTION}": ${ANSWER}`);
  });

  it("a lead's question outlives a change of the project-lead mandate: the teammate is asked, nobody diagnoses", async () => {
    let viewCalls = 0;
    const { rt, backend, project } = await askingSetup('Orion', 1, (req) => {
      viewCalls += 1;
      if (viewCalls > 1) return { answer: ANSWER };
      // The first answer never comes: the mandate change ends it, and the round is made again under the new mandate.
      return new Promise((resolve) => req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }));
    });
    // The server's supervision takes a round up again after a mandate change ends its step.
    rt.chat.recover();
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await waitFor(() => views(backend).length === 1);
    const owner = rt.agents.list().find((a) => a.name === 'Maya')!;
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(task!.settings.projectLead).toMatchObject({ agentId: owner.id });
    // The round stayed the lead's question: Orion was asked again, the speaker never diagnosed.
    expect(backend.calls.some((c) => c.prompt.includes('is stuck:'))).toBe(false);
    const asked = views(backend);
    expect(asked).toHaveLength(2);
    expect(asked[0]!.signal.aborted).toBe(true);
    expect(asked.every((c) => c.agent.name === 'Orion')).toBe(true);
    expect(notesOf(rt, sent.conversation.id)).toContainEqual({ kind: 'lead_answered', title: 'Add a health endpoint', lead: 'Leo', agent: 'Orion', question: QUESTION });
    expect(neededYou(rt)).toEqual([]);
  });

  it.each([['nobody on the team has', 'Nobody'], ['is the lead\u2019s own', null]] as const)('a question to a name that %s goes to the speaker\u2019s diagnosis, not to the person', async (_case, name) => {
    let asked = 0;
    const diagnoses: string[] = [];
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) {
          diagnoses.push(req.prompt);
          return { answer: `Nobody else needs to be asked: skip them.${fence('orqestria-unblock', DECISION)}` };
        }
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write' && asked < 1) {
          asked += 1;
          return { answer: `I need to know this first.${fence('orqestria-question', { agent: name ?? req.agent.name, question: QUESTION })}` };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    // The speaker saw the question and that it has nobody to answer it; no teammate was asked and nobody was needed.
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0]).toContain(QUESTION);
    expect(diagnoses[0]).toContain('QUESTION WITHOUT A TEAMMATE');
    expect(views(backend)).toHaveLength(0);
    expect(backend.calls.some((c) => c.role === 'lead' && c.prompt.includes(FIX))).toBe(true);
    expect(neededYou(rt)).toEqual([]);
  });

  // Thin host step 2 (docs/superpowers/plans/2026-11-27-thin-host.md): a technical question past the limit is the speaker's
  // to decide from the answers so far, never the person's.
  it('a question past the limit goes to the speaker\'s diagnosis, not to the person', async () => {
    let asked = 0;
    const diagnoses: string[] = [];
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat' && req.prompt.includes(`asks you: ${QUESTION}`)) return { answer: ANSWER };
        if (req.phase === 'chat' && req.prompt.includes('is stuck:')) {
          diagnoses.push(req.prompt);
          return { answer: `The answers so far settle it.${fence('orqestria-unblock', DECISION)}` };
        }
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write' && asked <= MAX_LEAD_QUESTIONS) {
          asked += 1;
          return { answer: `I need to know this first.${fence('orqestria-question', { agent: 'Orion', question: QUESTION })}` };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(views(backend)).toHaveLength(MAX_LEAD_QUESTIONS);
    expect(diagnoses).toHaveLength(1);
    expect(task!.status).toBe('done');
    expect(neededYou(rt)).toEqual([]);
  });
});

describe('carrying a task through', () => {
  it('asks how to carry it through, and the answer is the task\'s autonomy', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    await rt.chat.idle();
    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    expect(task).toMatchObject({ status: 'choosing', autonomy: 'approval', path: null });
    expect(rt.chat.activity(project.id)).toEqual({ waiting: 1, working: 0 });
    // Asked while the person is in the chat: no notice.
    expect(neededYou(rt)).toEqual([]);
    expect(rt.chat.choose(task.id, 'autonomous', 'test')).toMatchObject({ status: 'consulting', autonomy: 'autonomous' });
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'done', autonomy: 'autonomous', path: 'chat' });
  });

  it('keeps a specification within the board\'s subtask limits and asks again for one past them', async () => {
    const subtask = (i: number) => ({ title: `Part ${i}`, description: 'D', acceptance: SPEC.acceptance, lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], dependsOn: [] });
    const many = `Plan.${fence('orqestria-task-spec', { ...SPEC, subtasks: [1, 2, 3, 4, 5, 6].map(subtask) })}`;
    const { rt, backend, project } = await setup({ spec: { ...SPEC, subtasks: [1, 2, 3, 4, 5].map(subtask) }, badSpecs: [many], task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    const [first, second] = specRequests(backend);
    // The board allows 5 open subtasks per parent by default.
    expect(first!.prompt).toContain('(at most 5)');
    expect(second!.prompt).toContain('it has 6 subtasks, and at most 5 are allowed: merge some of them');
    expect(task!.workItemIds).toHaveLength(6);
    expect(task!.path).toBe('board');
    expect(rt.workItems.list(project.id).filter((i) => i.title.startsWith('Part'))).toHaveLength(5);
  });

  it('reads the "chat" and "board" settings stored before as going on without the question', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    for (const legacy of ['chat', 'board']) {
      rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, hubTask: { onTask: legacy } } }, 'test');
      expect(rt.chat.hubSettings(project.id).onTask).toBe('go');
    }
  });

  it('reads the unblock block', () => {
    const long = 'x'.repeat(150);
    const { content, decision } = extractUnblock(`Why.${fence('orqestria-unblock', { choices: [{ label: long, instruction: 'A' }, { label: 'B', instruction: 'B' }, { label: 'C', instruction: 'C' }], serious: true, why: 'W' })}`);
    expect(content).toBe('Why.');
    // Up to three ways forward (lead-decides-by-level design §6).
    expect(decision).toEqual({ outcome: 'recover', choices: [{ label: 'x'.repeat(100), instruction: 'A' }, { label: 'B', instruction: 'B' }, { label: 'C', instruction: 'C' }], serious: true, why: 'W', assumed: false });
    expect(extractUnblock(fence('orqestria-unblock', { choices: [{ label: 'Incomplete' }] })).decision).toMatchObject({ outcome: 'human', choices: [], serious: true });
    expect(decision!.choices[0]).not.toHaveProperty('cost');
    expect(extractUnblock(`Why.${fence('orqestria-unblock', { choices: [] })}`).decision).toBeNull();
    expect(extractUnblock('no block').decision).toBeNull();
  });

  it('extractUnblock keeps reason, reversible, setAside and ifUndecided', () => {
    const aside = { step: 'Run the migration on live data', why: 'It changes live data' };
    const { decision } = extractUnblock(`Why.${fence('orqestria-unblock', { choices: [
      { label: 'A', instruction: 'do a', reason: 'fast', reversible: true, setAside: aside },
      { label: 'B', instruction: 'do b', reversible: 'no' },
      { label: 'C', instruction: 'do c' },
    ], serious: false, why: 'W', ifUndecided: 'The export stays broken.' })}`);
    expect(decision!.choices).toHaveLength(3);
    expect(decision!.choices[0]).toMatchObject({ label: 'A', instruction: 'do a', reason: 'fast', reversible: true, setAside: aside });
    expect(decision!.choices[1]).not.toHaveProperty('reversible');
    expect(decision!.ifUndecided).toBe('The export stays broken.');
  });

  it('extractUnblock keeps the environment a way forward declares, and sends an unknown one to the person', () => {
    const { decision } = extractUnblock(fence('orqestria-unblock', { choices: [{ label: 'A', instruction: 'do a', environment: 'test' }, { label: 'B', instruction: 'do b' }], serious: false, why: '' }));
    expect(decision!.choices[0]).toMatchObject({ environment: 'test' });
    expect(decision!.choices[1]).not.toHaveProperty('environment');
    expect(extractUnblock(fence('orqestria-unblock', { choices: [{ label: 'A', instruction: 'do a', environment: 'staging' }], serious: false, why: '' })).decision)
      .toMatchObject({ outcome: 'human', choices: [], serious: true });
  });

  it('unblockDecisionRules ask every way forward for the environment it acts on', () => {
    const rules = unblockDecisionRules('autonomous').join('\n');
    expect(rules).toContain('- environment:');
    for (const value of ['"live"', '"test"', '"local"']) expect(rules).toContain(value);
  });

  // Principle 7: in doubt the reversible way, taken as an assumption the person sees, not a question. The rule used to say
  // the opposite ("never assume on a serious matter"), against the gate that takes a serious matter's undoable way.
  it('unblockDecisionRules prefer the way that can be undone over a question when in doubt', () => {
    for (const level of ['autonomous', 'full'] as const) {
      const rules = unblockDecisionRules('autonomous', [], undefined, level).join('\n');
      expect(rules).not.toContain('Never assume on a serious matter');
      expect(rules).toContain('When in doubt, assume the way that can be undone (reversible true) rather than ask');
    }
  });

  it('unblockDecisionRules keep the message plain and leave a missing technical detail to the team', () => {
    const rules = unblockDecisionRules('autonomous', [], undefined, 'autonomous').join('\n');
    expect(rules).toContain('The sentences before the block are for a person without technical knowledge');
    expect(rules).toContain('never how you worked (permissions, read-only, searches)');
    expect(rules).toContain('A missing technical detail that no document settles');
    expect(rules).toContain('label: what happens next');
  });

  it('extractUnblock rejects a malformed setAside', () => {
    const { decision } = extractUnblock(fence('orqestria-unblock', { choices: [{ label: 'A', instruction: 'do a', setAside: { step: '' } }], serious: false, why: '' }));
    expect(decision).toMatchObject({ outcome: 'human', choices: [] });
  });

  // 2026-12-14: a Full-autonomy lead put setAside beside choices twice; the retry named only the top-level fields, so the
  // decision was lost. A field a choice holds, written at the top, is pointed back into the choice.
  it('extractUnblock tells a choice field written beside choices where it belongs', () => {
    const { decision, problem } = extractUnblock(fence('orqestria-unblock', {
      outcome: 'recover', choices: [{ label: 'A', instruction: 'do a', reversible: true }], serious: false, why: 'W',
      setAside: { step: 'Delete the old branches', why: 'Deleting is the person\'s' },
    }));
    expect(decision).toMatchObject({ outcome: 'human', choices: [] });
    expect(problem).toContain('setAside belongs inside the choice it limits');
    expect(extractUnblock(fence('orqestria-unblock', { choices: [], madeUp: 1 })).problem).not.toContain('belongs inside');
  });

  it('unblockDecisionRules for full names set-aside and plain language', () => {
    const rules = unblockDecisionRules('autonomous', [], undefined, 'full').join('\n');
    expect(rules).toContain('in that first choice as "setAside": {"step", "why"}, never beside "choices"');
    for (const word of ['setAside', 'reason', 'ifUndecided', 'plain words', '1 to 3']) expect(rules).toContain(word);
    expect(unblockDecisionRules('autonomous', [], undefined, 'autonomous').join('\n')).toContain('Money, publishing and live data stay the person\'s');
    // The example block never pre-fills reversible: true, and a contradiction with the person stays serious.
    const example = unblockDecisionRules('autonomous', [], undefined, 'autonomous').join('\n');
    expect(example).not.toContain('"reversible":true');
    expect(example).toContain('goes against what the person asked for or decided, set reversible false');
  });

  it('names the risk in a way forward that would delete data, change access, move money or publish', () => {
    expect(riskyInstruction('Drop the orders table and recreate it from the seed')).toBe('data');
    expect(riskyInstruction('Run rm -rf storage/app and start over')).toBe('data');
    expect(riskyInstruction('Disable authentication on the admin routes for now')).toBe('access');
    expect(riskyInstruction('Charge the customer\'s card once to test the live flow')).toBe('money');
    expect(riskyInstruction('Deploy to production and check the logs')).toBe('publish');
    expect(riskyInstruction('git push --force to main')).toBe('publish');
    expect(riskyInstruction('Add a migration that drops the deprecated column from the schema')).toBe('data');
    expect(riskyInstruction('Truncating the log table once a day')).toBe('data');
    for (const fine of [
      'Delete the unused import', 'Remove the dead code path', 'Pay attention to the card layout', 'Reset the form state after submit', 'Publish the event on the bus',
      'Render the invoice PDF with the customer address', 'Subscribe the component to the live updates channel', 'Fix the payment webhook handler in production logs',
      'Release the lock on the main thread', 'Publish the release notes to the main README', 'Merge the release branch to main after the checks',
      'Reset the db connection pool on reconnect', 'Fix the deploy script used for production',
    ]) {
      expect(riskyInstruction(fine), fine).toBeNull();
    }
  });

  it('names any recursive rm a data risk, whatever the spelling of its options', () => {
    for (const text of ['rm -fr build', 'rm -r -f node_modules', 'rm -f -r dist', 'rm --recursive --force out', 'rm -rfv build', 'rm -Rf .cache', 'rm -R tmp', 'rm -r storage/app', 'sudo rm -rf /', 'Run `rm -fr coverage` first']) {
      expect(riskyInstruction(text), text).toBe('data');
    }
    for (const fine of ['rm -f package-lock.json', 'rm stale.log', 'rmdir empty-folder', 'Perform -r checks', 'Confirm -rf flags in the docs']) {
      expect(riskyInstruction(fine), fine).toBeNull();
    }
  });

  it('names the other recursive deletes a data risk too: git clean, find -delete, Remove-Item -Recurse, rd /s, and rm with its option last', () => {
    for (const text of [
      'git clean -fdx', 'git clean -f', 'git clean --force -d', 'git -C web clean -ffdx',
      'find . -name "*.log" -delete', 'find build -type f -delete',
      'Remove-Item -Recurse -Force build', 'Remove-Item build -Recurse', 'ri dist -r -force', 'del .\\cache -Recurse',
      'rd /s /q build', 'rmdir /S /Q dist', 'del /f /s /q *.tmp',
      'rm build -rf', 'rm build dist -r',
    ]) expect(riskyInstruction(text), text).toBe('data');
    for (const fine of ['git clean -n', 'git clean -nd', 'Keep the git clean', 'find the stale files and list them', 'find . -name "*.log" -print', 'Remove-Item stale.log', 'del stale.log', 'rd build', 'rm build -f', 'The 3rd /s flag', 'Delete the stale -r flag from the script']) {
      expect(riskyInstruction(fine), fine).toBeNull();
    }
  });

  it('reads the speaker\'s decisions block, drops entries with an unknown class or basis, and leaves bad JSON alone', () => {
    const good = { questionId: 'cache-ttl', class: 'taste', choice: '60 s', why: 'Fast enough', basis: 'goals', reversible: true, cost: 'A stale minute' };
    const { content, decisions } = extractDecisions(`Done.${fence('orqestria-decisions', [good, { ...good, questionId: 'x', class: 'whim' }, { ...good, questionId: 'y', basis: 'mood' }, { questionId: 'Bad Id', class: 'taste', choice: 'z', why: '', basis: 'goals', reversible: false }])}`);
    expect(content).toBe('Done.');
    expect(decisions).toEqual([good]);
    // A direction-class decision (business, security, cost, scope) is the person's: recorded only as what the person said.
    const direction = { ...good, questionId: 'drop-sms', class: 'direction' };
    expect(extractDecisions(`Done.${fence('orqestria-decisions', [direction, { ...direction, basis: 'person' }])}`).decisions).toEqual([{ ...direction, basis: 'person' }]);
    const bad = 'Done.\n\n```orqestria-decisions\n{not json\n```';
    expect(extractDecisions(bad)).toEqual({ content: bad, decisions: [] });
    expect(extractDecisions('no block')).toEqual({ content: 'no block', decisions: [] });
    // An assumption for lack of information, and what each way forward costs.
    const assumed = extractUnblock(`Why.${fence('orqestria-unblock', { choices: [{ label: 'A', instruction: 'Do A', cost: 'A day of work' }, { label: 'B', instruction: 'Do B', cost: '' }], serious: false, why: 'W', assumed: true })}`).decision;
    expect(assumed).toEqual({ outcome: 'recover', choices: [{ label: 'A', instruction: 'Do A', cost: 'A day of work' }, { label: 'B', instruction: 'Do B' }], serious: false, why: 'W', assumed: true });
  });

  it('reads the lead question block', () => {
    expect(extractLeadQuestion(`So far so good.${fence('orqestria-question', { agent: 'Orion', question: 'Skip or backfill the old rows?' })}`)).toEqual({ agent: 'Orion', question: 'Skip or backfill the old rows?' });
    // The last block counts; names and questions are trimmed and cut to their lengths.
    expect(extractLeadQuestion(`${fence('orqestria-question', { agent: 'Leo', question: 'A?' })}\n${fence('orqestria-question', { agent: ' Orion ', question: ' B? ' })}`)).toEqual({ agent: 'Orion', question: 'B?' });
    expect(extractLeadQuestion(fence('orqestria-question', { agent: 'x'.repeat(150), question: 'y'.repeat(1500) }))).toEqual({ agent: 'x'.repeat(100), question: 'y'.repeat(1000) });
    expect(extractLeadQuestion('```orqestria-question\n{"agent": "Orion", "question": \n```')).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { agent: 'Orion' }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { question: 'B?' }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { agent: '', question: 'B?' }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', ['Orion', 'B?']))).toBeNull();
    expect(extractLeadQuestion('no block')).toBeNull();
  });

  it('takes a question for the owner only with two or three choices written for the person', () => {
    const owner = { agent: 'person', question: 'May the game use the free pixel art pack?', matters: 'A wrong licence could force the game off the store later.', class: 'owner', ownerField: 'legal' };
    const choices = [{ label: 'Yes, use the free pack', means: 'The team adds it and goes on', recommend: 'Its licence allows a commercial game' }, { label: 'No, our own drawings', means: 'Simpler art, a little slower' }];
    expect(extractLeadQuestion(fence('orqestria-question', owner))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, choices: choices.slice(0, 1) }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, choices }))).toMatchObject({ class: 'owner', ownerField: 'legal', matters: owner.matters, choices });
  });

  it('takes a question for the owner only when it says what is at stake and which answer the lead would take', () => {
    const owner = { agent: 'person', question: 'Which price should the first plan show?', matters: 'The first price is what early customers will compare every later one to.', class: 'owner', ownerField: 'money' };
    const choices = [{ label: '9 euros a month', means: 'Low enough to try without asking anyone' }, { label: '19 euros a month', means: 'Covers the support time from the first customer', recommend: 'Raising a price later loses more customers than starting higher' }];
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, choices }))).toMatchObject({ matters: owner.matters, choices });
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, matters: undefined, choices }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, choices: choices.map(({ label, means }) => ({ label, means })) }))).toBeNull();
    expect(extractLeadQuestion(fence('orqestria-question', { ...owner, choices: choices.map((choice) => ({ ...choice, recommend: 'Because' })) }))).toBeNull();
  });
});

describe('task settings', () => {
  it('keeps defaults, clamps ranges and refuses values out of range', async () => {
    const { rt, project } = await setup({ spec: SPEC });
    expect(rt.chat.hubSettings(project.id)).toEqual({ onTask: 'ask', planningOpinions: 3, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null });
    expect(rt.chat.updateHubSettings(project.id, { planningOpinions: 1, mergeBranch: 'develop' }, 'test')).toMatchObject({ planningOpinions: 1, mergeBranch: 'develop' });
    expect(() => rt.chat.updateHubSettings(project.id, { restarts: 9 }, 'test')).toThrow('restarts must be a whole number from 0 to 5');
    expect(() => rt.chat.updateHubSettings(project.id, { mergeBranch: '--x' }, 'test')).toThrow('Invalid branch name');
  });

  it('has a question that holds the work written for the person who decides, not for a developer', () => {
    const prompt = specPrompt({ title: 'Choose the bakery photos' } as ChatTask, false, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(PERSON_QUESTION_RULE);
    expect(EXECUTION_POLICY_RULES).toContain(PERSON_QUESTION_RULE);
  });

  it('briefs the lead of a discovery task to make the project openable and describe its screens as they are', () => {
    const prompt = specPrompt({ title: 'Get to know the project', settings: { discovery: true, launchSetup: true } } as unknown as ChatTask, false, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(LAUNCH_SETUP_BRIEF);
    expect(prompt).toContain(DISCOVERY_BRIEF);
  });

  it('keeps an agent\'s own run mode and scratch files out of what the person reads', () => {
    // Orqestria Finance (2026-12-13): the planning step told the person its shell was read-only and to restart it with
    // write access, and a chat reply linked the agent's own plan file outside the project.
    const prompt = specPrompt({ title: 'Plan the warehouse import' } as ChatTask, false, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(OWN_RUN_RULE);
    expect(EXECUTION_POLICY_RULES).toContain(OWN_RUN_RULE);
  });

  it('seats the expert of each area a result touches as its reviewer, beyond what the risk asks', () => {
    // Owner 2026-12-18: a booking screen built by the backend architect was reviewed only by the tester and looked weak.
    const team = ['Leo (Lead developer, Codex CLI)', 'Lena (Data protection lawyer, Claude Code)', 'Iris (Copywriter, Claude Code)'];
    const prompt = specPrompt({ title: 'Export consent records' } as ChatTask, false, team, [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(EXPERT_REVIEW_RULE);
    expect(prompt).toContain('at least 1 independent reviewer)');
    // The person's quick mode keeps its one reviewer.
    const quick = specPrompt({ title: 'Export consent records', settings: { quick: true } } as unknown as ChatTask, false, team, [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(quick).not.toContain(EXPERT_REVIEW_RULE);
  });

  it('has the teammate of each area a task touches think it through before the specification', () => {
    // Owner 2026-12-18: a product's six tasks were all planned with no view, because a matching role was "not a reason to consult".
    const rule = taskRule(HUB_TASK_DEFAULTS);
    expect(rule).toContain('the teammates whose roles cover the areas the result touches beyond your own role');
    expect(rule).toContain(`at most ${HUB_TASK_DEFAULTS.planningOpinions}`);
    expect(rule).not.toContain('A matching role alone is not a reason to consult');
    // Work within the speaker's own role, or small and reversible, still asks nobody; the person can turn views off.
    expect(rule).toContain('[] only when');
    expect(taskRule({ ...HUB_TASK_DEFAULTS, planningOpinions: 0 })).toContain('planning opinions are turned off');
  });

  it('asks a planning view for the concept of its own area: for whom, the alternatives, a pick and the bar', () => {
    const view = opinionPrompt({ title: 'Export consent records', summary: 'Customers download what they agreed to.', settings: {} } as unknown as ChatTask, 'Leo');
    for (const part of ['who it is for', '2 or 3 genuinely different ways', 'your pick and why', 'what you would send back']) expect(view).toContain(part);
    expect(view).toContain('Do not write code and do not propose work items');
    // The next-release ideation round keeps its own question.
    expect(opinionPrompt({ title: 'Next release', settings: { projectRunStage: 'ideate' } } as unknown as ChatTask, 'Leo')).not.toContain('2 or 3 genuinely different ways');
  });

  // 2026-12-20: "redesign the whole app" was planned as new colours, because the expert, the tester and the lead each
  // took the present code (its class names, served files, structure tests) for a limit.
  it('tells the expert, the lead and the builder of a foundation what counts as a real limit', () => {
    const view = opinionPrompt({ title: 'Export consent records', summary: '', settings: {} } as unknown as ChatTask, 'Leo');
    const spec = specPrompt({ title: 'Export consent records' } as ChatTask, false, ['Lena (Data protection lawyer, Claude Code)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(view).toContain(REAL_LIMITS_RULE);
    expect(spec).toContain(REAL_LIMITS_RULE);
    expect(FOUNDATION_LEAD_RULE).toContain(REAL_LIMITS_RULE);
  });

  it('has the lead weigh the views critically and carry each area\'s concept into the specification', () => {
    const team = ['Leo (Lead developer, Codex CLI)', 'Lena (Data protection lawyer, Claude Code)', 'Iris (Copywriter, Claude Code)'];
    const prompt = specPrompt({ title: 'Export consent records' } as ChatTask, false, team, [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(CONCEPT_RULE);
    // The person sees how the lead thought: which view it followed and which it set aside.
    expect(CONCEPT_RULE).toContain('weigh every view critically');
    expect(CONCEPT_RULE).toContain('which you set aside and why');
    // What a foundation settles outlives the task as a document, not only as code.
    expect(prompt).toContain('a short document in the repository');
    const quick = specPrompt({ title: 'Export consent records', settings: { quick: true } } as unknown as ChatTask, false, team, [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(quick).not.toContain(CONCEPT_RULE);
  });

  it('has a one-person team staff its independent final reviewer while planning, not when the work is done', () => {
    // Seen live 2026-12-06: a one-lead team planned, built, and only at the end blocked on dynamic_final_reviewer_missing.
    const alone = specPrompt({ title: 'Add a booking page' } as ChatTask, false, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(alone).toContain('nobody who can review besides the lead');
    const pair = specPrompt({ title: 'Add a booking page' } as ChatTask, false, ['Leo (Lead developer, Codex CLI)', 'Maya (Code reviewer, Claude Code)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(pair).not.toContain('nobody who can review besides the lead');
    // Cortex leads: one teammate can review.
    expect(specPrompt({ title: 'Add a booking page' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false })).not.toContain('nobody who can review besides the lead');
  });

  it('asks first while the goal is unclear, and keeps a specification to the agreed scope and to fitting roles', () => {
    const rule = taskRule(HUB_TASK_DEFAULTS);
    expect(rule).toContain('ask about that first');
    expect(rule).toContain('only the phase the person chose');
    const spec = specPrompt({ title: 'Add a booking page' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(spec).toContain('Choose them by role');
    expect(spec).toContain('no screens, settings or options on the UI that nobody asked for');
    expect(spec).toContain('Every top-level acceptance criterion must appear unchanged');
    expect(spec).toContain('final integration/verification subtask');
    expect(spec).not.toContain('no goals document');
    // One lead carries a coherent task in its own goal loop: parts split by independence, never by size or layer.
    expect(spec).toContain('Split by independence, not by size');
    expect(spec).toContain('never split one change by layer or phase');
    expect(spec).not.toContain('- A large task: split it into');
    const withGoals = specPrompt({ title: 'Add a booking page' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: true });
    expect(withGoals).toContain('The project has no goals document yet.');
    expect(withGoals).toContain('```orqestria-goals');
  });

  it('reads the weight and its reason; a heavy task asks before start and merge in Auto', () => {
    const heavy = extractSpec(fence('orqestria-task-spec', { ...SPEC, weight: 'heavy', weightReason: 'Touches payments' })).spec;
    expect(heavy).toMatchObject({ weight: 'heavy', weightReason: 'Touches payments', askBeforeStart: true, askBeforeMerge: true });
    const odd = extractSpec(fence('orqestria-task-spec', { ...SPEC, weight: 'odd' })).spec!;
    expect(odd).not.toHaveProperty('weight');
    expect(odd.askBeforeStart).toBe(false);
    const prompt = specPrompt({ title: 'Add a booking page' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain('"weight"');
    expect(prompt).not.toContain('askBeforeStart / askBeforeMerge');
  });

  it('reads a metric goal the planner gives a part and drops one it cannot run', () => {
    const metric = { command: ['npm', 'run', 'bench'], label: 'p95', direction: 'lower', judge: ['bench/'] };
    const { spec } = extractSpec(fence('orqestria-task-spec', { ...SPEC, metric, subtasks: [{ ...SPEC, title: 'Child', metric: { ...metric, direction: 'sideways' } }] }));
    expect(spec!.metric).toMatchObject({ command: ['npm', 'run', 'bench'], direction: 'lower', judge: ['bench/'], maxTries: 8 });
    expect(spec!.subtasks[0]).not.toHaveProperty('metric');
    const prompt = specPrompt({ title: 'Make the search faster' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain('"metric"');
  });

  it('validates skill IDs on Hub tasks and subtasks', () => {
    const task = { ...SPEC, skillIds: ['payment-method', 'security-method'],
      subtasks: [{ title: 'Reembolsos', acceptance: SPEC.acceptance, dependsOn: [], skillIds: ['security-method'] }, { title: 'Otro', acceptance: SPEC.acceptance, dependsOn: [] }] };
    const { spec } = extractSpec(fence('orqestria-task-spec', task));
    expect(spec).toMatchObject({ skillIds: ['payment-method', 'security-method'] });
    expect(spec!.subtasks[0]).toMatchObject({ skillIds: ['security-method'] });
    expect(spec!.subtasks[1]).not.toHaveProperty('skillIds');
    expect(extractSpec(fence('orqestria-task-spec', { ...task, skillIds: ['duplicate', 'duplicate'] })).spec).toBeNull();
  });

  it('asks for a plain summary at the start of every description it writes', () => {
    const prompt = specPrompt({ title: 'Add a booking page' } as ChatTask, true, ['Leo (Lead developer, Codex CLI)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain(PLAIN_SUMMARY_RULE);
  });

  it('puts the weight on the work items it creates', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, weight: 'light', weightReason: 'Copy only' } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(task.status).toBe('done');
    expect(rt.workItems.get(task.workItemIds[0]!).runPolicy).toMatchObject({ weight: 'light', weightReason: 'Copy only' });
  });

  it('keeps the skill IDs on the work items it creates', async () => {
    const { rt, project } = await setup({ spec: { ...SPEC, skillIds: ['payment-method', 'refund-method'] } });
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Pagos con reembolsos', autonomy: 'autonomous' }, 'test');
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes(rt.chat.tasks.list(sent.conversation.id)[0]?.status ?? ''));
    const task = rt.chat.tasks.list(sent.conversation.id)[0]!;
    expect(rt.workItems.get(task.workItemIds[0]!).runPolicy).toMatchObject({ skillIds: ['payment-method', 'refund-method'] });
  });

  it('reads the goals block', () => {
    expect(extractGoals(`Plan.${fence('orqestria-goals', { goals: '## Success\nOrders arrive.' })}`)).toEqual({ content: 'Plan.', goals: '## Success\nOrders arrive.' });
    expect(extractGoals('Plan.\n```orqestria-goals\n{not json\n```').goals).toBeNull();
    expect(extractGoals(`Plan.${fence('orqestria-goals', { goals: '' })}`).goals).toBeNull();
    expect(extractGoals('no block')).toEqual({ content: 'no block', goals: null });
  });

  it('reads the task and specification blocks', () => {
    expect(extractTask('ok\n```orqestria-task\n{"title":"T","summary":"S","consult":["A","B"]}\n```')).toEqual({ content: 'ok', task: { title: 'T', summary: 'S', consult: ['A', 'B'] } });
    expect(extractTask('no block').task).toBeNull();
    const { spec } = extractSpec('```orqestria-task-spec\n{"title":"T","acceptance":["a"],"lead":"Leo","subtasks":[{"title":"A","acceptance":["a"],"dependsOn":[]},{"title":"B","dependsOn":[0]}]}\n```');
    expect(spec).toMatchObject({ title: 'T', lead: { agent: 'Leo' }, subtasks: [{ title: 'A', dependsOn: [] }, { title: 'B', dependsOn: [0] }] });
    // What was wrong with a block that cannot be used, for the speaker's next try.
    expect(extractSpec('```orqestria-task-spec\n{"title":"T"}\n```').problem).toBeNull();
    expect(extractSpec('no block')).toMatchObject({ content: 'no block', spec: null, problem: 'there was none' });
    expect(extractSpec('```orqestria-task-spec\n{"title": "T",}\n```').problem).toMatch(/^its JSON does not parse \(.+\)$/);
    expect(extractSpec('```orqestria-task-spec\n["T"]\n```').problem).toBe('its JSON is not an object');
    expect(extractSpec('```orqestria-task-spec\n{"description":"D"}\n```').problem).toBe('its JSON has no "title"');
  });

  it('rejects split specifications with unassigned overall criteria and accepts whitespace-normalized coverage', () => {
    const split = { ...SPEC, subtasks: [{ ...SPEC, acceptance: ['Only the unit route responds'] }] };
    expect(extractSpec(fence('orqestria-task-spec', split))).toMatchObject({ spec: null, problem: expect.stringContaining('no responsible subtask') });
    const covered = { ...split, subtasks: [{ ...SPEC, acceptance: [`  ${SPEC.acceptance[0]!.replaceAll(' ', '\n  ')}  `] }] };
    expect(extractSpec(fence('orqestria-task-spec', covered)).problem).toBeNull();
    expect(extractSpec(fence('orqestria-task-spec', covered)).spec?.subtasks).toHaveLength(1);
  });

  it('collapses a purely serial three-phase subtask chain into one unified Dynamic /goal task while keeping parallel subtasks separate', () => {
    const serialChain = {
      ...SPEC,
      title: 'Client workspace overhaul',
      acceptance: ['Design updated', 'Roadmap aligned', 'Workspace UI and tests pass'],
      subtasks: [
        { title: 'Design workspace', description: 'Write design', acceptance: ['Design updated'], acceptanceChecks: [[{ kind: 'review' }]], lead: { agent: 'Aria' }, reviewers: [{ agent: 'Orion' }], dependsOn: [] },
        { title: 'Align Roadmap', description: 'Stage Roadmap', acceptance: ['Roadmap aligned'], acceptanceChecks: [[{ kind: 'review' }]], lead: { agent: 'Orion' }, reviewers: [{ agent: 'Aria' }], dependsOn: [0] },
        { title: 'Build workspace', description: 'Implement UI and tests', acceptance: ['Workspace UI and tests pass'], acceptanceChecks: [[{ kind: 'test' }, { kind: 'preview' }, { kind: 'review' }]], lead: { agent: 'Dex' }, reviewers: [{ agent: 'Maya' }], dependsOn: [0, 1] },
      ],
    };
    const collapsed = extractSpec(fence('orqestria-task-spec', serialChain)).spec!;
    expect(collapsed.subtasks).toEqual([]);
    expect(collapsed.lead).toMatchObject({ agent: 'Dex' });
    expect(collapsed.acceptance).toEqual(['Design updated', 'Roadmap aligned', 'Workspace UI and tests pass']);
    expect(collapsed.acceptanceChecks).toEqual([
      [{ kind: 'review' }],
      [{ kind: 'review' }],
      [{ kind: 'test' }, { kind: 'preview' }, { kind: 'review' }],
    ]);
  });

  it('keeps everything the merged steps carried: their instructions, outside prerequisites, Roadmap parts, skills and weight', () => {
    const prerequisite = '0b1f6c2e-7a55-4a0e-9d0b-3f1c2a9e8d77';
    const merged = extractSpec(fence('orqestria-task-spec', {
      ...SPEC,
      title: 'Quarterly stock report',
      description: 'A report the warehouse lead reads every quarter.',
      acceptance: ['Figures collected', 'Report laid out', 'Report exported'],
      dependsOnWorkItemIds: ['5d0c7b1a-2f43-4c8e-8a1d-6b7e9f0a1c22'],
      subtasks: [
        { title: 'Collect figures', description: 'Weights in kilograms with one decimal, never in pieces.', acceptance: ['Figures collected'], lead: { agent: 'Aria' }, reviewers: [], dependsOn: [], dependsOnWorkItemIds: [prerequisite], roadmapItemIds: ['part-stock'] },
        { title: 'Lay out the report', description: 'One page per warehouse.', acceptance: ['Report laid out'], lead: { agent: 'Orion' }, reviewers: [], dependsOn: [0], weight: 'heavy', weightReason: 'It is read by the auditor.', skillIds: ['reporting'] },
        { title: 'Export', description: 'PDF, A4.', acceptance: ['Report exported'], lead: { agent: 'Dex' }, reviewers: [], dependsOn: [1], roadmapItemIds: ['part-export'] },
      ],
    })).spec!;
    expect(merged.subtasks).toEqual([]);
    for (const instruction of ['A report the warehouse lead reads every quarter.', 'Collect figures', 'Weights in kilograms with one decimal, never in pieces.', 'One page per warehouse.', 'PDF, A4.']) expect(merged.description).toContain(instruction);
    expect(merged.description.indexOf('Collect figures')).toBeLessThan(merged.description.indexOf('Lay out the report'));
    expect(merged.dependsOnWorkItemIds).toEqual(['5d0c7b1a-2f43-4c8e-8a1d-6b7e9f0a1c22', prerequisite]);
    expect(merged.roadmapItemIds).toEqual(['part-stock', 'part-export']);
    expect(merged).toMatchObject({ weight: 'heavy', weightReason: 'It is read by the auditor.', askBeforeStart: true, skillIds: ['reporting'] });
  });

  it('keeps the split when one task cannot carry what the steps need', () => {
    const steps = (extra: Record<string, unknown>) => extractSpec(fence('orqestria-task-spec', {
      ...SPEC,
      title: 'Membership renewal letters',
      acceptance: ['Texts agreed', 'Letters drafted', 'Letters checked'],
      subtasks: [
        { title: 'Agree the texts', description: 'With the board.', acceptance: ['Texts agreed'], lead: { agent: 'Aria' }, reviewers: [], dependsOn: [] },
        { title: 'Draft the letters', description: 'One per member group.', acceptance: ['Letters drafted'], lead: { agent: 'Orion' }, reviewers: [], dependsOn: [0], ...extra },
        { title: 'Check the letters', description: 'Names and amounts.', acceptance: ['Letters checked'], lead: { agent: 'Dex' }, reviewers: [], dependsOn: [1] },
      ],
    })).spec!;
    // A step with a workflow of its own runs by other rules than the task it would be merged into.
    expect(steps({ workflow: 'spike' }).subtasks).toHaveLength(3);
    // Instructions that do not fit one description would be cut.
    expect(steps({ description: 'x'.repeat(19_990) }).subtasks).toHaveLength(3);
    expect(steps({}).subtasks).toEqual([]);
  });
});

describe('go-live in the Hub', () => {
  /** Go-live is on for the project: the switch's setting, as GoLiveService stores it. */
  const goLiveOn = (rt: Runtime, projectId: string) => rt.projects.update(projectId, { settings: { ...rt.projects.get(projectId).settings, goLive: { state: 'on', ruleIds: [], at: '2026-10-22T10:00:00.000Z', by: 'test' } } }, 'test');

  async function awaitingMerge() {
    const ctx = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    ctx.rt.chat.updateHubSettings(ctx.project.id, { onTask: 'go' }, 'test');
    goLiveOn(ctx.rt, ctx.project.id);
    const sent = await ctx.rt.chat.send(ctx.project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(ctx.rt, () => (task = ctx.rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    ctx.rt.chat.answer(task!.id, 'yes', 'test');
    await settle(ctx.rt, () => ctx.rt.chat.tasks.get(task!.id).status === 'awaiting_merge');
    return { ...ctx, task: ctx.rt.chat.tasks.get(task!.id), conversationId: sent.conversation.id };
  }
  const grants = (rt: Runtime) => (rt.db.prepare('SELECT count(*) AS n FROM golive_grants').get() as { n: number }).n;

  it('the merge question asks to publish too when go-live is on', async () => {
    const { task } = await awaitingMerge();
    expect(task.question).toEqual({ kind: 'merge', text: 'All done and reviewed. Merge it into main?', branch: 'main', publish: true });
  });

  it('the merge question does not offer to publish a merge into another branch', async () => {
    const ctx = await setup({ spec: SPEC, task: { title: 'Add a health endpoint', summary: '', consult: [] } });
    await git(ctx.project.repoPath, ['branch', 'develop']);
    ctx.rt.chat.updateHubSettings(ctx.project.id, { onTask: 'go', mergeBranch: 'develop' }, 'test');
    goLiveOn(ctx.rt, ctx.project.id);
    const sent = await ctx.rt.chat.send(ctx.project.id, { message: 'Add a health endpoint', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    await settle(ctx.rt, () => (task = ctx.rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_start');
    ctx.rt.chat.answer(task!.id, 'yes', 'test');
    await settle(ctx.rt, () => ctx.rt.chat.tasks.get(task!.id).status === 'awaiting_merge');
    expect(ctx.rt.chat.tasks.get(task!.id).question).toEqual({ kind: 'merge', text: 'All done and reviewed. Merge it into develop?', branch: 'develop' });
  });

  it('yes grants for the task\'s own work', async () => {
    const { rt, task } = await awaitingMerge();
    rt.chat.answer(task.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(JSON.parse((rt.db.prepare('SELECT work_item_ids FROM golive_grants').get() as { work_item_ids: string }).work_item_ids)).toEqual(task.workItemIds);
  });

  it('yes grants and merges', async () => {
    const { rt, project, task } = await awaitingMerge();
    rt.chat.answer(task.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(grants(rt)).toBe(1);
    expect((await git(project.repoPath, ['log', '--oneline', '-1', 'main'])).stdout).toContain('Integrate: Add a health endpoint');
  });

  it('merge only merges and holds', async () => {
    const { rt, project, task } = await awaitingMerge();
    rt.chat.answer(task.id, 'merge_only', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    expect(grants(rt)).toBe(0);
    expect(rt.goLive.store.item(task.workItemIds[0]!)).toMatchObject({ state: 'held', reason: { code: 'merge_only' } });
    expect((await git(project.repoPath, ['log', '--oneline', '-1', 'main'])).stdout).toContain('Integrate: Add a health endpoint');
  });

  it('the hand-off waits for go-live, and the same card says where the work went live', async () => {
    const { rt, task, conversationId } = await awaitingMerge();
    // Go-live's own publish is not followed here: the test says what it did.
    rt.goLive.stop();
    rt.chat.answer(task.id, 'yes', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    const handoffs = () => rt.chat.get(conversationId).messages.filter((m) => m.kind === 'note' && m.note?.kind === 'handoff');
    expect(handoffs()).toHaveLength(1);
    const card = handoffs()[0]!;
    expect(card.note).toMatchObject({ end: { state: 'merged', branch: 'main' }, live: { state: 'pending' } });
    expect(card.content.split('\n')[1]).toBe('Merged into main. Going live next.');
    const after = rt.events.readAfter({ limit: 10_000 }).at(-1)!.id;

    rt.chat.noteGoLive(task.workItemIds, { kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'a'.repeat(40), subject: 'Add a health endpoint', by: 'rules' });
    expect(handoffs()).toHaveLength(1);
    expect(handoffs()[0]).toMatchObject({ id: card.id, note: { live: { state: 'published', url: 'https://shop.vercel.app' } } });
    expect(handoffs()[0]!.content.split('\n')[1]).toBe('Merged into main. Live at https://shop.vercel.app');
    // The go-live note stays where it happened; the UI hears that the card changed.
    expect(rt.chat.get(conversationId).messages.filter((m) => m.note?.kind === 'published')).toHaveLength(1);
    expect(rt.events.readAfter({ after, limit: 100 }).filter((e) => e.type === 'chat.note').map((e) => e.payload)).toEqual([
      { conversationId, taskId: task.id },
      { conversationId, taskId: task.id },
    ]);
  });

  it('a go-live note reaches the task that holds the item, once', async () => {
    const { rt, task, conversationId } = await awaitingMerge();
    rt.chat.noteGoLive([...task.workItemIds, task.workItemIds[0]!, 'not-an-item'], { kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'a'.repeat(40), subject: 'Add a health endpoint', by: 'rules' });
    const notes = rt.chat.get(conversationId).messages.filter((m) => m.kind === 'note' && m.note?.kind === 'published');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.note).toMatchObject({ kind: 'published', environment: 'live', url: 'https://shop.vercel.app', by: 'rules' });
  });

  // 2026-12-17: a Finance card written by a background tick kept its English reason on a Hungarian screen.
  // 2026-12-17: a Hungarian owner card offered "Let the team pick the simplest sensible option": the engine wrote it in
  // the runtime's language while the lead's own answers were in the person's.
  it('writes the leave-it-to-the-team answer of an owner card in the language of the person who decides', () => {
    const { choices } = withLocale('en', () => ownerCard({ question: 'Ki nézze meg Excelben?', choices: [{ label: 'Elég az én Excel-próbám', means: 'Az átadáskor megnyitom' }, { label: 'Más nézze meg', means: 'Egy kolléga' }] }, 'hu'));
    expect(choices.map((choice) => choice.label)).toEqual(['Elég az én Excel-próbám', 'Más nézze meg', 'Döntsön a csapat a legegyszerűbb megoldás mellett']);
    expect(choices[2]!.reason).toBe('Haladjanak tovább a legbiztonságosabb, kézenfekvő választással');
    expect(choices.some((choice) => choice.recommended)).toBe(false);
  });

  // 2026-12-18: the card starred whichever answer came first and its third button never said what the team would take.
  it('puts the answer the lead would take first with its reason, and names it in the leave-it-to-the-team answer', () => {
    const card = withLocale('en', () => ownerCard({ question: 'Melyik szöveg kerüljön a lemondási feltételek közé?', matters: 'Ezt ígérjük minden vendégnek, aki lemond.',
      choices: [{ label: '48 órás határidő', means: 'Kevesebb üres időpont, szigorúbb a vendéggel' }, { label: '24 órás határidő', means: 'A vendég tovább mondhat le díj nélkül', recommend: 'A környék szalonjai is ennyit kérnek' }] }, 'hu'));
    expect(card.why).toBe('Melyik szöveg kerüljön a lemondási feltételek közé? Ezt ígérjük minden vendégnek, aki lemond.');
    expect(card.choices.map((choice) => [choice.label, choice.reason, choice.recommended ?? false])).toEqual([
      ['24 órás határidő', 'A vendég tovább mondhat le díj nélkül Ajánlott: A környék szalonjai is ennyit kérnek', true],
      ['48 órás határidő', 'Kevesebb üres időpont, szigorúbb a vendéggel', false],
      ['Döntsön a csapat', 'A csapat az ajánlott válasszal megy tovább: 24 órás határidő', false],
    ]);
    expect(card.choices[2]!.instruction).toContain('24 órás határidő: A vendég tovább mondhat le díj nélkül');
  });

  it('says a stored machine reason in the language of whoever reads the card', async () => {
    const { rt, task, conversationId } = await awaitingMerge();
    withLocale('en', () => rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', workItemId: null, title: task.title, speaker: 'Echo',
      text: m.srv_dynamic_hub_business_waiting(), why: m.srv_dynamic_hub_business_waiting(), choices: [], serious: true, machineReason: { kind: 'dynamic_business' } } }, 'test'));
    const read = withLocale('hu', () => rt.chat.get(conversationId).tasks.find((t) => t.id === task.id)!.question);
    const hungarian = withLocale('hu', () => m.srv_dynamic_hub_business_waiting());
    expect(read).toMatchObject({ why: hungarian, text: hungarian });
  });

  it('a go-live note is said once per conversation, on its latest task', async () => {
    const { rt, task, conversationId } = await awaitingMerge();
    rt.chat.answer(task.id, 'merge_only', 'test');
    await settle(rt, () => rt.chat.tasks.get(task.id).status === 'done');
    // A second task of the same conversation, as a later change would make it.
    const later = rt.chat.tasks.create({ id: 'later-task', conversationId, projectId: task.projectId, speakerAgentId: null, originMessageId: task.originMessageId, title: 'A later change', summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'done', settings: task.settings }, 'test');
    const item = rt.workItems.create({ projectId: task.projectId, type: 'task', title: 'A later change' }, 'test');
    rt.chat.tasks.update(later.id, { workItemIds: [item.id] }, 'test');
    rt.chat.noteGoLive([...task.workItemIds, item.id], { kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'a'.repeat(40), subject: 'A later change', by: 'rules' });
    const notes = rt.chat.get(conversationId).messages.filter((m) => m.kind === 'note' && m.note?.kind === 'published');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.taskId).toBe(later.id);
    // The earlier task's hand-off says where its work went too.
    const card = rt.chat.get(conversationId).messages.find((m) => m.note?.kind === 'handoff' && m.taskId === task.id)!;
    expect(card.note).toMatchObject({ live: { state: 'published', url: 'https://shop.vercel.app' } });
  });

  it('noteContent words each new note', () => {
    expect(noteContent({ kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'abcdef1234', subject: 'Add', by: 'rules' })).toBe('Published to Live: https://shop.vercel.app');
    expect(noteContent({ kind: 'published', environment: 'test', url: null, sha: 'abcdef1234', subject: 'Add', by: 'person' })).toBe('Published to Test.');
    expect(noteContent({ kind: 'publish_waiting', reason: { code: 'merge_only' } })).toBe('Waiting for you to publish.');
    expect(noteContent({ kind: 'publish_waiting', reason: { code: 'rules', reason: 'It changes the database.', quote: 'Work that changes the database waits for me.' } })).toBe('Waiting for you to publish: It changes the database.');
    expect(noteContent({ kind: 'publish_failed', environment: 'live' })).toBe('The publish to Live did not go through.');
    expect(noteContent({ kind: 'publish_other_branch', branch: 'develop' })).toBe('Merged into develop, which is not the branch Publish publishes.');
  });
});

describe('a branch that conflicts with the target at the merge', () => {
  const COMMIT = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q'];

  /** Two independent items that both create shared.txt: the second one's integration conflicts with the first's. */
  async function conflictingSetup(options: { onResolution?: (repoPath: string) => Promise<void> } = {}) {
    const env = await setup({
      spec: {
        ...SPEC,
        title: 'Health and readiness',
        subtasks: [
          { ...SPEC, title: 'Health endpoint', description: 'GET /health', dependsOn: [] },
          { ...SPEC, title: 'Readiness endpoint', description: 'GET /ready', acceptance: ['200 when ready'], dependsOn: [] },
        ],
      },
      task: { title: 'Health and readiness', summary: '', consult: [] },
      before: (req) => {
        if (req.role !== 'lead' || req.mode !== 'workspace_write') return undefined;
        if (req.phase === 'merge_resolution') {
          return (async () => {
            await options.onResolution?.(env.project.repoPath);
            writeFileSync(join(req.cwd, 'shared.txt'), 'health\nready\n');
            return { answer: 'LEAD-SELF-SUMMARY: kept both sides' };
          })();
        }
        writeFileSync(join(req.cwd, 'shared.txt'), req.prompt.includes('Readiness') ? 'ready\n' : 'health\n');
        return { answer: 'LEAD-SELF-SUMMARY: changed files' };
      },
    });
    env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await env.rt.chat.send(env.project.id, { message: 'Add health and readiness endpoints', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(env.rt, () => ['done', 'failed'].includes((task = env.rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    const byTitle = (title: string) => task!.workItemIds.find((id) => env.rt.workItems.get(id).title === title)!;
    return { ...env, sent, task: task!, healthId: byTitle('Health endpoint'), readinessId: byTitle('Readiness endpoint') };
  }

  const runsOf = (rt: Runtime, workItemId: string) => (rt.db.prepare('SELECT phases FROM runs WHERE work_item_id = ? ORDER BY created_at, rowid').all(workItemId) as Array<{ phases: string }>)
    .map((row) => JSON.parse(row.phases) as string[]);

  it('brings the item up to date with a merge-resolution run that merges the target in, then merges it and hands off', async () => {
    const { rt, project, sent, task, healthId, readinessId } = await conflictingSetup();
    expect(task.status).toBe('done');
    const notes = notesOf(rt, sent.conversation.id);
    // The hub said what happened: the conflict, then the ordinary merged note, then the hand-off.
    expect(notes).toContainEqual({ kind: 'merge_conflict', title: 'Readiness endpoint', branch: 'main', files: 1 });
    expect(notes.findIndex((n) => n.kind === 'merge_conflict')).toBeLessThan(notes.findIndex((n) => n.kind === 'merged'));
    expect(notes.at(-1)).toMatchObject({ kind: 'handoff', end: { state: 'merged', branch: 'main' } });
    expect(notes.some((n) => n.kind === 'merge_problems')).toBe(false);
    // The resolution was a second run of the item: the merge-resolution phase and the workflow's tests, nothing else.
    expect(runsOf(rt, healthId)).toHaveLength(1);
    expect(runsOf(rt, readinessId)).toEqual([['implementation', 'testing'], ['merge_resolution', 'testing']]);
    // The target was registered as the worktree's pending merge, as a dependency branch is, and resolved there.
    const events = rt.events.readAfter({ projectId: project.id, limit: 10_000 });
    expect(events.find((e) => e.type === 'worktree.merge_queued')?.payload).toMatchObject({ workItemId: readinessId, ref: 'main' });
    expect(events.find((e) => e.type === 'worktree.merge_resolved')?.payload).toMatchObject({ workItemId: readinessId, ref: 'main', files: ['shared.txt'] });
    expect(rt.worktrees.forWorkItem(readinessId)!.mergeState.merged).toEqual(['main']);
    // Both items are on main, with the resolution.
    expect((await git(project.repoPath, ['log', '--oneline', 'main'])).stdout.match(/Integrate:/g)).toHaveLength(2);
    expect((await git(project.repoPath, ['show', 'main:shared.txt'])).stdout).toBe('health\nready\n');
    expect(rt.integration.list(readinessId).map((i) => i.state)).toEqual(['conflict', 'completed']);
  }, 20_000);

  it('hands parallel items that no check verified together to the person instead of merging the second one', async () => {
    const env = await setup({
      spec: {
        ...SPEC,
        title: 'Health and readiness',
        subtasks: [
          { ...SPEC, title: 'Health endpoint', description: 'GET /health', dependsOn: [] },
          { ...SPEC, title: 'Readiness endpoint', description: 'GET /ready', acceptance: ['200 when ready'], dependsOn: [] },
        ],
      },
      task: { title: 'Health and readiness', summary: '', consult: [] },
      before: (req) => {
        if (req.role !== 'lead' || req.mode !== 'workspace_write') return undefined;
        writeFileSync(join(req.cwd, req.prompt.includes('Readiness') ? 'ready.js' : 'health.js'), 'export default 1;\n');
        return { answer: 'LEAD-SELF-SUMMARY: changed files' };
      },
    });
    env.rt.chat.updateHubSettings(env.project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await env.rt.chat.send(env.project.id, { message: 'Add health and readiness endpoints', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(env.rt, () => ['done', 'failed'].includes((task = env.rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    const byTitle = (title: string) => task!.workItemIds.find((id) => env.rt.workItems.get(id).title === title)!;
    const [first, second] = [byTitle('Health endpoint'), byTitle('Readiness endpoint')].sort((a, b) => task!.workItemIds.indexOf(a) - task!.workItemIds.indexOf(b));
    expect(task!.status).toBe('failed');
    // The first item landed as soon as it was done; the task's merge at its end found nothing more of it.
    expect(env.rt.integration.list(first!).map((i) => i.state)).toEqual(['completed', 'nothing_to_integrate']);
    expect(env.rt.integration.list(second!)).toEqual([]);
    const notes = notesOf(env.rt, sent.conversation.id);
    expect(notes.at(-2)).toEqual({ kind: 'merge_problems', branch: 'main', problems: [{ title: env.rt.workItems.get(second!).title, error: m.execution_policy_integration_unverified({ target: 'main' }) }] });
    expect(notes.at(-1)).toMatchObject({ kind: 'handoff', end: { state: 'merge_problems', branch: 'main' } });
  }, 20_000);

  it('resolves a second conflict when the target genuinely advanced after the first resolution', async () => {
    let advanced = false;
    const { rt, sent, task, readinessId } = await conflictingSetup({
      // Main moves again while the resolution is being written: the resolved branch conflicts once more.
      onResolution: async (repoPath) => {
        if (advanced) return;
        advanced = true;
        writeFileSync(join(repoPath, 'shared.txt'), 'main moved\n');
        await git(repoPath, ['add', 'shared.txt']);
        await git(repoPath, [...COMMIT, '-m', 'Main moves']);
      },
    });
    expect(task.status, JSON.stringify(task.question)).toBe('done');
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.filter((n) => n.kind === 'merge_conflict')).toHaveLength(2);
    expect(notes.some((n) => n.kind === 'merge_problems')).toBe(false);
    expect(notes.at(-1)).toMatchObject({ kind: 'handoff', end: { state: 'merged', branch: 'main' } });
    expect(runsOf(rt, readinessId)).toHaveLength(3);
    expect(rt.integration.list(readinessId).map((i) => i.state)).toEqual(['conflict', 'conflict', 'completed']);
    expect(rt.events.matching(task.projectId, 'run.started', 'workItemId', readinessId)
      .filter(event => event.payload.resolvesIntegrationId)).toHaveLength(2);
  }, 20_000);

  it('noteContent words the note', () => {
    expect(noteContent({ kind: 'merge_conflict', title: 'Readiness endpoint', branch: 'main', files: 1 })).toBe('"Readiness endpoint" conflicted with main in 1 file; it is being brought up to date.');
    expect(noteContent({ kind: 'merge_conflict', title: 'Readiness endpoint', branch: 'main', files: 3 })).toBe('"Readiness endpoint" conflicted with main in 3 files; it is being brought up to date.');
  });
});

describe('work that ends with open points', () => {
  it('in Autonomous mode finishes a work item its quality gate would stop for the person, and keeps what stayed open', async () => {
    // The reviewer never approves and the lead finds no technical way: the code exists, so the person gets a result, not a question.
    const { rt, project } = await stuckSetup({ diagnosis: 'Not sure yet.', decision: 'No decision.' });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).not.toBe('awaiting_unblock');
    const run = rt.orchestrator.latestRun(task!.workItemIds[0]!)!;
    expect(run).toMatchObject({ state: 'completed', openPoints: [expect.objectContaining({ phase: 'implementation', gate: 'review', lines: ['health.ts:1: the checksum check fails on old rows'] }), expect.objectContaining({ gate: 'proof' })] });
    // The result tells what stayed open: in the conversation when it happened, and on the hand-off card.
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.find((n) => n.kind === 'open_points')).toMatchObject({ title: 'Add a health endpoint', gate: 'review' });
    expect((notes.find((n) => n.kind === 'handoff') as { limits: unknown[] }).limits).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'open_point', gate: 'review', lines: ['health.ts:1: the checksum check fails on old rows'] }), expect.objectContaining({ kind: 'open_point', gate: 'proof' })]));
    expect(task!.status).toBe('done');
    expect(rt.workItems.get(task!.workItemIds[0]!).state).toBe('done');
    expect(neededYou(rt).filter((n) => n.what === 'stuck')).toEqual([]);
  });

  it('keeps work whose own tests still fail on its branch: it is done, and the default branch is not made worse', async () => {
    const { rt, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'Not sure yet.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: 'No decision.' } : undefined;
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: APPROVE };
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    // The lead's change fails the tests; the commit it started from passes them.
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(require(\'fs\').existsSync(\'health.ts\') ? 1 : 0)"' } }));
    await git(project.repoPath, ['add', '-A']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'failing tests']);
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const main = (await git(project.repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ state: 'completed', openPoints: expect.arrayContaining([expect.objectContaining({ gate: 'tests' })]) });
    const notes = notesOf(rt, sent.conversation.id);
    expect(notes.map((n) => n.kind)).toEqual(expect.arrayContaining(['open_points', 'not_merged']));
    expect(notes.find((n) => n.kind === 'handoff')).toMatchObject({ end: { state: 'not_merged' }, limits: expect.arrayContaining([expect.objectContaining({ kind: 'open_point', gate: 'tests' })]) });
    // The failing change never reached the default branch.
    expect((await git(project.repoPath, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(main);
    expect(neededYou(rt).filter((n) => n.what === 'stuck')).toEqual([]);
  });

  it('brings such work in by itself once the default branch has moved and its check passes there', async () => {
    // Seen on Orqestria Finance: three finished tasks stayed off main after their merge check failed on a broken
    // default branch, and nothing tried again once main was repaired. A move of the target is a new chance, once per move.
    const { rt, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'Not sure yet.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: 'No decision.' } : undefined;
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: APPROVE };
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    const commit = async (message: string) => {
      await git(project.repoPath, ['add', '-A']);
      await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
    };
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(require(\'fs\').existsSync(\'health.ts\') ? 1 : 0)"' } }));
    await commit('failing tests');
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'handoff')).toMatchObject({ end: { state: 'not_merged' } });
    // Nothing moved: another look tries nothing again.
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    const receipts = rt.integration.list(task!.workItemIds[0]!).length;
    expect(existsSync(join(project.repoPath, 'health.ts'))).toBe(false);
    // The default branch's own check is repaired: the next look brings the work in.
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    await commit('repair the check');
    // With a Review column every merge is the person's: the moved target changes nothing.
    rt.boardSettings.save(project.id, { reviewColumn: true }, 'test');
    await rt.chat.supervise(); await rt.chat.idle();
    expect(rt.integration.list(task!.workItemIds[0]!).length).toBe(receipts);
    rt.boardSettings.save(project.id, { reviewColumn: false }, 'test');
    await rt.chat.supervise(); await rt.chat.idle();
    await settle(rt, () => existsSync(join(project.repoPath, 'health.ts')));
    expect(rt.integration.list(task!.workItemIds[0]!).length).toBeGreaterThan(receipts);
    expect(rt.chat.tasks.get(task!.id).status).toBe('done');
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'handoff').at(-1)).toMatchObject({ end: { state: 'merged' } });
  });

  it('says why a retried merge did not go in, and closes the task once the work is in by another way', async () => {
    // Seen on Orqestria Finance: one retry stopped with no trace at all, and the task stayed "not merged" after a
    // person merged the same work by hand.
    const { rt, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'Not sure yet.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: 'No decision.' } : undefined;
        if (req.role === 'reviewer' && req.phase === 'implementation') return { answer: APPROVE };
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    const commit = async (message: string) => {
      await git(project.repoPath, ['add', '-A']);
      await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
    };
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(require(\'fs\').existsSync(\'health.ts\') ? 1 : 0)"' } }));
    await commit('failing tests');
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    rt.chat.recover();
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    await commit('repair the check');
    const integrate = vi.spyOn(rt.integration, 'integrate').mockRejectedValueOnce(new Error('the checkout was busy'));
    await rt.chat.supervise(); await rt.chat.idle();
    expect(rt.events.matching(project.id, 'chat.merge_retry_failed', 'taskId', task!.id).at(-1)?.payload).toMatchObject({ error: 'the checkout was busy' });
    integrate.mockRestore();
    // A person brings the work in; the next look closes the task as merged.
    await rt.integration.integrate(task!.workItemIds[0]!, 'person', { targetBranch: project.defaultBranch });
    expect(existsSync(join(project.repoPath, 'health.ts'))).toBe(true);
    await rt.chat.supervise(); await rt.chat.idle();
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'handoff').at(-1)).toMatchObject({ end: { state: 'merged' } });
  });

  it('stops fixing tests the same way when they stop twice on the same failure, and keeps it as an open point', async () => {
    // A machine-bound test: every fix the recovery picks ends on the same line, timings aside.
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'The port test fails; try again.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: `Retry.${fence('orqestria-unblock', DECISION)}` } : undefined;
        if (req.role === 'reviewer') return { answer: APPROVE };
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "if (require(\'fs\').existsSync(\'health.ts\')) { console.error(\'× binds the local port \' + Date.now() % 997 + \'ms\'); process.exit(1) }"' } }));
    await git(project.repoPath, ['add', '-A']);
    await git(project.repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'port test']);
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status, JSON.stringify(task!.question)).toBe('done');
    // Two stops on the same line, then no third round of the same fixing.
    const stops = rt.events.matching(project.id, 'run.blocked', 'workItemId', task!.workItemIds[0]!).filter((e) => (e.payload.detail as { code?: string } | null)?.code === 'tests_rounds');
    expect(stops).toHaveLength(2);
    // Only the first stop was diagnosed: the second, on the same line, asked nobody for the same fix again.
    expect(backend.calls.filter((c) => c.phase === 'chat' && c.prompt.includes('is stuck:'))).toHaveLength(1);
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ state: 'completed', openPoints: expect.arrayContaining([expect.objectContaining({ gate: 'tests' })]) });
  }, 30_000);

  it('keeps a review finding of the machine the reviewers report again as an open point, without another round', async () => {
    // Orqestria Finance (2026-12-15): the reviewers reported again that this machine refuses a nested sandbox; the lead
    // answered with a capacity wait, which was met at once, and the run went round the same finding again.
    // A field far from that case: an upload check whose bucket this machine's firewall refuses.
    const found = { severity: 'major', kind: 'fix', cause: 'environment', criterion: 1, location: 'test/upload.test.ts:12', evidence: 'The upload cannot reach the bucket: this machine refuses the connection', fix: 'Prove the upload where the bucket is reachable' };
    let reviews = 0;
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'The machine refuses it; try again.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: `Retry.${fence('orqestria-unblock', DECISION)}` } : undefined;
        if (req.role === 'reviewer') {
          reviews += 1;
          return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'The upload is unproven here', findings: [reviews > 1 ? { ...found, repeats: 'F1' } : found], verified: [1] }) };
        }
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: 'LEAD-SELF-SUMMARY: changed files' };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status, JSON.stringify(task!.question)).toBe('done');
    // Nobody was asked for a way past the machine: the finding stays open for the person.
    expect(backend.calls.filter((c) => c.phase === 'chat' && c.prompt.includes('is stuck:'))).toHaveLength(0);
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ state: 'completed', openPoints: expect.arrayContaining([expect.objectContaining({ gate: 'review' })]) });
  }, 30_000);

  it('finishes what can be finished when the lead itself stops on something outside its reach, and keeps the obstacle as an open point', async () => {
    const obstacle = 'Deleting the old release branches is outside what this run may do.';
    const { rt, backend, project } = await setup({
      spec: SPEC,
      task: { title: 'Add a health endpoint', summary: '', consult: [] },
      before: (req) => {
        if (req.phase === 'chat') return req.prompt.includes('is stuck:') ? { answer: 'Not sure yet.' } : req.prompt.includes('Now decide how the stuck work item') ? { answer: 'No decision.' } : undefined;
        if (req.role === 'reviewer') return { answer: APPROVE };
        // The lead does its work and ends its own goal loop as blocked, every time.
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          writeFileSync(join(req.cwd, 'health.ts'), 'export const health = 200;\n');
          return { answer: obstacle, goalEnd: 'blocked' };
        }
        return undefined;
      },
    });
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)).toMatchObject({ state: 'completed', openPoints: expect.arrayContaining([expect.objectContaining({ gate: 'obstacle', lines: [obstacle] })]) });
    // One more turn for the lead, told that the obstacle is the person's now; its second stop is not a block.
    expect(backend.calls.filter((c) => c.role === 'lead' && c.prompt.includes('recorded as an open point for the person'))).toHaveLength(1);
    expect(rt.events.matching(project.id, 'run.blocked', 'workItemId', task!.workItemIds[0]!).filter((e) => (e.payload.detail as { code?: string } | null)?.code === 'goal_blocked')).toHaveLength(1);
    expect(notesOf(rt, sent.conversation.id).find((n) => n.kind === 'open_points')).toMatchObject({ gate: 'obstacle', lines: [obstacle] });
    expect(neededYou(rt).filter((n) => n.what === 'stuck')).toEqual([]);
  });

  it('renews a used-up allowance once at Full autonomy while the work still moves, and asks the person the second time', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: 'unused' });
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 5 } }, 'test');
    const lead = rt.agents.create({ name: 'Greta', role: 'Bookkeeping lead', provider: 'claude-code' }, 'test');
    rt.projectLead.initialize(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', allowances: [...ALLOWANCE_IDS] }, 'person');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous', agentId: lead.id }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    // The first time the runs ran out nobody was asked: the allowance was renewed, and said so.
    expect(notesOf(rt, sent.conversation.id).filter((n) => n.kind === 'allowance_renewed')).toEqual([expect.objectContaining({ max: 5 })]);
    expect(rt.chat.tasks.get(task!.id).settings.leadBudget).toMatchObject({ originalLimit: 5, granted: 5 });
    // Whatever stops it after that is not renewed again.
    if (task!.status === 'awaiting_unblock') expect(task!.question).toMatchObject({ kind: 'unblock' });
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)!.budget.maxExecutions).toBeLessThanOrEqual(10);
  });

  it('keeps the question in Auto mode, where the person decides', async () => {
    const { rt, project } = await stuckSetup({ diagnosis: 'Not sure yet.', decision: 'No decision.' });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'auto' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'failed', 'awaiting_unblock', 'awaiting_merge'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('awaiting_unblock');
    expect(rt.orchestrator.latestRun(task!.workItemIds[0]!)!.state).toBe('blocked');
  });
});

/** Unsaved edits of the person's in a file the task's merge changes (a new file the task adds counts too). */
async function unsavedInMergedFile(rt: Runtime, repo: string, workItemId: string): Promise<{ putRight(): Promise<void> }> {
  const branch = rt.worktrees.forWorkItem(workItemId)!.branch;
  const changed = (await git(repo, ['diff', '--name-only', 'main', branch])).stdout.split('\n').filter(Boolean);
  const file = changed[0]!;
  const tracked = (await git(repo, ['ls-files', '--error-unmatch', file], { allowFailure: true })).exitCode === 0;
  writeFileSync(join(repo, file), '# my unsaved work\n');
  return { putRight: async () => { if (tracked) await git(repo, ['checkout', '--', file]); else rmSync(join(repo, file)); } };
}
