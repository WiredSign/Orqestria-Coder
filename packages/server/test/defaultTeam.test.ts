import { GAME_ENGINE_SPECIALISTS } from '../src/specialists/gameEngines.ts';
import { DOMAIN_SPECIALISTS, SPECIALISTS as BUSINESS_SPECIALISTS } from '../src/specialists/index.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultTeam, seedMissingDefaultTeam, type SkillRule } from '../src/defaultTeam.ts';
import type { Agent } from '../src/agents.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { DYNAMIC_CHARS, DYNAMIC_RUN_CHARS, loadSkillCatalog, MANDATORY_CHARS, TOTAL_CHARS } from '../src/skills.ts';
import { roleKinds, SHIPPED_ROLE_KINDS } from '../src/roleKinds.ts';
import { DYNAMIC_COVERS, PHASES, REVIEWER_ROLES, roleScore, type PhaseId } from '../src/workflow/templates.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SPECIALISTS = [...BUSINESS_SPECIALISTS, ...GAME_ENGINE_SPECIALISTS];
const here = dirname(fileURLToPath(import.meta.url));
const SHIPPED = resolve(here, '../skills');
const UI_ASSETS = resolve(here, '../../ui/assets');

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  // Keep fixture databases available for inspection and recovery.
  dir = undefined;
});

const OPUS = { provider: 'claude-code', model: 'opus', effort: 'high' };
const ASTRA = { provider: 'codex', model: 'astra', effort: 'high' };
const ARGON = { provider: 'antigravity', model: 'argon', effort: 'high' };

/** The default engines by member, as the design lists them (spec goal 5); the test does not read them from the source. */
const ENGINE_GROUPS = [
  {
    names: ['Leo', 'Orion', 'Aria', 'Lara', 'Finn', 'Mira', 'Echo', 'Pixel', 'Otto', 'Dex', 'Blake', 'Sync', 'Tenant', 'Axel', 'Craft', 'Graph'],
    engine: { provider: 'claude-code', preferredModel: 'opus', fallbackModels: [], preferredEffort: 'high', fallbackEngines: [ASTRA, ARGON] },
  },
  {
    names: ['Vera', 'Ada', 'Prism', 'A11y', 'Flow', 'Quinn', 'Proof', 'Repro', 'Patch', 'Pulse', 'Permit', 'Meter', 'Nova'],
    engine: { provider: 'codex', preferredModel: 'astra', fallbackModels: [], preferredEffort: 'high', fallbackEngines: [OPUS, ARGON] },
  },
  {
    names: ['Atlas', 'Lexa', 'Radar', 'Focus', 'Maya', 'Clara', 'Inno', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa'],
    engine: { provider: 'antigravity', preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high', fallbackEngines: [OPUS, ASTRA] },
  },
  {
    names: ['Cleo'],
    engine: {
      provider: 'claude-code',
      preferredModel: 'sonnet',
      fallbackModels: [],
      preferredEffort: null,
      fallbackEngines: [{ provider: 'codex', model: 'sol', effort: null }, { provider: 'antigravity', model: 'flash', effort: null }],
    },
  },
];

const ALL_SPECIALISTS = [...SPECIALISTS, ...DOMAIN_SPECIALISTS];
const LEGACY_TEAM = DEFAULT_TEAM.filter((m) => !ALL_SPECIALISTS.some((s) => s.name === m.name));

const expectedEngine = (name: string) => ENGINE_GROUPS.find((g) => g.names.includes(name))!.engine;
const engineOf = (a: Agent) => ({ provider: a.provider, preferredModel: a.preferredModel, fallbackModels: a.fallbackModels, preferredEffort: a.preferredEffort, fallbackEngines: a.fallbackEngines });

type Earlier = { provider: 'claude-code' | 'codex' | 'antigravity'; preferredModel: string | null; fallbackModels: string[]; preferredEffort: string | null };
/** What each member shipped with before the chains. */
const earlierDefault = (name: string): Earlier => {
  if (name === 'Aria' || name === 'Orion') return { provider: 'claude-code', preferredModel: null, fallbackModels: [], preferredEffort: null };
  if (name === 'Atlas') return { provider: 'antigravity', preferredModel: 'gemini-4-argon-medium', fallbackModels: [], preferredEffort: null };
  if (['Inno', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa'].includes(name)) return { provider: 'antigravity', preferredModel: 'gemini-3.8-flash-low', fallbackModels: [], preferredEffort: null };
  if (name === 'Cleo') return { provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: [], preferredEffort: null };
  return { provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' };
};

/** An installation whose whole team is on the earlier defaults, but for what `change` gives a member. */
async function installation(change: (name: string) => Partial<Earlier & { fallbackEngines: Agent['fallbackEngines'] }> = () => ({})) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
  runtimes.push(rt);
  await rt.skills.discover('t');
  for (const member of LEGACY_TEAM) rt.agents.create({ name: member.name, role: member.role, ...earlierDefault(member.name), ...change(member.name) }, 't');
  return rt;
}
const agentOf = (rt: Runtime, name: string) => rt.agents.list().find((a) => a.name === name)!;

const GAME_SPECIALISTS = [
  { name: 'Jett', portrait: '113.png', roleModel: 'Steve Swink', skills: ['unity-gameplay-systems', 'unity-character-game-feel', 'unity-gameplay-progression-save', 'unity-input-rebinding', 'unity-combat-physics', 'unity-cinemachine-cameras', 'unity-gameplay-ui-accessibility'] },
  { name: 'Lumi', portrait: '126-w.png', roleModel: 'Ben Cloward', skills: ['unity-technical-art', 'unity-shader-vfx', 'unity-art-asset-pipeline', 'unity-animation-rigging', 'unity-urp-render-graph', 'unity-lighting-probe-volumes', 'unity-terrain-world-building'] },
  { name: 'Soren', portrait: '127.png', roleModel: 'Craig Reynolds', skills: ['unity-npc-behavior', 'unity-npc-navigation-perception', 'unity-npc-ai-debugging', 'unity-behavior-tree-graphs', 'unity-utility-ai-decisions', 'unity-npc-squads-crowds', 'unity-ai-scenario-testing'] },
];

describe('The default team', () => {
  it('seeds the game specialists with their own skills and enforces their limits even for pins and workflow steps', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    const names = GAME_SPECIALISTS.flatMap((s) => s.skills);
    const specialistSkills = rt.skills.list().filter((s) => names.includes(s.name));
    expect(specialistSkills).toHaveLength(21);
    // Discovery starts closed, even before the agents have been created.
    expect(specialistSkills.every((s) => s.agentScope === 'assigned' && s.usable)).toBe(true);
    const seeded = seedDefaultTeam(rt, 't');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const ids = specialistSkills.map((s) => s.id);
    const pick = (agentId: string, forced: 'pinnedSkillIds' | 'stepSkillIds') => rt.skills.select({
      agentId, phase: 'implementation', projectId: project.id, [forced]: ids,
    });
    for (const spec of GAME_SPECIALISTS) {
      const agent = agentOf(rt, spec.name);
      expect(agent).toMatchObject({ avatarUrl: `/agents/portraits/${spec.portrait}`, provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'high' });
      expect(agent.persona.thinkingDna).toContain(spec.roleModel);
      const assigned = rt.skills.assignments({ agentId: agent.id }).filter((a) => ids.includes(a.skillId));
      expect(assigned.map((a) => [specialistSkills.find((s) => s.id === a.skillId)?.name, a.mode]).sort()).toEqual(spec.skills.map((name, i) => [name, i === 0 ? 'mandatory' : 'dynamic']).sort());
    }
    for (const agent of seeded) {
      const allowed = GAME_SPECIALISTS.find((s) => s.name === agent.name)?.skills ?? [];
      for (const forced of ['pinnedSkillIds', 'stepSkillIds'] as const) {
        const selection = pick(agent.id, forced);
        expect(selection.selected.filter((s) => names.includes(s.name)).map((s) => s.name).sort(), `${agent.name}: ${forced}`).toEqual([...allowed].sort());
        expect(selection.skipped.filter((s) => ids.includes(s.skillId) && s.reason.includes('limited to its assigned agents'))).toHaveLength(21 - allowed.length);
      }
    }
    // A disabled owner rule still wins over a pin, and rescanning retains both modes and scope.
    const jett = agentOf(rt, 'Jett');
    const skill = specialistSkills.find((s) => s.name === 'unity-gameplay-systems')!;
    rt.skills.assign({ skillId: skill.id, agentId: jett.id, mode: 'disabled' }, 'u');
    await rt.skills.discover('t');
    expect(rt.skills.get(skill.id).agentScope).toBe('assigned');
    expect(pick(jett.id, 'pinnedSkillIds').selected.some((s) => s.skillId === skill.id)).toBe(false);
  });

  it('backfills the three specialists once and preserves customized, renamed and deleted agents', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    // An existing installation includes the earlier Unity specialist.
    for (const member of DEFAULT_TEAM.filter((m) => !GAME_SPECIALISTS.some((s) => s.name === m.name))) {
      rt.agents.create({ name: member.name, role: member.role, provider: member.provider, preferredModel: member.preferredModel, fallbackEngines: member.fallbackEngines.map((e) => ({ ...e })) }, 't');
    }
    const customized = rt.agents.create({ name: 'Jett', role: 'My custom gameplay role', provider: 'codex', persona: { expertise: 'Keep my instructions' } }, 'u');
    expect(seedMissingDefaultTeam(rt, 'system').added.map((a) => a.name)).toEqual(['Lumi', 'Soren']);
    expect(rt.agents.get(customized.id)).toMatchObject({ role: 'My custom gameplay role', provider: 'codex', persona: { expertise: 'Keep my instructions' } });
    expect(rt.skills.assignments({ agentId: customized.id })).toEqual([]);
    for (const spec of GAME_SPECIALISTS.slice(1)) expect(rt.skills.assignments({ agentId: agentOf(rt, spec.name).id }).filter((a) => rt.skills.get(a.skillId).name.startsWith('unity-'))).toHaveLength(7);
    rt.agents.update(agentOf(rt, 'Lumi').id, { name: 'My Artist' }, 'u');
    rt.db.prepare('DELETE FROM skill_assignments WHERE agent_id = ?').run(agentOf(rt, 'Soren').id);
    rt.db.prepare('DELETE FROM agents WHERE id = ?').run(agentOf(rt, 'Soren').id);
    await rt.skills.discover('t');
    expect(seedMissingDefaultTeam(rt, 'system').added).toEqual([]);
    expect(rt.agents.list().some((a) => a.name === 'Lumi' || a.name === 'Soren')).toBe(false);
    expect(rt.skills.list().filter((s) => GAME_SPECIALISTS.flatMap((g) => g.skills).includes(s.name)).every((s) => s.agentScope === 'assigned')).toBe(true);
  });

  it('brings a member a new release ships into no existing project; a lead there may staff it', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    for (const member of DEFAULT_TEAM.filter((m) => !GAME_SPECIALISTS.some((s) => s.name === m.name))) {
      rt.agents.create({ name: member.name, role: member.role, provider: member.provider, preferredModel: member.preferredModel, fallbackEngines: member.fallbackEngines.map((e) => ({ ...e })) }, 't');
    }
    const projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
    const added = seedMissingDefaultTeam(rt, 'system').added;
    expect(added.length).toBeGreaterThan(0);
    const active = rt.agents.listForProject(projectId).map((a) => a.id);
    for (const agent of added) expect(active).not.toContain(agent.id);
    expect(rt.agents.staffInProject(projectId, [added[0]!.id], 'agent:lead').activated).toEqual([added[0]!.id]);
  });

  it('seeds Inno globally with the supplied portrait and opportunity research skills', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    const seeded = seedDefaultTeam(rt, 't');
    const inno = seeded.find((a) => a.name === 'Inno')!;
    expect(inno).toMatchObject({ role: 'Product innovation and opportunity strategist', avatarUrl: '/agents/portraits/53.jpg' });
    expect(inno.persona.thinkingDna).toContain('web research');
    const brainstormingSkill = readFileSync(join(SHIPPED, 'innovation-brainstorming', 'SKILL.md'), 'utf8');
    expect(brainstormingSkill).toContain('If web research tools are available');
    expect(brainstormingSkill).toContain('Identify what is evidence, inference, and unknown.');
    const names = new Map(rt.skills.list().map((s) => [s.id, s.name]));
    expect(rt.skills.assignments({ agentId: inno.id }).map((a) => names.get(a.skillId)).filter((name) => name !== 'business-project-foundations').sort()).toEqual([
      'innovation-brainstorming', 'market-research', 'pricing-packaging', 'user-research-synthesis',
    ]);
  });

  it('backfills Inno without overwriting a same-name agent a person already edited', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    for (const name of ['Leo', 'Orion', 'Aria', 'Maya', 'Nova', 'Atlas']) rt.agents.create({ name, role: 'Developer', provider: 'claude-code' }, 't');
    const inno = rt.agents.create({ name: 'Inno', role: 'My custom role', provider: 'codex', persona: { expertise: 'My own agent' } }, 'u');
    const { added } = seedMissingDefaultTeam(rt, 'system');
    expect(added.some((a) => a.name === 'Inno')).toBe(false);
    expect(rt.agents.get(inno.id)).toMatchObject({ role: 'My custom role', persona: { expertise: 'My own agent' }, provider: 'codex' });
    rt.db.prepare('DELETE FROM agents WHERE id = ?').run(inno.id);
    expect(seedMissingDefaultTeam(rt, 'system').added.some((a) => a.name === 'Inno')).toBe(false);
    expect(rt.agents.list().some((a) => a.name === 'Inno')).toBe(false);
  });

  it('gives Leo, Aria, Orion, Atlas, Lara, Vera and Ada their shipped skills and models, and the others no skill rules', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    const seeded = seedDefaultTeam(rt, 't');
    expect(seeded.map((a) => a.name)).toEqual(['Leo', 'Orion', 'Aria', 'Lara', 'Vera', 'Ada', 'Finn', 'Mira', 'Echo', 'Pixel', 'Otto', 'Dex', 'Quinn', 'A11y', 'Blake', 'Prism', 'Sync', 'Patch', 'Pulse', 'Repro', 'Tenant', 'Permit', 'Axel', 'Proof', 'Craft', 'Graph', 'Flow', 'Meter', 'Focus', 'Radar', 'Clara', 'Lexa', 'Maya', 'Nova', 'Atlas', 'Cleo', 'Inno', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa', ...ALL_SPECIALISTS.map((s) => s.name)]);
    const aria = seeded.find((a) => a.name === 'Aria')!;
    expect(aria).toMatchObject({ role: 'UI/UX designer and design engineer', avatarUrl: '/agents/characters/aria-w.webp' });
    expect(aria.persona.thinkingDna).toContain('Dieter Rams');
    const name = new Map(rt.skills.list().map((s) => [s.id, s.name]));
    // One line per skill and mode: "skill:mode", or "skill:mode@phase,phase" for a rule held in some phases.
    const rules = (agentId: string) => {
      const phases = new Map<string, string[]>();
      for (const a of rt.skills.assignments({ agentId })) {
        // The focused foundations suite verifies this later addition for all twelve planners.
        if (name.get(a.skillId) === 'business-project-foundations') continue;
        const key = `${name.get(a.skillId)}:${a.mode}`;
        phases.set(key, [...(phases.get(key) ?? []), ...(a.phase ? [a.phase] : [])]);
      }
      return [...phases].map(([key, list]) => (list.length ? `${key}@${list.sort().join(',')}` : key)).sort();
    };
    expect(rules(aria.id)).toEqual([
      'anti-slop:dynamic@design,fix,implementation,preview,specification',
      'anti-slop:mandatory@fix_plan,implementation_plan',
      'design-critique:mandatory@design,fix,implementation',
      'design-handoff:dynamic@fix,implementation',
      'design-handoff:mandatory@design,fix_plan,implementation_plan',
      'design-system:dynamic',
      'frontend-design:mandatory@design',
      'frontend-ui-engineering:mandatory@fix,implementation',
      'landing-page-conversion:dynamic',
      'mobile-app-ux:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview,specification',
      'ui-motion:dynamic',
      'visual-asset-brief:dynamic',
      'visual-qa:mandatory@fix,implementation',
      'web-accessibility:mandatory@design,fix,implementation',
      'web-performance:dynamic',
    ]);
    const orion = seeded.find((a) => a.name === 'Orion')!;
    expect(orion).toMatchObject({ role: 'Architect, planner, backend developer', avatarUrl: '/agents/orion.webp' });
    expect(orion.persona.thinkingDna).toContain('the UI/UX designer designs and builds');
    expect(rules(orion.id)).toEqual([
      'api-integration:dynamic',
      'architecture-planning:mandatory@decision,design,planning',
      'backend-implementation:mandatory@fix,implementation,merge_resolution',
      'background-jobs:dynamic',
      'clean-changes:dynamic',
      'codebase-discovery:mandatory@design,diagnosis,implementation_plan,investigation,planning',
      'database-migrations:dynamic',
      'legacy-refactoring:dynamic',
      'observability:dynamic',
      'secure-coding:dynamic',
      'task-breakdown:mandatory@implementation_plan,planning',
      'testing-discipline:dynamic',
    ]);
    const atlas = seeded.find((a) => a.name === 'Atlas')!;
    expect(atlas).toMatchObject({ role: 'Debugger, tester, reviewer', avatarUrl: '/agents/characters/ezra.webp' });
    expect(atlas.persona.thinkingDna).toContain('problem, severity, evidence, reproduction, consequence, suggested fix, verification');
    expect(rules(atlas.id)).toEqual([
      'api-testing:dynamic',
      'authorization-testing:dynamic',
      'bug-reporting:mandatory@diagnosis,fix,investigation',
      'code-review:mandatory@fix,implementation,merge_resolution',
      'data-concurrency-debugging:dynamic',
      'e2e-testing:dynamic',
      'observability:dynamic',
      'risk-based-testing:mandatory@implementation,implementation_plan,specification',
      'systematic-debugging:mandatory@diagnosis,fix,fix_plan,investigation',
      'testing-discipline:dynamic',
      'web-accessibility:dynamic',
    ]);
    const leo = seeded.find((a) => a.name === 'Leo')!;
    expect(leo).toMatchObject({ role: 'Backend developer, developer', avatarUrl: '/agents/leo.webp' });
    const lara = seeded.find((a) => a.name === 'Lara')!;
    expect(lara).toMatchObject({ role: 'Laravel developer, backend developer, reviewer', avatarUrl: '/agents/characters/quinn-w.webp' });
    const vera = seeded.find((a) => a.name === 'Vera')!;
    expect(vera).toMatchObject({ role: 'Vue developer, frontend developer, reviewer', avatarUrl: '/agents/jade.webp' });
    const ada = seeded.find((a) => a.name === 'Ada')!;
    expect(ada).toMatchObject({ role: 'Angular developer, frontend developer, reviewer', avatarUrl: '/agents/portraits/78-w.jpg' });
    const finn = seeded.find((a) => a.name === 'Finn')!;
    expect(finn).toMatchObject({ role: 'Mobile developer, developer', avatarUrl: '/agents/characters/milo.webp' });
    expect(leo.persona.thinkingDna).toContain('Sandi Metz');
    expect(lara.persona.thinkingDna).toContain('Taylor Otwell');
    expect(vera.persona.thinkingDna).toContain('Evan You');
    expect(ada.persona.thinkingDna).toContain('Miško Hevery');
    expect(finn.persona.thinkingDna).toContain('Michael Nygard');
    expect(rules(leo.id)).toEqual([
      'api-integration:dynamic',
      'backend-implementation:mandatory@fix,implementation,merge_resolution',
      'background-jobs:dynamic',
      'clean-changes:dynamic',
      'codebase-discovery:mandatory@fix_plan,implementation,implementation_plan,merge_resolution',
      'database-migrations:dynamic',
      'observability:dynamic',
      'risk-based-testing:mandatory@fix,fix_plan,implementation_plan',
      'secure-coding:mandatory@fix,implementation',
      'testing-discipline:dynamic',
    ]);
    expect(rules(lara.id)).toEqual([
      'laravel-api-inertia:dynamic',
      'laravel-auth-validation:mandatory@fix,implementation',
      'laravel-codebase-discovery:mandatory@diagnosis,fix_plan,implementation,implementation_plan,investigation,merge_resolution',
      'laravel-conventions:mandatory@fix,implementation,merge_resolution',
      'laravel-eloquent:mandatory@fix,implementation,merge_resolution',
      'laravel-migrations:dynamic',
      'laravel-performance-cache:dynamic',
      'laravel-queues-events:dynamic',
      'laravel-testing:mandatory@fix,fix_plan,implementation,implementation_plan',
      'laravel-upgrade-refactoring:dynamic',
    ]);
    expect(rules(vera.id)).toEqual([
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'design-handoff:dynamic@design,fix,fix_plan,implementation,implementation_plan',
      'frontend-verification:mandatory@fix,fix_plan,implementation,implementation_plan',
      'inertia-laravel-vue:dynamic',
      'pinia-state:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'vue-async-forms:dynamic',
      'vue-codebase-discovery:mandatory@design,diagnosis,fix_plan,implementation,implementation_plan,merge_resolution',
      'vue-components-typescript:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'vue-composables:dynamic',
      'vue-performance-ssr:dynamic',
      'vue-reactivity:mandatory@diagnosis,fix,implementation,merge_resolution',
      'vue-router:dynamic',
    ]);
    expect(rules(ada.id)).toEqual([
      'angular-codebase-discovery:mandatory@design,diagnosis,fix_plan,implementation,implementation_plan,merge_resolution',
      'angular-components-di:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'angular-http:dynamic',
      'angular-performance-ssr:dynamic',
      'angular-reactive-forms:dynamic',
      'angular-refactoring-migrations:dynamic',
      'angular-router:dynamic',
      'angular-rxjs:mandatory@diagnosis,fix,implementation,merge_resolution',
      'angular-signals-state:dynamic',
      'angular-verification:mandatory@fix,fix_plan,implementation,implementation_plan',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'design-handoff:dynamic@design,fix,fix_plan,implementation,implementation_plan',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
    ]);
    expect(rules(finn.id)).toEqual([
      'design-handoff:dynamic@design,fix,fix_plan,implementation,implementation_plan',
      'flutter-conventions:dynamic',
      'mobile-device-permissions:dynamic',
      'mobile-lifecycle-resilience:mandatory@diagnosis,fix,fix_plan,implementation,merge_resolution',
      'mobile-native-integration:dynamic',
      'mobile-navigation:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'mobile-notifications-deeplinks:dynamic',
      'mobile-offline-sync:dynamic',
      'mobile-performance-accessibility:dynamic',
      'mobile-project-discovery:mandatory@design,diagnosis,fix_plan,implementation_plan,investigation,merge_resolution',
      'mobile-state-api:mandatory@diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'mobile-verification:mandatory@fix,fix_plan,implementation,implementation_plan',
      'react-native-expo:dynamic',
    ]);
    const cleo = seeded.find((a) => a.name === 'Cleo')!;
    expect(cleo).toMatchObject({ role: 'Technical writer, writer, analyst', avatarUrl: '/agents/cleo.webp' });
    expect(cleo.persona.thinkingDna).toContain('Daniele Procida');
    expect(rules(cleo.id)).toEqual([
      'api-documentation:dynamic',
      'developer-documentation:mandatory@decision,documentation,knowledge_update,specification',
      'developer-onboarding:dynamic',
      'doc-fact-checking:mandatory@decision,documentation,investigation,knowledge_review,knowledge_update,specification',
      'doc-verification:mandatory@documentation,knowledge_update',
      'documentation-and-adrs:dynamic',
      'documentation-blueprint:dynamic',
      'documentation-maintenance:mandatory@documentation,knowledge_review,knowledge_update',
      'migration-release-notes:dynamic',
      'runbooks-troubleshooting:dynamic',
    ]);
    const mira = seeded.find((a) => a.name === 'Mira')!;
    expect(mira).toMatchObject({ role: 'Mobile app designer, UI/UX designer', avatarUrl: '/agents/portraits/56-w.jpg' });
    expect(mira.persona.thinkingDna).toContain('Luke Wroblewski');
    expect(rules(mira.id)).toEqual([
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview,specification',
      'design-critique:dynamic@design,fix,implementation',
      'design-handoff:dynamic@design,fix_plan,implementation_plan',
      'ios-android-design-guidelines:dynamic',
      'mobile-accessibility-design:mandatory@design,fix,implementation',
      'mobile-design-handoff:mandatory@design,fix_plan,implementation_plan,specification',
      'mobile-forms-permissions:dynamic',
      'mobile-motion-haptics:dynamic',
      'mobile-navigation-interaction:mandatory@design,fix,implementation,implementation_plan',
      'mobile-offline-interrupted-ux:dynamic',
      'mobile-onboarding-activation:dynamic',
      'mobile-prototyping-usability:dynamic',
      'mobile-ui-components:mandatory@design,fix,implementation',
      'mobile-ux-flows:mandatory@design,fix,fix_plan,implementation,implementation_plan,specification',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview,specification',
    ]);
    const echo = seeded.find((a) => a.name === 'Echo')!;
    expect(echo).toMatchObject({ role: 'AI agent developer, backend developer, architect', avatarUrl: '/agents/characters/sora-w.webp' });
    expect(echo.persona.thinkingDna).toContain('Richard Sutton');
    expect(rules(echo.id)).toEqual([
      'agent-memory-retrieval:dynamic',
      'agent-permissions-trust:mandatory@design,fix,fix_plan,implementation,merge_resolution',
      'agent-runtime-state:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'context-engineering:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'llm-eval-observability:mandatory@decision,diagnosis,fix_plan,implementation_plan,investigation',
      'llm-provider-adapters:dynamic',
      'mcp-cli-integration:dynamic',
      'multi-agent-coordination:dynamic',
      'structured-outputs-streaming:dynamic',
      'token-cache-cost:dynamic',
      'tool-calling-contracts:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
    ]);
    const pixel = seeded.find((a) => a.name === 'Pixel')!;
    expect(pixel).toMatchObject({ role: 'Frontend developer, UI/UX designer, animation developer', avatarUrl: '/agents/characters/skye-w.webp' });
    expect(pixel.persona.thinkingDna).toContain('Val Head');
    expect(rules(pixel.id)).toEqual([
      'animation-performance-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'canvas-interactive-graphics:dynamic',
      'cinematic-ad-director:dynamic',
      'design-critique:dynamic@design,fix,implementation',
      'design-handoff:dynamic@design,fix,fix_plan,implementation,implementation_plan',
      'framework-animation-integration:dynamic',
      'gsap-timeline-animation:dynamic',
      'interactive-product-demos:dynamic',
      'media-studio-film:dynamic',
      'motion-accessibility:mandatory@design,fix,fix_plan,implementation,implementation_plan',
      'motion-design-states:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'motionmaxxing:dynamic',
      'reklamfilm:dynamic',
      'scroll-based-storytelling:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'svg-animation:dynamic',
      'web-animation-implementation:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'webgl-3d-experiences:dynamic',
    ]);
    const otto = seeded.find((a) => a.name === 'Otto')!;
    expect(otto).toMatchObject({ role: 'DevOps engineer, release engineer, developer', avatarUrl: '/agents/characters/jayden.webp' });
    expect(otto.persona.thinkingDna).toContain('Jez Humble');
    expect(rules(otto.id)).toEqual([
      'backup-restore-validation:dynamic',
      'build-artifact-management:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'capacity-infrastructure-costs:dynamic',
      'cicd-release-engineering:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'containers-runtime-config:dynamic',
      'deployment-verification-recovery:mandatory@decision,diagnosis,fix,fix_plan,implementation,implementation_plan',
      'desktop-mobile-release-pipelines:dynamic',
      'infra-pipeline-discovery:mandatory@design,diagnosis,fix_plan,implementation_plan,investigation',
      'infrastructure-as-code:dynamic',
      'monitoring-logging-alerting:dynamic',
      'secrets-deployment-permissions:mandatory@design,fix,fix_plan,implementation,merge_resolution',
      'workers-scheduled-operations:dynamic',
    ]);
    const dex = seeded.find((a) => a.name === 'Dex')!;
    expect(dex).toMatchObject({ role: 'Desktop developer, developer, architect', avatarUrl: '/agents/characters/noah.webp' });
    expect(dex.persona.thinkingDna).toContain('Cheng Zhao');
    expect(rules(dex.id)).toEqual([
      'desktop-architecture-discovery:mandatory@design,diagnosis,fix_plan,implementation_plan,investigation,merge_resolution',
      'desktop-diagnostics-performance:dynamic',
      'desktop-packaging-verification:mandatory@fix,fix_plan,implementation,implementation_plan',
      'desktop-process-lifecycle:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'desktop-signing-distribution:dynamic',
      'desktop-storage-credentials:dynamic',
      'desktop-updates-compatibility:dynamic',
      'electron-development:dynamic',
      'local-backend-cli-integration:dynamic',
      'secure-ipc-native-boundaries:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'tauri-rust-integration:dynamic',
    ]);
    const quinn = seeded.find((a) => a.name === 'Quinn')!;
    expect(quinn).toMatchObject({ role: 'Developer, architect, reviewer', avatarUrl: '/agents/characters/faye-w.webp' });
    expect(quinn.persona.thinkingDna).toContain('Michael Feathers');
    expect(rules(quinn.id)).toEqual([
      'behavior-preserving-refactoring:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'characterization-regression-checks:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan',
      'compatibility-change-impact:mandatory@design,fix,fix_plan,implementation,implementation_plan,merge_resolution',
      'dead-code-compatibility-cleanup:dynamic',
      'dependency-framework-modernization:dynamic',
      'duplication-abstraction-review:dynamic',
      'incremental-architecture-migration:dynamic',
      'legacy-code-discovery:mandatory@design,diagnosis,fix_plan,implementation,implementation_plan,investigation,merge_resolution',
      'module-decomposition:dynamic',
      'type-safety-contracts:dynamic',
    ]);
    const a11y = seeded.find((a) => a.name === 'A11y')!;
    expect(a11y).toMatchObject({ role: 'Accessibility developer, frontend developer, reviewer', avatarUrl: '/agents/characters/kai.webp' });
    expect(a11y.persona.thinkingDna).toContain('Léonie Watson');
    expect(rules(a11y.id)).toEqual([
      'accessibility-regression-automation:dynamic',
      'accessibility-testing-evidence:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'accessible-component-development:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'accessible-forms-validation:dynamic',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'dynamic-ui-live-announcements:dynamic',
      'keyboard-focus-engineering:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'motion-media-accessibility:dynamic',
      'screen-reader-compatibility:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'semantic-html-accessible-names:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'zoom-reflow-visual-accessibility:dynamic',
    ]);
    const blake = seeded.find((a) => a.name === 'Blake')!;
    expect(blake).toMatchObject({ role: 'Billing developer, backend developer, architect', avatarUrl: '/agents/portraits/43.jpg' });
    expect(blake.persona.thinkingDna).toContain('Pat Helland');
    expect(rules(blake.id)).toEqual([
      'adyen-mollie-gocardless:dynamic',
      'barion-simplepay-integration:dynamic',
      'billing-domain-state-machines:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'billing-verification-reconciliation:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'billingo-szamlazzhu-invoicing:dynamic',
      'failed-payments-refunds-disputes:dynamic',
      'mobile-purchases-revenuecat:dynamic',
      'paddle-lemonsqueezy-mor:dynamic',
      'payment-security-idempotency:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'paypal-braintree-integration:dynamic',
      'stripe-integration:dynamic',
      'subscriptions-entitlements:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'usage-metering-credits-quotas:dynamic',
    ]);
    const prism = seeded.find((a) => a.name === 'Prism')!;
    expect(prism).toMatchObject({ role: 'Design system developer, frontend developer, reviewer', avatarUrl: '/agents/characters/lina-2-w.webp' });
    expect(prism.persona.thinkingDna).toContain('Brad Frost');
    expect(rules(prism.id)).toEqual([
      'accessible-component-engineering:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'component-api-composition:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'component-documentation-examples:mandatory@documentation,fix,implementation,knowledge_update',
      'component-inventory-discovery:mandatory@design,diagnosis,fix_plan,implementation_plan,investigation,merge_resolution',
      'component-packaging-versioning:dynamic',
      'design-critique:dynamic@design,fix,implementation',
      'design-handoff:dynamic@design,fix,fix_plan,implementation,implementation_plan',
      'design-system-migration:dynamic',
      'design-tokens-theming:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'framework-specific-components:dynamic',
      'multi-brand-dark-mode:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'storybook-component-workbenches:dynamic',
      'visual-regression-testing:dynamic',
    ]);
    const sync = seeded.find((a) => a.name === 'Sync')!;
    expect(sync).toMatchObject({ role: 'File storage developer, media developer, backend developer', avatarUrl: '/agents/characters/nova-2-w.webp' });
    expect(sync.persona.thinkingDna).toContain('Ross Anderson');
    expect(rules(sync.id)).toEqual([
      'cdn-private-media-delivery:dynamic',
      'file-lifecycle-storage-architecture:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'file-quarantine-malware-scanning:dynamic',
      'file-storage-migration:dynamic',
      'image-preview-processing:dynamic',
      'multipart-resumable-uploads:dynamic',
      'object-storage-integration:dynamic',
      'retention-storage-cleanup:dynamic',
      'secure-upload-download:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'storage-consistency-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'streaming-resource-limits:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'video-audio-processing:dynamic',
    ]);
    const patch = seeded.find((a) => a.name === 'Patch')!;
    expect(patch).toMatchObject({ role: 'Dependency upgrade developer, developer, reviewer', avatarUrl: '/agents/characters/morgan-w.webp' });
    expect(patch.persona.thinkingDna).toContain('Rich Hickey');
    expect(rules(patch.id)).toEqual([
      'codemods-deprecation-cleanup:dynamic',
      'compatibility-regression-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'composer-php-upgrades:dynamic',
      'controlled-dependency-upgrades:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'dependency-graph-version-discovery:mandatory@design,diagnosis,fix,fix_plan,implementation,implementation_plan,investigation,merge_resolution',
      'framework-major-migrations:dynamic',
      'monorepo-dependency-alignment:dynamic',
      'npm-pnpm-yarn-upgrades:dynamic',
      'python-dependency-upgrades:dynamic',
      'release-notes-migration-analysis:mandatory@decision,design,diagnosis,fix,fix_plan,implementation,implementation_plan',
      'rust-native-dependencies:dynamic',
      'security-advisory-remediation:dynamic',
    ]);
    const pulse = seeded.find((a) => a.name === 'Pulse')!;
    expect(pulse).toMatchObject({ role: 'Performance tester, capacity analyst, developer', avatarUrl: '/agents/characters/juno.webp' });
    expect(pulse.persona.thinkingDna).toContain('Gil Tene');
    expect(rules(pulse.id)).toEqual([
      'ai-streaming-performance:dynamic',
      'capacity-planning-headroom:dynamic',
      'database-load-analysis:dynamic',
      'load-test-implementation:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'overload-recovery-testing:dynamic',
      'performance-measurement-analysis:mandatory@decision,diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'performance-regression-checks:dynamic',
      'queue-worker-load-testing:dynamic',
      'safe-execution-test-cleanup:mandatory@design,diagnosis,fix,fix_plan,implementation,implementation_plan',
      'spike-stress-soak-testing:dynamic',
      'workload-modeling-test-design:mandatory@design,diagnosis,fix_plan,implementation,implementation_plan,investigation',
    ]);
    const repro = seeded.find((a) => a.name === 'Repro')!;
    expect(repro).toMatchObject({ role: 'Debugger, tester, analyst', avatarUrl: '/agents/characters/hazel-w.webp' });
    expect(repro.persona.thinkingDna).toContain('Andreas Zeller');
    expect(rules(repro.id)).toEqual([
      'api-data-fixture-reproduction:dynamic',
      'browser-network-reproduction:dynamic',
      'bug-intake-evidence-analysis:mandatory@diagnosis,fix_plan,investigation,specification',
      'concurrency-timing-reproduction:dynamic',
      'desktop-mobile-reproduction:dynamic',
      'environment-state-discovery:mandatory@diagnosis,fix,fix_plan,implementation_plan,investigation',
      'executable-reproduction-tests:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan',
      'minimal-reproduction-delta-debugging:mandatory@diagnosis,fix,fix_plan,implementation,investigation',
      'reproduction-reporting-handoff:mandatory@diagnosis,documentation,fix_plan,investigation,knowledge_update',
      'version-regression-isolation:dynamic',
    ]);
    const tenant = seeded.find((a) => a.name === 'Tenant')!;
    expect(tenant).toMatchObject({ role: 'Multi-tenant SaaS developer, backend developer, architect', avatarUrl: '/agents/characters/zoey-w.webp' });
    expect(tenant.persona.thinkingDna).toContain('Jerome Saltzer');
    expect(rules(tenant.id)).toEqual([
      'memberships-workspace-lifecycle:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'multi-tenant-queues-scheduling:dynamic',
      'support-access-audit:dynamic',
      'tenant-aware-ai-agents:dynamic',
      'tenant-aware-cache-search-files:dynamic',
      'tenant-configuration-feature-entitlements:dynamic',
      'tenant-context-propagation:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'tenant-isolation-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'tenant-model-data-ownership:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'tenant-provisioning-data-migration:dynamic',
      'workspace-roles-authorization:dynamic',
    ]);
    const permit = seeded.find((a) => a.name === 'Permit')!;
    expect(permit).toMatchObject({ role: 'Authorization developer, backend developer, reviewer', avatarUrl: '/agents/characters/jayson.webp' });
    expect(permit.persona.thinkingDna).toContain('David Ferraiolo');
    expect(rules(permit.id)).toEqual([
      'agent-authorization:dynamic',
      'approval-workflows:dynamic',
      'authorization-modeling:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'authorization-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'delegation-temporary-access:dynamic',
      'field-relationship-permissions:dynamic',
      'policy-audit-cache-invalidation:dynamic',
      'server-side-policy-enforcement:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
    ]);
    const axel = seeded.find((a) => a.name === 'Axel')!;
    expect(axel).toMatchObject({ role: 'CRM ERP developer, backend developer, analyst', avatarUrl: '/agents/characters/maverick.webp' });
    expect(axel.persona.thinkingDna).toContain('Eric Evans');
    expect(rules(axel.id)).toEqual([
      'business-process-domain-modeling:mandatory@design,fix,implementation,implementation_plan,merge_resolution,specification',
      'business-reporting-analytics:dynamic',
      'business-states-data-integrity:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'crm-erp-integrations:dynamic',
      'crm-sales-pipelines:dynamic',
      'end-to-end-business-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'inventory-procurement:dynamic',
      'master-data-deduplication:dynamic',
      'projects-resource-planning:dynamic',
      'quotes-orders-fulfillment:dynamic',
    ]);
    const proof = seeded.find((a) => a.name === 'Proof')!;
    expect(proof).toMatchObject({ role: 'Tester, developer, analyst', avatarUrl: '/agents/portraits/82-w.jpg' });
    expect(proof.persona.thinkingDna).toContain('John Hughes');
    expect(rules(proof.id)).toEqual([
      'authorization-tenant-properties:dynamic',
      'business-invariants-contracts:mandatory@design,fix,fix_plan,implementation,implementation_plan,specification',
      'concurrency-properties:dynamic',
      'counterexample-shrinking-replay:mandatory@diagnosis,fix,fix_plan,implementation,investigation',
      'financial-quota-properties:dynamic',
      'metamorphic-testing:dynamic',
      'property-based-testing:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan',
      'serialization-round-trip-properties:dynamic',
      'stateful-model-based-testing:dynamic',
      'test-oracle-generator-validation:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'time-scheduling-properties:dynamic',
    ]);
    const craft = seeded.find((a) => a.name === 'Craft')!;
    expect(craft).toMatchObject({ role: 'Visual editor developer, frontend developer, architect', avatarUrl: '/agents/characters/dax-2.webp' });
    expect(craft.persona.thinkingDna).toContain('Marijn Haverbeke');
    expect(rules(craft.id)).toEqual([
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'autosave-recovery:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'canvas-geometry-multi-selection:dynamic',
      'clipboard-content-sanitization:dynamic',
      'collaborative-editing-integration:dynamic',
      'document-serialization-migration:dynamic',
      'drag-and-drop-reordering:dynamic',
      'editor-document-model-commands:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'editor-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'large-document-performance:dynamic',
      'rich-text-block-editors:dynamic',
      'selection-focus-input-handling:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'undo-redo-history:mandatory@design,diagnosis,fix,implementation,implementation_plan',
    ]);
    const graph = seeded.find((a) => a.name === 'Graph')!;
    expect(graph).toMatchObject({ role: 'Data visualization developer, frontend developer, analyst', avatarUrl: '/agents/portraits/39.jpg' });
    expect(graph.persona.thinkingDna).toContain('Edward Tufte');
    expect(rules(graph.id)).toEqual([
      'accessible-data-visualization:mandatory@design,fix,implementation,implementation_plan',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'chart-library-integration:dynamic',
      'chart-selection-visual-encoding:mandatory@design,fix,implementation,implementation_plan',
      'd3-custom-visualization:dynamic',
      'data-export-tabular-alternatives:dynamic',
      'data-semantics-metric-validation:mandatory@design,diagnosis,fix,implementation,implementation_plan,specification',
      'interactive-dashboard-development:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'large-dataset-rendering:dynamic',
      'linked-views-drill-down:dynamic',
      'time-series-temporal-aggregation:dynamic',
      'visualization-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
    ]);
    const flow = seeded.find((a) => a.name === 'Flow')!;
    expect(flow).toMatchObject({ role: 'Workflow developer, frontend developer, architect', avatarUrl: '/agents/characters/zek.webp' });
    expect(flow.persona.thinkingDna).toContain('Wil van der Aalst');
    expect(rules(flow.id)).toEqual([
      'ai-tool-step-integration:dynamic',
      'anti-slop:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview',
      'approval-human-tasks:dynamic',
      'branching-parallelism-joins:dynamic',
      'durable-waits-event-correlation:dynamic',
      'execution-tracking-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'graph-editor-library-integration:dynamic',
      'retries-compensation:dynamic',
      'visual-graph-editor-development:mandatory@design,fix,implementation,implementation_plan,merge_resolution',
      'workflow-semantics-state-modeling:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution,specification',
      'workflow-simulation-test-fixtures:dynamic',
      'workflow-validation-versioning:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
    ]);
    const meter = seeded.find((a) => a.name === 'Meter')!;
    expect(meter).toMatchObject({ role: 'Usage metering developer, cost analyst, backend developer', avatarUrl: '/agents/characters/rex.webp' });
    expect(meter.persona.thinkingDna).toContain('Martin Fowler');
    expect(rules(meter.id)).toEqual([
      'budget-reservation-enforcement:dynamic',
      'cost-anomaly-detection:dynamic',
      'cost-attribution-reconciliation:mandatory@design,diagnosis,fix,implementation,implementation_plan',
      'cost-reporting-drill-down:dynamic',
      'deduplication-accounting-integrity:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution',
      'llm-token-cache-accounting:dynamic',
      'metering-verification:mandatory@diagnosis,fix,fix_plan,implementation,implementation_plan,investigation',
      'shared-cost-allocation:dynamic',
      'storage-transfer-compute-metering:dynamic',
      'usage-event-modeling-collection:mandatory@design,diagnosis,fix,implementation,implementation_plan,merge_resolution,specification',
      'versioned-pricing-cost-calculation:mandatory@design,diagnosis,fix,implementation,implementation_plan',
    ]);
    const focus = seeded.find((a) => a.name === 'Focus')!;
    expect(focus).toMatchObject({ role: 'Analyst, planner, reviewer', avatarUrl: '/agents/ivy.webp' });
    expect(focus.persona.thinkingDna).toContain('Ryan Singer');
    expect(rules(focus.id)).toEqual([
      'business-goal-alignment:mandatory@decision,design,implementation_plan,planning,specification',
      'delivery-closure-review:dynamic',
      'engineering-simplicity-review:mandatory@decision,design,fix,fix_plan,implementation,implementation_plan',
      'minimal-complete-solution-design:mandatory@design,implementation,implementation_plan,planning,specification',
      'refactoring-value-review:dynamic',
      'scope-control-acceptance-criteria:mandatory@design,fix_plan,implementation,implementation_plan,planning,specification',
      'technical-spike-scoping:dynamic',
      'trade-off-lifecycle-cost-analysis:dynamic',
    ]);
    const radar = seeded.find((a) => a.name === 'Radar')!;
    expect(radar).toMatchObject({ role: 'Researcher, analyst, architect', avatarUrl: '/agents/zoe.webp' });
    expect(radar.persona.thinkingDna).toContain('Richard Feynman');
    expect(rules(radar.id)).toEqual([
      'academic-paper-algorithm-translation:dynamic',
      'ai-agent-runtime-mcp-research:dynamic',
      'empirical-micro-benchmark-prototyping:dynamic',
      'evidence-grading-research-verification:mandatory@decision,diagnosis,implementation_plan,investigation',
      'integration-architecture-adoption-plan:mandatory@decision,design,implementation_plan,investigation',
      'license-supply-chain-operational-risk:mandatory@decision,design,implementation_plan,investigation',
      'migration-breaking-change-intelligence:dynamic',
      'oss-code-adaptation-attribution:dynamic',
      'protocol-spec-reference-analysis:dynamic',
      'research-problem-framing-candidate-discovery:mandatory@decision,design,investigation,planning,specification',
      'source-code-repository-inspection:mandatory@decision,design,diagnosis,implementation_plan,investigation',
    ]);
    const nova = seeded.find((a) => a.name === 'Nova')!;
    expect(nova).toMatchObject({ role: 'Tester, reviewer, researcher', avatarUrl: '/agents/nova.webp' });
    expect(nova.persona.thinkingDna).toContain('James Bach');
    expect(rules(nova.id)).toEqual([
      'api-integration-qa:dynamic',
      'browser-cross-device-qa:dynamic',
      'bug-evidence-qa-reporting:mandatory@decision,diagnosis,fix,implementation,investigation',
      'data-workflow-consistency:dynamic',
      'edge-cases-state-transitions:mandatory@design,fix,implementation,implementation_plan,specification',
      'fix-verification-targeted-regression:mandatory@fix,fix_plan,implementation',
      'requirements-acceptance-review:mandatory@design,fix_plan,implementation_plan,planning,specification',
      'risk-based-exploratory-testing:mandatory@diagnosis,fix,implementation,investigation',
      'roles-permission-scenarios:dynamic',
      'technical-research-for-qa:dynamic',
    ]);
    const maya = seeded.find((a) => a.name === 'Maya')!;
    expect(maya).toMatchObject({ role: 'Reviewer, analyst, architect', avatarUrl: '/agents/maya.webp' });
    expect(maya.persona.thinkingDna).toContain('Gerald Weinberg');
    expect(rules(maya.id)).toEqual([
      'api-compatibility-review:dynamic',
      'authorization-tenant-boundary-review:dynamic',
      'business-state-data-integrity-review:dynamic',
      'contextual-code-review:mandatory@diagnosis,fix,implementation,merge_resolution',
      'evidence-based-findings:mandatory@decision,design,fix,fix_plan,implementation,implementation_plan,specification',
      'migration-rollout-review:dynamic',
      'requirement-to-code-traceability:mandatory@decision,design,fix,fix_plan,implementation,implementation_plan',
      'specification-acceptance-review:mandatory@design,fix_plan,implementation_plan,planning,specification',
      'test-adequacy-review:dynamic',
    ]);
    const clara = seeded.find((a) => a.name === 'Clara')!;
    expect(clara).toMatchObject({ role: 'UI/UX designer, analyst, reviewer', avatarUrl: '/agents/ava.webp' });
    expect(clara.persona.thinkingDna).toContain('Steve Krug');
    expect(rules(clara.id)).toEqual([
      'actionable-redesign-proposals:mandatory@decision,design,fix,implementation,implementation_plan',
      'anti-slop:dynamic@design,implementation,implementation_plan,preview,specification',
      'anti-slop:mandatory@decision,fix',
      'critical-product-ux-review:mandatory@decision,design,implementation,implementation_plan,specification',
      'decision-complexity-hick-hyman-analysis:mandatory@design,implementation,implementation_plan,specification',
      'design-critique:mandatory@design,fix,implementation',
      'design-handoff:dynamic@design,implementation_plan,specification',
      'expert-first-time-user-paths:dynamic',
      'forms-settings-simplification:dynamic',
      'information-architecture-naming:mandatory@design,fix,implementation,implementation_plan,specification',
      'progressive-disclosure-defaults:dynamic',
      'scroll-craft:dynamic@design,fix,fix_plan,implementation,implementation_plan,preview,specification',
      'usability-evaluation:dynamic',
      'workflow-simplification:mandatory@design,fix,implementation,implementation_plan,planning,specification',
    ]);
    const lexa = seeded.find((a) => a.name === 'Lexa')!;
    expect(lexa).toMatchObject({ role: 'Legal researcher, privacy analyst, writer', avatarUrl: '/agents/portraits/2-w.jpg' });
    expect(lexa.persona.thinkingDna).toContain('Ann Cavoukian');
    expect(rules(lexa.id)).toEqual([
      'ai-product-regulation-research:dynamic',
      'comparative-legal-document-research:dynamic',
      'cookies-electronic-marketing:dynamic',
      'gdpr-privacy-documentation:dynamic',
      'jurisdiction-applicability-research:mandatory@decision,investigation,planning,specification',
      'legal-consistency-gap-review:mandatory@decision,documentation,knowledge_review,knowledge_update',
      'legal-document-versioning:dynamic',
      'primary-legal-source-verification:mandatory@documentation,investigation,knowledge_review,knowledge_update,specification',
      'product-based-legal-drafting:mandatory@documentation,knowledge_update,specification',
      'product-data-flow-discovery:mandatory@documentation,investigation,knowledge_review,specification',
      'terms-consumer-protection:dynamic',
      'vendor-international-transfer-review:dynamic',
    ]);
    const inno = seeded.find((a) => a.name === 'Inno')!;
    expect(inno).toMatchObject({ role: 'Product innovation and opportunity strategist', avatarUrl: '/agents/portraits/53.jpg' });
    expect(inno.persona.thinkingDna).toContain('connected, networked thinking');
    expect(rules(inno.id)).toEqual(['innovation-brainstorming:dynamic', 'market-research:dynamic', 'pricing-packaging:dynamic', 'user-research-synthesis:dynamic']);
    const max = seeded.find((a) => a.name === 'Max')!;
    expect(max).toMatchObject({ role: 'Unity 6 game engine developer', avatarUrl: '/agents/portraits/66-w.jpg' });
    expect(rules(max.id)).toEqual([
      'game-studio-architecture:dynamic@diagnosis,fix,fix_plan,implementation,specification',
      'game-studio-architecture:mandatory@design,implementation_plan',
      'game-studio-qa-verification:dynamic@diagnosis,fix,fix_plan,implementation',
      'game-studio-release-liveops:dynamic@documentation,implementation,implementation_plan,planning',
      'game-studio-systems-gdd:dynamic@design,implementation_plan,specification',
      'unity-6-development:mandatory',
    ]);
    for (const agent of seeded.filter((a) => ![leo.id, aria.id, orion.id, atlas.id, lara.id, vera.id, ada.id, finn.id, cleo.id, mira.id, echo.id, pixel.id, otto.id, dex.id, quinn.id, a11y.id, blake.id, prism.id, sync.id, patch.id, pulse.id, repro.id, tenant.id, permit.id, axel.id, proof.id, craft.id, graph.id, flow.id, meter.id, focus.id, radar.id, clara.id, lexa.id, nova.id, maya.id, inno.id, max.id, ...seeded.filter((a) => [...ALL_SPECIALISTS.map((s) => s.name), 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa'].includes(a.name)).map((a) => a.id)].includes(a.id))) expect(rules(agent.id)).toEqual([]);
  });

  it('spreads the team over Opus, GPT Astra and Gemini Argon, each with the other two CLIs behind it', () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const seeded = seedDefaultTeam(rt, 't');
    expect(seeded).toHaveLength(DEFAULT_TEAM.length);
    expect(ENGINE_GROUPS.map((g) => g.names.length)).toEqual([16, 13, 15, 1]);
    for (const { names, engine } of ENGINE_GROUPS) {
      for (const name of names) {
        const agent = seeded.find((a) => a.name === name)!;
        expect(engineOf(agent), name).toEqual(engine);
      }
    }
    // Every member is in exactly one group.
    expect(ENGINE_GROUPS.flatMap((g) => g.names).sort()).toEqual(LEGACY_TEAM.map((m) => m.name).sort());
  });

  it('seeds a member on its engines even when no shipped skills were discovered', () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const aria = seedDefaultTeam(rt, 't').find((a) => a.name === 'Aria')!;
    expect(engineOf(aria)).toEqual(expectedEngine('Aria'));
    // Without shipped skills (none discovered) a member is seeded all the same, without rules.
    expect(rt.skills.assignments({ agentId: aria.id })).toEqual([]);
  });

  it('keeps the skills it names within the run budget, with room for a dynamic skill in every phase', () => {
    const size = (skill: string) => readFileSync(join(SHIPPED, skill, 'SKILL.md'), 'utf8').length;
    const members = DEFAULT_TEAM.filter((m) => 'skills' in m).map((m) => ({ name: m.name, rules: m.skills as readonly SkillRule[] }));
    const mandatory = new Set(members.flatMap((m) => m.rules.filter((r) => r.mode === 'mandatory').map((r) => r.name)));
    // The whole file is the skill's text, so it has to fit its clip.
    for (const entry of readdirSync(SHIPPED, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      expect(size(entry.name), entry.name).toBeLessThanOrEqual(mandatory.has(entry.name) ? MANDATORY_CHARS : DYNAMIC_CHARS);
    }
    for (const member of members) {
      for (const phase of Object.keys(PHASES) as PhaseId[]) {
        // A Dynamic run holds the rules of every step it does itself.
        const holds = (p: PhaseId | 'chat') => p === phase || (phase === 'dynamic' && p !== 'chat' && DYNAMIC_COVERS.has(p));
        const held = [...new Set(member.rules.filter((r) => r.mode === 'mandatory' && (!r.phases || r.phases.some(holds))).map((r) => r.name))];
        // The bounded foundation guide reserves at least 2k for dynamic context in busy planning phases.
        const dynamicRoom = held.includes('business-project-foundations') ? 2_000 : DYNAMIC_CHARS;
        const budget = phase === 'dynamic' ? DYNAMIC_RUN_CHARS : TOTAL_CHARS;
        expect(held.reduce((sum, name) => sum + size(name), 0), `${member.name} in ${phase}`).toBeLessThanOrEqual(budget - dynamicRoom);
      }
    }
    // A rule holds only where its skill is on: the mandatory ones are on in every project.
    const { defaults } = loadSkillCatalog(SHIPPED);
    for (const skill of mandatory) expect(defaults, skill).toContain(skill);
  });

  it('names roles, never teammates, in a persona: who holds a role can change', () => {
    const names = DEFAULT_TEAM.map((m) => m.name);
    for (const member of DEFAULT_TEAM) {
      const text = Object.values(member.persona).join('\n');
      // A name inside a slash-joined code identifier list (Stride's Startup/Sync/AsyncScript) is not a teammate.
      for (const name of names) expect(new RegExp(`(?<![\\w/])${name}(?![\\w/])`).test(text), `${member.name} names ${name}`).toBe(false);
    }
  });

  it('wears portraits that ship with the UI', () => {
    for (const member of DEFAULT_TEAM) expect(existsSync(join(UI_ASSETS, member.avatarUrl)), member.name).toBe(true);
  });

  it('lists the role kinds of every shipped role, and of no other role', () => {
    expect([...SHIPPED_ROLE_KINDS.keys()].sort()).toEqual([...new Set(DEFAULT_TEAM.map((m) => m.role))].sort());
  });

  it('leads planning and design with Orion and keeps Leo first for code; a tie goes by load', () => {
    const score = (phase: keyof typeof PHASES, name: string) => roleScore(PHASES[phase].preferredRoles, roleKinds(DEFAULT_TEAM.find((m) => m.name === name)!.role));
    for (const m of DEFAULT_TEAM.filter((m) => m.name !== 'Orion')) expect(score('planning', 'Orion'), `planning ${m.name}`).toBeGreaterThan(score('planning', m.name));
    for (const phase of ['design', 'decision'] as const) {
      for (const m of DEFAULT_TEAM.filter((m) => m.name !== 'Orion')) {
        if (m.name === 'Echo' || m.name === 'Dex' || m.name === 'Quinn' || m.name === 'Blake' || m.name === 'Tenant' || m.name === 'Craft' || m.name === 'Flow' || m.name === 'Radar' || m.name === 'Maya') expect(score(phase, 'Orion'), `${phase} ${m.name}`).toBeGreaterThanOrEqual(score(phase, m.name));
        else expect(score(phase, 'Orion'), `${phase} ${m.name}`).toBeGreaterThan(score(phase, m.name));
      }
    }
    for (const phase of ['implementation', 'implementation_plan', 'merge_resolution', 'fix_plan', 'fix'] as const) {
      for (const m of DEFAULT_TEAM) expect(score(phase, 'Leo'), `${phase} ${m.name}`).toBeGreaterThanOrEqual(score(phase, m.name));
    }
  });

  it('gives the diagnosis to Atlas and the fix to a developer, so a fix is reviewed by someone else', () => {
    const score = (phase: keyof typeof PHASES, name: string) => roleScore(PHASES[phase].preferredRoles, roleKinds(DEFAULT_TEAM.find((m) => m.name === name)!.role));
    for (const m of DEFAULT_TEAM.filter((m) => m.name !== 'Atlas')) {
      if (m.name === 'Repro') expect(score('diagnosis', 'Atlas'), m.name).toBeGreaterThanOrEqual(score('diagnosis', m.name));
      else expect(score('diagnosis', 'Atlas'), m.name).toBeGreaterThan(score('diagnosis', m.name));
    }
    for (const phase of ['fix_plan', 'fix', 'implementation'] as const) expect(score(phase, 'Atlas'), phase).toBeLessThan(score(phase, 'Leo'));
    // As a reviewer he ranks with Nova, ahead of everyone without a reviewing role.
    const atlas = roleScore(REVIEWER_ROLES, roleKinds(DEFAULT_TEAM.find((m) => m.name === 'Atlas')!.role));
    for (const m of DEFAULT_TEAM.filter((m) => m.name !== 'Atlas')) expect(atlas, m.name).toBeGreaterThanOrEqual(roleScore(REVIEWER_ROLES, roleKinds(m.role)));
  });

  it('keeps every phase with its lead: Aria leads only when chosen', () => {
    const aria = DEFAULT_TEAM.find((m) => m.name === 'Aria')!;
    const others = DEFAULT_TEAM.filter((m) => m !== aria);
    for (const phase of Object.values(PHASES)) {
      if (!phase.preferredRoles.length) continue;
      const best = Math.max(...others.map((m) => roleScore(phase.preferredRoles, roleKinds(m.role))));
      expect(best, phase.id).toBeGreaterThan(roleScore(phase.preferredRoles, roleKinds(aria.role)));
    }
    // She still comes right after the architect for a design, and after the lead developer for the code.
    const leo = roleKinds(DEFAULT_TEAM.find((m) => m.name === 'Leo')!.role);
    expect(roleScore(PHASES.design.preferredRoles, roleKinds(aria.role))).toBeGreaterThan(roleScore(PHASES.design.preferredRoles, leo));
    expect(roleScore(PHASES.implementation.preferredRoles, roleKinds(aria.role))).toBeGreaterThan(0);
  });

  it('adds default members introduced after a team was seeded, upgrades placeholder Cleo, and leaves an empty or renamed team alone', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    // An empty team waits for setup.
    expect(seedMissingDefaultTeam(rt, 'system').added).toEqual([]);
    for (const name of ['Leo', 'Orion', 'Aria', 'Maya', 'Nova', 'Atlas']) {
      rt.agents.create({ name, role: 'Developer', provider: 'claude-code' }, 't');
    }
    const cleo = rt.agents.create({ name: 'Cleo', role: 'Technical writer and documentation', provider: 'codex', persona: { expertise: 'Clear developer documentation' } }, 't');
    const { added } = seedMissingDefaultTeam(rt, 'system');
    expect(added.map((a) => a.name)).toEqual(['Lara', 'Vera', 'Ada', 'Finn', 'Mira', 'Echo', 'Pixel', 'Otto', 'Dex', 'Quinn', 'A11y', 'Blake', 'Prism', 'Sync', 'Patch', 'Pulse', 'Repro', 'Tenant', 'Permit', 'Axel', 'Proof', 'Craft', 'Graph', 'Flow', 'Meter', 'Focus', 'Radar', 'Clara', 'Lexa', 'Inno', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa', ...ALL_SPECIALISTS.map((s) => s.name)]);
    const lara = added.find((a) => a.name === 'Lara')!;
    expect(rt.skills.assignments({ agentId: lara.id }).length).toBeGreaterThan(0);
    const inno = added.find((a) => a.name === 'Inno')!;
    const shippedNames = new Map(rt.skills.list().map((skill) => [skill.id, skill.name]));
    expect(rt.skills.assignments({ agentId: inno.id }).map((assignment) => shippedNames.get(assignment.skillId)).filter((name) => name !== 'business-project-foundations').sort()).toEqual([
      'innovation-brainstorming', 'market-research', 'pricing-packaging', 'user-research-synthesis',
    ]);
    // Earlier placeholder Cleo is upgraded in place with her full persona and skills.
    expect(rt.agents.get(cleo.id).role).toBe('Technical writer, writer, analyst');
    expect(rt.agents.get(cleo.id).persona.thinkingDna).toContain('Daniele Procida');
    expect(rt.skills.assignments({ agentId: cleo.id }).length).toBeGreaterThan(0);
    // The placeholder upgrade gives Cleo her engines too, and a member on its earlier default engine is upgraded in the same pass.
    expect(engineOf(rt.agents.get(cleo.id))).toEqual(expectedEngine('Cleo'));
    expect(engineOf(agentOf(rt, 'Orion'))).toEqual(expectedEngine('Orion'));
    // A renamed member was still created under its default name, so it is not added again.
    rt.agents.update(lara.id, { name: 'Larissa' }, 'u');
    rt.agents.update(inno.id, { name: 'Innovator' }, 'u');
    expect(seedMissingDefaultTeam(rt, 'system').added).toEqual([]);
  });

  it('upgrades a team that still holds the earlier defaults to the new engines, once', async () => {
    const rt = await installation();
    expect(rt.settings.get('team.enginesUpgraded')).toBe(false);
    const first = seedMissingDefaultTeam(rt, 'system');
    expect(first.added.map((a) => a.name)).toEqual(ALL_SPECIALISTS.map((s) => s.name));
    expect(first.upgraded.map((a) => a.name).sort()).toEqual(LEGACY_TEAM.map((m) => m.name).sort());
    for (const member of LEGACY_TEAM) expect(engineOf(agentOf(rt, member.name)), member.name).toEqual(expectedEngine(member.name));
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
    // The new engines are not the earlier ones, so a second pass changes nothing.
    const after = rt.agents.list();
    expect(seedMissingDefaultTeam(rt, 'system')).toEqual({ added: [], upgraded: [] });
    expect(rt.agents.list()).toEqual(after);
  });

  it('upgrades only once: an engine the person picks later, even an earlier default, stays', async () => {
    const rt = await installation();
    seedMissingDefaultTeam(rt, 'system');
    // The person deliberately puts Leo back on Opus 5.5 at high effort, with no chain, and Vera on a cheap model.
    rt.agents.update(agentOf(rt, 'Leo').id, { preferredModel: 'claude-opus-5-5', fallbackEngines: [] }, 'u');
    rt.agents.update(agentOf(rt, 'Vera').id, { provider: 'codex', preferredModel: 'gpt-5.6-luna', preferredEffort: null, fallbackEngines: [] }, 'u');
    const chosen = rt.agents.list();
    expect(seedMissingDefaultTeam(rt, 'system')).toEqual({ added: [], upgraded: [] });
    expect(rt.agents.list()).toEqual(chosen);
    expect(engineOf(agentOf(rt, 'Leo'))).toMatchObject({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackEngines: [] });
  });

  it('marks a team seeded with the new engines as upgraded, so the upgrade never touches it', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    expect(rt.settings.get('team.enginesUpgraded')).toBe(false);
    seedDefaultTeam(rt, 't');
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
    rt.agents.update(agentOf(rt, 'Leo').id, { preferredModel: 'claude-opus-5-5', fallbackEngines: [] }, 'u');
    expect(seedMissingDefaultTeam(rt, 'system')).toEqual({ added: [], upgraded: [] });
    expect(engineOf(agentOf(rt, 'Leo'))).toMatchObject({ preferredModel: 'claude-opus-5-5', fallbackEngines: [] });
  });

  it('waits for the pass that can run: an empty team or missing shipped skills mark nothing', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    // No team yet: setup seeds it.
    expect(seedMissingDefaultTeam(rt, 'system')).toEqual({ added: [], upgraded: [] });
    expect(rt.settings.get('team.enginesUpgraded')).toBe(false);
    for (const member of LEGACY_TEAM) rt.agents.create({ name: member.name, role: member.role, ...earlierDefault(member.name) }, 't');
    // The shipped skills are not scanned yet: the next start upgrades.
    expect(seedMissingDefaultTeam(rt, 'system')).toEqual({ added: [], upgraded: [] });
    expect(rt.settings.get('team.enginesUpgraded')).toBe(false);
    expect(engineOf(agentOf(rt, 'Leo'))).toEqual({ ...earlierDefault('Leo'), fallbackEngines: [] });
    await rt.skills.discover('t');
    expect(seedMissingDefaultTeam(rt, 'system').upgraded).toHaveLength(45);
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
  });

  it('marks the upgrade done even when no agent held an earlier engine', async () => {
    const rt = await installation(() => ({ preferredModel: 'claude-sonnet-4-5' }));
    const result = seedMissingDefaultTeam(rt, 'system');
    expect(result.upgraded).toEqual([]);
    expect(result.added.map((a) => a.name)).toEqual(ALL_SPECIALISTS.map((s) => s.name));
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
  });

  it('keeps the mark Orqestria’s own: the settings route refuses it', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const server = createHttpServer(rt, { token: 'tok' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      for (const value of [true, false]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, body: JSON.stringify({ 'team.enginesUpgraded': value }) });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: { message: string } }).error.message).toContain('team.enginesUpgraded');
      }
      expect(rt.settings.get('team.enginesUpgraded')).toBe(false);
      // A switch a person may change still goes through.
      const ok = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, body: JSON.stringify({ 'notices.mac': false }) });
      expect(ok.status).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('upgrades an agent that an earlier setup moved to another CLI, whichever member it is', async () => {
    const claudeCheap = { provider: 'claude-code' as const, preferredModel: 'sonnet', fallbackModels: ['haiku'], preferredEffort: null };
    const codexCheap = { provider: 'codex' as const, preferredModel: 'gpt-5.6-luna', fallbackModels: [], preferredEffort: null };
    const antigravityCheap = { provider: 'antigravity' as const, preferredModel: 'gemini-3.8-flash-low', fallbackModels: [], preferredEffort: null };
    const moved: Record<string, typeof claudeCheap | typeof codexCheap | typeof antigravityCheap> = {
      Vera: codexCheap, Lara: antigravityCheap, Atlas: claudeCheap, Cleo: claudeCheap, Orion: antigravityCheap, Aria: codexCheap, Maya: codexCheap, Nova: antigravityCheap,
    };
    const rt = await installation((name) => moved[name] ?? {});
    seedMissingDefaultTeam(rt, 'system');
    for (const name of Object.keys(moved)) expect(engineOf(agentOf(rt, name)), name).toEqual(expectedEngine(name));
  });

  it.each([
    ['Sonnet with Haiku', { provider: 'claude-code' as const, preferredModel: 'sonnet', fallbackModels: ['haiku'], preferredEffort: null }],
    ['Opus without an effort', { provider: 'claude-code' as const, preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: null }],
    ['Codex, where setup moved him', { provider: 'codex' as const, preferredModel: 'gpt-5.6-luna', fallbackModels: [], preferredEffort: null }],
  ])('upgrades Leo from an engine he had earlier: %s', async (_when, earlier) => {
    const rt = await installation((name) => (name === 'Leo' ? earlier : {}));
    seedMissingDefaultTeam(rt, 'system');
    expect(engineOf(agentOf(rt, 'Leo'))).toEqual(expectedEngine('Leo'));
  });

  it('leaves alone an agent the person changed, one with a chain of its own, and an engine that was another member’s', async () => {
    const chosen = {
      // The effort is the person's.
      Leo: { preferredEffort: 'max' },
      // So is a model that was never a default, a same-CLI fallback model they added, and a model on another CLI.
      Mira: { preferredModel: 'claude-sonnet-4-5' },
      Lara: { fallbackModels: ['claude-sonnet-4-5'] },
      Dex: { provider: 'codex' as const, preferredModel: 'gpt-5.5', preferredEffort: 'high' },
      // An agent that already has a chain keeps it, even on an earlier default.
      Finn: { fallbackEngines: [{ provider: 'codex' as const, model: 'astra', effort: 'high' }] },
      // Atlas's earlier engine is not Vera's.
      Vera: { provider: 'antigravity' as const, preferredModel: 'gemini-4-argon-medium', preferredEffort: null },
    };
    const rt = await installation((name) => chosen[name as keyof typeof chosen] ?? {});
    const before = rt.agents.list();
    seedMissingDefaultTeam(rt, 'system');
    for (const name of Object.keys(chosen)) expect(agentOf(rt, name), name).toEqual(before.find((a) => a.name === name));
    // The rest of the team is upgraded.
    expect(engineOf(agentOf(rt, 'Echo'))).toEqual(expectedEngine('Echo'));
  });
});
