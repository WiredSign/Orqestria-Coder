/**
 * The default global team every installation starts with (setup's last step, or the Team page of an
 * empty team). Named after ContentTrail's agents. The team is spread over the three model families
 * by what each does best, at high effort: the builders and the implementation-heavy specialists start
 * on Claude Opus; the reviewers, testers, debuggers, upgrade and performance specialists and the
 * framework front-end developers on GPT Astra; research, legal, analysis, specification and UX review
 * on Gemini Argon. Cleo, who writes the documentation, is where a lighter model is enough: Claude
 * Sonnet, then GPT Sol, then Gemini Flash.
 * The other CLIs stand behind each member's first choice, so any of them can be missing. The models
 * are "latest" families, which follow new versions by themselves. Personas live in `team/personas.json`
 * (model input, so English).
 */
import type { ProviderId } from '@orqestria/providers';
import type { Agent, AgentPersona, AgentRegistry } from './agents.ts';
import type { Engine } from './engines.ts';
import { transaction, type Db } from './db.ts';
import type { SettingsStore } from './settings.ts';
import type { SkillMode, SkillRegistry } from './skills.ts';
import type { PhaseId } from './workflow/templates.ts';
import { DOMAIN_SPECIALIST_TEAM, SPECIALIST_TEAM } from './specialists/index.ts';
import { BUSINESS_FOUNDATIONS_AGENTS, BUSINESS_FOUNDATIONS_RULE } from './businessFoundations.ts';
import { ANTISLOP_SKILL_RULES, DESIGN_SKILL_RULES, SCROLL_CRAFT_SKILL_RULES } from './designSkills.ts';
import { GAME_STUDIO_SKILL_RULES } from './gameStudioSkills.ts';
import rawPersonas from './team/personas.json' with { type: 'json' };

/** A member's rule for a shipped skill: in the listed phases only, or in every phase without them. */
export type SkillRule = { name: string; mode: SkillMode; phases?: readonly (PhaseId | 'chat')[] };

export interface CorePersonaRecord {
  readonly name: string;
  readonly role: string;
  readonly provider: ProviderId;
  readonly preferredModel: string | null;
  readonly fallbackModels: readonly string[];
  readonly preferredEffort: string | null;
  readonly fallbackEngines: readonly Engine[];
  readonly avatarUrl: string;
  readonly persona: Required<AgentPersona>;
  readonly skills: readonly SkillRule[];
}

/** Additional specialist skills introduced after the original game team; also used by its upgrade. */
export const UNITY_SPECIALIST_SKILL_ADDITIONS = {
  Jett: [
    { name: 'unity-input-rebinding', mode: 'dynamic' },
    { name: 'unity-combat-physics', mode: 'dynamic' },
    { name: 'unity-cinemachine-cameras', mode: 'dynamic' },
    { name: 'unity-gameplay-ui-accessibility', mode: 'dynamic' },
  ],
  Lumi: [
    { name: 'unity-animation-rigging', mode: 'dynamic' },
    { name: 'unity-urp-render-graph', mode: 'dynamic' },
    { name: 'unity-lighting-probe-volumes', mode: 'dynamic' },
    { name: 'unity-terrain-world-building', mode: 'dynamic' },
  ],
  Soren: [
    { name: 'unity-behavior-tree-graphs', mode: 'dynamic' },
    { name: 'unity-utility-ai-decisions', mode: 'dynamic' },
    { name: 'unity-npc-squads-crowds', mode: 'dynamic' },
    { name: 'unity-ai-scenario-testing', mode: 'dynamic' },
  ],
} as const satisfies Readonly<Record<string, readonly SkillRule[]>>;

const CORE_TEAM: readonly CorePersonaRecord[] = (rawPersonas as unknown as readonly CorePersonaRecord[]).map((member) => {
  const unityExtras = (UNITY_SPECIALIST_SKILL_ADDITIONS as Readonly<Record<string, readonly SkillRule[]>>)[member.name] ?? [];
  return unityExtras.length ? { ...member, skills: [...member.skills, ...unityExtras] } : member;
});

/**
 * An engine an agent holds that Orqestria itself gave it, before the chains: what the default team
 * of an earlier version shipped for a member, or what setup gave it when it moved it to a CLI that
 * was signed in. An agent on one of these, and with no chain of its own, was never changed by the
 * person, so `seedMissingDefaultTeam` gives it the member's engines of today.
 */
type EarlierEngine = { provider: ProviderId; preferredModel: string | null; fallbackModels: readonly string[]; preferredEffort: string | null };

/** The default team's own choice for Aria and Orion before they ran on Opus: their CLI's default model. */
const CLAUDE_DEFAULT: EarlierEngine = { provider: 'claude-code', preferredModel: null, fallbackModels: [], preferredEffort: null };
/** What most members shipped with before the chains. */
const OPUS_5_5: EarlierEngine = { provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' };
/** The models setup gave a member it moved to another CLI: each CLI's cheapest verified one, no effort. Any member can hold one. */
const MOVED_TO_CLAUDE_CODE: EarlierEngine = { provider: 'claude-code', preferredModel: 'sonnet', fallbackModels: ['haiku'], preferredEffort: null };
const MOVED_TO_CODEX: EarlierEngine = { provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: [], preferredEffort: null };
const MOVED_TO_ANTIGRAVITY: EarlierEngine = { provider: 'antigravity', preferredModel: 'gemini-3.8-flash-low', fallbackModels: [], preferredEffort: null };
const MOVED: ReadonlyArray<EarlierEngine> = [MOVED_TO_CLAUDE_CODE, MOVED_TO_CODEX, MOVED_TO_ANTIGRAVITY];

/** Every member that shipped on Opus 5.5 at high effort: all but Aria, Orion, Atlas and Cleo. */
const SHIPPED_ON_OPUS_5_5 = [
  'Leo', 'Lara', 'Vera', 'Ada', 'Finn', 'Mira', 'Echo', 'Pixel', 'Otto', 'Dex', 'Quinn', 'A11y', 'Blake', 'Prism', 'Sync', 'Patch', 'Pulse',
  'Repro', 'Tenant', 'Permit', 'Axel', 'Proof', 'Craft', 'Graph', 'Flow', 'Meter', 'Focus', 'Radar', 'Clara', 'Lexa', 'Maya', 'Nova',
];

/**
 * The engines each member shipped with in an earlier version, by name (the ones setup moved a member
 * to are `MOVED`, for every member). Leo was Sonnet with Haiku, then Opus without an effort, before
 * Opus at high; Maya and Nova shipped on the cheapest model of Codex and Antigravity.
 */
const EARLIER_ENGINES: Readonly<Record<string, ReadonlyArray<EarlierEngine>>> = {
  ...Object.fromEntries(SHIPPED_ON_OPUS_5_5.map((name) => [name, [OPUS_5_5]])),
  Leo: [OPUS_5_5, MOVED_TO_CLAUDE_CODE, { ...OPUS_5_5, preferredEffort: null }],
  Aria: [CLAUDE_DEFAULT],
  Orion: [CLAUDE_DEFAULT, MOVED_TO_CLAUDE_CODE],
  Atlas: [{ provider: 'antigravity', preferredModel: 'gemini-4-argon-medium', fallbackModels: [], preferredEffort: null }],
  Cleo: [MOVED_TO_CODEX],
  Maya: [OPUS_5_5, MOVED_TO_CODEX],
  Nova: [OPUS_5_5, MOVED_TO_ANTIGRAVITY],
  Inno: [MOVED_TO_ANTIGRAVITY],
};

export const DEFAULT_TEAM = ([
  ...CORE_TEAM,
  ...SPECIALIST_TEAM,
  ...DOMAIN_SPECIALIST_TEAM,
] as const).map((member) => ({
  ...member,
  skills: [
    ...(BUSINESS_FOUNDATIONS_AGENTS.some((name) => name === member.name) ? [BUSINESS_FOUNDATIONS_RULE] : []),
    ...member.skills,
    ...(DESIGN_SKILL_RULES[member.name] ?? []),
    ...(ANTISLOP_SKILL_RULES[member.name] ?? []),
    ...(SCROLL_CRAFT_SKILL_RULES[member.name] ?? []),
    ...(GAME_STUDIO_SKILL_RULES[member.name] ?? []),
  ] as readonly SkillRule[],
}));

export type DefaultMember = (typeof DEFAULT_TEAM)[number];

/** A member's engines as an agent stores them. */
function engineOf(member: DefaultMember) {
  const chain: readonly Engine[] = member.fallbackEngines;
  return {
    provider: member.provider,
    preferredModel: member.preferredModel,
    fallbackModels: [...member.fallbackModels],
    preferredEffort: member.preferredEffort,
    fallbackEngines: chain.map((engine) => ({ ...engine })),
  };
}

export function seedDefaultMember(
  deps: { agents: AgentRegistry; skills: SkillRegistry },
  member: DefaultMember,
  actor: string,
  shipped = new Map(deps.skills.list().filter((s) => s.origin === 'builtin').map((s) => [s.name, s.id])),
): Agent {
  const agent = deps.agents.create({
    name: member.name,
    modelSelection: 'auto',
    role: member.role,
    avatarUrl: member.avatarUrl,
    persona: { ...member.persona },
    ...engineOf(member),
  }, actor);
  const rules: ReadonlyArray<SkillRule> = 'skills' in member ? member.skills : [];
  for (const rule of rules) {
    const skillId = shipped.get(rule.name);
    if (!skillId) continue;
    for (const phase of rule.phases ?? [null]) deps.skills.assign({ skillId, agentId: agent.id, phase, mode: rule.mode }, actor);
  }
  return agent;
}

/**
 * Creates the default team with its skill rules. Every member gets its own engines, with the other
 * CLIs behind them: a CLI that is not installed or signed in is skipped when a run walks the chain.
 * A team born with these engines has none of the earlier ones to upgrade, so it counts as upgraded.
 */
export function seedDefaultTeam(
  deps: { db: Db; agents: AgentRegistry; skills: SkillRegistry; settings: SettingsStore },
  actor: string,
): Agent[] {
  return transaction(deps.db, () => {
    const shipped = new Map(deps.skills.list().filter((s) => s.origin === 'builtin').map((s) => [s.name, s.id]));
    const team = DEFAULT_TEAM.map((member) => seedDefaultMember(deps, member, actor, shipped));
    deps.settings.update({ 'team.enginesUpgraded': true }, actor);
    return team;
  });
}

/**
 * Whether the agent still holds an engine Orqestria gave it, and nothing of the person's: no chain
 * of its own, and its provider, model, fallback models and effort are one of the member's earlier
 * engines or one setup moved a member to. An agent whose model, effort or fallbacks the person
 * changed, or that has a chain, is theirs.
 */
function holdsEarlierEngine(agent: Agent, member: DefaultMember): boolean {
  if ([...SPECIALIST_TEAM, ...DOMAIN_SPECIALIST_TEAM].some((specialist) => specialist.name === member.name)) return false;
  if (agent.fallbackEngines.length) return false;
  return [...(EARLIER_ENGINES[member.name] ?? []), ...MOVED].some((earlier) =>
    agent.provider === earlier.provider
    && agent.preferredModel === earlier.preferredModel
    && agent.preferredEffort === earlier.preferredEffort
    && agent.fallbackModels.length === earlier.fallbackModels.length
    && agent.fallbackModels.every((model, i) => model === earlier.fallbackModels[i]));
}

/** Earlier one-line expertise placeholders replaced when a member gains a full persona and skill set. */
const EARLIER_PLACEHOLDER_EXPERTISE: Readonly<Record<string, string>> = {
  Cleo: 'Clear developer documentation',
  Nova: 'Testing, edge cases',
  Maya: 'Specifications, code review',
};

/** Earlier default portraits replaced when a member's built-in portrait changes. */
export const EARLIER_DEFAULT_AVATAR: Readonly<Record<string, string>> = {
  Ada: '/agents/characters/rina-w.webp',
  Mira: '/agents/characters/lina-w.webp',
  Blake: '/agents/characters/leo-2.webp',
  Proof: '/agents/characters/sage-w.webp',
  Graph: '/agents/characters/dax.webp',
};

/**
 * Adds default team members introduced after a team was seeded, with their skill rules, gives an
 * existing member that still holds an engine Orqestria gave it the member's engines of today, and
 * upgrades one that still holds its earlier one-line placeholder persona. An empty team is left to
 * setup or /api/agents/seed, and a member whose name was ever created (even if renamed since) is
 * not created again.
 */
export function seedMissingDefaultTeam(
  deps: { db: Db; agents: AgentRegistry; skills: SkillRegistry; settings: SettingsStore },
  actor: string,
): { added: Agent[]; upgraded: Agent[] } {
  return transaction(deps.db, () => {
    const current = deps.agents.list();
    if (!current.length) return { added: [], upgraded: [] };
    const shipped = new Map(deps.skills.list().filter((s) => s.origin === 'builtin' && s.status === 'available').map((s) => [s.name, s.id]));
    if (!shipped.size) return { added: [], upgraded: [] };
    const upgradeEngines = !deps.settings.get('team.enginesUpgraded');
    const upgraded: Agent[] = [];
    const seen = deps.agents.createdNames();
    const byName = new Map(current.map((a) => [a.name, a]));
    const added: Agent[] = [];
    for (const member of DEFAULT_TEAM) {
      const existing = byName.get(member.name);
      if (existing) {
        if (upgradeEngines && holdsEarlierEngine(existing, member)) upgraded.push(deps.agents.update(existing.id, engineOf(member), actor));
        const placeholder = EARLIER_PLACEHOLDER_EXPERTISE[member.name];
        if (placeholder && !existing.persona.thinkingDna && existing.persona.expertise === placeholder) {
          deps.agents.update(existing.id, {
            role: member.role,
            persona: { ...member.persona },
            ...engineOf(member),
          }, actor);
          const held = new Set(deps.skills.assignments({ agentId: existing.id }).map((a) => a.skillId));
          const rules: ReadonlyArray<SkillRule> = 'skills' in member ? member.skills : [];
          for (const rule of rules) {
            const skillId = shipped.get(rule.name);
            if (!skillId || held.has(skillId)) continue;
            for (const phase of rule.phases ?? [null]) deps.skills.assign({ skillId, agentId: existing.id, phase, mode: rule.mode }, actor);
          }
        }
        const earlierAvatar = EARLIER_DEFAULT_AVATAR[member.name];
        if (earlierAvatar && existing.avatarUrl === earlierAvatar) {
          deps.agents.update(existing.id, { avatarUrl: member.avatarUrl }, actor);
        }
        continue;
      }
      if (seen.has(member.name)) continue;
      const agent = seedDefaultMember(deps, member, actor, shipped);
      // No project asked for it: it joins none of the existing teams by itself, and their leads may staff it.
      deps.agents.keepToProject(agent.id, null, actor);
      added.push(agent);
    }
    if (upgradeEngines) deps.settings.update({ 'team.enginesUpgraded': true }, actor);
    return { added, upgraded };
  });
}
