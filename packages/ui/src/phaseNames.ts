/**
 * The name a person reads for a phase, which is also a workflow's step type: the task modal's gate
 * chips and activity, and the Workflows page's cards. The runtime's ids
 * (packages/server/src/workflow/templates.ts PhaseId) stay English.
 */
import { m } from '@orqestria/i18n';

const PHASES: Record<string, () => string> = {
  dynamic: () => m.dynamic_name(),
  planning: () => m.task_phase_planning(),
  specification: () => m.task_phase_specification(),
  design: () => m.task_phase_design(),
  implementation_plan: () => m.task_phase_implementation_plan(),
  implementation: () => m.task_phase_implementation(),
  testing: () => m.task_phase_testing(),
  preview: () => m.task_phase_preview(),
  documentation: () => m.task_phase_documentation(),
  diagnosis: () => m.task_phase_diagnosis(),
  fix_plan: () => m.task_phase_fix_plan(),
  fix: () => m.task_phase_fix(),
  regression: () => m.task_phase_regression(),
  investigation: () => m.task_phase_investigation(),
  decision: () => m.task_phase_decision(),
  merge_resolution: () => m.task_phase_merge_resolution(),
  knowledge_review: () => m.task_phase_knowledge_review(),
  knowledge_update: () => m.task_phase_knowledge_update(),
};

/** A phase's name in the page's language; an unknown id reads as itself, spaced and capitalised. */
export function phaseTitle(phase: string): string {
  const known = PHASES[phase];
  if (known) return known();
  const text = phase.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
