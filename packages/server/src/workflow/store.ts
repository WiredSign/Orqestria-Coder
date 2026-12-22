/**
 * Stored workflows and model levels (docs/superpowers/specs/2026-10-19-workflows-design.md, "Data").
 * Workflows are global; the five built-ins keep the old template keys and are seeded at start-up from
 * the templates. A save is validated, versioned and, when it takes over a work type's default, moves
 * that default out of the workflow that held it, all in one transaction. A run copies what it needs
 * when it starts, so editing a workflow never changes a run that is going.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { WORK_ITEM_TYPES, type WorkItemType } from '../workItems.ts';
import { defaultTemplate, DYNAMIC_DEFAULT_TYPES, type PhaseId } from './templates.ts';
import {
  AUTOMATIC_TYPES,
  BUILT_IN_KEYS,
  MODEL_LEVEL_DEFAULTS,
  builtInWorkflow,
  nameList,
  providerLabel,
  validateWorkflow,
  workTypeName,
  type BuiltInKey,
  type Problem,
  type ProviderId,
  type ValidationContext,
  type Workflow,
  type WorkflowInput,
} from './steps.ts';

export type LevelName = 'light' | 'balanced' | 'strong';
export type ModelLevels = Record<ProviderId, Record<LevelName, string>>;

const PROVIDERS = Object.keys(MODEL_LEVEL_DEFAULTS) as ProviderId[];
const LEVELS: LevelName[] = ['light', 'balanced', 'strong'];
const LEVEL_NAMES: Record<LevelName, () => string> = { light: m.srv_workflow_level_light, balanced: m.srv_workflow_level_balanced, strong: m.srv_workflow_level_strong };

interface WorkflowRow {
  id: string;
  key: string;
  name: string;
  description: string;
  built_in: number;
  default_for: string;
  steps: string;
  automatic: string;
  layout: string;
  budget: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface WorkflowStoreDeps {
  db: Db;
  events: EventStore;
  /**
   * What validation needs to know about the rest of the system, read on every check and save. The
   * store adds the other workflows itself. It may refer to registries built after the store.
   */
  context: () => Omit<ValidationContext, 'otherWorkflows'>;
}

export class WorkflowStore {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly context: WorkflowStoreDeps['context'];

  constructor(deps: WorkflowStoreDeps) {
    this.db = deps.db;
    this.events = deps.events;
    this.context = deps.context;
  }

  /** Seeds missing built-ins/model levels, moves untouched classic defaults to Dynamic, updates the untouched legacy small seed once. */
  ensureBuiltIns(): void {
    transaction(this.db, () => {
      const timestamp = now();
      const emptied = this.moveUntouchedDefaultsToDynamic();
      for (const key of BUILT_IN_KEYS) {
        const existing = this.find(key);
        const seed = builtInWorkflow(key);
        if (existing) {
          // Only the exact original seed is safe to simplify; saved/customized workflows and
          // each run's existing step snapshot stay untouched. Increment to reject stale edits.
          if (key === 'small' && existing.built_in === 1 && existing.version === 1
            && existing.archived_at === null && existing.created_at === existing.updated_at
            && existing.name === seed.name && (existing.default_for === '["subtask"]' || (emptied.has(key) && existing.default_for === '[]'))
            && existing.steps === '[{"type":"implementation","tdd":true},{"type":"testing"},{"type":"documentation"}]'
            && existing.automatic === '{}' && existing.layout === '{}' && existing.budget === null
            && (!existing.description || existing.description === 'Focused, well-scoped changes, subtasks or small improvements that go straight to TDD implementation, testing and documentation without separate spec/design steps.')) {
            this.db.prepare('UPDATE workflows SET description = ?, steps = ?, version = version + 1, updated_at = ? WHERE key = ?')
              .run(seed.description ?? '', JSON.stringify(seed.steps), timestamp, key);
          // Backfill descriptions on built-ins created before 0028.
          } else if (key !== 'small' && !existing.description && seed.description && existing.version === 1) {
            this.db.prepare('UPDATE workflows SET description = ? WHERE key = ?').run(seed.description, key);
          }
          continue;
        }
        this.db.prepare(`
          INSERT INTO workflows (id, key, name, description, built_in, default_for, steps, automatic, layout, budget, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(randomUUID(), key, seed.name, seed.description ?? '', JSON.stringify(seed.defaultFor), JSON.stringify(seed.steps), JSON.stringify(seed.automatic ?? {}), JSON.stringify(seed.layout ?? {}), seed.budget ?? null, timestamp, timestamp);
      }
      const insertLevel = this.db.prepare('INSERT OR IGNORE INTO model_levels (provider, level, model, updated_at) VALUES (?, ?, ?, ?)');
      for (const provider of PROVIDERS) {
        for (const level of LEVELS) insertLevel.run(provider, level, MODEL_LEVEL_DEFAULTS[provider][level], timestamp);
      }
    });
  }

  /**
   * Dynamic became the default for tasks, bugs and subtasks. A type moves only while its classic
   * seed is untouched (version 1, never saved, not archived), so a default a person chose stays.
   * Version and update time stay as they are: the move is idempotent and a later save still wins.
   * Returns the classic seeds it emptied, so the legacy small upgrade still knows its own seed.
   */
  private moveUntouchedDefaultsToDynamic(): Set<string> {
    const emptied = new Set<string>();
    const dynamic = this.find('dynamic');
    if (!dynamic || dynamic.archived_at) return emptied;
    const moved: WorkItemType[] = [];
    for (const type of DYNAMIC_DEFAULT_TYPES) {
      const classic = this.find(defaultTemplate(type));
      // Only the exact seeded default counts as untouched; any other set of types was chosen.
      if (!classic || classic.default_for !== JSON.stringify([type]) || classic.built_in !== 1 || classic.version !== 1 || classic.created_at !== classic.updated_at || classic.archived_at) continue;
      this.db.prepare("UPDATE workflows SET default_for = '[]' WHERE key = ?").run(classic.key);
      moved.push(type);
      emptied.add(classic.key);
    }
    if (!moved.length) return emptied;
    const current = JSON.parse((this.find('dynamic') as WorkflowRow).default_for) as WorkItemType[];
    const next = WORK_ITEM_TYPES.filter((type) => current.includes(type) || moved.includes(type));
    this.db.prepare("UPDATE workflows SET default_for = ? WHERE key = 'dynamic'").run(JSON.stringify(next));
    return emptied;
  }

  /** The built-ins first, in their usual order, then the rest by name. `archived` adds the archived ones. */
  list(options: { archived?: boolean } = {}): Workflow[] {
    const rows = (options.archived
      ? this.db.prepare('SELECT * FROM workflows').all()
      : this.db.prepare('SELECT * FROM workflows WHERE archived_at IS NULL').all()) as unknown as WorkflowRow[];
    const rank = (workflow: Workflow): number => (workflow.builtIn ? BUILT_IN_KEYS.indexOf(workflow.key as BuiltInKey) : BUILT_IN_KEYS.length);
    return rows.map(toWorkflow).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  }

  get(key: string): Workflow {
    const row = this.find(key);
    if (!row) throw new DomainError('not_found', m.srv_workflow_not_found(), { key });
    return toWorkflow(row);
  }

  /** Validates a draft of the workflow `key` without saving it. */
  check(input: WorkflowInput, key: string): { problems: Problem[]; warnings: Problem[] } {
    const otherWorkflows = (this.db.prepare('SELECT * FROM workflows WHERE archived_at IS NULL AND key <> ?').all(key) as unknown as WorkflowRow[])
      .map(toWorkflow)
      .map((other) => ({ key: other.key, name: other.name, defaultFor: other.defaultFor }));
    return validateWorkflow(input, key, { ...this.context(), otherWorkflows });
  }

  /** A copy of `fromKey` for a person to edit: its steps and settings, no default, a new key. */
  create(input: { fromKey: string; name?: string }, actor: string): Workflow {
    return transaction(this.db, () => {
      const source = this.get(input.fromKey);
      const key = this.freshKey();
      const timestamp = now();
      // The name is stored and read by anyone, so the "copy" a person did not rename is English.
      this.db.prepare(`
        INSERT INTO workflows (id, key, name, description, built_in, default_for, steps, automatic, layout, budget, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, '[]', ?, ?, ?, ?, 1, ?, ?)
      `).run(randomUUID(), key, input.name?.trim() || `${source.name} copy`, source.description ?? '', JSON.stringify(source.steps), JSON.stringify(source.automatic ?? {}), JSON.stringify(source.layout ?? {}), source.budget ?? null, timestamp, timestamp);
      return this.changed(key, actor);
    });
  }

  /**
   * Replaces the workflow, if `expectedVersion` is its current version and it is valid. The work types
   * it is the default for are taken from every other workflow, so a type has one default.
   */
  save(key: string, input: WorkflowInput, expectedVersion: number, actor: string): Workflow {
    return transaction(this.db, () => {
      const current = this.get(key);
      // A stale draft is answered first: what it lacks may only be what the newer version has.
      if (current.version !== expectedVersion) throw new DomainError('version_conflict', m.srv_workflow_changed_elsewhere(), { version: current.version });
      if (current.archivedAt) throw new DomainError('conflict', m.srv_workflow_archived_unchangeable());
      const { problems } = this.check(input, key);
      if (problems.length > 0) throw new DomainError('validation_error', m.srv_workflow_has_problems(), { problems });

      const defaultFor = WORK_ITEM_TYPES.filter((type) => input.defaultFor.includes(type));
      const description = input.description !== undefined ? input.description.trim() : (current.description ?? '');
      const timestamp = now();
      for (const other of this.list()) {
        if (other.key === key) continue;
        const kept = other.defaultFor.filter((type) => !defaultFor.includes(type));
        if (kept.length === other.defaultFor.length) continue;
        this.db.prepare('UPDATE workflows SET default_for = ?, version = version + 1, updated_at = ? WHERE key = ?').run(JSON.stringify(kept), timestamp, other.key);
      }
      this.db.prepare(`
        UPDATE workflows SET name = ?, description = ?, default_for = ?, steps = ?, automatic = ?, layout = ?, budget = ?, version = version + 1, updated_at = ?
        WHERE key = ?
      `).run(input.name, description, JSON.stringify(defaultFor), JSON.stringify(input.steps), JSON.stringify(input.automatic ?? {}), JSON.stringify(input.layout ?? {}), input.budget ?? null, timestamp, key);
      return this.changed(key, actor);
    });
  }

  /** Creates a new custom workflow or updates an existing active workflow from a full draft. */
  upsert(key: string | null | undefined, input: WorkflowInput, actor: string): Workflow {
    return transaction(this.db, () => {
      const existing = key ? this.list().find((w) => w.key === key) : undefined;
      if (existing) {
        return this.save(existing.key, { ...input, defaultFor: input.defaultFor ?? existing.defaultFor }, existing.version, actor);
      }
      const created = this.create({ fromKey: 'small', name: input.name }, actor);
      return this.save(created.key, { ...input, defaultFor: input.defaultFor ?? [] }, created.version, actor);
    });
  }

  /** A built-in back to its seeded name, steps and settings. Which work types it is the default for stays as it is. */
  reset(key: string, actor: string): Workflow {
    return transaction(this.db, () => {
      const current = this.get(key);
      if (!current.builtIn) throw new DomainError('conflict', m.srv_workflow_reset_built_in_only());
      const seed = builtInWorkflow(key as BuiltInKey);
      this.db.prepare(`
        UPDATE workflows SET name = ?, description = ?, steps = ?, automatic = ?, layout = ?, budget = ?, version = version + 1, updated_at = ?
        WHERE key = ?
      `).run(seed.name, seed.description ?? '', JSON.stringify(seed.steps), JSON.stringify(seed.automatic ?? {}), JSON.stringify(seed.layout ?? {}), seed.budget ?? null, now(), key);
      return this.changed(key, actor);
    });
  }

  /** Takes a custom workflow out of use. Work that names it falls back to its type's default. */
  archive(key: string, actor: string): Workflow {
    return transaction(this.db, () => {
      const current = this.get(key);
      if (current.builtIn) throw new DomainError('conflict', m.srv_workflow_built_in_not_archivable());
      if (current.archivedAt) return current;
      if (current.defaultFor.length > 0) {
        throw new DomainError('conflict', m.srv_workflow_archive_default({ types: nameList(current.defaultFor.map(workTypeName)), count: current.defaultFor.length }));
      }
      const timestamp = now();
      this.db.prepare('UPDATE workflows SET archived_at = ?, version = version + 1, updated_at = ? WHERE key = ?').run(timestamp, timestamp, key);
      return this.changed(key, actor);
    });
  }

  /** The key of the workflow that starts work of this type when nothing else is chosen. */
  defaultKeyFor(type: WorkItemType): string {
    const holder = this.list().find((workflow) => workflow.defaultFor.includes(type));
    // Validation keeps a default for every type; the built-in is the safety net for a database edited by hand.
    return holder?.key ?? defaultTemplate(type);
  }

  /**
   * The workflow a piece of work runs. A key that is missing, unknown or archived falls back to the
   * type's default, and `fellBack` says so; no key at all is not a fall back.
   */
  resolve(key: string | null | undefined, type: WorkItemType): { workflow: Workflow; fellBack: boolean } {
    if (key) {
      const row = this.find(key);
      if (row && !row.archived_at) return { workflow: toWorkflow(row), fellBack: false };
    }
    return { workflow: this.get(this.defaultKeyFor(type)), fellBack: Boolean(key) };
  }

  /**
   * The workflow a person named for a piece of work: it has to exist and not be archived. Unlike
   * `resolve`, an unknown or archived key is an error and never a quiet fall back to a default.
   */
  requireActive(key: string): Workflow {
    const row = this.find(key);
    if (!row) throw new DomainError('validation_error', m.srv_workflow_unknown({ key }), { key });
    if (row.archived_at) throw new DomainError('validation_error', m.srv_workflow_archived_pick_another({ name: row.name }), { key });
    return toWorkflow(row);
  }

  /**
   * The step types with an approval gate, in run order: what a new work item starts with. The gates
   * of the automatic steps count too: Merge resolution runs before the steps, Preview after them.
   */
  gatedTypes(key: string): PhaseId[] {
    const workflow = this.get(key);
    const automatic = (type: (typeof AUTOMATIC_TYPES)[number]): PhaseId[] => (workflow.automatic?.[type]?.gate ? [type] : []);
    return [...automatic('merge_resolution'), ...workflow.steps.filter((step) => step.gate).map((step) => step.type), ...automatic('preview')];
  }

  modelLevels(): ModelLevels {
    const levels = structuredClone(MODEL_LEVEL_DEFAULTS) as ModelLevels;
    const rows = this.db.prepare('SELECT provider, level, model FROM model_levels').all() as unknown as Array<{ provider: string; level: string; model: string }>;
    for (const row of rows) {
      if (PROVIDERS.includes(row.provider as ProviderId) && LEVELS.includes(row.level as LevelName)) levels[row.provider as ProviderId][row.level as LevelName] = row.model;
    }
    return levels;
  }

  /** Changes the models of the levels it is given and leaves the rest. */
  setModelLevels(levels: Partial<Record<ProviderId, Partial<Record<LevelName, string>>>>, actor: string): ModelLevels {
    const changes: Array<[ProviderId, LevelName, string]> = [];
    for (const [provider, perLevel] of Object.entries(levels)) {
      if (!PROVIDERS.includes(provider as ProviderId)) throw new DomainError('validation_error', m.srv_workflow_unknown_provider({ provider }));
      for (const [level, model] of Object.entries(perLevel ?? {})) {
        if (!LEVELS.includes(level as LevelName)) throw new DomainError('validation_error', m.srv_workflow_unknown_level({ level }));
        if (typeof model !== 'string' || model.trim() === '') throw new DomainError('validation_error', m.srv_workflow_level_model_required({ level: LEVEL_NAMES[level as LevelName](), provider: providerLabel(provider) }));
        changes.push([provider as ProviderId, level as LevelName, model.trim()]);
      }
    }
    if (changes.length === 0) return this.modelLevels();
    transaction(this.db, () => {
      const upsert = this.db.prepare(`
        INSERT INTO model_levels (provider, level, model, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider, level) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at
      `);
      const timestamp = now();
      for (const [provider, level, model] of changes) upsert.run(provider, level, model, timestamp);
      this.events.append({ projectId: null, type: 'workflow.changed', payload: { modelLevels: true }, actor });
    });
    return this.modelLevels();
  }

  private find(key: string): WorkflowRow | undefined {
    return this.db.prepare('SELECT * FROM workflows WHERE key = ?').get(key) as WorkflowRow | undefined;
  }

  private freshKey(): string {
    for (;;) {
      const key = `wf_${randomBytes(4).toString('hex')}`;
      if (!this.find(key)) return key;
    }
  }

  /** Tells the clients that a workflow changed, and returns it as it is now. */
  private changed(key: string, actor: string): Workflow {
    const workflow = this.get(key);
    this.events.append({ projectId: null, type: 'workflow.changed', payload: { key, version: workflow.version }, actor });
    return workflow;
  }
}

function toWorkflow(row: WorkflowRow): Workflow {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description ?? '',
    builtIn: row.built_in === 1,
    defaultFor: JSON.parse(row.default_for) as WorkItemType[],
    steps: JSON.parse(row.steps) as Workflow['steps'],
    automatic: JSON.parse(row.automatic) as NonNullable<Workflow['automatic']>,
    layout: JSON.parse(row.layout) as NonNullable<Workflow['layout']>,
    budget: row.budget,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

