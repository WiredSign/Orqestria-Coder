import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractSpec } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { PROJECT_LEAD_MANDATE } from '../src/projectLeadContext.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
let lead: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const ideas = () => rt.db.prepare("SELECT title FROM roadmap_proposals WHERE project_id = ? AND kind = 'idea' ORDER BY created_at, rowid").all(projectId).map((r) => (r as { title: string }).title);
const must = (title: string, reason = 'The agreed download flow cannot work without it.') => ({ title, parentId: null, reason });
async function commit(path: string, text: string) {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), text);
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', path]);
}

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) }) });
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
  for (let i = 0; i < 5; i++) rt.roadmap.createItem({ projectId, parentId: null, title: `Part ${i}`, committed: true }, 't');
});
afterEach(async () => { await rt.chat.idle(); await rt.roadmapAi.idle(); rt.close(); cleanup(dir); });

describe('what a project run adds to its scope', () => {
  it('reads roadmapMust, roadmapScopeAuthority and roadmapNextRelease from the specification', () => {
    const spec = extractSpec('```orqestria-task-spec\n' + JSON.stringify({
      title: 'Slice',
      description: 'd',
      acceptance: ['a'],
      lead: { agent: 'Orion' },
      reviewers: [],
      subtasks: [],
      reason: '',
      roadmapMust: [must('Session renewal'), { title: '', reason: 'x' }],
      roadmapScopeAuthority: 'expand',
      roadmapNextRelease: { releaseGoal: 'Release 2: cold-chain analytics', ideaIds: ['prop-1', 'item-2', ''] },
    }) + '\n```').spec;
    expect(spec?.roadmapMust).toEqual([{ title: 'Session renewal', parentId: null, reason: 'The agreed download flow cannot work without it.' }]);
    expect(spec?.roadmapScopeAuthority).toBe('expand');
    expect(spec?.roadmapNextRelease).toEqual({ releaseGoal: 'Release 2: cold-chain analytics', ideaIds: ['prop-1', 'item-2'] });
  });

  it('keeps all must-haves as pending ideas in proposing mode (roadmapScopeAuthority: propose)', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const result = rt.chat.applyProjectRunMust(task.id, [must('Audit trail export'), must('Offline sensor queue')], 'Orion', 'propose');
    expect(result).toEqual({ added: [], ideas: ['Audit trail export', 'Offline sensor queue'] });
    expect(rt.projectRun.get(projectId)!.scopeAuthority).toBe('propose');
    expect(rt.roadmap.items(projectId).some((item) => item.title === 'Audit trail export')).toBe(false);
    expect(ideas()).toEqual(['Audit trail export', 'Offline sensor queue']);
  });

  it('lifts the 20% must-have cap under expanded scope authority while still keeping owner decisions as ideas', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const result = rt.chat.applyProjectRunMust(task.id, [
      must('Cold-storage threshold calibration'),
      must('Sensor battery telemetry'),
      must('Receiving dock retry queue'),
      must('Change the subscription pricing tier for enterprise warehouses'),
    ], 'Orion', 'expand');
    expect(result.added).toHaveLength(3);
    expect(result.ideas).toEqual(['Change the subscription pricing tier for enterprise warehouses']);
    expect(rt.projectRun.get(projectId)!.scopeAuthority).toBe('expand');
    expect(rt.projectRun.get(projectId)!.mustAdded).toEqual(result.added);
    for (const id of result.added) {
      expect(rt.roadmap.item(projectId, id)).toMatchObject({ committed: true, origin: 'agent' });
      expect(rt.projectRun.get(projectId)!.scopeItemIds).toContain(id);
    }
  });

  it('promotes ideas to release + 1 committed scope only after the current release is proven and expanded authority is active', () => {
    for (const item of rt.roadmap.items(projectId)) {
      rt.roadmap.addCriterion(projectId, item.id, `${item.title} works end to end`, 't');
    }
    const uncommitted = rt.roadmap.createItem({
      projectId,
      parentId: null,
      title: 'Pallet weight reconciliation',
      description: 'Cross-checks scale readings against the manifest',
      committed: false,
    }, 't');
    const [pendingProposal, ownerProposal] = rt.roadmap.proposeIdeas(projectId, [
      { title: 'Dock door occupancy timeline', anchorItemId: null, description: 'Shows live dock turnaround times', reason: 'Prevents receiving bottlenecks' },
      { title: 'Charge customers a per-pallet surcharge', anchorItemId: null, description: 'Adds billing fees', reason: 'New revenue stream' },
    ], { chatMessageId: null, actor: 'Orion' });

    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;

    // While the current release still has unverified criteria, promotion is refused even with expand authority.
    expect(rt.chat.applyProjectRunNextRelease(task.id, {
      releaseGoal: 'Release 2: warehouse throughput',
      ideaIds: [pendingProposal!.id, uncommitted.id],
    }, 'Orion', 'expand')).toEqual({ release: 1, promotedItemIds: [], skippedIdeaIds: [] });

    // Verify all 5 committed items of release 1.
    const v1 = rt.roadmap.plan(projectId).version;
    for (const item of rt.roadmap.items(projectId).filter((i) => i.committed)) {
      rt.roadmapEvidence.confirm(projectId, item.id, v1, 'person');
    }
    expect(rt.projectRun.progress(projectId)?.state).toBe('done');

    const brief = rt.chat.projectRunBrief(task)!;
    expect(brief).toContain('CANDIDATE IDEAS FOR NEXT RELEASE');
    expect(brief).toContain('Dock door occupancy timeline');
    expect(brief).toContain('Pallet weight reconciliation');
    expect(brief).toContain('Never let the project drift');
    expect(PROJECT_LEAD_MANDATE).toContain('Never let the project drift');

    // In default ('must') or 'propose' authority, promoting to release + 1 is refused.
    expect(rt.chat.applyProjectRunNextRelease(task.id, {
      releaseGoal: 'Release 2: warehouse throughput',
      ideaIds: [pendingProposal!.id, uncommitted.id],
    }, 'Orion', 'must')).toEqual({ release: 1, promotedItemIds: [], skippedIdeaIds: [] });

    // With expanded authority, eligible ideas (both pending proposals and committed: false items) are promoted to release + 1,
    // while owner-reserved ideas stay pending for the person.
    const promoted = rt.chat.applyProjectRunNextRelease(task.id, {
      releaseGoal: 'Release 2: warehouse throughput',
      ideaIds: [pendingProposal!.id, uncommitted.id, ownerProposal!.id],
    }, 'Orion', 'expand');

    expect(promoted.release).toBe(2);
    expect(promoted.promotedItemIds).toHaveLength(2);
    expect(promoted.skippedIdeaIds).toEqual([ownerProposal!.id]);
    expect(rt.roadmap.plan(projectId)).toMatchObject({ release: 2, releaseGoal: 'Release 2: warehouse throughput' });
    for (const id of promoted.promotedItemIds) {
      expect(rt.roadmap.item(projectId, id).committed).toBe(true);
      expect(rt.projectRun.get(projectId)!.scopeItemIds).toContain(id);
    }
    expect(rt.db.prepare('SELECT status FROM roadmap_proposals WHERE id = ?').get(pendingProposal!.id)).toEqual({ status: 'applied' });
    expect(rt.roadmap.proposals(projectId).map((p) => p.id)).toEqual([ownerProposal!.id]);
    expect(rt.projectRun.get(projectId)!.promotedItemIds).toEqual(promoted.promotedItemIds);
    // Because the newly promoted release 2 parts are not verified yet, the run's progress is open again so it builds release 2.
    expect(rt.projectRun.progress(projectId)?.state).toBe('open');
    expect(rt.projectRun.settle(projectId)?.status).toBe('active');
  });

  it('builds a reasoned must-have as a committed part in scope and files the rest as ideas', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const result = rt.chat.applyProjectRunMust(task.id, [must('Session renewal'), { title: 'Dark mode', parentId: null, reason: '' }], 'Orion');
    const added = rt.roadmap.items(projectId).find((item) => item.title === 'Session renewal')!;
    expect(added).toMatchObject({ committed: true, origin: 'agent' });
    expect(rt.projectRun.get(projectId)!.scopeItemIds).toContain(added.id);
    expect(result).toEqual({ added: [added.id], ideas: ['Dark mode'] });
    expect(ideas()).toEqual(['Dark mode']);
  });

  it('files must-haves over the cap as ideas', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const result = rt.chat.applyProjectRunMust(task.id, [must('First'), must('Second')], 'Orion');
    expect(result.added).toHaveLength(1);
    expect(result.ideas).toEqual(['Second']);
  });

  it('files every entry as an idea at the Auto level, and an entry that is the owner’s call at any level', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(rt.chat.applyProjectRunMust(task.id, [must('Change the pricing for document downloads')], 'Orion').ideas).toEqual(['Change the pricing for document downloads']);
    rt.projectLead.update(projectId, { agentId: lead, autonomy: 'auto', instructions: '', expectedRevision: 1 }, 'person');
    expect(rt.chat.applyProjectRunMust(task.id, [must('Session renewal')], 'Orion').ideas).toEqual(['Session renewal']);
    expect(rt.roadmap.items(projectId).some((item) => item.title === 'Session renewal')).toBe(false);
  });

  it('elaborates unassessed committed scope parts before build at Autonomous level, keeps children as ideas, and lets the run finish when verified', async () => {
    const elaboratePrompts: string[] = [];
    const specPrompts: string[] = [];
    rt.close();
    rt = makeRuntime(dir, {}, {
      backend: new ScriptedBackend({
        script: (req) => {
          if (req.prompt.includes("You are helping to work out one part of a software project's Roadmap")) {
            elaboratePrompts.push(req.prompt);
            return {
              answer: '```json\n' + JSON.stringify({
                description: 'Alerts warehouse staff when a cold-storage sensor exceeds the threshold.',
                criteria: ['An excursion over 8 °C raises an alert within 60 seconds'],
                children: [{ key: 'c1', parentKey: null, title: 'SMS escalation roster', description: 'Paging schedule for night shifts', criteria: ['Escalates after 10 minutes'] }],
                similarItemId: null,
              }) + '\n```',
            };
          }
          if (req.prompt.includes('Now write the specification')) specPrompts.push(req.prompt);
          return { answer: 'Thinking.' };
        },
      }),
    });
    repo = await makeRepo(dir, 'warehouse-repo');
    projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
    lead = rt.agents.list().find((a) => a.name === 'Orion')?.id ?? rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
    rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
    const sensor = rt.roadmap.createItem({ projectId, parentId: null, title: 'Cold-chain temperature alerts', committed: true }, 't');
    const barcode = rt.roadmap.createItem({ projectId, parentId: null, title: 'Barcode intake', description: 'Owner-written intake note.', committed: true }, 't');
    rt.roadmap.addCriterion(projectId, barcode.id, 'Scans EAN-13 labels into the receiving log', 't');

    await commit('docs/project-run/research.md', '# Cold-chain sensor standards');
    await commit('docs/project-run/business-plan.md', '# Warehouse operations plan');
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    rt.projectRun.noteInterface(projectId, 'none', 'Orion');
    expect(rt.projectRun.progress(projectId)?.withoutCriteria).toEqual([sensor.id]);

    const buildTask = rt.chat.continueProjectRun(projectId)!;
    expect(buildTask.settings.projectRunStage).toBe('build');
    await rt.chat.idle();

    expect(elaboratePrompts).toHaveLength(1);
    expect(elaboratePrompts[0]).toContain('Cold-chain sensor standards');
    expect(elaboratePrompts[0]).toContain('Warehouse operations plan');
    expect(rt.roadmap.item(projectId, sensor.id).description).toBe('Alerts warehouse staff when a cold-storage sensor exceeds the threshold.');
    expect(rt.roadmap.item(projectId, barcode.id).description).toBe('Owner-written intake note.');
    const criteria = rt.roadmap.criteria(projectId).filter((c) => c.itemId === sensor.id);
    expect(criteria.map((c) => c.text)).toEqual(['An excursion over 8 °C raises an alert within 60 seconds']);
    expect(rt.projectRun.get(projectId)!.scopeItemIds).toEqual([sensor.id, barcode.id]);
    expect(ideas()).toEqual(['SMS escalation roster']);
    expect(specPrompts[0]).toContain('An excursion over 8 °C raises an alert within 60 seconds');

    const version = rt.roadmap.plan(projectId).version;
    rt.roadmapEvidence.confirm(projectId, sensor.id, version, 'person');
    rt.roadmapEvidence.confirm(projectId, barcode.id, version, 'person');
    expect(rt.projectRun.progress(projectId)).toMatchObject({ withoutCriteria: [], total: 2, verified: 2, state: 'done' });
    expect(rt.projectRun.settle(projectId)).toMatchObject({ status: 'active' });
    rt.projectRun.noteSlice(projectId, 'ideate', 1);
    expect(rt.projectRun.settle(projectId)).toMatchObject({ status: 'done', stoppedReason: 'done' });
  });

  it('leaves unassessed committed parts untouched at the Auto level', async () => {
    const sensor = rt.roadmap.items(projectId)[0]!;
    await commit('docs/project-run/research.md', '# Research');
    await commit('docs/project-run/business-plan.md', '# Business plan');
    rt.projectLead.update(projectId, { agentId: lead, autonomy: 'auto', instructions: '', expectedRevision: 1 }, 'person');
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const result = await rt.chat.elaborateProjectRunScope(projectId, 'Orion');
    expect(result).toEqual({ elaborated: [], ideas: [] });
    expect(rt.projectRun.progress(projectId)?.withoutCriteria).toContain(sensor.id);
  });
});
