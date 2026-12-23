/** What an Autonomous lead starts by itself next, and why it starts nothing (the rule: projectFlow.ts). */
import { boardOptions } from '../boardSettings.ts';
import type { ChatService } from '../chat.ts';
import { nextPart, openWork, WAITING_MAX, type StepHold } from '../projectFlow.ts';
import { projectPause } from '../projects.ts';

/** The Autonomous lead that takes new work by itself here: not paused, no project run, "take work by itself" on. */
function selfDirected(o: ChatService, projectId: string) {
  const project = o.d.projects.get(projectId), owner = o.projectLead(projectId);
  return owner?.configured && owner.available && owner.policy.autonomy === 'autonomous' && project.status === 'active' && !projectPause(project)
    && boardOptions(o.d.db, projectId).autoPullBacklog && (project.settings.projectRun as { status?: string } | undefined)?.status !== 'active' ? owner : null;
}

/** Nothing moves by itself, not too much waits, and the lead has looked at the Backlog the person filled. */
export function freeForNextStep(o: ChatService, projectId: string): boolean {
  const { working, waiting } = openWork(o.d.db, projectId);
  return !working && waiting < WAITING_MAX && !o.backlogSelection.choosing(projectId);
}

/**
 * An autonomous lead keeps the Roadmap moving (owner, 2026-12-13 and 2026-12-22): while nothing in its project moves by
 * itself, it starts the next committed unproven part through the person's own "make it" path. Work that only waits holds
 * just what depends on it. Only with the direction allowance does it first commit the next idea.
 */
export function continueRoadmaps(o: ChatService): void {
  const { roadmap } = o.d;
  if (!roadmap) return;
  const rows = o.d.db.prepare('SELECT DISTINCT project_id AS id FROM roadmap_items WHERE archived_at IS NULL').all() as Array<{ id: string }>;
  for (const { id } of rows) {
    try {
      const owner = selfDirected(o, id);
      if (!owner || !freeForNextStep(o, id)) continue;
      const { part, idea } = nextPart(o.d.db, roadmap, o.d.roadmapEvidence, id);
      const next = part ?? (idea && owner.policy.allowances?.includes('direction_decisions') ? roadmap.updateItem(id, idea.id, { committed: true, expectedVersion: idea.version }, 'system') : null);
      if (next) o.startRoadmapTask(id, next.id, {}, 'system');
    } catch (error) {
      console.error('roadmap could not continue', error);
    }
  }
}

/** Why the lead starts nothing by itself although it may; null while it works or has a next step. */
export function nextStepHold(o: ChatService, projectId: string): StepHold | null {
  const { roadmap } = o.d, owner = roadmap && selfDirected(o, projectId);
  if (!roadmap || !owner) return null;
  const { working, waiting } = openWork(o.d.db, projectId);
  if (working) return null;
  if (waiting >= WAITING_MAX) return { reason: 'waiting_limit', count: waiting };
  const { part, idea, unproven } = nextPart(o.d.db, roadmap, o.d.roadmapEvidence, projectId);
  return part || !unproven || (idea && owner.policy.allowances?.includes('direction_decisions')) ? null : { reason: 'nothing_left', count: unproven };
}
