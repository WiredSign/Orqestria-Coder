/**
 * The Roadmap's storage and its tree rules (Roadmap design §10, migration 0044_roadmap): the plan of a
 * project and its parts. Every write runs in one transaction, checks the version it was asked for,
 * bumps the plan's version (design C4) and appends its `roadmap.*` event, which is also the change log
 * (design C5). The tree stays inside one project, without cycles, at most four levels deep; positions
 * are 0..n-1 among a parent's live children.
 */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { foldSemanticText, hashSemanticContent, reciprocalRankFusion, SemanticIndex } from '../semanticIndex.ts';
import {
  ROADMAP_GOAL_MAX,
  ROADMAP_MAX_DEPTH,
  ROADMAP_MAX_ITEMS,
  ROADMAP_TEXT_MAX,
  ROADMAP_TITLE_MAX,
  type ArchivedPart,
  type IdeaInput,
  ROADMAP_CRITERIA_MAX,
  ROADMAP_CRITERION_MAX,
  type RoadmapCriterion,
  type RoadmapIdeaProposal,
  type RoadmapTaskApproval,
  type RoadmapLink,
  type RoadmapItem,
  type RoadmapKind,
  type RoadmapNote,
  type RoadmapOrigin,
  type RoadmapPlan,
  type RoadmapSource,
} from './types.ts';
import type { ComposedItem, ComposePayload, ElaboratePayload } from './aiPrompts.ts';

interface PlanRow { project_id: string; goal: string; audience: string; release_goal: string; release: number; version: number; updated_at: string }
interface ItemRow {
  id: string; project_id: string; parent_id: string | null; position: number; title: string; description: string; kind: RoadmapKind;
  route: string | null; committed: number; origin: RoadmapOrigin; sources: string; created_by: string; version: number;
  created_at: string; updated_at: string; archived_at: string | null;
}
interface CriterionRow { id: string; project_id: string; item_id: string; position: number; text: string; weight: number; weight_reason: string; version: number; created_at: string; updated_at: string; archived_at: string | null }
interface NoteRow { id: string; project_id: string; item_id: string; text: string; author: string; version: number; created_at: string; updated_at: string; archived_at: string | null }
interface AiRow { id: string; project_id: string; kind: 'compose' | 'elaborate'; anchor_item_id: string | null; status: string; base_version: number; payload: string }

/** What the person changed on a proposed part before applying it. */
export interface ComposeEdit { title?: string; committed?: boolean }
interface ProposalRow {
  id: string; project_id: string; anchor_item_id: string | null; title: string; description: string; reason: string;
  status: RoadmapIdeaProposal['status']; chat_message_id: string | null; applied_item_id: string | null; created_by: string;
  created_at: string; decided_by: string | null; decided_at: string | null;
}

export interface CreateItemInput {
  projectId: string;
  parentId: string | null;
  title: string;
  committed?: boolean;
  kind?: RoadmapKind;
  /** A page's address in the product (types.ts RoadmapItem.route). */
  route?: string | null;
  description?: string;
  position?: number;
  origin?: RoadmapOrigin;
  sources?: RoadmapSource[];
}

export interface UpdateItemPatch {
  title?: string;
  description?: string;
  kind?: RoadmapKind;
  route?: string | null;
  committed?: boolean;
  /** Replaces the part's sources: the code paths a merged change keeps current (maintenance.ts). */
  sources?: RoadmapSource[];
  expectedVersion: number;
}

export interface UpdatePlanPatch {
  goal?: string;
  audience?: string;
  releaseGoal?: string;
  expectedVersion: number;
}

export class RoadmapStore {
  protected readonly db: Db;
  protected readonly events: EventStore;
  protected readonly semantic: SemanticIndex;

  constructor(db: Db, events: EventStore) {
    this.db = db;
    this.events = events;
    this.semantic = new SemanticIndex(db);
  }

  plan(projectId: string): RoadmapPlan {
    const row = this.db.prepare('SELECT * FROM roadmap_plans WHERE project_id = ?').get(projectId) as PlanRow | undefined;
    return row ? toPlan(row) : { projectId, goal: '', audience: '', releaseGoal: '', release: 1, version: 0, updatedAt: null };
  }

  updatePlan(projectId: string, patch: UpdatePlanPatch, actor: string): RoadmapPlan {
    const goal = patch.goal === undefined ? undefined : limited(patch.goal.trim(), ROADMAP_GOAL_MAX);
    const audience = patch.audience === undefined ? undefined : limited(patch.audience.trim(), ROADMAP_TEXT_MAX);
    const releaseGoal = patch.releaseGoal === undefined ? undefined : limited(patch.releaseGoal.trim(), ROADMAP_TEXT_MAX);
    return transaction(this.db, () => {
      const before = this.plan(projectId);
      // The plan's version counts every change of the plan (design C4); the conflict says what its texts are
      // now, so a page whose goal nobody else touched can save over a rename without asking.
      if (before.version !== patch.expectedVersion) {
        throw new DomainError('version_conflict', m.srv_roadmap_version_conflict({ current: before.version, expected: patch.expectedVersion }), { currentVersion: before.version, current: planFields(before) });
      }
      const at = now();
      const version = this.bumpPlan(projectId, at);
      this.db.prepare('UPDATE roadmap_plans SET goal = ?, audience = ?, release_goal = ? WHERE project_id = ?')
        .run(goal ?? before.goal, audience ?? before.audience, releaseGoal ?? before.releaseGoal, projectId);
      const after = this.plan(projectId);
      this.events.append({ projectId, type: 'roadmap.plan_changed', payload: { before: planFields(before), after: planFields(after), planVersion: version }, actor });
      return after;
    });
  }

  /**
   * Advances the project's plan to the next release (`release + 1`) and promotes the given pending idea proposals or
   * uncommitted idea items into committed parts of the new release, in one transaction.
   */
  advanceRelease(projectId: string, input: { ideaIds: string[]; releaseGoal?: string }, actor: string): { release: number; promotedItemIds: string[] } {
    return transaction(this.db, () => {
      const promotedItemIds: string[] = [];
      for (const id of new Set(input.ideaIds)) {
        const proposalRow = this.db.prepare("SELECT * FROM roadmap_proposals WHERE id = ? AND project_id = ? AND kind = 'idea' AND status = 'pending'").get(id, projectId) as ProposalRow | undefined;
        if (proposalRow) {
          const proposal = toProposal(proposalRow);
          const anchorLive = proposal.anchorItemId !== null && Boolean(this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(proposal.anchorItemId, projectId));
          const parentId = anchorLive && this.depth(projectId, proposal.anchorItemId!) < ROADMAP_MAX_DEPTH ? proposal.anchorItemId : null;
          const message = proposal.chatMessageId ? this.db.prepare('SELECT conversation_id FROM chat_messages WHERE id = ?').get(proposal.chatMessageId) as { conversation_id: string } | undefined : undefined;
          const item = this.createItem({
            projectId,
            parentId,
            title: proposal.title,
            description: proposal.description || proposal.reason,
            committed: true,
            origin: 'agent',
            sources: message ? [{ kind: 'conversation', conversationId: message.conversation_id, messageId: proposal.chatMessageId! }] : [],
          }, actor);
          this.decide(projectId, proposal.id, 'applied', item.id, actor);
          promotedItemIds.push(item.id);
          continue;
        }
        const itemRow = this.db.prepare('SELECT * FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(id, projectId) as ItemRow | undefined;
        if (itemRow) {
          const item = toItem(itemRow);
          if (!item.committed) this.updateItem(projectId, item.id, { committed: true, expectedVersion: item.version }, actor);
          promotedItemIds.push(item.id);
        }
      }
      if (!promotedItemIds.length) return { release: this.plan(projectId).release, promotedItemIds: [] };
      const before = this.plan(projectId);
      const releaseGoal = input.releaseGoal === undefined ? undefined : limited(input.releaseGoal.trim(), ROADMAP_TEXT_MAX);
      const at = now();
      const planVersion = this.bumpPlan(projectId, at);
      this.db.prepare('UPDATE roadmap_plans SET release = release + 1, release_goal = ? WHERE project_id = ?')
        .run(releaseGoal && releaseGoal.length > 0 ? releaseGoal : before.releaseGoal, projectId);
      const after = this.plan(projectId);
      this.events.append({
        projectId,
        type: 'roadmap.release_advanced',
        payload: { beforeRelease: before.release, afterRelease: after.release, releaseGoal: after.releaseGoal, itemIds: promotedItemIds, planVersion },
        actor,
      });
      return { release: after.release, promotedItemIds };
    });
  }

  /** The live parts of a project, depth first: each parent before its children, children by position. */
  items(projectId: string): RoadmapItem[] {
    const rows = this.db.prepare('SELECT * FROM roadmap_items WHERE project_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(projectId) as unknown as ItemRow[];
    const children = new Map<string | null, ItemRow[]>();
    for (const row of rows) {
      const list = children.get(row.parent_id) ?? [];
      list.push(row);
      children.set(row.parent_id, list);
    }
    const out: RoadmapItem[] = [];
    const walk = (parentId: string | null) => {
      for (const row of children.get(parentId) ?? []) {
        out.push(toItem(row));
        walk(row.id);
      }
    };
    walk(null);
    return out;
  }

  /**
   * Hybrid Roadmap search: combines accent-folded substring/token matching with zero-quota
   * local multilingual semantic vectors via Reciprocal Rank Fusion (RRF).
   */
  searchItems(
    projectId: string,
    rawQuery: string,
    options: { limit?: number } = {},
  ): Array<{ item: RoadmapItem; criteria: RoadmapCriterion[]; score: number }> {
    const query = rawQuery.trim();
    const allCriteria = this.criteria(projectId);
    const allItems = this.items(projectId).map((item) => ({
      item,
      criteria: allCriteria.filter((c) => c.itemId === item.id),
    }));
    if (!query || !allItems.length) {
      return allItems.slice(0, options.limit ?? allItems.length).map((entry, idx) => ({ ...entry, score: -idx }));
    }

    const foldedQuery = foldSemanticText(query);
    const queryTerms = foldedQuery.split(/\s+/).filter(Boolean);

    const lexicalScored: Array<{ id: string; rank: number }> = [];
    const textById = new Map<string, { text: string; contentHash: string }>();

    for (const entry of allItems) {
      const codePaths = entry.item.sources.flatMap((s) => (s.kind === 'code' ? [s.path] : []));
      const combined = [entry.item.title, entry.item.description, entry.item.route ?? '', ...entry.criteria.map((c) => c.text), ...codePaths]
        .filter(Boolean)
        .join('\n');
      textById.set(entry.item.id, { text: combined, contentHash: hashSemanticContent(combined) });

      const foldedTitle = foldSemanticText(entry.item.title);
      const foldedAll = foldSemanticText(combined);
      if (foldedTitle.includes(foldedQuery)) {
        lexicalScored.push({ id: entry.item.id, rank: 0 });
      } else if (queryTerms.length > 0 && queryTerms.every((t) => foldedTitle.includes(t))) {
        lexicalScored.push({ id: entry.item.id, rank: 1 });
      } else if (queryTerms.length > 0 && queryTerms.every((t) => foldedAll.includes(t))) {
        lexicalScored.push({ id: entry.item.id, rank: 2 });
      } else if (queryTerms.some((t) => t.length >= 3 && foldedAll.includes(t))) {
        lexicalScored.push({ id: entry.item.id, rank: 3 });
      }
    }
    lexicalScored.sort((a, b) => a.rank - b.rank);

    const semanticHits = this.semantic.rankCandidates(
      projectId,
      'roadmap_item',
      query,
      allItems.map((entry) => {
        const meta = textById.get(entry.item.id)!;
        return { id: entry.item.id, text: meta.text, contentHash: meta.contentHash };
      }),
    );

    const byId = new Map(allItems.map((entry) => [entry.item.id, entry]));
    const fused = reciprocalRankFusion([
      { ids: lexicalScored.map((x) => x.id), weight: 1.25 },
      { ids: semanticHits.map((x) => x.id), weight: 1.0 },
    ]);

    const limit = options.limit ?? allItems.length;
    return fused.slice(0, limit).flatMap(({ id, rrfScore }) => {
      const entry = byId.get(id);
      return entry ? [{ ...entry, score: rrfScore }] : [];
    });
  }

  /** A live part of this project; any other id is not found. */
  item(projectId: string, id: string): RoadmapItem {
    return toItem(this.liveRow(projectId, id));
  }

  /** How deep a live part sits: a main part is 1. */
  depth(projectId: string, id: string): number {
    this.liveRow(projectId, id);
    const row = this.db.prepare(`
      WITH RECURSIVE up(id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM roadmap_items WHERE id = ?
        UNION ALL SELECT r.id, r.parent_id, up.depth + 1 FROM roadmap_items r JOIN up ON r.id = up.parent_id
      ) SELECT MAX(depth) AS depth FROM up
    `).get(id) as { depth: number };
    return row.depth;
  }

  createItem(input: CreateItemInput, actor: string): RoadmapItem & { eventId: number } {
    const title = titleOf(input.title);
    const description = limited(input.description ?? '', ROADMAP_TEXT_MAX);
    return transaction(this.db, () => {
      const at = now();
      const id = this.insertItem(input.projectId, { ...input, title, description }, actor, at);
      const planVersion = this.bumpPlan(input.projectId, at);
      const after = this.item(input.projectId, id);
      this.semantic.upsert(input.projectId, 'roadmap_item', id, `${after.title}\n${after.description}`);
      const event = this.events.append({ projectId: input.projectId, type: 'roadmap.item_created', payload: { itemId: id, after: { ...after }, planVersion }, actor });
      return { ...after, eventId: event.id };
    });
  }

  updateItem(projectId: string, id: string, patch: UpdateItemPatch, actor: string): RoadmapItem {
    const title = patch.title === undefined ? undefined : titleOf(patch.title);
    const description = patch.description === undefined ? undefined : limited(patch.description, ROADMAP_TEXT_MAX);
    const route = patch.route === undefined ? undefined : patch.route === null || !patch.route.trim() ? null : limited(patch.route.trim(), ROADMAP_TITLE_MAX);
    return transaction(this.db, () => {
      const before = this.item(projectId, id);
      checkVersion(before.version, patch.expectedVersion);
      const at = now();
      this.db.prepare('UPDATE roadmap_items SET title = ?, description = ?, kind = ?, route = ?, committed = ?, sources = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
        title ?? before.title,
        description ?? before.description,
        patch.kind ?? before.kind,
        route === undefined ? before.route : route,
        (patch.committed ?? before.committed) ? 1 : 0,
        JSON.stringify(patch.sources ?? before.sources),
        at,
        id,
      );
      const planVersion = this.bumpPlan(projectId, at);
      const after = this.item(projectId, id);
      const itemCriteria = this.criteria(projectId).filter((c) => c.itemId === id).map((c) => c.text).join('\n');
      this.semantic.upsert(projectId, 'roadmap_item', id, `${after.title}\n${after.description}\n${itemCriteria}`);
      this.events.append({ projectId, type: 'roadmap.item_changed', payload: { itemId: id, before: { ...before }, after: { ...after }, planVersion }, actor });
      return after;
    });
  }

  /**
   * Moves a part under another parent (null: the main parts) at a position, with its subtree, notes and
   * id (spec R06). Refused under itself or its descendant, and where the subtree would go deeper than
   * four levels.
   */
  moveItem(projectId: string, id: string, input: { parentId: string | null; position: number; expectedVersion: number }, actor: string): RoadmapItem & { eventId: number } {
    return transaction(this.db, () => {
      const before = this.item(projectId, id);
      checkVersion(before.version, input.expectedVersion);
      if (input.parentId !== null) {
        this.liveRow(projectId, input.parentId);
        if (this.subtreeIds(id).includes(input.parentId)) throw new DomainError('validation_error', m.srv_roadmap_move_into_itself());
        if (this.depth(projectId, input.parentId) + this.height(id) > ROADMAP_MAX_DEPTH) throw tooDeep();
      }
      const old = this.childIds(projectId, before.parentId).filter((x) => x !== id);
      this.renumber(old);
      const siblings = before.parentId === input.parentId ? old : this.childIds(projectId, input.parentId).filter((x) => x !== id);
      const position = Math.max(0, Math.min(input.position, siblings.length));
      siblings.splice(position, 0, id);
      const at = now();
      this.db.prepare('UPDATE roadmap_items SET parent_id = ?, version = version + 1, updated_at = ? WHERE id = ?').run(input.parentId, at, id);
      this.renumber(siblings);
      const planVersion = this.bumpPlan(projectId, at);
      const after = this.item(projectId, id);
      const event = this.events.append({
        projectId,
        type: 'roadmap.item_moved',
        payload: { itemId: id, from: { parentId: before.parentId, position: before.position }, to: { parentId: after.parentId, position: after.position }, version: after.version, planVersion },
        actor,
      });
      return { ...after, eventId: event.id };
    });
  }

  /** Archives a part with its live subtree under one timestamp, the group a restore brings back (design C8). */
  archiveItem(projectId: string, id: string, input: { expectedVersion: number }, actor: string): { archived: string[]; eventId: number } {
    return transaction(this.db, () => {
      const before = this.item(projectId, id);
      checkVersion(before.version, input.expectedVersion);
      const ids = this.archive(projectId, before, null);
      const archivedAt = this.db.prepare('SELECT archived_at FROM roadmap_items WHERE id = ?').get(id) as { archived_at: string };
      const planVersion = this.bumpPlan(projectId, now());
      const event = this.events.append({
        projectId,
        type: 'roadmap.item_archived',
        payload: { itemId: id, itemIds: ids, committed: before.committed, archivedAt: archivedAt.archived_at, parentId: before.parentId, position: before.position, planVersion },
        actor,
      });
      return { archived: ids, eventId: event.id };
    });
  }

  /**
   * "Visszavonás" (Roadmap design C6): replays the inverse of one add, move or archive, and refuses when
   * anything it touches changed since, so it never overwrites a later change. An add is undone only while
   * the part is as it was made, with nothing under it, on it or pointing at it; a move while the part is
   * where the move left it and its old parent is still live; an archive while the whole group is still in
   * the archive as that archive left it. One transaction, one plan version, a `roadmap.undone` event.
   */
  undo(projectId: string, eventId: number, actor: string): { undone: string; itemIds: string[] } {
    return transaction(this.db, () => {
      const row = this.db.prepare("SELECT type, payload FROM events WHERE id = ? AND project_id = ? AND type LIKE 'roadmap.%'").get(eventId, projectId) as { type: string; payload: string } | undefined;
      if (!row) throw new DomainError('not_found', m.srv_roadmap_undo_not_found(), { eventId });
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      const changed = () => new DomainError('conflict', m.srv_roadmap_undo_changed(), { eventId });
      const live = (id: unknown): ItemRow | undefined => typeof id === 'string'
        ? this.db.prepare('SELECT * FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(id, projectId) as ItemRow | undefined
        : undefined;
      const parentLive = (id: unknown) => id === null || Boolean(live(id));
      const at = now();
      let itemIds: string[];
      if (row.type === 'roadmap.item_created') {
        const itemId = payload.itemId as string;
        const part = live(itemId);
        if (!part || part.version !== (payload.after as { version: number }).version || this.referenced(itemId)) throw changed();
        this.db.prepare('DELETE FROM roadmap_items WHERE id = ?').run(itemId);
        this.renumber(this.childIds(projectId, part.parent_id));
        itemIds = [itemId];
      } else if (row.type === 'roadmap.item_moved') {
        const itemId = payload.itemId as string;
        const from = payload.from as { parentId: string | null; position: number };
        const part = live(itemId);
        if (!part || part.version !== payload.version || !parentLive(from.parentId)) throw changed();
        if (from.parentId !== null && (this.subtreeIds(itemId).includes(from.parentId)
          || this.depth(projectId, from.parentId) + this.height(itemId) > ROADMAP_MAX_DEPTH)) throw changed();
        const old = this.childIds(projectId, part.parent_id).filter((x) => x !== itemId);
        this.renumber(old);
        const siblings = part.parent_id === from.parentId ? old : this.childIds(projectId, from.parentId).filter((x) => x !== itemId);
        siblings.splice(Math.max(0, Math.min(from.position, siblings.length)), 0, itemId);
        this.db.prepare('UPDATE roadmap_items SET parent_id = ?, version = version + 1, updated_at = ? WHERE id = ?').run(from.parentId, at, itemId);
        this.renumber(siblings);
        itemIds = [itemId];
      } else if (row.type === 'roadmap.item_archived' && typeof payload.archivedAt === 'string') {
        const ids = payload.itemIds as string[];
        const still = this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at = ? AND became_note_id IS NULL');
        const parentId = (payload.parentId ?? null) as string | null;
        if (!ids.every((x) => still.get(x, projectId, payload.archivedAt as string)) || !parentLive(parentId)) throw changed();
        if (parentId !== null && (ids.includes(parentId)
          || this.depth(projectId, parentId) + this.height(payload.itemId as string, payload.archivedAt) > ROADMAP_MAX_DEPTH)) throw changed();
        const clear = this.db.prepare('UPDATE roadmap_items SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ?');
        for (const x of ids) clear.run(at, x);
        const itemId = payload.itemId as string;
        const siblings = this.childIds(projectId, parentId).filter((x) => x !== itemId);
        siblings.splice(Math.max(0, Math.min(payload.position as number, siblings.length)), 0, itemId);
        this.renumber(siblings);
        itemIds = ids;
      } else throw new DomainError('validation_error', m.srv_roadmap_undo_unsupported(), { eventId, type: row.type });
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.undone', payload: { eventId, type: row.type, itemIds, planVersion }, actor });
      return { undone: row.type, itemIds };
    });
  }

  /** Anything that points at a part: parts under it, its notes, criteria and links, proposals and Hub tasks about it. */
  private referenced(id: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM roadmap_items WHERE parent_id = ?)
        OR EXISTS (SELECT 1 FROM roadmap_notes WHERE item_id = ?)
        OR EXISTS (SELECT 1 FROM roadmap_criteria WHERE item_id = ?)
        OR EXISTS (SELECT 1 FROM roadmap_links WHERE item_id = ?)
        OR EXISTS (SELECT 1 FROM roadmap_proposals WHERE anchor_item_id = ? OR applied_item_id = ?)
        OR EXISTS (SELECT 1 FROM chat_tasks WHERE roadmap_item_id = ?)
    `).get(id, id, id, id, id, id, id));
  }

  /** Brings back its archive group; uses the top level if the former parent is gone or now too deep. */
  restoreItem(projectId: string, id: string, actor: string): { restored: string[] } {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NOT NULL AND became_note_id IS NULL').get(id, projectId) as ItemRow | undefined;
      if (!row) throw new DomainError('not_found', m.srv_roadmap_not_found(), { itemId: id });
      const ids = this.archivedWith(id, row.archived_at!);
      const parentLive = row.parent_id !== null && Boolean(this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND archived_at IS NULL').get(row.parent_id));
      const parentId = parentLive && !ids.includes(row.parent_id!)
        && this.depth(projectId, row.parent_id!) + this.height(id, row.archived_at!) <= ROADMAP_MAX_DEPTH ? row.parent_id : null;
      const at = now();
      const clear = this.db.prepare('UPDATE roadmap_items SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ?');
      for (const x of ids) clear.run(at, x);
      this.db.prepare('UPDATE roadmap_items SET parent_id = ? WHERE id = ?').run(parentId, id);
      this.renumber([...this.childIds(projectId, parentId).filter((x) => x !== id), id]);
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.item_restored', payload: { itemId: id, itemIds: ids, planVersion }, actor });
      return { restored: ids };
    });
  }

  /** The archived parts to restore: the top of each group, newest first. */
  archivedParts(projectId: string): ArchivedPart[] {
    const rows = this.db.prepare(`
      SELECT i.id, i.title, i.archived_at FROM roadmap_items i
      WHERE i.project_id = ? AND i.archived_at IS NOT NULL AND i.became_note_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM roadmap_items p WHERE p.id = i.parent_id AND p.archived_at = i.archived_at)
      ORDER BY i.archived_at DESC, i.title
    `).all(projectId) as Array<{ id: string; title: string; archived_at: string }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      archivedAt: r.archived_at,
      count: this.archivedWith(r.id, r.archived_at).length,
    }));
  }

  notes(projectId: string): RoadmapNote[] {
    const rows = this.db.prepare(`
      SELECT n.* FROM roadmap_notes n JOIN roadmap_items i ON i.id = n.item_id
      WHERE n.project_id = ? AND n.archived_at IS NULL AND i.archived_at IS NULL ORDER BY n.created_at, n.rowid
    `).all(projectId) as unknown as NoteRow[];
    return rows.map(toNote);
  }

  addNote(projectId: string, itemId: string, text: string, actor: string): RoadmapNote {
    const body = noteText(text);
    return transaction(this.db, () => {
      this.liveRow(projectId, itemId);
      const note = this.insertNote(projectId, itemId, body, actor);
      const planVersion = this.bumpPlan(projectId, note.createdAt);
      this.events.append({ projectId, type: 'roadmap.note_created', payload: { noteId: note.id, itemId, planVersion }, actor });
      return note;
    });
  }

  updateNote(projectId: string, noteId: string, input: { text: string; expectedVersion: number }, actor: string): RoadmapNote {
    const body = noteText(input.text);
    return transaction(this.db, () => {
      const before = this.noteRow(projectId, noteId);
      checkVersion(before.version, input.expectedVersion);
      const at = now();
      this.db.prepare('UPDATE roadmap_notes SET text = ?, version = version + 1, updated_at = ? WHERE id = ?').run(body, at, noteId);
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.note_changed', payload: { noteId, itemId: before.item_id, before: before.text, after: body, planVersion }, actor });
      return toNote(this.noteRow(projectId, noteId));
    });
  }

  archiveNote(projectId: string, noteId: string, actor: string): void {
    transaction(this.db, () => {
      const row = this.noteRow(projectId, noteId);
      const at = now();
      this.db.prepare('UPDATE roadmap_notes SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?').run(at, at, noteId);
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.note_archived', payload: { noteId, itemId: row.item_id, planVersion }, actor });
    });
  }

  /**
   * "Jegyzetként megtartom": an idea under a parent, with no children, becomes a note on that parent (its
   * title, a blank line and its description); its own notes move to the parent; the idea is archived as
   * having become that note, so it is no archived part.
   */
  keepAsNote(projectId: string, id: string, input: { expectedVersion: number }, actor: string): RoadmapNote {
    return transaction(this.db, () => {
      const idea = this.item(projectId, id);
      checkVersion(idea.version, input.expectedVersion);
      if (idea.committed) throw new DomainError('validation_error', m.srv_roadmap_note_idea_only());
      if (idea.parentId === null) throw new DomainError('validation_error', m.srv_roadmap_note_needs_parent());
      if (this.childIds(projectId, id).length) throw new DomainError('validation_error', m.srv_roadmap_note_has_children());
      const note = this.insertNote(projectId, idea.parentId, idea.description.trim() ? `${idea.title}\n\n${idea.description.trim()}` : idea.title, actor);
      this.db.prepare('UPDATE roadmap_notes SET item_id = ? WHERE item_id = ? AND archived_at IS NULL').run(idea.parentId, id);
      this.archive(projectId, idea, note.id);
      const planVersion = this.bumpPlan(projectId, note.createdAt);
      this.events.append({ projectId, type: 'roadmap.item_kept_as_note', payload: { itemId: id, noteId: note.id, parentId: idea.parentId, before: { ...idea }, planVersion }, actor });
      return note;
    });
  }

  /** Stores agents' ideas as pending proposals; an anchor that is no live part of this project becomes the top. */
  proposeIdeas(projectId: string, ideas: IdeaInput[], by: { chatMessageId: string | null; actor: string }): RoadmapIdeaProposal[] {
    return transaction(this.db, () => {
      const at = now();
      const base = this.plan(projectId).version;
      const out: RoadmapIdeaProposal[] = [];
      for (const idea of ideas) {
        const title = idea.title.trim().slice(0, ROADMAP_TITLE_MAX);
        if (!title) continue;
        const anchor = idea.anchorItemId && this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(idea.anchorItemId, projectId) ? idea.anchorItemId : null;
        const id = randomUUID();
        this.db.prepare(`
          INSERT INTO roadmap_proposals (id, project_id, kind, anchor_item_id, base_version, title, description, reason, status, chat_message_id, created_by, created_at)
          VALUES (?, ?, 'idea', ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(id, projectId, anchor, base, title, (idea.description ?? '').slice(0, ROADMAP_TEXT_MAX), (idea.reason ?? '').slice(0, 500), by.chatMessageId, by.actor, at);
        out.push(this.proposal(projectId, id));
      }
      if (out.length) this.events.append({ projectId, type: 'roadmap.proposal_created', payload: { proposalIds: out.map((p) => p.id), chatMessageId: by.chatMessageId }, actor: by.actor });
      return out;
    });
  }

  /** Lower-cased titles an idea may not be proposed under again: every idea ever proposed (pending, dismissed or applied) and every live Roadmap item. */
  knownIdeaTitles(projectId: string): Set<string> {
    const rows = this.db.prepare(`
      SELECT title FROM roadmap_proposals WHERE project_id = ? AND kind = 'idea'
      UNION SELECT title FROM roadmap_items WHERE project_id = ? AND archived_at IS NULL
    `).all(projectId, projectId) as Array<{ title: string }>;
    return new Set(rows.map((row) => row.title.trim().toLowerCase()));
  }

  /** The pending ideas of a project, oldest first. */
  proposals(projectId: string): RoadmapIdeaProposal[] {
    const rows = this.db.prepare("SELECT * FROM roadmap_proposals WHERE project_id = ? AND kind = 'idea' AND status = 'pending' ORDER BY created_at, rowid").all(projectId) as unknown as ProposalRow[];
    return rows.map(toProposal);
  }

  /** The ideas each of these Hub messages proposed, whatever became of them. */
  ideasForMessages(messageIds: string[]): Map<string, RoadmapIdeaProposal[]> {
    const map = new Map<string, RoadmapIdeaProposal[]>();
    if (!messageIds.length) return map;
    const rows = this.db.prepare("SELECT * FROM roadmap_proposals WHERE kind = 'idea' AND chat_message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid")
      .all(JSON.stringify(messageIds)) as unknown as ProposalRow[];
    for (const row of rows) {
      const list = map.get(row.chat_message_id!) ?? [];
      list.push(toProposal(row));
      map.set(row.chat_message_id!, list);
    }
    return map;
  }

  /** Only this task's server-recorded replies can contribute proposals to its start card. */
  taskApproval(projectId: string, messageIds: string[]): RoadmapTaskApproval {
    const proposals = [...this.ideasForMessages(messageIds).values()].flat().filter((proposal) => proposal.projectId === projectId);
    const items = new Map(this.items(projectId).map((item) => [item.id, item]));
    const path = (id: string): string[] => {
      const item = items.get(id)!;
      return [...(item.parentId ? path(item.parentId) : []), item.title];
    };
    return { expectedVersion: this.plan(projectId).version, proposals: proposals.flatMap((proposal) => {
      if (proposal.status === 'dismissed') return [];
      if (proposal.status === 'applied') return proposal.appliedItemId && items.has(proposal.appliedItemId)
        ? [{ id: proposal.id, path: path(proposal.appliedItemId).join(' › ') }] : [];
      if (proposal.anchorItemId && (!items.has(proposal.anchorItemId) || this.depth(projectId, proposal.anchorItemId) >= ROADMAP_MAX_DEPTH)) return [];
      return [{ id: proposal.id, path: [...(proposal.anchorItemId ? path(proposal.anchorItemId) : []), proposal.title].join(' › ') }];
    }) };
  }

  /** Creates and links checked parts in one transaction; never moves a stale proposal to another path. */
  approveTaskIdeas(projectId: string, messageIds: string[], proposalIds: string[], expectedVersion: number, workItemIds: string[], actor: string): void {
    transaction(this.db, () => {
      const shown = this.taskApproval(projectId, messageIds);
      if (shown.expectedVersion !== expectedVersion) throw new DomainError('version_conflict', m.srv_chat_roadmap_approval_changed());
      if (new Set(proposalIds).size !== proposalIds.length || proposalIds.some((id) => !shown.proposals.some((proposal) => proposal.id === id))) {
        throw new DomainError('conflict', m.srv_chat_roadmap_approval_changed());
      }
      for (const id of proposalIds) {
        const proposal = this.proposal(projectId, id);
        const item = proposal.status === 'applied' ? this.item(projectId, proposal.appliedItemId!) : this.createItem({
          projectId, parentId: proposal.anchorItemId, title: proposal.title, description: proposal.description,
          committed: true, origin: 'agent',
          sources: [{ kind: 'conversation', conversationId: (this.db.prepare('SELECT conversation_id FROM chat_messages WHERE id = ?').get(proposal.chatMessageId!) as { conversation_id: string }).conversation_id, messageId: proposal.chatMessageId! }],
        }, actor);
        if (proposal.status === 'pending') this.decide(projectId, id, 'applied', item.id, actor);
        else if (!item.committed) this.updateItem(projectId, item.id, { committed: true, expectedVersion: item.version }, actor);
        for (const workItemId of workItemIds) this.link(projectId, item.id, workItemId, actor);
      }
    });
  }

  /** "Felveszem": the idea becomes an idea part under its anchor (or at the top when the anchor is gone or full). */
  acceptIdea(projectId: string, proposalId: string, actor: string): RoadmapItem {
    return transaction(this.db, () => {
      const proposal = this.pendingProposal(projectId, proposalId);
      const anchorLive = proposal.anchorItemId !== null && Boolean(this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(proposal.anchorItemId, projectId));
      const parentId = anchorLive && this.depth(projectId, proposal.anchorItemId!) < ROADMAP_MAX_DEPTH ? proposal.anchorItemId : null;
      const message = proposal.chatMessageId ? this.db.prepare('SELECT conversation_id FROM chat_messages WHERE id = ?').get(proposal.chatMessageId) as { conversation_id: string } | undefined : undefined;
      const item = this.createItem({
        projectId,
        parentId,
        title: proposal.title,
        description: proposal.description,
        committed: false,
        origin: 'agent',
        sources: message ? [{ kind: 'conversation', conversationId: message.conversation_id, messageId: proposal.chatMessageId! }] : [],
      }, actor);
      this.decide(projectId, proposalId, 'applied', item.id, actor);
      return item;
    });
  }

  dismissIdea(projectId: string, proposalId: string, actor: string): void {
    transaction(this.db, () => {
      this.pendingProposal(projectId, proposalId);
      this.decide(projectId, proposalId, 'dismissed', null, actor);
    });
  }

  /** The live criteria of the project's live parts, in position order (each part's own in their order). */
  criteria(projectId: string): RoadmapCriterion[] {
    const rows = this.db.prepare(`
      SELECT c.* FROM roadmap_criteria c JOIN roadmap_items i ON i.id = c.item_id
      WHERE c.project_id = ? AND c.archived_at IS NULL AND i.archived_at IS NULL ORDER BY c.position, c.rowid
    `).all(projectId) as unknown as CriterionRow[];
    return rows.map(toCriterion);
  }

  addCriterion(projectId: string, itemId: string, text: string, actor: string): RoadmapCriterion {
    const body = criterionText(text);
    return transaction(this.db, () => {
      this.liveRow(projectId, itemId);
      const count = (this.db.prepare('SELECT COUNT(*) AS n FROM roadmap_criteria WHERE item_id = ? AND archived_at IS NULL').get(itemId) as { n: number }).n;
      if (count >= ROADMAP_CRITERIA_MAX) throw new DomainError('validation_error', m.srv_roadmap_too_many_criteria({ max: ROADMAP_CRITERIA_MAX }));
      const id = randomUUID();
      const at = now();
      this.db.prepare('INSERT INTO roadmap_criteria (id, project_id, item_id, position, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, projectId, itemId, count, body, at, at);
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.criterion_created', payload: { criterionId: id, itemId, planVersion }, actor });
      return toCriterion(this.criterionRow(projectId, id));
    });
  }

  updateCriterion(projectId: string, id: string, patch: { text?: string; weight?: number; weightReason?: string; expectedVersion: number }, actor: string): RoadmapCriterion {
    const text = patch.text === undefined ? undefined : criterionText(patch.text);
    return transaction(this.db, () => {
      const before = this.criterionRow(projectId, id);
      checkVersion(before.version, patch.expectedVersion);
      const weight = patch.weight ?? before.weight;
      const reason = (patch.weightReason ?? before.weight_reason).trim();
      if (!(weight >= 0.25 && weight <= 10)) throw new DomainError('validation_error', m.srv_roadmap_weight_range());
      if (weight !== 1 && !reason) throw new DomainError('validation_error', m.srv_roadmap_weight_reason());
      const at = now();
      this.db.prepare('UPDATE roadmap_criteria SET text = ?, weight = ?, weight_reason = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(text ?? before.text, weight, weight === 1 ? '' : limited(reason, ROADMAP_CRITERION_MAX), at, id);
      this.db.prepare('UPDATE roadmap_checks SET superseded_at = ? WHERE criterion_id = ? AND superseded_at IS NULL').run(at, id);
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.criterion_changed', payload: { criterionId: id, itemId: before.item_id, before: { text: before.text, weight: before.weight }, after: { text: text ?? before.text, weight }, planVersion }, actor });
      return toCriterion(this.criterionRow(projectId, id));
    });
  }

  archiveCriterion(projectId: string, id: string, actor: string): void {
    transaction(this.db, () => {
      const row = this.criterionRow(projectId, id);
      const at = now();
      this.db.prepare('UPDATE roadmap_criteria SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?').run(at, at, id);
      const rest = (this.db.prepare('SELECT id FROM roadmap_criteria WHERE item_id = ? AND archived_at IS NULL ORDER BY position, rowid').all(row.item_id) as Array<{ id: string }>).map((r) => r.id);
      const set = this.db.prepare('UPDATE roadmap_criteria SET position = ? WHERE id = ?');
      rest.forEach((x, i) => set.run(i, x));
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.criterion_archived', payload: { criterionId: id, itemId: row.item_id, planVersion }, actor });
    });
  }

  /** The links of the project's live parts to its live work items, with their title, state and type. */
  links(projectId: string): RoadmapLink[] {
    return (this.db.prepare(`
      SELECT l.item_id, l.work_item_id, l.created_at, w.title, w.state, w.type FROM roadmap_links l
      JOIN roadmap_items i ON i.id = l.item_id AND i.archived_at IS NULL
      JOIN work_items w ON w.id = l.work_item_id AND w.project_id = l.project_id AND w.deleted_at IS NULL AND w.archived_at IS NULL
      WHERE l.project_id = ? ORDER BY l.created_at, l.rowid
    `).all(projectId) as Array<{ item_id: string; work_item_id: string; created_at: string; title: string; state: string; type: string }>)
      .map((r) => ({ itemId: r.item_id, workItemId: r.work_item_id, title: r.title, state: r.state, type: r.type, createdAt: r.created_at }));
  }

  /** The live parts a work item is linked to, each with its path of titles (the work item modal's "Roadmap: …"). */
  partsOfWorkItem(workItemId: string): Array<{ itemId: string; path: string[] }> {
    const rows = this.db.prepare(`
      SELECT l.item_id, l.project_id FROM roadmap_links l JOIN roadmap_items i ON i.id = l.item_id AND i.archived_at IS NULL
      WHERE l.work_item_id = ? ORDER BY l.created_at, l.rowid
    `).all(workItemId) as Array<{ item_id: string; project_id: string }>;
    return rows.map((r) => {
      const path: string[] = [];
      for (let id: string | null = r.item_id; id; ) {
        const row = this.db.prepare('SELECT title, parent_id FROM roadmap_items WHERE id = ?').get(id) as { title: string; parent_id: string | null } | undefined;
        if (!row) break;
        path.unshift(row.title);
        id = row.parent_id;
      }
      return { itemId: r.item_id, path };
    });
  }

  /** Links a part to a work item of the same project; linking twice is one link. */
  link(projectId: string, itemId: string, workItemId: string, actor: string): void {
    transaction(this.db, () => {
      this.liveRow(projectId, itemId);
      const work = this.db.prepare('SELECT 1 FROM work_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL').get(workItemId, projectId);
      if (!work) throw new DomainError('not_found', m.srv_roadmap_work_item_not_found(), { workItemId });
      const at = now();
      const added = this.db.prepare('INSERT OR IGNORE INTO roadmap_links (item_id, work_item_id, project_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(itemId, workItemId, projectId, actor, at);
      if (!added.changes) return;
      const planVersion = this.bumpPlan(projectId, at);
      this.events.append({ projectId, type: 'roadmap.link_created', payload: { itemId, workItemId, planVersion }, actor });
    });
  }

  unlink(projectId: string, itemId: string, workItemId: string, actor: string): void {
    transaction(this.db, () => {
      this.liveRow(projectId, itemId);
      const removed = this.db.prepare('DELETE FROM roadmap_links WHERE item_id = ? AND work_item_id = ? AND project_id = ?').run(itemId, workItemId, projectId);
      if (!removed.changes) return;
      const planVersion = this.bumpPlan(projectId, now());
      this.events.append({ projectId, type: 'roadmap.link_removed', payload: { itemId, workItemId, planVersion }, actor });
    });
  }

  /**
   * Applies a composition the person reviewed (Roadmap design §8.1): the ticked parts (a part whose parent
   * is not ticked goes with it), with the person's titles and Tervezett/Ötlet, their criteria, sources and
   * work item links, and, when `keepPlanTexts`, the proposed goal, audience and release goal where those
   * are still empty. One transaction, one plan version, one event. A plan that changed since the proposal
   * read it makes the proposal stale: `conflict` with `{ stale: true }`, nothing written.
   */
  applyCompose(projectId: string, proposalId: string, input: { selection: string[]; edits: Record<string, ComposeEdit>; keepPlanTexts: boolean }, actor: string): { created: string[] } {
    const row = this.freshAiRow(projectId, proposalId, 'compose');
    const payload = JSON.parse(row.payload) as ComposePayload;
    return transaction(this.db, () => {
      const at = now();
      const before = this.plan(projectId);
      const created = this.insertComposed(projectId, payload.items, null, input, actor, at);
      const planVersion = this.bumpPlan(projectId, at);
      if (input.keepPlanTexts) {
        this.db.prepare('UPDATE roadmap_plans SET goal = ?, audience = ?, release_goal = ? WHERE project_id = ?').run(
          before.goal || limited(payload.goal, ROADMAP_GOAL_MAX), before.audience || limited(payload.audience, ROADMAP_TEXT_MAX),
          before.releaseGoal || limited(payload.releaseGoal, ROADMAP_TEXT_MAX), projectId);
      }
      this.db.prepare("UPDATE roadmap_proposals SET status = 'applied', decided_by = ?, decided_at = ? WHERE id = ?").run(actor, at, proposalId);
      this.events.append({ projectId, type: 'roadmap.compose_applied', payload: { proposalId, created, before: planFields(before), after: planFields(this.plan(projectId)), planVersion }, actor });
      return { created };
    });
  }

  /**
   * Applies an elaboration of one part (Roadmap design §8.2): its description and criteria when asked, and
   * the ticked children under the part, or under the similar part the answer named (`target: 'similar'`)
   * so the plan has no copy. Refused as stale like a composition.
   */
  applyElaborate(projectId: string, proposalId: string, input: { selection: string[]; edits: Record<string, ComposeEdit>; description: boolean; criteria: boolean; target: 'item' | 'similar' }, actor: string): { created: string[] } {
    const row = this.freshAiRow(projectId, proposalId, 'elaborate');
    const payload = JSON.parse(row.payload) as ElaboratePayload;
    const part = this.liveRow(projectId, row.anchor_item_id ?? '');
    if (input.target === 'similar' && !payload.similarItemId) throw new DomainError('validation_error', m.srv_roadmap_no_similar());
    const parentId = input.target === 'similar' ? this.liveRow(projectId, payload.similarItemId!).id : part.id;
    return transaction(this.db, () => {
      const at = now();
      if (input.description && payload.description) {
        this.db.prepare('UPDATE roadmap_items SET description = ?, version = version + 1, updated_at = ? WHERE id = ?').run(limited(payload.description, ROADMAP_TEXT_MAX), at, part.id);
      }
      if (input.criteria) this.insertCriteria(projectId, part.id, payload.criteria, at);
      const created = this.insertComposed(projectId, payload.children, parentId, input, actor, at);
      const planVersion = this.bumpPlan(projectId, at);
      this.db.prepare("UPDATE roadmap_proposals SET status = 'applied', decided_by = ?, decided_at = ? WHERE id = ?").run(actor, at, proposalId);
      this.events.append({ projectId, type: 'roadmap.elaborate_applied', payload: { proposalId, itemId: part.id, parentId, created, planVersion }, actor });
      return { created };
    });
  }

  /** A pending AI proposal whose plan has not moved since; else it turns stale (kept, outside any transaction) and `conflict`. */
  private freshAiRow(projectId: string, id: string, kind: 'compose' | 'elaborate'): AiRow {
    const row = this.db.prepare('SELECT * FROM roadmap_proposals WHERE id = ? AND project_id = ? AND kind = ?').get(id, projectId, kind) as AiRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_proposal_not_found(), { proposalId: id });
    if (row.status === 'running') throw new DomainError('conflict', m.srv_roadmap_proposal_running(), { proposalId: id });
    if (row.status !== 'pending' && row.status !== 'stale') throw new DomainError('conflict', m.srv_roadmap_proposal_decided(), { proposalId: id, status: row.status });
    if (row.status === 'stale' || this.plan(projectId).version !== row.base_version) {
      this.db.prepare("UPDATE roadmap_proposals SET status = 'stale' WHERE id = ? AND status = 'pending'").run(id);
      if (row.status === 'pending') this.events.append({ projectId, type: 'roadmap.proposal_updated', payload: { proposalId: id, status: 'stale' }, actor: 'system' });
      throw new DomainError('conflict', m.srv_roadmap_proposal_stale(), { proposalId: id, stale: true });
    }
    return row;
  }

  /**
   * Inserts the ticked parts of an AI answer, parents first: an answer's main parts under `topId` (or their
   * `parentId`, a part already in the plan), the rest under their parent key. Returns the new ids in order.
   */
  private insertComposed(projectId: string, items: ComposedItem[], topId: string | null, input: { selection: string[]; edits: Record<string, ComposeEdit> }, actor: string, at: string): string[] {
    const chosen = new Set(input.selection);
    const ids = new Map<string, string>();
    const created: string[] = [];
    const work = this.db.prepare('SELECT 1 FROM work_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL');
    for (const item of items) {
      if (!chosen.has(item.key)) continue;
      if (item.parentKey && !ids.has(item.parentKey)) continue;
      const edit = input.edits[item.key] ?? {};
      const parentId = item.parentKey ? ids.get(item.parentKey)! : item.parentId ?? topId;
      const id = this.insertItem(projectId, {
        parentId, title: titleOf(edit.title ?? item.title), description: limited(item.description, ROADMAP_TEXT_MAX), kind: item.kind, route: item.route,
        committed: edit.committed ?? item.committed, origin: 'compose', sources: item.sources,
      }, actor, at);
      ids.set(item.key, id);
      created.push(id);
      this.insertCriteria(projectId, id, item.criteria, at);
      for (const workItemId of item.workItemIds) {
        if (work.get(workItemId, projectId)) this.db.prepare('INSERT OR IGNORE INTO roadmap_links (item_id, work_item_id, project_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(id, workItemId, projectId, actor, at);
      }
    }
    return created;
  }

  /** Adds criteria after a part's own, as many as fit under the limit; blank ones are skipped. */
  private insertCriteria(projectId: string, itemId: string, texts: string[], at: string): void {
    let count = (this.db.prepare('SELECT COUNT(*) AS n FROM roadmap_criteria WHERE item_id = ? AND archived_at IS NULL').get(itemId) as { n: number }).n;
    const insert = this.db.prepare('INSERT INTO roadmap_criteria (id, project_id, item_id, position, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const text of texts) {
      const body = text.trim().slice(0, ROADMAP_CRITERION_MAX);
      if (!body || count >= ROADMAP_CRITERIA_MAX) continue;
      insert.run(randomUUID(), projectId, itemId, count, body, at, at);
      count += 1;
    }
  }

  /** Inserts a live part (its parent checked, the depth and size limits kept) among its siblings; no version, no event. */
  protected insertItem(projectId: string, input: Omit<CreateItemInput, 'projectId'>, actor: string, at: string): string {
    if (input.parentId !== null) {
      this.liveRow(projectId, input.parentId);
      if (this.depth(projectId, input.parentId) >= ROADMAP_MAX_DEPTH) throw tooDeep();
    }
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM roadmap_items WHERE project_id = ? AND archived_at IS NULL').get(projectId) as { n: number }).n;
    if (count >= ROADMAP_MAX_ITEMS) throw new DomainError('validation_error', m.srv_roadmap_too_many_items({ max: ROADMAP_MAX_ITEMS }));
    const id = randomUUID();
    const siblings = this.childIds(projectId, input.parentId);
    const position = Math.max(0, Math.min(input.position ?? siblings.length, siblings.length));
    this.db.prepare(`
      INSERT INTO roadmap_items (id, project_id, parent_id, position, title, description, kind, route, committed, origin, sources, created_by, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, projectId, input.parentId, position, input.title, input.description ?? '', input.kind ?? 'capability', input.route ?? null, input.committed ? 1 : 0,
      input.origin ?? 'person', JSON.stringify(input.sources ?? []), actor, at, at);
    siblings.splice(position, 0, id);
    this.renumber(siblings);
    return id;
  }

  private criterionRow(projectId: string, id: string): CriterionRow {
    const row = this.db.prepare(`
      SELECT c.* FROM roadmap_criteria c JOIN roadmap_items i ON i.id = c.item_id
      WHERE c.id = ? AND c.project_id = ? AND c.archived_at IS NULL AND i.archived_at IS NULL
    `).get(id, projectId) as CriterionRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_criterion_not_found(), { criterionId: id });
    return row;
  }

  /** Archives a part's live subtree under one timestamp and closes the gap among its siblings; the ids, part first. */
  private archive(projectId: string, part: RoadmapItem, becameNoteId: string | null): string[] {
    const ids = this.subtreeIds(part.id).filter((x) => Boolean(this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND archived_at IS NULL').get(x)));
    const at = now();
    const set = this.db.prepare('UPDATE roadmap_items SET archived_at = ?, became_note_id = ?, version = version + 1, updated_at = ? WHERE id = ?');
    for (const x of ids) set.run(at, x === part.id ? becameNoteId : null, at, x);
    this.renumber(this.childIds(projectId, part.parentId));
    return ids;
  }

  /** A part and what was archived with it (the same moment), the part first; a part that became a note stays a note. */
  private archivedWith(id: string, archivedAt: string): string[] {
    const same = this.db.prepare('SELECT 1 FROM roadmap_items WHERE id = ? AND archived_at = ? AND became_note_id IS NULL');
    return this.subtreeIds(id).filter((x) => x === id || Boolean(same.get(x, archivedAt)));
  }

  /** A part and everything under it, live or archived, the part first. */
  private subtreeIds(id: string): string[] {
    const rows = this.db.prepare(`
      WITH RECURSIVE down(id, depth) AS (
        SELECT id, 0 FROM roadmap_items WHERE id = ?
        UNION ALL SELECT r.id, down.depth + 1 FROM roadmap_items r JOIN down ON r.parent_id = down.id
      ) SELECT id FROM down ORDER BY depth
    `).all(id) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Height of the live subtree, or of the group restored from one archive. */
  private height(id: string, archivedAt: string | null = null): number {
    const row = this.db.prepare(`
      WITH RECURSIVE down(id, depth) AS (
        SELECT id, 1 FROM roadmap_items WHERE id = ?
        UNION ALL SELECT r.id, down.depth + 1 FROM roadmap_items r JOIN down ON r.parent_id = down.id
          WHERE r.archived_at IS ? AND r.became_note_id IS NULL
      ) SELECT MAX(depth) AS height FROM down
    `).get(id, archivedAt) as { height: number };
    return row.height;
  }

  private insertNote(projectId: string, itemId: string, text: string, actor: string): RoadmapNote {
    const id = randomUUID();
    const at = now();
    this.db.prepare('INSERT INTO roadmap_notes (id, project_id, item_id, text, author, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(id, projectId, itemId, text, actor, at, at);
    return toNote(this.noteRow(projectId, id));
  }

  private noteRow(projectId: string, noteId: string): NoteRow {
    const row = this.db.prepare('SELECT * FROM roadmap_notes WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(noteId, projectId) as NoteRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_note_not_found(), { noteId });
    return row;
  }

  private proposal(projectId: string, id: string): RoadmapIdeaProposal {
    const row = this.db.prepare("SELECT * FROM roadmap_proposals WHERE id = ? AND project_id = ? AND kind = 'idea'").get(id, projectId) as ProposalRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_proposal_not_found(), { proposalId: id });
    return toProposal(row);
  }

  /** The live part an idea became; null while it is undecided or dismissed, or once its part is gone. */
  ideaPart(projectId: string, proposalId: string): RoadmapItem | null {
    const row = this.db.prepare("SELECT i.* FROM roadmap_proposals p JOIN roadmap_items i ON i.id = p.applied_item_id AND i.project_id = p.project_id WHERE p.id = ? AND p.project_id = ? AND p.kind = 'idea' AND i.archived_at IS NULL")
      .get(proposalId, projectId) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  private pendingProposal(projectId: string, id: string): RoadmapIdeaProposal {
    const proposal = this.proposal(projectId, id);
    if (proposal.status !== 'pending') throw new DomainError('conflict', m.srv_roadmap_proposal_decided(), { proposalId: id, status: proposal.status });
    return proposal;
  }

  private decide(projectId: string, id: string, status: 'applied' | 'dismissed', itemId: string | null, actor: string): void {
    this.db.prepare('UPDATE roadmap_proposals SET status = ?, applied_item_id = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, itemId, actor, now(), id);
    this.events.append({ projectId, type: 'roadmap.proposal_decided', payload: { proposalId: id, status, itemId }, actor });
  }

  /** The live row of a part of this project; archived, missing and other projects' parts are not found. */
  protected liveRow(projectId: string, id: string): ItemRow {
    const row = this.db.prepare('SELECT * FROM roadmap_items WHERE id = ? AND project_id = ? AND archived_at IS NULL').get(id, projectId) as ItemRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_not_found(), { itemId: id });
    return row;
  }

  /** The ids of a parent's live children, in order. */
  protected childIds(projectId: string, parentId: string | null): string[] {
    const rows = parentId === null
      ? this.db.prepare('SELECT id FROM roadmap_items WHERE project_id = ? AND parent_id IS NULL AND archived_at IS NULL ORDER BY position, created_at').all(projectId)
      : this.db.prepare('SELECT id FROM roadmap_items WHERE project_id = ? AND parent_id = ? AND archived_at IS NULL ORDER BY position, created_at').all(projectId, parentId);
    return (rows as Array<{ id: string }>).map((r) => r.id);
  }

  /** Positions 0..n-1 in the given order. */
  protected renumber(ids: string[]): void {
    const set = this.db.prepare('UPDATE roadmap_items SET position = ? WHERE id = ? AND position != ?');
    ids.forEach((id, position) => set.run(position, id, position));
  }

  /** The plan's next version (creating the plan's row on its first change). */
  protected bumpPlan(projectId: string, at: string): number {
    const row = this.db.prepare(`
      INSERT INTO roadmap_plans (project_id, version, updated_at) VALUES (?, 1, ?)
      ON CONFLICT (project_id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at
      RETURNING version
    `).get(projectId, at) as { version: number };
    return row.version;
  }
}

export function checkVersion(current: number, expected: number): void {
  if (current !== expected) throw new DomainError('version_conflict', m.srv_roadmap_version_conflict({ current, expected }), { currentVersion: current });
}

export function tooDeep(): DomainError {
  return new DomainError('validation_error', m.srv_roadmap_too_deep({ max: ROADMAP_MAX_DEPTH }));
}

function titleOf(text: string): string {
  const title = text.trim();
  if (!title) throw new DomainError('validation_error', m.srv_roadmap_title_required());
  if (title.length > ROADMAP_TITLE_MAX) throw new DomainError('validation_error', m.srv_roadmap_title_too_long({ max: ROADMAP_TITLE_MAX }));
  return title;
}

export function limited(text: string, max: number): string {
  if (text.length > max) throw new DomainError('validation_error', m.srv_roadmap_text_too_long({ max }));
  return text;
}

function criterionText(text: string): string {
  const body = text.trim();
  if (!body) throw new DomainError('validation_error', m.srv_roadmap_criterion_required());
  return limited(body, ROADMAP_CRITERION_MAX);
}

function toCriterion(row: CriterionRow): RoadmapCriterion {
  return {
    id: row.id, projectId: row.project_id, itemId: row.item_id, position: row.position, text: row.text, weight: row.weight,
    weightReason: row.weight_reason, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function noteText(text: string): string {
  const body = text.trim();
  if (!body) throw new DomainError('validation_error', m.srv_roadmap_note_required());
  return limited(body, ROADMAP_TEXT_MAX);
}

function toNote(row: NoteRow): RoadmapNote {
  return { id: row.id, projectId: row.project_id, itemId: row.item_id, text: row.text, author: row.author, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at };
}

function toProposal(row: ProposalRow): RoadmapIdeaProposal {
  return {
    id: row.id,
    projectId: row.project_id,
    anchorItemId: row.anchor_item_id,
    title: row.title,
    description: row.description,
    reason: row.reason,
    status: row.status,
    chatMessageId: row.chat_message_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    appliedItemId: row.applied_item_id,
  };
}

function planFields(plan: RoadmapPlan): Record<string, string> {
  return { goal: plan.goal, audience: plan.audience, releaseGoal: plan.releaseGoal };
}

function toPlan(row: PlanRow): RoadmapPlan {
  return { projectId: row.project_id, goal: row.goal, audience: row.audience, releaseGoal: row.release_goal, release: row.release, version: row.version, updatedAt: row.updated_at };
}

export function toItem(row: ItemRow): RoadmapItem {
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    position: row.position,
    title: row.title,
    description: row.description,
    kind: row.kind,
    route: row.route,
    committed: row.committed === 1,
    origin: row.origin,
    sources: JSON.parse(row.sources) as RoadmapSource[],
    createdBy: row.created_by,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

export type { ItemRow };
