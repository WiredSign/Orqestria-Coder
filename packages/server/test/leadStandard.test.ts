/**
 * The project lead's judgement travels with the work (owner, 2026-12-17): the lead writes its own bar for a part
 * ("standard"), which reaches whoever builds and reviews it, and says where its own expertise must judge the result
 * ("leadReviews"): then it sits among the reviewers and the builder may use the methods the lead named. Across projects only the
 * person's way of thinking carries over, never one project's style. The case here is a privacy lawyer leading a data
 * export, not the design example the request came with.
 */
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXPERT_REVIEW_RULE, extractSpec, FOUNDATION_RULE, type ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { applyLessonOps, readLessons, writeLessons } from '../src/learning/lessons.ts';
import type { Runtime } from '../src/runtime.ts';
import { buildLeadPrompt, buildReviewerPrompt, FOUNDATION_LEAD_RULE, FOUNDATION_REVIEW_RULE } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of open.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const STANDARD = 'Every exported field must be one the person can be shown a lawful basis for; no silent extras.';

async function hub(spec: Record<string, unknown>) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => req.prompt.includes('Now write the specification')
    ? { answer: `Plan.${fence('orqestria-task-spec', spec)}` }
    : { answer: `Understood.${fence('orqestria-task', { title: 'Export consent records', summary: '', consult: [] })}` } });
  const rt = makeRuntime(dir, {}, { backend, builtinSkillDir: resolve(import.meta.dirname, '../skills'), skillHomeDir: join(dir, 'skill-home') });
  open.push({ rt, dir });
  await rt.skills.discover('test');
  const project = await rt.projects.register({ repoPath: await makeRepo(dir, 'a'), name: 'Clinic' }, 'test');
  const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'b'), name: 'Bakery' }, 'test');
  const lena = rt.agents.create({ name: 'Lena', role: 'Data protection lawyer', provider: 'claude-code' }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Backend developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  const method = rt.skills.builtinIdByName('gdpr-privacy-documentation')!;
  rt.skills.assign({ skillId: method, agentId: lena.id, phase: 'implementation', mode: 'mandatory' }, 'test');
  for (const p of [project, other]) rt.chat.updateHubSettings(p.id, { onTask: 'go' }, 'test');
  return { rt, backend, project, other, lena, leo, method };
}

const specOf = (extra: Record<string, unknown>) => ({
  workflow: 'small', title: 'Export consent records', description: 'A CSV export of the consent records.', acceptance: ['The export lists every consent record'],
  lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '', ...extra,
});
const specPrompts = (backend: ScriptedBackend) => backend.calls.filter((c) => c.prompt.includes('Now write the specification')).map((c) => c.prompt);

async function planned(rt: Runtime, projectId: string, agentId: string): Promise<ChatTask> {
  const sent = await rt.chat.send(projectId, { agentId, message: 'Export the consent records', autonomy: 'approval' }, 'test');
  let task: ChatTask | undefined;
  for (let i = 0; i < 300 && (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status !== 'awaiting_start'; i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(task?.status).toBe('awaiting_start');
  return task!;
}

describe("the project lead's standard", () => {
  it('is asked of the project lead, reaches the builder and the reviewers, and seats the lead where its expertise judges', async () => {
    const spec: Record<string, unknown> = specOf({ standard: STANDARD, leadReviews: true });
    const { rt, backend, project, lena, leo, method } = await hub(spec);
    spec.skillIds = [method];
    rt.projectLead.update(project.id, { agentId: lena.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const task = await planned(rt, project.id, lena.id);
    expect(specPrompts(backend)[0]).toContain('"standard"');
    expect(specPrompts(backend)[0]).toContain('"leadReviews"');
    const item = rt.workItems.get(task.workItemIds[0]!);
    expect(item.preferredLeadAgentId).toBe(leo.id);
    expect(item.manualReviewerIds).toContain(lena.id);
    expect(item.runPolicy.leadStandard).toBe(STANDARD);
    expect(item.runPolicy.skillIds).toContain(method);
    // The builder may use the lead's methods although they are assigned to the lead.
    expect(rt.skills.select({ agentId: leo.id, projectId: project.id, phase: 'implementation', skillIds: item.runPolicy.skillIds, anyOwner: item.runPolicy.skillsFromTeam === true })
      .selected.map((s) => s.skillId)).toContain(method);
    const phase = resolveStep('implementation');
    const lead = buildLeadPrompt({ agent: rt.agents.get(leo.id), project, item, phase, attempt: 1, context: [], findings: [], humanNotes: [] });
    expect(lead).toContain(STANDARD);
    const review = buildReviewerPrompt({ agent: rt.agents.get(lena.id), item, phase, artifact: { kind: 'design', content: 'x', hash: 'h' } });
    expect(review).toContain(STANDARD);
  });

  // 2026-12-19: a screen-only task got 13 of the lead's backend methods on top of the 6 it had chosen.
  it('gives the builder only the methods the lead named for the part, not every one the lead has', async () => {
    const spec: Record<string, unknown> = specOf({ standard: STANDARD, leadReviews: true });
    const { rt, project, lena, leo, method } = await hub(spec);
    const chosen = rt.skills.builtinIdByName('secure-coding')!;
    rt.skills.assign({ skillId: chosen, agentId: lena.id, phase: 'implementation', mode: 'mandatory' }, 'test');
    spec.skillIds = [chosen];
    rt.projectLead.update(project.id, { agentId: lena.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const item = rt.workItems.get((await planned(rt, project.id, lena.id)).workItemIds[0]!);
    expect(item.runPolicy.skillIds).toEqual([chosen]);
    expect(item.runPolicy.skillIds).not.toContain(method);
    // Named from the whole team, so the builder may use it although it is the lead's.
    expect(rt.skills.select({ agentId: leo.id, projectId: project.id, phase: 'implementation', skillIds: item.runPolicy.skillIds, anyOwner: item.runPolicy.skillsFromTeam === true })
      .selected.map((s) => s.skillId)).toContain(chosen);
  });

  it('leaves the review to the others when the lead says another role judges better', async () => {
    const { rt, project, lena, method } = await hub(specOf({ standard: STANDARD, leadReviews: false }));
    rt.projectLead.update(project.id, { agentId: lena.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const item = rt.workItems.get((await planned(rt, project.id, lena.id)).workItemIds[0]!);
    expect(item.manualReviewerIds).not.toContain(lena.id);
    expect(item.runPolicy.leadStandard).toBe(STANDARD);
    expect(item.runPolicy.skillIds ?? []).not.toContain(method);
  });

  it('is not taken from a speaker who is not the project lead', async () => {
    const { rt, backend, project, lena, leo } = await hub(specOf({ standard: STANDARD, leadReviews: true }));
    const item = rt.workItems.get((await planned(rt, project.id, leo.id)).workItemIds[0]!);
    expect(specPrompts(backend)[0]).not.toContain('"leadReviews"');
    expect(item.manualReviewerIds).not.toContain(lena.id);
    expect(item.runPolicy.leadStandard).toBeUndefined();
  });
});

describe("the person's way of thinking across projects", () => {
  const AT = '2026-12-17T10:00:00.000Z';
  function rule(rt: Runtime, projectId: string, author: string, text: string, reach?: 'everywhere') {
    const id = `S${Math.random()}`;
    const { state } = applyLessonOps(readLessons(rt.knowledge, projectId, author).state, [{ op: 'add', rule: text, evidence: [id], ...(reach ? { reach } : {}) }], [{ id, kind: 'task_spec', fromReviewer: false }], 'task-0', AT);
    writeLessons(rt.knowledge, { projectId, author, authorName: author, state, actor: 'test' });
  }

  it("reaches another project's lead, while a project's own style stays in its project", async () => {
    const { rt, backend, project, other, lena, leo } = await hub(specOf({}));
    rule(rt, other.id, leo.id, 'Hold every result to the references the person gave, not to a generic default.', 'everywhere');
    rule(rt, other.id, leo.id, 'Use the warm pastel palette with rounded cards.');
    rt.projectLead.update(project.id, { agentId: lena.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    await planned(rt, project.id, lena.id);
    const prompt = specPrompts(backend)[0]!;
    expect(prompt).toContain('Hold every result to the references the person gave');
    expect(prompt).not.toContain('warm pastel palette');
  });
});

describe("the project's foundations", () => {
  // A data platform's schema, not the look the request came with.
  const chain = (foundation: boolean) => specOf({
    title: 'Consent register', acceptance: ['Schema agreed', 'Register imported', 'Export works'],
    subtasks: [
      { title: 'Design the consent data model', description: 'Tables, keys, retention.', acceptance: ['Schema agreed'], lead: { agent: 'Lena' }, reviewers: [], dependsOn: [], ...(foundation ? { foundation: true } : {}) },
      { title: 'Import the register', description: 'Load the old register.', acceptance: ['Register imported'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], dependsOn: [0] },
      { title: 'Export', description: 'CSV export.', acceptance: ['Export works'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], dependsOn: [1] },
    ],
  });

  it('keeps a foundation as its own step with its own lead, where a plain serial chain merges into one task', () => {
    expect(extractSpec(fence('orqestria-task-spec', chain(false))).spec!.subtasks).toEqual([]);
    const kept = extractSpec(fence('orqestria-task-spec', chain(true))).spec!;
    expect(kept.subtasks.map((s) => s.lead?.agent)).toEqual(['Lena', 'Leo', 'Leo']);
    expect(kept.subtasks[0]).toMatchObject({ foundation: true });
  });

  it('is asked for in the specification, and the project lead judges a foundation another teammate lays', async () => {
    const spec = chain(true);
    (spec.subtasks as Array<Record<string, unknown>>)[0]!.lead = { agent: 'Leo' };
    const { rt, backend, project, lena } = await hub(spec);
    rt.projectLead.update(project.id, { agentId: lena.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const task = await planned(rt, project.id, lena.id);
    expect(specPrompts(backend)[0]).toContain('"foundation"');
    const items = task.workItemIds.map((id) => rt.workItems.get(id)).filter((item) => item.parentId);
    const base = items.find((item) => item.title === 'Design the consent data model')!;
    expect(base.manualReviewerIds).toContain(lena.id);
    expect(items.find((item) => item.title === 'Export')!.manualReviewerIds).not.toContain(lena.id);
  });
  // Owner 2026-12-18: a backend lead wrote "clean, light, restrained" into the look's foundation and its designer built
  // exactly that, with no reference, no alternative and nobody to judge the look. The rule is the area's, not the look's:
  // here a lawyer lays a consent data model under a backend lead.
  it('leaves the way to the teammate who lays it: references, alternatives and a recorded choice its reviewers judge', async () => {
    const { rt, backend, project, lena, leo } = await hub(chain(true));
    rt.projectLead.update(project.id, { agentId: leo.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const task = await planned(rt, project.id, leo.id);
    const prompt = specPrompts(backend)[0]!;
    expect(prompt).toContain(FOUNDATION_RULE);
    expect(FOUNDATION_RULE).toContain('do not prescribe the way');
    expect(FOUNDATION_RULE).toContain('references and alternatives');
    expect(EXPERT_REVIEW_RULE).toContain('A foundation is judged in its own area too');
    const items = task.workItemIds.map((id) => rt.workItems.get(id)).filter((item) => item.parentId);
    const base = items.find((item) => item.title === 'Design the consent data model')!;
    const built = items.find((item) => item.title === 'Export')!;
    expect(base.runPolicy.foundation).toBe(true);
    expect(built.runPolicy.foundation).toBeUndefined();
    const phase = resolveStep('implementation');
    const prompts = (item: typeof base) => ({
      lead: buildLeadPrompt({ agent: rt.agents.get(lena.id), project, item, phase, attempt: 1, context: [], findings: [], humanNotes: [] }),
      review: buildReviewerPrompt({ agent: rt.agents.get(leo.id), item, phase, artifact: { kind: 'design', content: 'x', hash: 'h' } }),
    });
    expect(prompts(base).lead).toContain(FOUNDATION_LEAD_RULE);
    expect(prompts(base).lead).not.toContain(FOUNDATION_REVIEW_RULE);
    expect(prompts(base).review).toContain(FOUNDATION_REVIEW_RULE);
    expect(prompts(built).lead).not.toContain(FOUNDATION_LEAD_RULE);
    expect(prompts(built).review).not.toContain(FOUNDATION_REVIEW_RULE);
    // The person sees what the choice rests on: real references, alternatives in the area's own medium, and why one won.
    expect(FOUNDATION_LEAD_RULE).toContain('references');
    expect(FOUNDATION_LEAD_RULE).toContain('2 or 3 genuinely different alternatives');
    expect(FOUNDATION_LEAD_RULE).toContain('where the person sees them');
    expect(FOUNDATION_REVIEW_RULE).toContain('generic default');
    // The alternatives are made, not described, with what the role can make with; and the methods come from its own.
    expect(FOUNDATION_LEAD_RULE).toContain('with the tools your role has');
    expect(FOUNDATION_RULE).toContain('from that teammate\'s own methods');
  });
});
