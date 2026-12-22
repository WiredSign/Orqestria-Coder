/**
 * Brings the skill rules of Aria, Orion and Leo in a team seeded by an earlier version up to the
 * default team's (defaultTeam.ts), once. seedDefaultTeam gives the rules only at setup or to an
 * empty team, so a team from before 2026-10-19 keeps Aria's and Orion's agent-wide rules, and Leo
 * none, without this. A separate completion mark adds the later Unity specialist skills to
 * existing game-team members while preserving rules a person changed or removed.
 */
import { createHash } from 'node:crypto';
import type { Agent } from './agents.ts';
import { BuiltinInventory, builtinAgentSlug } from './catalog/builtins.ts';
import type { Runtime } from './runtime.ts';
import { DEFAULT_TEAM, UNITY_SPECIALIST_SKILL_ADDITIONS, type SkillRule } from './defaultTeam.ts';
import { BUSINESS_FOUNDATIONS_AGENTS, BUSINESS_FOUNDATIONS_PHASES, BUSINESS_FOUNDATIONS_SKILL, STARTER_FOUNDATIONS_AGENTS } from './businessFoundations.ts';
import { ANTISLOP_SKILL_NAMES, ANTISLOP_SKILL_RULES, DESIGN_SKILL_NAMES, DESIGN_SKILL_RULES, SCROLL_CRAFT_SKILL_NAMES, SCROLL_CRAFT_SKILL_RULES } from './designSkills.ts';
import { GAME_STUDIO_SKILL_NAMES, GAME_STUDIO_SKILL_RULES } from './gameStudioSkills.ts';

/**
 * The members this upgrade covers, each with the mandatory rules earlier versions held in every
 * phase and the default team now holds in some. Unchanged, those keep the skill in every phase,
 * past the run's skill budget. Leo had no rules before, so he only gains the ones he lacks.
 */
const AGENT_WIDE_BEFORE: Readonly<Record<string, readonly string[]>> = {
  Aria: ['web-accessibility', 'visual-qa'],
  Orion: ['codebase-discovery', 'backend-implementation'],
  Leo: [],
};

const UPGRADE_KEY = 'team.defaultSkillRulesUpgraded';
const UNITY_UPGRADE_KEY = 'team.unitySpecialistSkills20261024';
const FOUNDATIONS_UPGRADE_KEY = 'team.businessProjectFoundations20261025';
const STARTER_FOUNDATIONS_UPGRADE_KEY = 'team.applicationStarterFoundations20261025';
const LMS_UPGRADE_KEY = 'team.learningDeliverySkills20261027';
const DESIGN_UPGRADE_KEY = 'team.designWorkflowSkills20261031';
const ANTISLOP_UPGRADE_KEY = 'team.antiSlopSkills20261108';
const SCROLL_CRAFT_UPGRADE_KEY = 'team.scrollCraftSkills20261109';
const GAME_STUDIO_UPGRADE_KEY = 'team.gameStudioSkills20261108';
const LMS_ADDITIONS = ['learning-content-production', 'lms-commerce-enrolment'] as const;
// Frozen identity of the original Liora profile, excluding engine and activation preferences.
// The historical fixture in lmsSkillUpgrade.test.ts verifies this fence; a name alone is insufficient.
const EARLIER_LIORA_PROFILE = '1be2ba872541527b2e8ed1325695514ecfca320bc54ebd7c183b9c0cc5d85763';
// Frozen identities before the design workflow skills shipped. Engine preferences are personal
// choices and do not affect eligibility; a same-name custom profile is not an earlier default.
const EARLIER_DESIGN_PROFILES: Readonly<Record<string, string>> = {
  Aria: '5b0f068a3a01e88c410f5b58625b2f394a60ab18421549ccf5e59c9d324ce7d0',
  Clara: '0dc80544139866d25d93f079407919beb827624923e36a04c491c4c39ffb9187',
  Mira: 'e71acc97925127443e29e1b96c9fee3fa98ecab055a069b62589f2ef961b6457',
  Prism: '90bbf938e0a2156252809debd3116e0ca7f6f7be52a2dad4c6a1bc46c5602eb1',
  Pixel: '09b670b325e05f788c3e65d23720ed50d43164c0d2f75de00e00259417e8debe',
  Vera: 'a4cf60d074694991d39314d5afc1f6fa5891e60978effcd7986c24104fb077f1',
  Ada: '3be031be90a6c902b848d458de00aa15fec3935eddec8f51a170435eb358e7d0',
  Finn: 'e45cc388e0c6814ac997967795ee71ee2d1ce4095d19cb05182b8999b0ee1340',
};
const EARLIER_ANTISLOP_PROFILES: Readonly<Record<string, string>> = {
  Aria: '5b0f068a3a01e88c410f5b58625b2f394a60ab18421549ccf5e59c9d324ce7d0',
  Clara: '0dc80544139866d25d93f079407919beb827624923e36a04c491c4c39ffb9187',
  Mira: 'e71acc97925127443e29e1b96c9fee3fa98ecab055a069b62589f2ef961b6457',
  Prism: '90bbf938e0a2156252809debd3116e0ca7f6f7be52a2dad4c6a1bc46c5602eb1',
  Pixel: '09b670b325e05f788c3e65d23720ed50d43164c0d2f75de00e00259417e8debe',
  Vera: 'a4cf60d074694991d39314d5afc1f6fa5891e60978effcd7986c24104fb077f1',
  Ada: '3be031be90a6c902b848d458de00aa15fec3935eddec8f51a170435eb358e7d0',
  A11y: '86dae9f2ff9e513227a949d0213046319893ffcd7146da98316d96fa74de0c87',
  Craft: 'da86c18f6eab61668f9e0adb41320db6f9018ba03a2eb7f54e1b7a57626a3f4e',
  Graph: '339d65f6473591fb3d865df9fcbedab279145c243302b457622b1a5516495bfd',
  Flow: '75da00a578eb958b52c362373784217f4a92234f8ad80e42c8ae38bb790394af',
  Basil: 'dd5bfe0011f0318d2a9a03f516a3f474217178ffacf7441c96f28dd0518718b0',
  Cora: '5450525c3a4d0d9bf1e4eecf35ccb1acd9f31e0185dfeccc0d19345ed17c2e7a',
  Dorian: '6a54ece3bec2fb98cfe537abd0897f42ffd43fffd4ddc87b4673a840d71d6e1c',
  Elara: '56a7334455adae4bbc3f57e4ae7391844cd40cf7587701dd965f52947804a7d7',
  Henrik: '8bb93a53060efcace6d7098ad93ae068590e154f2d7cb44d7f273d31c554aaf1',
  Iona: '79053bd731f9f21a9a5d273ad7446860543422b1f9f4bdf11da134b6502aacd3',
  Leif: '5268826730652160b7b01733c19990cb898d44fb47fc458db3cfc8fd1d0eb700',
  Maeve: 'dc4625890ae1bed839f5fceb309964fc8dc92c486641606fa6c4b56a97adccaa',
  Remy: 'd3d49e73a608924e1375293f78b914db5c8590b38c7a04d0b8c0622ffce85df6',
};
const EARLIER_SCROLL_CRAFT_PROFILES: Readonly<Record<string, string>> = {
  Aria: '5b0f068a3a01e88c410f5b58625b2f394a60ab18421549ccf5e59c9d324ce7d0',
  Clara: '0dc80544139866d25d93f079407919beb827624923e36a04c491c4c39ffb9187',
  Mira: 'e71acc97925127443e29e1b96c9fee3fa98ecab055a069b62589f2ef961b6457',
  Prism: '90bbf938e0a2156252809debd3116e0ca7f6f7be52a2dad4c6a1bc46c5602eb1',
  Pixel: '09b670b325e05f788c3e65d23720ed50d43164c0d2f75de00e00259417e8debe',
  Vera: 'a4cf60d074694991d39314d5afc1f6fa5891e60978effcd7986c24104fb077f1',
  Ada: '3be031be90a6c902b848d458de00aa15fec3935eddec8f51a170435eb358e7d0',
  A11y: '86dae9f2ff9e513227a949d0213046319893ffcd7146da98316d96fa74de0c87',
};
const EARLIER_GAME_STUDIO_PROFILES: Readonly<Record<string, string>> = {
  Max: 'e6fd2f954b9a3a0f2da3f8073c66bcf2f668b6afd4f9ee7883989e2917d52889',
  Jett: '6ade996c0d455ab2e418e808c0a444ee0fd21f167e2b0037d4f90502ce4ba3fc',
  Lumi: 'b777a7f39e4fdb5ed2795d667b286f277dd79ba6b9085283c5ef7fae3315bcb8',
  Soren: '34e2f8cd26e6ab84e0d355721097f9d21b8ec227c52d32fcb188bd7c81b9df3d',
  Niko: '402c393307f701bc876d81231d419bf023a7d149ebf6e0b2a2d0a9d8f49f232d',
  Vega: 'ab743e2e7e21b0a0f59486375a87ea98d9848093f92ed825343802f79748ca31',
  Riff: '6f0c7b61c6c1b0484191cbceb31623ee72e09db391cf0b6ffbda9166604d052c',
  Tessa: '0624302d3a23b91c400c4e7994c1c53f6bc5edbcf9649a44d0a1e02e7133a967',
};

export interface SkillRuleChange {
  agent: string;
  skill: string;
  change: 'added' | 'moved to phases';
}

/**
 * For the members still under their default name: a rule the agent never had is added, and an
 * agent-wide mandatory rule as an earlier default set it moves to its phases. Every other rule of
 * the agent for that skill (another mode, a phase or project of its own) is the person's choice and
 * stays, and a rule they took away (the event log shows it) is not added again. Names, roles,
 * personas and models stay as they are.
 */
export function upgradeTeamSkillRules(deps: Pick<Runtime, 'db' | 'agents' | 'skills' | 'workflows'>, actor: string): SkillRuleChange[] {
  // New rules go to the shipped skill the last scan found. The agent's rules and their history
  // count for every shipped row of that name: a rule on a row from before (an installation whose
  // skill folder moved) is still the person's.
  const builtin = deps.skills.list().filter((s) => s.origin === 'builtin');
  const shipped = new Map(builtin.filter((s) => s.status === 'available').map((s) => [s.name, s.id]));
  if (!shipped.size) return []; // before the first scan: the next one upgrades
  const nameOf = new Map(builtin.map((s) => [s.id, s.name]));
  // A default member by its built-in identity (catalog/builtins.ts: the name and portrait it was made with, its exact
  // profile, or a catalog import), while it keeps that name. A person's own agent that merely shares the name is theirs.
  let inventory: BuiltinInventory | undefined;
  const defaultMember = (name: string): Agent | undefined => {
    inventory ??= new BuiltinInventory(deps, []);
    const identity = inventory.byId.get(`agent-${builtinAgentSlug(name)}`);
    const id = identity && inventory.local(identity);
    const agent = id ? deps.agents.list().find((candidate) => candidate.id === id) : undefined;
    return agent?.name === name ? agent : undefined;
  };
  const changes = deps.skills.runOnce(UPGRADE_KEY, () => {
    const history = deps.skills.agentRuleHistory();
    const changes: SkillRuleChange[] = [];
    for (const member of DEFAULT_TEAM) {
      const before = AGENT_WIDE_BEFORE[member.name];
      if (!before || !('skills' in member)) continue;
      const agent = deps.agents.list().find((a) => a.name === member.name);
      if (!agent) continue;
      const held = deps.skills.assignments({ agentId: agent.id });
      for (const rule of member.skills as readonly SkillRule[]) {
        // This addition has its own history-aware migration, including old installations.
        if (rule.name === BUSINESS_FOUNDATIONS_SKILL
          || DESIGN_SKILL_NAMES.some((name) => name === rule.name)
          || ANTISLOP_SKILL_NAMES.some((name) => name === rule.name)
          || SCROLL_CRAFT_SKILL_NAMES.some((name) => name === rule.name)
          || GAME_STUDIO_SKILL_NAMES.some((name) => name === rule.name)) continue;
        const skillId = shipped.get(rule.name);
        if (!skillId) continue;
        const own = held.filter((a) => nameOf.get(a.skillId) === rule.name);
        const give = () => {
          for (const phase of rule.phases ?? [null]) deps.skills.assign({ skillId, agentId: agent.id, phase, mode: rule.mode }, actor);
        };
        if (!own.length) {
          if (builtin.some((s) => s.name === rule.name && history.has(`${s.id} ${agent.id}`))) continue;
          give();
          changes.push({ agent: member.name, skill: rule.name, change: 'added' });
          continue;
        }
        const only = own.length === 1 ? own[0]! : null;
        const earlierDefault = only !== null && only.phase === null && only.projectId === null && only.mode === rule.mode
          && rule.phases !== undefined && before.includes(rule.name);
        if (!earlierDefault) continue;
        give();
        deps.skills.unassign(only.id, actor);
        changes.push({ agent: member.name, skill: rule.name, change: 'moved to phases' });
      }
    }
    return changes;
  }) ?? [];

  // Also covers installations that completed the older one-time upgrades.
  // A missing rule is eligible only if the user never removed or scoped it.
  const pixel = deps.agents.list().find(agent => agent.name === 'Pixel' && agent.active);
  const pixelDefault = DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!;
  const persona = (value: object) => JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  for (const name of ['motionmaxxing', 'reklamfilm', 'cinematic-ad-director', 'media-studio-film']) {
    const motion = builtin.find(skill => skill.id === shipped.get(name) && skill.usable);
    if (motion && pixel && pixel.role === pixelDefault.role && persona(pixel.persona) === persona(pixelDefault.persona)
      && !deps.skills.assignments({ agentId: pixel.id }).some(rule => nameOf.get(rule.skillId) === name)) {
      const history = deps.skills.agentRuleHistory(), scopes = deps.skills.agentScopeHistory();
      if (!builtin.some(skill => skill.name === name && (history.has(`${skill.id} ${pixel.id}`) || scopes.has(skill.id)))) {
        deps.skills.assign({ skillId: motion.id, agentId: pixel.id, mode: 'dynamic' }, actor);
        changes.push({ agent: pixel.name, skill: motion.name, change: 'added' });
      }
    }
  }

  const foundationId = shipped.get(BUSINESS_FOUNDATIONS_SKILL);
  for (const [key, names] of [[FOUNDATIONS_UPGRADE_KEY, BUSINESS_FOUNDATIONS_AGENTS], [STARTER_FOUNDATIONS_UPGRADE_KEY, STARTER_FOUNDATIONS_AGENTS]] as const) {
    if (foundationId) changes.push(...(deps.skills.runOnce(key, () => {
      // An explicit agent list is a choice for the whole skill, including agents omitted from it.
      if (builtin.some((skill) => skill.name === BUSINESS_FOUNDATIONS_SKILL && deps.skills.agentScopeHistory().has(skill.id))) return [];
      const history = deps.skills.agentRuleHistory();
      const added: SkillRuleChange[] = [];
      for (const name of names) {
        const agent = defaultMember(name);
        if (!agent) continue;
        if (deps.skills.assignments({ agentId: agent.id }).some((rule) => nameOf.get(rule.skillId) === BUSINESS_FOUNDATIONS_SKILL)) continue;
        if (builtin.some((skill) => skill.name === BUSINESS_FOUNDATIONS_SKILL && history.has(`${skill.id} ${agent.id}`))) continue;
        for (const phase of BUSINESS_FOUNDATIONS_PHASES) deps.skills.assign({ skillId: foundationId, agentId: agent.id, phase, mode: 'mandatory' }, actor);
        added.push({ agent: name, skill: BUSINESS_FOUNDATIONS_SKILL, change: 'added' });
      }
      return added;
    }) ?? []));
  }

  if (LMS_ADDITIONS.every((name) => shipped.has(name))) changes.push(...(deps.skills.runOnce(LMS_UPGRADE_KEY, () => {
    const agent = deps.agents.list().find((candidate) => candidate.name === 'Liora' && candidate.active);
    if (!agent) return [];
    const identity = createHash('sha256').update(JSON.stringify([
      agent.name, agent.role, agent.avatarUrl, Object.entries(agent.persona).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    ])).digest('hex');
    if (identity !== EARLIER_LIORA_PROFILE) return [];
    const held = deps.skills.assignments({ agentId: agent.id });
    const history = deps.skills.agentRuleHistory();
    const scopeHistory = deps.skills.agentScopeHistory();
    const added: SkillRuleChange[] = [];
    for (const name of LMS_ADDITIONS) {
      const versions = builtin.filter((skill) => skill.name === name);
      if (!versions.find((skill) => skill.id === shipped.get(name))?.usable) continue;
      if (held.some((rule) => nameOf.get(rule.skillId) === name)) continue;
      if (versions.some((skill) => history.has(`${skill.id} ${agent.id}`) || scopeHistory.has(skill.id))) continue;
      deps.skills.assign({ skillId: shipped.get(name)!, agentId: agent.id, mode: 'dynamic' }, actor);
      added.push({ agent: agent.name, skill: name, change: 'added' });
    }
    return added;
  }) ?? []));

  // Only the complete, usable bundle can complete this pass. Do not let the older generic
  // upgrade bypass these profile, history and scope fences on installations that skipped it.
  for (const [upgradeKey, skillNames, ruleMap, profiles] of [
    [DESIGN_UPGRADE_KEY, DESIGN_SKILL_NAMES, DESIGN_SKILL_RULES, EARLIER_DESIGN_PROFILES],
    [ANTISLOP_UPGRADE_KEY, ANTISLOP_SKILL_NAMES, ANTISLOP_SKILL_RULES, EARLIER_ANTISLOP_PROFILES],
    [SCROLL_CRAFT_UPGRADE_KEY, SCROLL_CRAFT_SKILL_NAMES, SCROLL_CRAFT_SKILL_RULES, EARLIER_SCROLL_CRAFT_PROFILES],
    [GAME_STUDIO_UPGRADE_KEY, GAME_STUDIO_SKILL_NAMES, GAME_STUDIO_SKILL_RULES, EARLIER_GAME_STUDIO_PROFILES],
  ] as const) {
    if (skillNames.every((name) => builtin.find((skill) => skill.id === shipped.get(name))?.usable)) {
      changes.push(...(deps.skills.runOnce(upgradeKey, () => {
        const history = deps.skills.agentRuleHistory();
        const scopeHistory = deps.skills.agentScopeHistory();
        const added: SkillRuleChange[] = [];
        for (const [name, rules] of Object.entries(ruleMap)) {
          const agent = deps.agents.list().find((candidate) => candidate.name === name && candidate.active);
          if (!agent) continue;
          const identity = createHash('sha256').update(JSON.stringify([
            agent.name, agent.role, agent.avatarUrl, Object.entries(agent.persona).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
          ])).digest('hex');
          if (identity !== profiles[name]) continue;
          const held = deps.skills.assignments({ agentId: agent.id });
          for (const rule of rules) {
            if (held.some((assignment) => nameOf.get(assignment.skillId) === rule.name)) continue;
            if (builtin.some((skill) => skill.name === rule.name && (history.has(`${skill.id} ${agent.id}`) || scopeHistory.has(skill.id)))) continue;
            for (const phase of rule.phases ?? [null]) deps.skills.assign({ skillId: shipped.get(rule.name)!, agentId: agent.id, phase, mode: rule.mode }, actor);
            if (!added.some((change) => change.agent === name && change.skill === rule.name)) added.push({ agent: name, skill: rule.name, change: 'added' });
          }
        }
        return added;
      }) ?? []));
    }
  }

  // These agents already exist in installations that received their first three skills. The
  // earlier upgrade has its own completion mark, so new additions need an independent pass.
  // Wait for the complete shipped bundle rather than marking a partial discovery as finished.
  const additions = Object.entries(UNITY_SPECIALIST_SKILL_ADDITIONS);
  if (!additions.every(([, rules]) => rules.every((r) => shipped.has(r.name)))) return changes;
  changes.push(...(deps.skills.runOnce(UNITY_UPGRADE_KEY, () => {
    const history = deps.skills.agentRuleHistory();
    const added: SkillRuleChange[] = [];
    for (const [name, rules] of additions) {
      const agent = defaultMember(name);
      if (!agent) continue;
      const held = deps.skills.assignments({ agentId: agent.id });
      for (const rule of rules) {
        if (held.some((a) => nameOf.get(a.skillId) === rule.name)) continue;
        if (builtin.some((s) => s.name === rule.name && history.has(`${s.id} ${agent.id}`))) continue;
        deps.skills.assign({ skillId: shipped.get(rule.name)!, agentId: agent.id, mode: rule.mode }, actor);
        added.push({ agent: name, skill: rule.name, change: 'added' });
      }
    }
    return added;
  }) ?? []));
  return changes;
}
