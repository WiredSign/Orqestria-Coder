/** The project review as packages/server/src/projectReview/service.ts sends it, and its calls. */
import type { OrqestriaClient } from './api';

export interface JourneyResult { title: string; result: 'passed' | 'failed' | 'not_run'; reason: string | null }
export interface ProjectReview {
  id: string;
  status: 'running' | 'done' | 'failed';
  verdict: 'on_track' | 'at_risk' | 'off_track' | null;
  summary: string;
  journeys: JourneyResult[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface ReviewFinding {
  id: string;
  kind: string;
  impact: 'blocks_goal' | 'hurts_goal';
  title: string;
  what: string;
  consequence: string;
  certainty: 'certain' | 'unsure';
  next: 'fix' | 'add_part' | 'ask_owner';
  question: string | null;
  options: string[];
  asIs: number | null;
  proven: boolean;
  state: 'open' | 'in_work' | 'resolved' | 'dismissed';
  conversationId: string | null;
  roadmapItemId: string | null;
  ideaId: string | null;
}
export interface GradedIdea {
  id: string;
  agent: string;
  title: string;
  why: string;
  decision: 'build' | 'later' | 'ask' | 'reject';
  value: number;
  effort: 'small' | 'medium' | 'large';
  reason: string;
  against: string;
  state: 'open' | 'building' | 'dismissed';
}
export interface ReviewView {
  enabled: boolean;
  acts: boolean;
  review: ProjectReview | null;
  lastDone: ProjectReview | null;
  findings: ReviewFinding[];
  resolvedCount: number;
  ideas: GradedIdea[];
  notDue: string | null;
  hold: { reason: 'waiting_limit' | 'nothing_left'; count: number } | null;
}

/** The review's calls for one project. */
export function reviewApi(client: Pick<OrqestriaClient, 'request'>, projectId: string) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/review`;
  const finding = (id: string) => `${base}/findings/${encodeURIComponent(id)}`;
  const idea = (id: string) => `${base}/ideas/${encodeURIComponent(id)}`;
  return {
    view: () => client.request<ReviewView>('GET', base),
    now: () => client.request<ReviewView>('POST', `${base}/now`, {}),
    enable: (enabled: boolean) => client.request<ReviewView>('PUT', `${base}/enabled`, { enabled }),
    fix: (id: string) => client.request<{ conversationId: string | null }>('POST', `${finding(id)}/fix`, {}),
    answer: (id: string, option: number) => client.request<{ conversationId: string | null }>('POST', `${finding(id)}/answer`, { option }),
    toRoadmap: (id: string) => client.request<ReviewView>('POST', `${finding(id)}/roadmap`, {}),
    dismiss: (id: string) => client.request<ReviewView>('POST', `${finding(id)}/dismiss`, {}),
    build: (id: string) => client.request<ReviewView>('POST', `${idea(id)}/build`, {}),
    dismissIdea: (id: string) => client.request<ReviewView>('POST', `${idea(id)}/dismiss`, {}),
  };
}
