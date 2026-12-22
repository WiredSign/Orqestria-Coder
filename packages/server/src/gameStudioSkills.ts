import type { SkillRule } from './defaultTeam.ts';

export const GAME_STUDIO_SKILL_NAMES = [
  'game-studio-systems-gdd',
  'game-studio-architecture',
  'game-studio-art-ux',
  'game-studio-qa-verification',
  'game-studio-release-liveops',
] as const;

const gameplaySpecPhases = ['specification', 'design', 'implementation_plan', 'implementation', 'fix'] as const;
const architectureConsumerPhases = ['design', 'implementation_plan', 'implementation', 'fix_plan', 'fix'] as const;
const artUxConsumerPhases = ['design', 'implementation_plan', 'implementation', 'fix'] as const;
const qaVerificationPhases = ['implementation', 'diagnosis', 'fix'] as const;
const releaseConsumerPhases = ['planning', 'specification', 'implementation_plan', 'implementation', 'documentation'] as const;

/** Shared by fresh team seeding and the history-aware upgrade of existing default game profiles. */
export const GAME_STUDIO_SKILL_RULES: Readonly<Record<string, readonly SkillRule[]>> = {
  Tessa: [
    { name: 'game-studio-systems-gdd', mode: 'mandatory', phases: ['specification', 'design'] },
    { name: 'game-studio-systems-gdd', mode: 'dynamic', phases: ['planning', 'implementation_plan', 'implementation', 'fix_plan', 'fix', 'documentation'] },
    { name: 'game-studio-art-ux', mode: 'dynamic', phases: ['specification', 'design', 'implementation_plan'] },
    { name: 'game-studio-release-liveops', mode: 'dynamic', phases: ['planning', 'specification', 'design', 'implementation_plan', 'documentation'] },
  ],
  Max: [
    { name: 'game-studio-architecture', mode: 'mandatory', phases: ['design', 'implementation_plan'] },
    { name: 'game-studio-architecture', mode: 'dynamic', phases: ['specification', 'implementation', 'diagnosis', 'fix_plan', 'fix'] },
    { name: 'game-studio-systems-gdd', mode: 'dynamic', phases: ['specification', 'design', 'implementation_plan'] },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: ['implementation', 'diagnosis', 'fix_plan', 'fix'] },
    { name: 'game-studio-release-liveops', mode: 'dynamic', phases: ['planning', 'implementation_plan', 'implementation', 'documentation'] },
  ],
  Jett: [
    { name: 'game-studio-systems-gdd', mode: 'dynamic', phases: gameplaySpecPhases },
    { name: 'game-studio-architecture', mode: 'dynamic', phases: architectureConsumerPhases },
    { name: 'game-studio-art-ux', mode: 'dynamic', phases: artUxConsumerPhases },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: qaVerificationPhases },
  ],
  Lumi: [
    { name: 'game-studio-art-ux', mode: 'mandatory', phases: ['design'] },
    { name: 'game-studio-art-ux', mode: 'dynamic', phases: ['specification', 'implementation_plan', 'implementation', 'fix_plan', 'fix', 'documentation'] },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: qaVerificationPhases },
  ],
  Soren: [
    { name: 'game-studio-systems-gdd', mode: 'dynamic', phases: gameplaySpecPhases },
    { name: 'game-studio-architecture', mode: 'dynamic', phases: architectureConsumerPhases },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: qaVerificationPhases },
  ],
  Niko: [
    { name: 'game-studio-architecture', mode: 'dynamic', phases: ['specification', ...architectureConsumerPhases] },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: ['implementation', 'diagnosis', 'fix_plan', 'fix'] },
    { name: 'game-studio-release-liveops', mode: 'dynamic', phases: releaseConsumerPhases },
  ],
  Vega: [
    { name: 'game-studio-qa-verification', mode: 'mandatory', phases: ['diagnosis', 'fix_plan'] },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: ['implementation_plan', 'implementation', 'fix'] },
    { name: 'game-studio-release-liveops', mode: 'mandatory', phases: ['documentation'] },
    { name: 'game-studio-release-liveops', mode: 'dynamic', phases: ['planning', 'specification', 'implementation_plan', 'implementation', 'fix_plan', 'fix'] },
    { name: 'game-studio-architecture', mode: 'dynamic', phases: ['design', 'implementation_plan', 'implementation', 'diagnosis', 'fix_plan'] },
  ],
  Riff: [
    { name: 'game-studio-architecture', mode: 'dynamic', phases: ['design', 'implementation_plan', 'implementation', 'fix'] },
    { name: 'game-studio-art-ux', mode: 'dynamic', phases: artUxConsumerPhases },
    { name: 'game-studio-qa-verification', mode: 'dynamic', phases: qaVerificationPhases },
  ],
};
