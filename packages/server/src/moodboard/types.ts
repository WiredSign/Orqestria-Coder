import type { Attachment, AttachmentFile } from '../attachments.ts';
import type { ContextEntry, KnowledgeDocument, KnowledgeProposal, KnowledgeRevision, WriteResult } from '../knowledge.ts';

export const DESIGN_KEY = 'project:design';
export const DESIGN_MAX_CHARS = 60_000;
export const DESIGN_CONTEXT_CHARS = 16_000;
export const MAX_DESIGN_REFERENCES = 30;
export type ReferenceState = 'candidate' | 'liked' | 'approved-design';
export interface MoodboardReference {
  id: string; projectId: string; title: string; sourceUrl: string | null; attachmentId: string | null;
  attachment: Attachment | null; note: string; state: ReferenceState; version: number;
  createdBy: string; updatedBy: string; createdAt: string; updatedAt: string; archivedAt: string | null;
}
export interface AddReferenceInput {
  title: string; sourceUrl?: string | null; attachmentId?: string | null; note?: string;
  state?: ReferenceState; requestId: string; reason?: string;
}
export interface UpdateReferenceInput {
  expectedVersion: number; requestId: string; reason?: string; title?: string; note?: string; state?: ReferenceState; archived?: boolean;
}
/** Bound by the runtime to a direct human message, never supplied by an agent tool caller. */
export interface DesignUserAuthorization {
  conversationId: string; userMessageId: string; replyMessageId: string; actor: string;
}
export interface SaveDesignInput {
  content: string; expectedVersion: number; requestId: string; reason: string; referenceIds?: string[];
  selectionFingerprint?: string;
}
export interface DesignProposal extends KnowledgeProposal { referenceIds: string[]; stale: boolean }
export interface DesignRevision extends KnowledgeRevision { referenceIds: string[] }
export interface MoodboardSnapshot {
  projectId: string;
  references: MoodboardReference[];
  design: { document: KnowledgeDocument; revision: KnowledgeRevision; referenceIds: string[] } | null;
  proposals: DesignProposal[];
  revisions: DesignRevision[];
  selectionFingerprint: string;
}
export interface DesignImage {
  referenceId: string; attachmentId: string; path: string; relativePath: string; mime: string;
}
export interface DesignBundle {
  projectId: string; documentId: string; version: number; contentHash: string; dir: string;
  markdownPath: string; images: DesignImage[]; files: AttachmentFile[];
}
export interface DesignWorkingCopy {
  id: string; projectId: string; baseVersion: number; dir: string; markdownPath: string; images: DesignImage[];
}
export type DesignWriteResult = WriteResult;
export type DesignContext = ContextEntry | null;

/** Determined by the stored bytes, never by an uploaded filename. */
export function imageRelativePath(attachment: Pick<Attachment, 'id' | 'mime'>): string {
  const extension: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  return `images/${attachment.id}.${extension[attachment.mime] ?? 'bin'}`;
}
