/** The project review's shapes (docs/superpowers/specs/2026-12-20-project-review-design.hu.md). */
import type { IdeaKind } from '../hubSuggestionPrompts.ts';
import type { OwnerField } from '../workflow/expertMcp.ts';

export type Evidence = { type: 'file'; path: string } | { type: 'criterion' | 'work_item' | 'document'; id: string };
export type FindingState = 'open' | 'in_work' | 'resolved' | 'dismissed';

export interface FindingContent {
  kind: 'missing' | 'drifted' | 'unusable' | 'heading_wrong';
  impact: 'blocks_goal' | 'hurts_goal';
  certainty: 'certain' | 'unsure';
  next: 'fix' | 'add_part' | 'ask_owner';
  /** The owner's business it touches; such a fix is never started by itself. */
  ownerField: OwnerField | 'none';
  title: string;
  what: string;
  consequence: string;
  evidence: Evidence[];
  roadmapItemId: string | null;
  question: string | null;
  options: string[];
  /** The option that leaves the product as it is: choosing it closes the finding instead of starting work. */
  asIs: number | null;
}

export interface NewFinding extends FindingContent {
  evidenceHash: string;
  /** The journey that failed (its title), for a finding a walk of the product made. */
  journey: string | null;
  /** False for an `unusable` no journey has proven. */
  proven: boolean;
  /** The open finding it is again. */
  id?: string;
  /** A new row for one that was dismissed or solved and is back: work on it was already tried. */
  autoTried?: boolean;
}

export interface ReviewFinding extends Omit<NewFinding, 'id' | 'autoTried'> {
  id: string;
  projectId: string;
  reviewId: string;
  state: FindingState;
  dismissReason: string | null;
  taskId: string | null;
  conversationId: string | null;
  ideaId: string | null;
  autoTried: boolean;
}

export interface JourneyResult { title: string; result: 'passed' | 'failed' | 'not_run'; reason: string | null; pictures: string[] }

export interface ProjectReview {
  id: string;
  projectId: string;
  status: 'running' | 'done' | 'failed';
  commit: string;
  tree: string;
  verdict: 'on_track' | 'at_risk' | 'off_track' | null;
  summary: string;
  error: string | null;
  journeys: JourneyResult[];
  startedBy: string;
  startedAt: string;
  finishedAt: string | null;
}

/** How the lead graded one idea: `value` 1 (hardly anyone) to 5 (the goal depends on it); `against`: the strongest reason not to build it. */
export interface IdeaGrade {
  decision: 'build' | 'later' | 'reject' | 'ask';
  value: number;
  effort: 'small' | 'medium' | 'large';
  confidence: 'low' | 'medium' | 'high';
  reason: string;
  against: string;
}

export interface NewGradedIdea extends IdeaGrade {
  suggestionId: string;
  agentId: string;
  agent: string;
  kind: IdeaKind;
  feature: string | null;
  title: string;
  why: string;
  prompt: string;
}

export interface GradedIdea extends NewGradedIdea { id: string; state: 'open' | 'building' | 'dismissed'; roadmapItemId: string | null }
