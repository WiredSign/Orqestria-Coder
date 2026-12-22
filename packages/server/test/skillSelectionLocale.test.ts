import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { parseSkillFile, type SkillScope } from '../src/skills.ts';
import { buildLeadPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { parsePlan } from '../src/workflow/planning.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const BUILTIN = resolve(import.meta.dirname, '../skills');
const runtimes: Runtime[] = [];
// Keep fixture databases available for inspection and recovery.
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); });

async function fixture() {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const agent = rt.agents.create({ name: 'Selection fixture', role: 'Developer', provider: 'codex' }, 'test');
  const create = (name: string, description = '', body = `# ${name}\n\nFixture instructions.`) =>
    rt.skills.create({ name, description, body, projectId: project.id }, 'test');
  const select = (extra: Partial<Parameters<typeof rt.skills.select>[0]> & { text?: string; skillKeywords?: string[] } = {}) => {
    const scope: SkillScope = { agentId: agent.id, projectId: project.id, phase: 'implementation' };
    return rt.skills.select({ ...scope, ...extra });
  };
  return { rt, project, agent, create, select };
}

describe('multilingual dynamic skill selection', () => {
  it('selects the same explicit skill for different languages and ignores prose and legacy keywords', async () => {
    const { create, select } = await fixture();
    const method = create('database-migrations', 'Database migrations and rollback');
    for (const text of ['Plan a database migration', 'Tervezd meg az adatbázis-migrációt']) {
      expect(select({ text, skillIds: [method.id, 'missing-id'] }).selected.map(skill => skill.skillId)).toEqual([method.id]);
    }
    expect(select({ text: 'database-migrations' }).selected).toEqual([]);
    expect(select({ text: 'database-migrations', skillKeywords: ['database', 'migrations'] }).selected).toEqual([]);
  });

  it('parses bounded unique skill IDs in a generated plan', () => {
    const plan = (skillIds: unknown) => parsePlan(JSON.stringify({ items: [{ key: 'a', title: 'Migration', skillIds }] }));
    expect(plan(['method-one', 'method-two'])).toMatchObject({ plan: { items: [{ skillIds: ['method-one', 'method-two'] }] } });
    expect(plan(['method-one', 'method-one'])).toHaveProperty('error');
    expect(plan(Array.from({ length: 21 }, (_, index) => `id-${index}`))).toHaveProperty('error');
  });

  it('gives a run the skills its work item\'s explicit IDs request', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: (req) => {
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'pagos.txt'), 'x\n');
      return { answer: 'Hecho.' };
    } });
    const rt = makeRuntime(dir, {}, { backend, skillHomeDir: join(dir, 'skill-home') });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const lead = rt.agents.create({ name: 'Lead', role: 'Developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Reviewer', role: 'Reviewer', provider: 'codex' }, 'test');
    const content = readFileSync(join(BUILTIN, 'failed-payments-refunds-disputes', 'SKILL.md'), 'utf8');
    const skill = rt.skills.create({ name: 'failed-payments-refunds-disputes', description: parseSkillFile(content).frontmatter.description as string, body: content, projectId: project.id }, 'test');
    rt.skills.assign({ skillId: skill.id, agentId: lead.id, mode: 'dynamic' }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Pagos con reembolsos', runPolicy: { skillIds: [skill.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const leadCall = backend.calls.find((call) => call.role === 'lead' && call.agent.id === lead.id);
    expect(leadCall?.prompt).toContain('SKILL failed-payments-refunds-disputes');
  });

  it('does not let explicit IDs or pins bypass trust, project activation, assigned-agent scope or disabled rules', async () => {
    const { rt, project, agent, create, select } = await fixture();
    const names = ['payment-untrusted', 'payment-blocked', 'payment-inactive', 'payment-scoped', 'payment-disabled'];
    const [untrusted, blocked, inactive, scoped, disabled] = names.map((name) => create(name, 'Payment security'));
    rt.skills.setTrust(untrusted!.id, 'untrusted', 'test');
    rt.skills.setTrust(blocked!.id, 'blocked', 'test');
    rt.skills.deactivate(project.id, inactive!.id, 'test');
    const other = rt.agents.create({ name: 'Other developer', role: 'Developer', provider: 'codex' }, 'test');
    rt.skills.setAgents(scoped!.id, [other.id], 'test');
    rt.skills.assign({ skillId: disabled!.id, agentId: agent.id, mode: 'disabled' }, 'test');
    expect(select({ skillIds: [untrusted!, blocked!, inactive!, scoped!, disabled!].map(skill => skill.id) }).selected).toEqual([]);
    expect(select({ pinnedSkillIds: [untrusted!.id, blocked!.id, inactive!.id, scoped!.id, disabled!.id], stepSkillIds: [inactive!.id] }).selected).toEqual([]);
  });

  it('reserves task-requested methods before ambient context while keeping owner pins first', async () => {
    const { rt, agent, create, select } = await fixture();
    const pin = create('owner-policy', '', 'P'.repeat(8_000));
    const baseline = create('general-background', '', 'B'.repeat(8_000));
    const extra = create('general-reference', '', 'R'.repeat(8_000));
    for (const skill of [baseline, extra]) rt.skills.assign({ skillId: skill.id, agentId: agent.id, mode: 'mandatory' }, 'test');
    const method = create('reconciliation-method', '', 'D'.repeat(5_000));
    const selected = select({ pinnedSkillIds: [pin.id], skillIds: [method.id] }).selected;
    expect(selected.find(skill => skill.skillId === pin.id)?.body).toBe(pin.body);
    expect(selected.find(skill => skill.skillId === method.id)?.body).toBe(method.body);
    expect(selected.reduce((sum, skill) => sum + skill.body.length, 0)).toBeLessThanOrEqual(20_000);
    expect(selected.filter(skill => skill.truncated).every(skill => [baseline.id, extra.id].includes(skill.skillId))).toBe(true);
  });

  it('keeps read pointers for forced and explicit skills beyond the shared prompt budget', async () => {
    const { rt, project, agent, create, select } = await fixture();
    const pin = create('manual-pin', '', 'P'.repeat(9_000));
    const step = create('workflow-step', '', 'S'.repeat(8_000));
    const mandatory = create('mandatory-baseline', '', 'M'.repeat(4_000));
    rt.skills.assign({ skillId: mandatory.id, agentId: agent.id, mode: 'mandatory' }, 'test');
    const explicit = create('structured-method', '', 'D'.repeat(4_000));
    const selected = select({ pinnedSkillIds: [pin.id], stepSkillIds: [step.id], skillIds: [explicit.id] }).selected;
    expect(selected.map(skill => [skill.skillId, skill.mode, skill.body.length, Boolean(skill.truncated)])).toEqual([
      [pin.id, 'pinned', 8_000, true], [step.id, 'pinned', 8_000, false],
      [mandatory.id, 'mandatory', 0, true], [explicit.id, 'dynamic', 4_000, false],
    ]);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Build within the approved scope' }, 'test');
    const prompt = buildLeadPrompt({ agent, project, item, phase: resolveStep('implementation'), attempt: 1,
      context: [], findings: [], humanNotes: [], skills: selected });
    expect(prompt).toContain(`call read_catalog_skill with skillId "${mandatory.id}" and contentHash "${mandatory.contentHash}"`);
    expect(prompt).not.toContain('M'.repeat(100));
    expect(prompt).toContain(explicit.body);
  });
});
