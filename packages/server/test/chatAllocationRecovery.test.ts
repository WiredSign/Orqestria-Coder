import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of active.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close(); cleanup(dir);
  }
  vi.restoreAllMocks();
});

async function fixture(options: { manualOverride?: boolean; pinned?: boolean; disabledOwner?: boolean; approval?: boolean; auto?: boolean; noEngine?: boolean; noReplacement?: boolean; pinnedReplacement?: boolean; catalogStaffing?: boolean; cortexOwner?: boolean; revokedOwner?: boolean } = {}) {
  const dir = scratchDir();
  let rt: Runtime, diagnoses = 0;
  const backend = new ScriptedBackend({ script: async (req) => {
    if (req.phase === 'chat' && options.catalogStaffing && ++diagnoses === 1) {
      const token = req.mcp?.env?.ORQESTRIA_CATALOG_RUN_TOKEN
        ?? (req.mcp?.claude?.definitions.orqestria_catalog as { headers?: { Authorization?: string } } | undefined)?.headers?.Authorization?.replace('Bearer ', '');
      expect(token).toBeTruthy();
      const ctx = rt.catalogAgent.contextFor(token!)!;
      const preview = await rt.catalogAgent.call(ctx, 'preview_catalog_package', { slug: 'acquired-specialist', version: '1.0.0' }) as { previewId: string };
      return { answer: '```orqestria-catalog-install\n' + JSON.stringify({ previewId: preview.previewId, reason: 'The authorized task needs an executor that is absent from the team.' }) + '\n```' };
    }
    if (req.phase === 'chat' && req.prompt.includes('EXPLAIN THE STUCK CARD')) return { answer: 'A fejlesztő, akire a munkát bízták, már nincs a csapatban. Válaszd az újrapróbálást, ha visszajött, vagy állítsd le a feladatot.' };
    if (req.phase === 'chat') return { answer: '```orqestria-unblock\n' + JSON.stringify({
      choices: [{ label: 'Use the available specialist', instruction: 'Continue the agreed work with the existing acceptance criteria', lead: options.catalogStaffing ? 'Acquired specialist' : 'Replacement' }], serious: false, why: '',
    }) + '\n```' };
    if (options.noEngine && req.agent.name === 'Original') return { ok: false, errorClass: 'auth', processStarted: false };
    return new Promise((resolve) => {
      if (req.signal.aborted) resolve({ ok: false, cancelled: true });
      else req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
    });
  } });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, ...(options.pinnedReplacement ? { providers: new ProviderHealthService({ cwd: dir, listModelsFn: fakeListModels, probeFn: async (adapter) => ({ ...await fakeProbe!(adapter, dir), ...(adapter.id === 'claude-code' ? { auth: { state: 'error' as const, source: 'test' } } : {}) }) }) } : {}) });
  active.push({ rt, dir });
  // pinnedReplacement: the CLI the item chose is on the machine but its check fails, so the choice stands. On a machine
  // without that CLI the choice would be let go and the replacement would run on its own chain (EngineGate.onMachine).
  // Native CLI configuration is separately covered; no provider is launched by this fixture.
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ allow: [] });
  const project = await rt.projects.register({ name: 'Allocation recovery', repoPath: await makeRepo(dir) }, 'test');
  const owner = rt.agents.create({ name: 'Orion', role: 'Project lead', provider: 'codex', fallbackEngines: [] }, 'test');
  const departed = rt.agents.create({ name: 'Original', role: 'Developer', provider: 'claude-code', fallbackEngines: [] }, 'test');
  const replacement = rt.agents.create({ name: 'Replacement', role: 'Developer', provider: 'antigravity', fallbackEngines: [] }, 'test');
  rt.projectLead.update(project.id, { agentId: options.cortexOwner ? null : owner.id, autonomy: options.approval ? 'approval' : options.auto ? 'auto' : 'autonomous', instructions: 'DELIVERY MANDATE: keep the existing scope', expectedRevision: 0 }, 'person');
  if (options.disabledOwner) rt.agents.update(owner.id, { active: false }, 'person');
  if (options.revokedOwner) rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'person');
  const conversationId = randomUUID();
  const stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(conversationId, project.id, 'Accepted commitment', 'test', stamp, stamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: options.cortexOwner ? null : owner.id, originMessageId: null,
    title: 'Deliver the checksum', summary: 'Preserve existing records', consult: [], path: 'chat', autonomy: options.approval ? 'approval' : options.auto ? 'auto' : 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, ...(options.cortexOwner ? { projectLead: { agentId: null, revision: 1, cortexFallback: true as const } } : {}) },
  }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Add a checksum', description: 'Extend the record safely', acceptance: ['Existing records are preserved'], source: 'chat', chatConversationId: conversationId,
    ...(options.pinned || options.pinnedReplacement ? { runPolicy: { models: { [options.pinnedReplacement ? replacement.id : departed.id]: { provider: 'claude-code' as const, model: 'opus', effort: 'high' } } } } : {}),
  }, 'test');
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: departed.id, reviewerAgentIds: options.noReplacement || options.pinnedReplacement ? [owner.id] : [] } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
  if (options.manualOverride) rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: departed.id, reviewerAgentIds: [] } }, 'person');
  if (!options.noEngine) rt.agents.update(departed.id, { active: false }, 'person');
  if (options.noReplacement) rt.agents.update(replacement.id, { active: false }, 'person');
  if (options.catalogStaffing) {
    const sourceDir = scratchDir(), source = makeRuntime(sourceDir); active.push({ rt: source, dir: sourceDir });
    const avatar = await source.avatars.save(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
    const expert = source.agents.create({ name: 'Acquired specialist', role: 'Developer', provider: 'claude-code', avatarUrl: avatar.url }, 'test');
    const bundle = await source.catalog.export({ kind: 'agent', id: expert.id, package: { id: 'acquired-specialist', version: '1.0.0', name: 'Acquired specialist', description: 'Missing executor', readme: '', requirements: [] } });
    rt.catalogAgent.listening(4317);
    const preview = rt.catalog.preview.bind(rt.catalog);
    vi.spyOn(rt.catalog, 'preview').mockImplementation(input => preview('slug' in input && input.slug === 'acquired-specialist' ? { bundle } : input));
  }
  await rt.providers.get();
  rt.chat.recover();
  for (let i = 0; i < 200; i++) {
    await rt.chat.idle();
    if (rt.chat.tasks.get(task.id).status === 'awaiting_unblock' || backend.calls.some((call) => call.phase !== 'chat' && (call.agent.id === replacement.id || call.agent.name === 'Acquired specialist'))) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { rt, backend, task, item, owner, departed, replacement };
}

describe('project-owner recovery of an unavailable executor', () => {
  it.each([false, true])('acquires missing expertise for authorized stalled work and renews the diagnosis before reassignment (Cortex: %s)', async (cortexOwner) => {
    const { rt, backend, task, item } = await fixture({ noReplacement: true, catalogStaffing: true, cortexOwner });
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(2);
    if (cortexOwner) {
      expect(rt.projectLead.allowsCortex(task.projectId)).toBe(true);
      expect(backend.calls.filter(call => call.phase === 'chat').every(call => call.agent.system === 'cortex')).toBe(true);
    }
    const expert = rt.agents.listForProject(task.projectId).find(agent => agent.name === 'Acquired specialist');
    expect(expert?.active).toBe(true);
    expect(rt.workItems.get(item.id).preferredLeadAgentId).toBe(expert!.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(rt.catalog.library().installations).toHaveLength(1);
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
    expect(rt.orchestrator.latestRun(item.id)!.executionCount).toBe(backend.calls.length);
    const count = backend.calls.length;
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(count);
  });
  it.each([{}, { noEngine: true }])('asks the designated owner once and resumes the same run with an available specialist: %j', async (options) => {
    const { rt, backend, task, item, owner, replacement } = await fixture(options);
    const diagnosis = backend.calls.filter((call) => call.phase === 'chat');
    expect(diagnosis).toHaveLength(1);
    expect(diagnosis[0]!.agent.id).toBe(owner.id);
    expect(diagnosis[0]!.mode).toBe('read_only');
    expect(diagnosis[0]!.prompt).toContain('DELIVERY MANDATE');
    expect(diagnosis[0]!.prompt).toContain('Existing records are preserved');
    expect(diagnosis[0]!.prompt).toContain('AVAILABLE EXECUTORS');
    expect(rt.workItems.get(item.id).preferredLeadAgentId).toBe(replacement.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.executionCount).toBe(backend.calls.length);
    const count = backend.calls.length;
    await Promise.all([rt.chat.supervise(), rt.chat.supervise(), rt.chat.supervise()]);
    expect(backend.calls).toHaveLength(count);
  });

  it.each([{ manualOverride: true }, { pinned: true }, { disabledOwner: true }, { noReplacement: true }, { pinnedReplacement: true }, { disabledOwner: true, noReplacement: true, catalogStaffing: true }, { revokedOwner: true, noReplacement: true, catalogStaffing: true }])('does not spend a diagnosis call bypassing an explicit restriction: %j', async (options) => {
    const { rt, backend, task, item, departed } = await fixture(options);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(rt.workItems.get(item.id).preferredLeadAgentId).toBe(departed.id);
    // No diagnosis: at most the lead explains the card it could not decide to the person (explainStuck).
    expect(backend.calls.filter((call) => !call.prompt.includes('EXPLAIN THE STUCK CARD'))).toHaveLength(0);
    if (options.disabledOwner || options.revokedOwner) expect(rt.projectLead.allowsCortex(task.projectId)).toBe(false);
    expect(rt.catalog.library().installations).toHaveLength(0);
    const calls = backend.calls.length;
    await Promise.all([rt.chat.supervise(), rt.chat.supervise()]);
    expect(backend.calls).toHaveLength(calls);
  });

  it('at Auto too the lead adds the missing specialist from the library while it repairs stuck work', async () => {
    const { rt, task, item } = await fixture({ noReplacement: true, catalogStaffing: true, auto: true });
    const expert = rt.agents.listForProject(task.projectId).find(agent => agent.name === 'Acquired specialist');
    expect(expert?.active).toBe(true);
    expect(rt.catalog.library().installations).toHaveLength(1);
    expect(rt.workItems.get(item.id).preferredLeadAgentId).toBe(expert!.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
  });

  it('prepares an owner recommendation but waits for the person in approval mode', async () => {
    const { rt, backend, task, item, departed } = await fixture({ approval: true });
    expect(backend.calls.filter((call) => call.phase === 'chat')).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [{ lead: 'Replacement' }] } });
    expect(rt.workItems.get(item.id).preferredLeadAgentId).toBe(departed.id);
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(1);
  });

  it('the lead explains a card it did not word, once, in plain words, without changing what the card offers', async () => {
    const { rt, backend, task, owner } = await fixture({ manualOverride: true });
    for (let i = 0; i < 200 && !backend.calls.some((call) => call.prompt.includes('EXPLAIN THE STUCK CARD')); i++) { await rt.chat.idle(); await new Promise((resolve) => setTimeout(resolve, 5)); }
    await rt.chat.idle();
    const explained = backend.calls.filter((call) => call.prompt.includes('EXPLAIN THE STUCK CARD'));
    expect(explained).toHaveLength(1);
    expect(explained[0]!.agent.id).toBe(owner.id);
    expect(explained[0]!.mode).toBe('read_only');
    expect(explained[0]!.prompt).toContain('Add a checksum');
    const card = rt.chat.tasks.get(task.id);
    expect(card.status).toBe('awaiting_unblock');
    const said = rt.chat.messages(task.conversationId).filter((message) => message.agentId === owner.id && message.status === 'done');
    expect(said.at(-1)?.content).toContain('Válaszd az újrapróbálást');
    await Promise.all([rt.chat.supervise(), rt.chat.supervise()]);
    await rt.chat.idle();
    expect(backend.calls.filter((call) => call.prompt.includes('EXPLAIN THE STUCK CARD'))).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).question).toEqual(card.question);
  });
});
