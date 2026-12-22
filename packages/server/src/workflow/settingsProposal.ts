/**
 * A change to the project's Dynamic settings or Board switches that an agent asked for without the project lead's
 * mandate (dynamicConfigMcp.ts). Nothing is written: the exact change waits on the reply as a card the person applies
 * or dismisses (chat.ts). Stored in the reply's proposals column, marked by `kind: 'settings'`.
 */
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { Db } from '../db.ts';
import { dynamicSettingsSchema, type DynamicSettings } from './dynamic.ts';

/** The Board switches an agent may change; the others stay the person's settings page. */
export interface BoardSwitches { reviewColumn?: boolean; deployColumn?: boolean }

export interface SettingsProposal {
  kind: 'settings';
  /** The Dynamic settings at the revision the agent read, and what they become; reset: back to the built-in. */
  dynamic?: { reset: boolean; expectedRevision: number; reason: string; before: DynamicSettings; after: DynamicSettings };
  /** The switches asked for, and their values when proposed: applying re-checks them. */
  board?: { changes: BoardSwitches; before: BoardSwitches };
  errorTicket?: { ticketId: string; before: 'open' | 'resolved' | 'ignored'; after: 'open' | 'resolved' | 'ignored'; expectedFingerprint: string; reason: string };
  applied: boolean;
  dismissed: boolean;
}

export const isSettingsProposal = (value: unknown): value is SettingsProposal =>
  Boolean(value) && typeof value === 'object' && (value as { kind?: unknown }).kind === 'settings';

const storedOf = (db: Db, messageId: string): unknown[] => {
  const row = db.prepare('SELECT proposals FROM chat_messages WHERE id = ?').get(messageId) as { proposals: string } | undefined;
  return row ? JSON.parse(row.proposals) as unknown[] : [];
};

/** The settings change stored on the message; null when it has none. */
export function storedSettingsProposal(db: Db, messageId: string): SettingsProposal | null {
  return storedOf(db, messageId).find(isSettingsProposal) ?? null;
}

/** Puts the change on the message: a part replaces the same part of an earlier change in the reply, the other part stays. */
export function proposeSettings(db: Db, messageId: string, part: Pick<SettingsProposal, 'dynamic'> | Pick<SettingsProposal, 'board'> | Pick<SettingsProposal, 'errorTicket'>): SettingsProposal {
  const stored = storedOf(db, messageId);
  const earlier = stored.find(isSettingsProposal);
  if (earlier?.applied || earlier?.dismissed) throw new DomainError('conflict', m.srv_application_proposal_changed());
  const pending = earlier && !earlier.applied && !earlier.dismissed ? earlier : null;
  const next: SettingsProposal = {
    kind: 'settings',
    ...(pending?.dynamic ? { dynamic: pending.dynamic } : {}),
    ...(pending?.board ? { board: pending.board } : {}),
    ...(pending?.errorTicket ? { errorTicket: pending.errorTicket } : {}),
    ...part,
    applied: false,
    dismissed: false,
  };
  db.prepare('UPDATE chat_messages SET proposals = ? WHERE id = ?').run(JSON.stringify([...stored.filter((p) => !isSettingsProposal(p)), next]), messageId);
  return next;
}

/** An old empty-body client has not displayed a ticket change and cannot approve it. */
export const settingsProposalAcknowledgementSchema = z.object({ errorTicket: z.object({ ticketId: z.string().min(1), status: z.enum(['open', 'resolved', 'ignored']), expectedFingerprint: z.string().length(64) }).strict().optional() }).strict();
export type SettingsProposalAcknowledgement = z.infer<typeof settingsProposalAcknowledgementSchema>;

const boardSwitchesSchema = z.object({ reviewColumn: z.boolean().optional(), deployColumn: z.boolean().optional() }).strict();
/** Validate every displayed part before any owning service is allowed to write. */
export const storedSettingsProposalSchema = z.object({
  kind: z.literal('settings'), applied: z.boolean(), dismissed: z.boolean(),
  dynamic: z.object({ reset: z.boolean(), expectedRevision: z.number().int().min(0), reason: z.string().trim().min(1).max(2000), before: dynamicSettingsSchema, after: dynamicSettingsSchema }).strict().optional(),
  board: z.object({ changes: boardSwitchesSchema, before: boardSwitchesSchema }).strict().refine(value => Object.keys(value.changes).every(key => Object.hasOwn(value.before, key))).optional(),
  errorTicket: z.object({ ticketId: z.string().min(1).max(200), before: z.enum(['open', 'resolved', 'ignored']), after: z.enum(['open', 'resolved', 'ignored']), expectedFingerprint: z.string().length(64), reason: z.string().trim().min(1).max(4000) }).strict().optional(),
}).strict();
