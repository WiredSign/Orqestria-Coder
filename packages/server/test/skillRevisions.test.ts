import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { MEMORY_QUARANTINE_KEY } from '../src/learning/creditAssignment.ts';
import { SKILL_DISTILL_FENCE } from '../src/learning/trajectorySkills.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

// A skill that was in force when the work was sent back can be revised from what the recovery taught;
// the revision stands in for it in that project only, once a person trusts it, and steps aside when muted.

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

const ORIGINAL = '# Grant writing\n\n1. Draft the narrative.\n2. Submit.';
const REVISED = '# Grant writing\n\n1. Draft the narrative.\n2. Check the funder budget template before the narrative.\n3. Submit.';
const isDistillTurn = (req: ExecutionRequest) => req.prompt.includes(`\`\`\`${SKILL_DISTILL_FENCE}`);
const block = (value: unknown) => `\`\`\`${SKILL_DISTILL_FENCE}\n${JSON.stringify(value)}\n\`\`\``;

async function setup(answer: (req: ExecutionRequest, skillId: string) => unknown) {
  dir = scratchDir();
  const repo = await makeRepo(dir);
  let originalId = '';
  const backend = new ScriptedBackend({ script: async (req) => ({ answer: isDistillTurn(req) ? block(answer(req, originalId)) : 'OK' }) });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'synthetic', source: 'test', usedPercent: 0, observedAt: new Date().toISOString() })));
  const lead = rt.agents.create({ name: 'Ilona', role: 'Grant Writer', provider: 'codex' }, 'test');
  const project = await rt.projects.register({ repoPath: repo, name: 'Foundation' }, 'test');
  const other = await rt.projects.register({ repoPath: await makeRepo(`${dir}/other`), name: 'Other' }, 'test');
  const original = rt.skills.create({ name: 'grant-writing', description: 'How we write grant applications', body: ORIGINAL, projectId: project.id }, 'gabor');
  rt.skills.activate(other.id, [original.id], 'gabor');
  originalId = original.id;
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Apply for the arts grant', description: 'Write the application.' }, 'gabor');
  const runId = randomUUID();
  const at = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, lead_agent_id, budget, execution_count, created_at, updated_at)
    VALUES (?, ?, ?, 'task', '["implementation"]', 'completed', 0, ?, '{"maxExecutions":10,"restartsUsed":0}', 2, ?, ?)`).run(runId, project.id, item.id, lead.id, at, at);
  for (const attempt of [1, 2]) {
    const artifactId = randomUUID();
    rt.db.prepare(`INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, commit_sha, created_at)
      VALUES (?, ?, ?, 'implementation', 'change', ?, ?, NULL, ?)`).run(artifactId, project.id, runId, attempt === 1 ? 'Narrative first.' : 'Budget template checked, then narrative.', `h-${artifactId}`, at);
    const selection = attempt === 1 ? JSON.stringify({ injectedMemory: { repoRuleIds: [], skillHashes: [original.contentHash], weight: 'normal' } }) : '{}';
    rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, selection, artifact_id, context_refs, findings, outcome, created_at, updated_at)
      VALUES (?, ?, 'implementation', ?, ?, ?, '[]', ?, ?, '[]', '[]', ?, ?, ?)`).run(randomUUID(), runId, attempt, attempt === 1 ? 'revision_requested' : 'complete', lead.id, selection, artifactId, attempt === 1 ? 'changes_requested' : 'approved', at, at);
  }
  rt.conversation.post(item.id, { kind: 'change_request', body: 'The funder rejects narratives over the budget ceiling; check their template first.' }, 'gabor');
  const merge = async () => {
    rt.events.append({ projectId: project.id, type: 'integration.completed', payload: { integrationId: randomUUID(), workItemId: item.id, targetBranch: 'main', mergeSha: null }, actor: 'system' });
    await rt.chat.idle();
  };
  const scope = (projectId: string) => ({ projectId, agentId: lead.id, phase: 'implementation', pinnedSkillIds: [original.id] });
  return { rt, backend, project, other, original, merge, scope };
}

describe('revising a skill in force from a recovery', () => {
  it('offers the skills in force and the person\'s send-back, and saves a revision as an untrusted draft of that skill', async () => {
    const { rt, backend, project, original, merge } = await setup((_req, skillId) => ({
      worthSkill: true, revisesSkillId: skillId, name: 'anything', description: 'How we write grant applications, budget first', body: REVISED,
    }));
    await merge();
    const prompt = backend.calls.filter(isDistillTurn)[0]!.prompt;
    expect(prompt).toContain(original.id);
    expect(prompt).toContain('2. Submit.');
    expect(prompt).toContain('The funder rejects narratives over the budget ceiling');
    const drafts = rt.skills.list({ projectId: project.id }).filter((s) => s.origin === 'learned');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ name: 'grant-writing', revisesSkillId: original.id, trust: 'untrusted', projectId: project.id });
    expect(rt.skills.get(original.id).body).toBe(ORIGINAL);
    const distilled = rt.events.readAfter({ projectId: project.id, limit: 1000 }).find((e) => e.type === 'learning.trajectory_distilled');
    expect(distilled?.payload).toMatchObject({ outcome: 'revised', revisesSkillId: original.id });
  });

  it('saves a revision of a skill that was not in force as a new skill', async () => {
    const { rt, project, merge } = await setup(() => ({ worthSkill: true, revisesSkillId: 'not-offered', name: 'budget-first', description: 'Check the budget template first', body: REVISED }));
    await merge();
    const drafts = rt.skills.list({ projectId: project.id }).filter((s) => s.origin === 'learned');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ name: 'budget-first', revisesSkillId: null });
  });

  it('stands in for the original in its project once trusted, and steps aside when muted or turned off', async () => {
    const { rt, project, other, original, merge, scope } = await setup((_req, skillId) => ({
      worthSkill: true, revisesSkillId: skillId, name: 'grant-writing', description: 'Budget first', body: REVISED,
    }));
    await merge();
    const draft = rt.skills.list({ projectId: project.id }).find((s) => s.origin === 'learned')!;
    const loaded = (projectId: string) => rt.skills.select(scope(projectId)).selected.filter((s) => s.name === 'grant-writing');

    expect(loaded(project.id).map((s) => s.body)).toEqual([ORIGINAL]);
    rt.skills.setTrust(draft.id, 'trusted', 'gabor');
    expect(loaded(project.id)).toEqual([expect.objectContaining({ skillId: original.id, body: REVISED, contentHash: draft.contentHash })]);
    expect(loaded(other.id).map((s) => s.body)).toEqual([ORIGINAL]);

    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: MEMORY_QUARANTINE_KEY, docType: 'note', title: 'q', actor: 'orchestrator', provenance: {},
      content: JSON.stringify({ version: 1, entries: [{ kind: 'skill_hash', id: draft.contentHash, uplift: -0.5, injectedSamples: 8, baselineSamples: 5, quarantinedAt: new Date().toISOString() }] }) });
    expect(loaded(project.id).map((s) => s.body)).toEqual([ORIGINAL]);
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: MEMORY_QUARANTINE_KEY, docType: 'note', title: 'q', actor: 'orchestrator', provenance: {}, content: JSON.stringify({ version: 1, entries: [] }) });
    expect(loaded(project.id).map((s) => s.body)).toEqual([REVISED]);

    rt.skills.deactivate(project.id, draft.id, 'gabor');
    expect(loaded(project.id).map((s) => s.body)).toEqual([ORIGINAL]);
  });
});
