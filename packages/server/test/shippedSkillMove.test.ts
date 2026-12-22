import { cpSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function skillFile(root: string, name: string, description: string, body = `# ${name}\n\nSteps.`): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
}

/** The data folder of `dir` with its shipped skills in `shipped`; the runtime open before is closed first. */
function open(shipped: string): Runtime {
  for (const rt of runtimes.splice(0)) rt.close();
  const rt = makeRuntime(dir!, {}, { skillHomeDir: join(dir!, 'skill-home'), builtinSkillDir: shipped });
  runtimes.push(rt);
  return rt;
}

/** The shipped skills of the installation in `folder`, copied there as an installer or a checkout would. */
function install(folder: string, from?: string): string {
  const shipped = join(dir!, folder, 'skills');
  if (from) {
    cpSync(from, shipped, { recursive: true });
    return shipped;
  }
  skillFile(shipped, 'testing-discipline', 'Write and run tests for every change');
  skillFile(shipped, 'laravel-conventions', 'Laravel conventions: Eloquent, migrations, form requests');
  skillFile(shipped, 'seo-basics', 'SEO basics for pages: titles, meta descriptions, headings');
  skillFile(shipped, 'secure-coding', 'Secure coding: input validation, secrets, injection');
  writeFileSync(join(shipped, 'templates.json'), JSON.stringify({ defaults: ['testing-discipline', 'secure-coding'], templates: [] }));
  return shipped;
}


/**
 * An installation with a person's choices on its shipped skills: a rule (Leo always gets
 * laravel-conventions), an agent limit (seo-basics for Leo only), project switches (seo-basics and
 * laravel-conventions on, the default testing-discipline off), a skill turned off everywhere
 * (secure-coding), a pin (seo-basics) and a workflow step skill (testing-discipline).
 */
async function setup() {
  dir = scratchDir();
  const shipped = install('install-a');
  const rt = open(shipped);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  const maya = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 't');
  await rt.skills.discover('t');
  const id = (name: string) => rt.skills.builtinIdByName(name)!;
  rt.skills.assign({ skillId: id('laravel-conventions'), agentId: leo.id, mode: 'mandatory' }, 'u');
  rt.skills.setAgents(id('seo-basics'), [leo.id], 'u');
  rt.skills.activate(project.id, [id('seo-basics'), id('laravel-conventions')], 'u');
  rt.skills.deactivate(project.id, id('testing-discipline'), 'u');
  rt.skills.setActive(id('secure-coding'), false, 'u');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add a login form', runPolicy: { skillIds: [id('laravel-conventions')] } }, 'u');
  rt.workItems.update(item.id, { pinnedSkillIds: [id('seo-basics')] }, 'u');
  const small = rt.workflows.get('small');
  const steps = small.steps.map((s): StepSettings => (s.type === 'implementation' ? { ...s, skillIds: [id('testing-discipline')] } : s));
  rt.workflows.save('small', { ...small, steps }, small.version, 'u');
  /** What Leo and Maya get in the implementation step of the work item, as names and reasons. */
  const given = (runtime: Runtime) => Object.fromEntries([leo, maya].map((agent) => {
    const step = runtime.workflows.get('small').steps.find((s) => s.type === 'implementation')!;
    const selection = runtime.skills.select({
      agentId: agent.id, phase: 'implementation', projectId: project.id,
      pinnedSkillIds: runtime.workItems.get(item.id).pinnedSkillIds, stepSkillIds: step.skillIds ?? [],
      skillIds: runtime.workItems.get(item.id).runPolicy.skillIds,
    });
    return [agent.name, {
      selected: selection.selected.map((s) => `${s.name} (${s.mode})`).sort(),
      skipped: selection.skipped.map((s) => `${s.name}: ${s.reason}`).sort(),
    }];
  }));
  return { rt, shipped, project, leo, maya, item, given };
}

const EXPECTED = {
  Leo: {
    selected: ['laravel-conventions (mandatory)', 'seo-basics (pinned)'],
    skipped: ['testing-discipline: set on this step in the workflow, but off in this project'],
  },
  Maya: {
    selected: ['laravel-conventions (dynamic)'],
    skipped: ['seo-basics: pinned to this work item, but limited to its assigned agents', 'testing-discipline: set on this step in the workflow, but off in this project'],
  },
};

function builtinRows(rt: Runtime) {
  return rt.skills.list().filter((s) => s.origin === 'builtin');
}

/**
 * What versions before 2026-10-19 did on finding the shipped skills in `shipped`: a second row of
 * each shipped skill there, trusted as it ships, and the rows from before missing.
 */
function copyAsEarlierVersionsDid(rt: Runtime, shipped: string): void {
  const real = realpathSync(shipped);
  const rows = rt.db.prepare("SELECT id, origin_path FROM skills WHERE origin = 'builtin'").all() as Array<{ id: string; origin_path: string }>;
  for (const row of rows) {
    const path = join(real, row.origin_path.split('/').slice(-2).join('/'));
    rt.db.prepare(`
      INSERT INTO skills (id, name, description, source, origin, origin_path, project_id, version, content_hash, body, frontmatter, executable, trust, trusted_hash, status, reviewed_by, reviewed_at, created_at, updated_at)
      SELECT lower(hex(randomblob(16))), name, description, source, origin, ?, project_id, version, content_hash, body, frontmatter, executable, 'trusted', content_hash, 'available', 'Orqestria', updated_at, updated_at, updated_at
      FROM skills WHERE id = ?
    `).run(path, row.id);
    rt.db.prepare("UPDATE skills SET status = 'missing' WHERE id = ?").run(row.id);
  }
}

describe('Shipped skills found in another folder', () => {
  it('keeps each shipped skill, with its rules, project switches, pins and step skills, when the folder moves', async () => {
    const { rt: before, shipped, given } = await setup();
    expect(given(before)).toEqual(EXPECTED);
    const ids = builtinRows(before).map((s) => [s.name, s.id]);

    // Orqestria installed somewhere else, a moved checkout, or another worktree on the same data folder.
    const moved = install('install-b', shipped);
    skillFile(moved, 'laravel-conventions', 'Laravel conventions: Eloquent, migrations, form requests', '# Laravel\n\nA newer version.');
    const rt = open(moved);
    const report = await rt.skills.discover('t');

    expect(report).toMatchObject({ added: 0, changed: 1, missing: 0, moved: 4 });
    const rows = builtinRows(rt);
    expect(rows.map((s) => [s.name, s.id])).toEqual(ids);
    expect(rows.every((s) => s.status === 'available' && s.originPath!.startsWith(realpathSync(moved)))).toBe(true);
    expect(rows.find((s) => s.name === 'laravel-conventions')).toMatchObject({ trust: 'trusted', usable: true });
    expect(rows.find((s) => s.name === 'secure-coding')).toMatchObject({ trust: 'blocked' });
    expect(given(rt)).toEqual(EXPECTED);

    // And back again: the rows follow the folder in use.
    const back = open(shipped);
    expect(await back.skills.discover('t')).toMatchObject({ added: 0, missing: 0, moved: 4 });
    expect(builtinRows(back).map((s) => [s.name, s.id, s.status])).toEqual(ids.map(([name, id]) => [name, id, 'available']));
    expect(given(back)).toEqual(EXPECTED);
  });

  it('moves what an earlier second copy left on the old rows to the shipped skills in use', async () => {
    const { rt: before, shipped, given } = await setup();
    expect(given(before)).toEqual(EXPECTED);
    const old = new Map(builtinRows(before).map((s) => [s.name, s.id]));

    const moved = install('install-b', shipped);
    const rt = open(moved);
    copyAsEarlierVersionsDid(rt, moved);
    expect(given(rt)).not.toEqual(EXPECTED);

    const report = await rt.skills.discover('t');
    expect(report).toMatchObject({ added: 0, missing: 0, moved: 0, merged: 4 });
    const available = builtinRows(rt).filter((s) => s.status === 'available');
    expect(available.map((s) => s.name).sort()).toEqual([...old.keys()].sort());
    expect(available.every((s) => old.get(s.name) !== s.id)).toBe(true);
    expect(given(rt)).toEqual(EXPECTED);
    expect(available.find((s) => s.name === 'secure-coding')).toMatchObject({ trust: 'blocked', reviewedBy: 'u' });
    expect(available.find((s) => s.name === 'seo-basics')).toMatchObject({ agentScope: 'assigned' });

    // Nothing is left on the old rows; they stay in the catalog as missing.
    for (const id of old.values()) {
      expect(rt.skills.get(id)).toMatchObject({ status: 'missing', assignments: [] });
      expect(rt.db.prepare('SELECT COUNT(*) AS n FROM project_skills WHERE skill_id = ?').get(id)).toEqual({ n: 0 });
    }
    expect(await rt.skills.discover('t')).toMatchObject({ added: 0, moved: 0, merged: 0 });
    expect(given(rt)).toEqual(EXPECTED);
  });

  it('keeps what a person set on the copy in use, and never brings back a rule taken off it', async () => {
    const { project, leo, shipped } = await setup();
    const moved = install('install-b', shipped);
    const rt = open(moved);
    copyAsEarlierVersionsDid(rt, moved);
    const current = (name: string) => builtinRows(rt).find((s) => s.name === name && s.status === 'available')!.id;
    // Set on the copies before this version: a rule of another mode, a switch the other way, a review.
    rt.skills.assign({ skillId: current('laravel-conventions'), agentId: leo.id, mode: 'dynamic' }, 'u');
    rt.skills.deactivate(project.id, current('seo-basics'), 'u');
    rt.skills.setTrust(current('secure-coding'), 'trusted', 'u');

    await rt.skills.discover('t');
    expect(rt.skills.assignments({ skillId: current('laravel-conventions') }).map((a) => [a.agentId, a.phase, a.projectId, a.mode])).toEqual([[leo.id, null, null, 'dynamic']]);
    expect(rt.skills.activeSkillIds(project.id).has(current('seo-basics'))).toBe(false);
    expect(rt.skills.get(current('secure-coding'))).toMatchObject({ trust: 'trusted', usable: true });

    // A rule taken off the copy in use stays off on the next scan.
    const rule = rt.skills.assignments({ skillId: current('laravel-conventions') })[0]!;
    rt.skills.unassign(rule.id, 'u');
    await rt.skills.discover('t');
    expect(rt.skills.assignments({ agentId: leo.id }).filter((a) => a.skillId === current('laravel-conventions'))).toEqual([]);
  });
});
