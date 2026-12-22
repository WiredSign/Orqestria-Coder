/**
 * Automatic Fast-Lane Phase Condensation (Phase 5A).
 *
 * When a low-risk `light` task or bug with explicit acceptance criteria runs on its uncustomized
 * default workflow without human approval gates on intermediate prose phases, the orchestrator
 * condenses multi-step planning/specification ceremony directly into code change + automated test
 * verification, preserving all human-configured approval gates, custom workflows, and security items.
 */
import type { Weight, WorkItemSource, WorkItemType } from '../workItems.ts';
import { defaultTemplate, type PhaseId } from './templates.ts';

export interface FastLaneCondensationInput {
  phases: readonly PhaseId[];
  workflowKey: string;
  workflowVersion: number;
  itemType: WorkItemType;
  weight: Weight;
  hasWeightRaise?: boolean;
  hasAcceptance: boolean;
  approvalPhases: readonly string[];
  source: WorkItemSource;
  explicitTemplateOverride: boolean;
}

export interface FastLaneCondensationResult {
  activated: boolean;
  phases: PhaseId[];
}

const SKIPPED_PROSE_PHASES: ReadonlySet<PhaseId> = new Set<PhaseId>([
  'knowledge_review',
  'specification',
  'design',
  'implementation_plan',
  'diagnosis',
  'fix_plan',
  'documentation',
]);

export function condenseFastLanePhases(input: FastLaneCondensationInput): FastLaneCondensationResult {
  const unchanged = (): FastLaneCondensationResult => ({
    activated: false,
    phases: [...input.phases],
  });

  if (input.weight !== 'light' || input.hasWeightRaise) return unchanged();
  if (!input.hasAcceptance) return unchanged();
  if (input.explicitTemplateOverride) return unchanged();
  if (input.source === 'security') return unchanged();
  if (input.itemType !== 'task' && input.itemType !== 'bug') return unchanged();
  if (input.workflowKey !== defaultTemplate(input.itemType) || input.workflowVersion !== 1) return unchanged();
  if (input.phases.includes('dynamic')) return unchanged();

  const gated = new Set(input.approvalPhases);
  for (const phase of input.phases) {
    if (SKIPPED_PROSE_PHASES.has(phase) && gated.has(phase)) {
      return unchanged();
    }
  }

  const condensed = input.phases.filter((phase) => !SKIPPED_PROSE_PHASES.has(phase));
  const hasChange = condensed.includes('implementation') || condensed.includes('fix');
  if (!hasChange || condensed.length === input.phases.length) return unchanged();

  return {
    activated: true,
    phases: condensed,
  };
}
