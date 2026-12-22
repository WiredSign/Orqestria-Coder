import { createHash } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';

export const listPageSchema = z.object({ offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(200).optional(), snapshotHash: z.string().min(1).max(128).optional() }).strict();
export const textPageSchema = z.object({ offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(12000).optional(), contentHash: z.string().min(1).max(128).optional() }).strict();
export type ListPageRequest = z.infer<typeof listPageSchema>;
export type TextPageRequest = z.infer<typeof textPageSchema>;
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}
export function applicationHash(value: unknown): string { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
const invalid = () => new DomainError('validation_error', m.srv_application_invalid_page());
const changed = () => new DomainError('conflict', m.srv_application_snapshot_changed());
/** Input rows must already have a deterministic domain order. Scope/query are part of the snapshot. */
export function listPage<T>(items: readonly T[], request: ListPageRequest = {}, scope: unknown = null) {
  const parsed = listPageSchema.safeParse(request); if (!parsed.success) throw invalid();
  const { offset = 0, limit = 50, snapshotHash: expected } = parsed.data;
  if (offset > items.length) throw invalid();
  const snapshotHash = applicationHash({ scope, items });
  if (expected && expected !== snapshotHash) throw changed();
  return { items: items.slice(offset, offset + limit), offset, limit, total: items.length, nextOffset: offset + limit < items.length ? offset + limit : null, snapshotHash };
}
/** Offsets are JS UTF-16 characters, so concatenating pages exactly reconstructs the source. Redact before calling. */
export function textPage(text: string, request: TextPageRequest = {}) {
  const parsed = textPageSchema.safeParse(request); if (!parsed.success) throw invalid();
  const { offset = 0, limit = 12000, contentHash: expected } = parsed.data;
  if (offset > text.length) throw invalid();
  const contentHash = applicationHash(text); if (expected && expected !== contentHash) throw changed();
  const nextOffset = offset + limit < text.length ? offset + limit : null;
  return { text: text.slice(offset, offset + limit), offset, totalChars: text.length, nextOffset, contentHash, truncated: offset > 0 || nextOffset !== null };
}
