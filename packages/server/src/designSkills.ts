import type { SkillRule } from './defaultTeam.ts';

export const DESIGN_SKILL_NAMES = ['design-critique', 'design-handoff'] as const;
export const ANTISLOP_SKILL_NAME = 'anti-slop' as const;
export const ANTISLOP_SKILL_NAMES = [ANTISLOP_SKILL_NAME] as const;
export const SCROLL_CRAFT_SKILL_NAME = 'scroll-craft' as const;
export const SCROLL_CRAFT_SKILL_NAMES = [SCROLL_CRAFT_SKILL_NAME] as const;
export const ALL_DESIGN_SKILL_NAMES = [...DESIGN_SKILL_NAMES, ANTISLOP_SKILL_NAME, SCROLL_CRAFT_SKILL_NAME] as const;

const FRONTEND_ANTISLOP_PHASES = ['design', 'implementation_plan', 'implementation', 'fix_plan', 'fix', 'preview'] as const;
const DESIGNER_SCROLL_CRAFT_PHASES = ['specification', ...FRONTEND_ANTISLOP_PHASES] as const;

/**
 * Scroll-Craft rules for the UI/UX designers, frontend developers, design-system engineer and
 * accessibility engineer who design, build and review landing pages and homepages.
 */
export const SCROLL_CRAFT_SKILL_RULES: Readonly<Record<string, readonly SkillRule[]>> = {
  Aria: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: DESIGNER_SCROLL_CRAFT_PHASES }],
  Clara: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: DESIGNER_SCROLL_CRAFT_PHASES }],
  Mira: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: DESIGNER_SCROLL_CRAFT_PHASES }],
  Pixel: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Prism: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Vera: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Ada: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  A11y: [{ name: SCROLL_CRAFT_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
};

/**
 * Anti-slop craftsmanship rules for every built-in UI/UX, design and frontend agent.
 * Designers and UX reviewers hold mandatory gates in planning/fix/decision phases where
 * mandatory budget allows and dynamic selection across design, implementation and preview.
 */
export const ANTISLOP_SKILL_RULES: Readonly<Record<string, readonly SkillRule[]>> = {
  Aria: [
    { name: ANTISLOP_SKILL_NAME, mode: 'mandatory', phases: ['implementation_plan', 'fix_plan'] },
    { name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: ['specification', 'design', 'implementation', 'fix', 'preview'] },
  ],
  Clara: [
    { name: ANTISLOP_SKILL_NAME, mode: 'mandatory', phases: ['fix', 'decision'] },
    { name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: ['specification', 'design', 'implementation_plan', 'implementation', 'preview'] },
  ],
  Mira: [
    { name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: ['specification', ...FRONTEND_ANTISLOP_PHASES] },
  ],
  Prism: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Pixel: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Vera: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Ada: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  A11y: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Craft: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Graph: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Flow: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Basil: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Cora: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Dorian: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Elara: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Henrik: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Iona: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Leif: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Maeve: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
  Remy: [{ name: ANTISLOP_SKILL_NAME, mode: 'dynamic', phases: FRONTEND_ANTISLOP_PHASES }],
};

/** Reviewers use the phase they are reviewing; there is no separate review phase. */
const critiquePhases = ['design', 'implementation', 'fix'] as const;
const authoringPhases = ['design', 'implementation_plan', 'fix_plan'] as const;
const implementationPhases = ['design', 'implementation_plan', 'implementation', 'fix_plan', 'fix'] as const;

/** Shared by fresh team seeding and the history-aware upgrade of existing default profiles. */
export const DESIGN_SKILL_RULES: Readonly<Record<string, readonly SkillRule[]>> = {
  Aria: [
    { name: 'design-critique', mode: 'mandatory', phases: critiquePhases },
    { name: 'design-handoff', mode: 'mandatory', phases: authoringPhases },
    { name: 'design-handoff', mode: 'dynamic', phases: ['implementation', 'fix'] },
  ],
  Clara: [
    { name: 'design-critique', mode: 'mandatory', phases: critiquePhases },
    { name: 'design-handoff', mode: 'dynamic', phases: ['specification', 'design', 'implementation_plan'] },
  ],
  Mira: [
    { name: 'design-critique', mode: 'dynamic', phases: critiquePhases },
    { name: 'design-handoff', mode: 'dynamic', phases: authoringPhases },
  ],
  Prism: [
    { name: 'design-critique', mode: 'dynamic', phases: critiquePhases },
    { name: 'design-handoff', mode: 'dynamic', phases: implementationPhases },
  ],
  Pixel: [
    { name: 'design-critique', mode: 'dynamic', phases: critiquePhases },
    { name: 'design-handoff', mode: 'dynamic', phases: implementationPhases },
  ],
  Vera: [{ name: 'design-handoff', mode: 'dynamic', phases: implementationPhases }],
  Ada: [{ name: 'design-handoff', mode: 'dynamic', phases: implementationPhases }],
  Finn: [{ name: 'design-handoff', mode: 'dynamic', phases: implementationPhases }],
};
