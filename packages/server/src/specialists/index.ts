import { DOMAIN_SPECIALISTS } from './domain.ts';
export { DOMAIN_SPECIALISTS } from './domain.ts';
import { GAME_ENGINE_SPECIALISTS } from './gameEngines.ts';
import { CRM_SPECIALISTS } from './crm.ts';
import { ENGINEERING_SPECIALISTS } from './engineering.ts';
import type { SpecialistDefinition } from './types.ts';

export const SPECIALISTS: readonly SpecialistDefinition[] = [...CRM_SPECIALISTS, ...ENGINEERING_SPECIALISTS];

export const ALL_SPECIALISTS: readonly SpecialistDefinition[] = [...SPECIALISTS, ...GAME_ENGINE_SPECIALISTS, ...DOMAIN_SPECIALISTS];

const ENGINES = [
  { provider: 'claude-code', model: 'opus', effort: 'high' },
  { provider: 'codex', model: 'astra', effort: 'high' },
  { provider: 'antigravity', model: 'argon', effort: 'high' },
] as const;

/** One materializer keeps installed and portable profiles, including skill triggers, identical. */
export function specialistMember(definition: SpecialistDefinition) {
  return {
    name: definition.name,
    role: definition.role,
    avatarUrl: `/agents/portraits/${definition.portrait}`,
    provider: definition.provider,
    preferredModel: definition.preferredModel,
    preferredEffort: 'high' as const,
    fallbackModels: [] as string[],
    fallbackEngines: ENGINES.filter((engine) => engine.provider !== definition.provider),
    persona: {
      ...definition.persona,
      mustDo: [
        definition.persona.mustDo,
        '',
        'Skill use: mandatory skills establish the baseline for every assigned task; dynamic skills apply only when their condition matches. The runtime records actual selection and may limit context. Never claim to have loaded a skill that is absent from your run.',
        ...definition.skills.map((skill) => `- ${skill.name} (${skill.mode}): ${skill.when}`),
      ].filter(Boolean).join('\n'),
    },
    skills: definition.skills.map(({ name, mode }) => ({ name, mode })),
  };
}

export const SPECIALIST_TEAM = [...SPECIALISTS, ...GAME_ENGINE_SPECIALISTS].map(specialistMember);
export const DOMAIN_SPECIALIST_TEAM = DOMAIN_SPECIALISTS.map(specialistMember);
