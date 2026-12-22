import type { Attachment, KnowledgeDocument, KnowledgeProposal, KnowledgeRevision, OrqestriaClient } from './api';
import { ApiError, RUNTIME_UNREACHABLE } from './api';

export type MoodboardReferenceState = 'candidate' | 'liked' | 'approved-design';
export interface MoodboardReference {
  id: string; projectId: string; title: string; sourceUrl: string | null;
  attachmentId: string | null; attachment: Attachment | null; note: string;
  state: MoodboardReferenceState; version: number; createdBy: string; updatedBy: string;
  createdAt: string; updatedAt: string; archivedAt: string | null;
}
export interface MoodboardJob {
  id: string; projectId: string; kind: 'search' | 'distill';
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'stale';
  error: string | null; createdAt: string; updatedAt: string; proposalId: string | null;
  query?: string; requestedCount?: number; resultCount?: number;
}
export interface MoodboardSnapshot {
  projectId: string; references: MoodboardReference[]; selectionFingerprint: string;
  design: { document: KnowledgeDocument; revision: KnowledgeRevision; referenceIds: string[] } | null;
  proposals: Array<KnowledgeProposal & { referenceIds: string[]; stale: boolean }>;
  revisions: Array<KnowledgeRevision & { referenceIds: string[] }>;
  jobs: MoodboardJob[];
}

/** Uses the app's authenticated transport; no separate token, cache or background AI. */
export function moodboardClient(client: Pick<OrqestriaClient, 'request' | 'baseUrl' | 'headers'>, projectId: string) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/moodboard`;
  return {
    read: () => client.request<MoodboardSnapshot>('GET', path),
    bundle: async (version: number): Promise<Blob> => {
      let response: Response;
      try { response = await fetch(`${client.baseUrl}${path}/bundle.zip?version=${encodeURIComponent(version)}`, { headers: client.headers() }); }
      catch { throw new ApiError(0, 'runtime_unreachable', RUNTIME_UNREACHABLE, null); }
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: { code?: string; message?: string; details?: unknown } } | null;
        if (!data?.error && [502, 503, 504].includes(response.status)) throw new ApiError(response.status, 'runtime_unreachable', RUNTIME_UNREACHABLE, null);
        throw new ApiError(response.status, data?.error?.code ?? 'error', data?.error?.message ?? response.statusText, data?.error?.details);
      }
      return response.blob();
    },
    addReference: (input: { title: string; sourceUrl?: string; attachmentId?: string; note?: string; state?: MoodboardReferenceState; requestId: string }) =>
      client.request<MoodboardReference>('POST', `${path}/references`, input),
    updateReference: (id: string, input: { expectedVersion: number; requestId: string; title?: string; note?: string; state?: MoodboardReferenceState; archived?: boolean }) =>
      client.request<MoodboardReference>('PATCH', `${path}/references/${encodeURIComponent(id)}`, input),
    saveDesign: (input: { content: string; expectedVersion: number; requestId: string; reason: string; referenceIds?: string[]; selectionFingerprint?: string }) =>
      client.request('POST', `${path}/design`, input),
    decideProposal: (id: string, input: { decision: 'accepted' | 'rejected'; content?: string; expectedVersion: number; requestId: string }) =>
      client.request('POST', `${path}/proposals/${encodeURIComponent(id)}/decision`, input),
    restore: (input: { version: number; expectedVersion: number; requestId: string; reason: string }) =>
      client.request('POST', `${path}/restore`, input),
    startJob: (input: { kind: MoodboardJob['kind']; query?: string; count?: number; requestId: string }) =>
      client.request<MoodboardJob>('POST', `${path}/jobs`, input),
    cancelJob: (id: string) => client.request('POST', `${path}/jobs/${encodeURIComponent(id)}/cancel`, {}),
  };
}
