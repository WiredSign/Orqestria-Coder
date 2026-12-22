/**
 * Board settings: the per-project guardrails of ContentTrail's task board "Board settings" modal
 * (app/Services/TaskBoard/TaskBoardConfigService.php, the "Guardrails" tab), with its defaults,
 * ranges and storage rule: a project keeps only the values that differ from the default, in
 * projects.settings.boardThresholds, and a stored value is clamped to its range when read.
 *
 * Where each limit applies (ContentTrail declares several of these but never reads them; here
 * every one is enforced):
 * - maxOpenSubtasksPerParent, maxTotalSubtasksPerParent: work items an agent creates under one
 *   parent (an epic's plan), plus ContentTrail's duplicate-title check. People are not limited,
 *   as in ContentTrail, where only the agent path checks them (AgentTaskService::create).
 * - maxSubtaskDepth: how deep work items may nest under a top-level item, for everyone.
 * - maxAgentExchangeRounds: reviewer-to-lead rounds in one run without a person's input; then the
 *   run is blocked for a person. Any comment, approval decision or resume by a person resets it.
 * - maxReviewRounds: revision rounds per phase (and test fix rounds), the last one an alternative
 *   lead's when another agent can take over; then Blocked. Never an automatic approval: MASTER-PRD
 *   forbids ContentTrail's auto-approve.
 * - maxConversationContext: the latest comments the agents read.
 * - maxCommentLength: characters in one comment.
 * - maxActiveRuns: runs active at the same time in the project. Orqestria has no continuous
 *   monitors, so ContentTrail's "Active monitors" limits the always-on agent work it does have;
 *   planned work waits in Ready until a run finishes.
 * - autoArchiveDoneDays: done work items are archived after this many days (ContentTrail's
 *   tasks:auto-archive-done), at startup and every hour.
 */
import { resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import type { Db } from './db.ts';
import { now, transaction } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { approvedTestDatabase, detectTestCommand, ownTestCommand, parseCommandLine, resolveTestCommand, type TestDatabase, type TestDetection } from './testCommand.ts';
import type { WorkItemStore } from './workItems.ts';
import { MAX_REVISIONS } from './workflow/templates.ts';

export interface ThresholdMeta {
  /** The default. */
  value: number;
  min: number;
  max: number;
  /** Boxicons class ContentTrail shows next to the threshold. */
  icon: string;
}

/** In ContentTrail's order; the defaults and ranges are ContentTrail's. */
export const BOARD_THRESHOLDS = {
  maxOpenSubtasksPerParent: { value: 5, min: 1, max: 20, icon: 'bx-subdirectory-right' },
  maxTotalSubtasksPerParent: { value: 8, min: 2, max: 30, icon: 'bx-layer' },
  maxAgentExchangeRounds: { value: 4, min: 1, max: 10, icon: 'bx-transfer' },
  maxSubtaskDepth: { value: 2, min: 1, max: 5, icon: 'bx-sort-down' },
  maxReviewRounds: { value: MAX_REVISIONS, min: 1, max: 10, icon: 'bx-check-double' },
  maxConversationContext: { value: 15, min: 5, max: 50, icon: 'bx-conversation' },
  maxCommentLength: { value: 10_000, min: 1000, max: 50_000, icon: 'bx-text' },
  maxActiveRuns: { value: 10, min: 1, max: 50, icon: 'bx-broadcast' },
  autoArchiveDoneDays: { value: 20, min: 1, max: 365, icon: 'bx-archive-in' },
  // Cost bounds the engine keeps whatever an agent decides: fresh tokens (input without cache, plus output), in millions.
  // Measured 2026-12-15 over 95 tasks: median 0.8M, 90th percentile 2.6M, the runaway merge 17M; busiest project day 24M.
  maxTaskTokensMillions: { value: 10, min: 1, max: 2000, icon: 'bx-coin-stack' },
  maxProjectDayTokensMillions: { value: 60, min: 1, max: 20000, icon: 'bx-calendar-exclamation' },
} as const satisfies Record<string, ThresholdMeta>;

export type ThresholdKey = keyof typeof BOARD_THRESHOLDS;
export type BoardThresholds = Record<ThresholdKey, number>;

const KEYS = Object.keys(BOARD_THRESHOLDS) as ThresholdKey[];
const SETTINGS_KEY = 'boardThresholds';
const HOUR_MS = 3_600_000;

function storedOverrides(db: Db, projectId: string): Record<string, unknown> {
  const row = db.prepare('SELECT settings FROM projects WHERE id = ?').get(projectId) as { settings: string } | undefined;
  if (!row) return {};
  const value = (JSON.parse(row.settings) as Record<string, unknown>)[SETTINGS_KEY];
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The project's limits: its overrides clamped to their ranges, the defaults for the rest. */
export function boardThresholds(db: Db, projectId: string): BoardThresholds {
  const stored = storedOverrides(db, projectId);
  const out = {} as BoardThresholds;
  for (const key of KEYS) {
    const meta = BOARD_THRESHOLDS[key];
    const raw = stored[key];
    out[key] = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(meta.min, Math.min(meta.max, Math.trunc(raw))) : meta.value;
  }
  return out;
}

export function boardThreshold(db: Db, projectId: string, key: ThresholdKey): number {
  return boardThresholds(db, projectId)[key];
}

/**
 * Board switches (Orqestria additions next to ContentTrail's guardrails), stored the same way in
 * projects.settings.boardOptions:
 * - autoPullBacklog: when an agent finishes a task (its run completes, or waits in Review), it
 *   starts the next one from the Backlog while the project is under "maxActiveRuns". Work in Ready
 *   is a queue either way: it starts as soon as an agent is free.
 * - reviewColumn: every run except an epic's waits for a person in Review before Done.
 *   When off, completed standalone Board work is automatically integrated into the default branch.
 * - deployColumn: a Deploy column after Done holds work merged into the default branch.
 *   When off, merges follow the existing production publishing workflow and its rules automatically.
 */
export const BOARD_OPTIONS = {
  autoPullBacklog: true,
  reviewColumn: false,
  deployColumn: false,
  /** The project's code may open desktop apps in its sandbox (isolation.ts `desktopApps`): the person's choice, off by default. */
  desktopApps: false,
} as const satisfies Record<string, boolean>;

export type OptionKey = keyof typeof BOARD_OPTIONS;
export type BoardOptions = Record<OptionKey, boolean>;

const OPTION_KEYS = Object.keys(BOARD_OPTIONS) as OptionKey[];
const OPTIONS_KEY = 'boardOptions';

export function boardOptions(db: Db, projectId: string): BoardOptions {
  const row = db.prepare('SELECT settings FROM projects WHERE id = ?').get(projectId) as { settings: string } | undefined;
  const stored = row ? (JSON.parse(row.settings) as Record<string, unknown>)[OPTIONS_KEY] : undefined;
  const values = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const out = {} as BoardOptions;
  for (const key of OPTION_KEYS) out[key] = typeof values[key] === 'boolean' ? values[key] as boolean : BOARD_OPTIONS[key];
  return out;
}

export interface BoardSettingsView {
  values: BoardThresholds;
  thresholds: Array<{ key: ThresholdKey; default: number; min: number; max: number; icon: string }>;
  options: BoardOptions;
  /**
   * The project's test command (settings.testCommand), null when it has none of its own, and what
   * the main checkout's files give (testCommand.ts), which runs when it has none.
   */
  /** `database`: the database a person approved for the tests to reset (settings.testDatabase), which `detected` already counts on. */
  tests: { command: string[] | null; off: boolean; detected: TestDetection; database: TestDatabase | null };
}

const TEST_COMMAND_KEY = 'testCommand';
const TEST_DATABASE_KEY = 'testDatabase';

/** The database the application itself uses, as its own settings name it (launch/database.ts `DbConfig`). */
export interface OwnDatabase { connection: string; database: string }

/**
 * Whether a database the tests name is the application's own. A SQLite file is compared as a path
 * in the project folder. A server database is compared by name alone, whatever its case and its
 * connection: two connections of one name are too close to the same data to let tests empty one.
 */
function isOwnDatabase(target: TestDatabase, own: OwnDatabase, repoPath: string): boolean {
  if (own.connection === 'sqlite') return resolve(repoPath, target.database) === resolve(repoPath, own.database);
  return target.database.toLowerCase() === own.database.toLowerCase();
}

/** The project's own test setting: a command of its own, or its tests switched off. */
function testSetting(settings: Record<string, unknown>): { command: string[] | null; off: boolean } {
  return { command: ownTestCommand(settings), off: settings[TEST_COMMAND_KEY] === false };
}

export class BoardSettingsService {
  private readonly d: {
    db: Db; events: EventStore; workItems: WorkItemStore;
    /** The database the project's application uses (launch/service.ts `sharedDbConfig`); null when its settings name none. */
    ownDatabase?: (projectId: string) => OwnDatabase | null;
  };
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: BoardSettingsService['d']) {
    this.d = deps;
  }

  get(projectId: string): BoardSettingsView {
    const row = this.requireProject(projectId);
    return {
      values: boardThresholds(this.d.db, projectId),
      thresholds: KEYS.map((key) => ({ key, default: BOARD_THRESHOLDS[key].value, min: BOARD_THRESHOLDS[key].min, max: BOARD_THRESHOLDS[key].max, icon: BOARD_THRESHOLDS[key].icon })),
      options: boardOptions(this.d.db, projectId),
      tests: this.tests(row),
    };
  }

  private tests(row: { settings: string; repo_path: string }): BoardSettingsView['tests'] {
    const settings = JSON.parse(row.settings) as Record<string, unknown>;
    const database = approvedTestDatabase(settings);
    return { ...testSetting(settings), detected: detectTestCommand(row.repo_path, database), database };
  }

  /**
   * The person's approval that the project's tests may reset this database (testCommand.ts): the
   * explicit, target-bound approval the execution rules ask for. Only a database the tests name
   * can be approved (in the main checkout, or in a task that waits for this approval), and never
   * the one the application itself uses. The caller resumes the waiting runs
   * (orchestrator.ts `resumeForTestDatabase`).
   */
  approveTestDatabase(projectId: string, target: TestDatabase, actor: string): BoardSettingsView {
    const row = this.requireProject(projectId);
    const { [TEST_DATABASE_KEY]: _approved, ...unapproved } = JSON.parse(row.settings) as Record<string, unknown>;
    const named = resolveTestCommand(unapproved, row.repo_path);
    const same = (database: TestDatabase | undefined) => database?.connection === target.connection && database.database === target.database;
    if (!(named.kind === 'unsafe' && same(named.database)) && !this.waitingFor(projectId).some(same)) {
      throw new DomainError('validation_error', m.srv_work_test_database_not_named(target), { field: TEST_DATABASE_KEY });
    }
    const own = this.d.ownDatabase?.(projectId) ?? null;
    if (own && isOwnDatabase(target, own, row.repo_path)) {
      throw new DomainError('validation_error', m.srv_work_test_database_own({ database: target.database }), { field: TEST_DATABASE_KEY, reason: 'own_database' });
    }
    this.setTestDatabase(projectId, target, actor);
    return this.get(projectId);
  }

  /** Takes the approval back: the suite is not run again until a person approves its database again. */
  withdrawTestDatabase(projectId: string, actor: string): BoardSettingsView {
    this.setTestDatabase(projectId, null, actor);
    return this.get(projectId);
  }

  /** The databases the project's blocked runs wait for an approval of (blockReasons.ts `tests_database`). */
  private waitingFor(projectId: string): TestDatabase[] {
    const rows = this.d.db.prepare("SELECT blocked_detail AS detail FROM runs WHERE project_id = ? AND state = 'blocked' AND blocked_detail IS NOT NULL").all(projectId) as Array<{ detail: string }>;
    return rows.flatMap(({ detail }) => {
      try {
        const parsed = JSON.parse(detail) as { code?: unknown; connection?: unknown; database?: unknown };
        return parsed.code === 'tests_database' && typeof parsed.connection === 'string' && typeof parsed.database === 'string' ? [{ connection: parsed.connection, database: parsed.database }] : [];
      } catch {
        return [];
      }
    });
  }

  private setTestDatabase(projectId: string, target: TestDatabase | null, actor: string): void {
    transaction(this.d.db, () => {
      const settings = JSON.parse(this.requireProject(projectId).settings) as Record<string, unknown>;
      const before = approvedTestDatabase(settings);
      if (JSON.stringify(before) === JSON.stringify(target)) return;
      if (target) settings[TEST_DATABASE_KEY] = { connection: target.connection, database: target.database, approvedAt: now(), approvedBy: actor };
      else delete settings[TEST_DATABASE_KEY];
      this.d.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), now(), projectId);
      this.d.events.append({ projectId, type: 'project.board_settings_changed', payload: { changes: { [TEST_DATABASE_KEY]: { from: before, to: target } } }, actor });
    });
  }

  /**
   * Saves the given limits; the others keep their values. Out-of-range values are refused, as
   * ContentTrail's form validation refuses them; values equal to the default are not stored.
   */
  save(projectId: string, values: Record<string, unknown>, actor: string): BoardSettingsView {
    const limits: Record<string, unknown> = {};
    const switches: Partial<BoardOptions> = {};
    // undefined: not given; null: automatic (the project's files decide); false: off; else the words typed.
    let testCommand: string[] | false | null | undefined;
    for (const [key, value] of Object.entries(values)) {
      if (key === TEST_COMMAND_KEY) {
        if (value !== null && value !== false && typeof value !== 'string') throw new DomainError('validation_error', m.srv_work_setting_text({ key }), { field: key });
        testCommand = typeof value === 'string' ? parseCommandLine(value) : value;
        continue;
      }
      if (key in BOARD_OPTIONS) {
        if (typeof value !== 'boolean') throw new DomainError('validation_error', m.srv_work_setting_boolean({ key }), { field: key });
        switches[key as OptionKey] = value;
        continue;
      }
      limits[key] = value;
      if (!(key in BOARD_THRESHOLDS)) throw new DomainError('validation_error', m.srv_work_unknown_setting({ key }), { field: key });
      const { min, max } = BOARD_THRESHOLDS[key as ThresholdKey];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new DomainError('validation_error', m.srv_work_setting_range({ key, min, max }), { field: key, min, max });
      }
    }
    transaction(this.d.db, () => {
      const row = this.requireProject(projectId);
      const settings = JSON.parse(row.settings) as Record<string, unknown>;
      const before = boardThresholds(this.d.db, projectId);
      const next = { ...before, ...(limits as Partial<BoardThresholds>) };
      const overrides: Record<string, number> = {};
      for (const key of KEYS) if (next[key] !== BOARD_THRESHOLDS[key].value) overrides[key] = next[key];
      if (Object.keys(overrides).length) settings[SETTINGS_KEY] = overrides;
      else delete settings[SETTINGS_KEY];
      const optionsBefore = boardOptions(this.d.db, projectId);
      const optionsNext = { ...optionsBefore, ...switches };
      const switched: Record<string, boolean> = {};
      for (const key of OPTION_KEYS) if (optionsNext[key] !== BOARD_OPTIONS[key]) switched[key] = optionsNext[key];
      if (Object.keys(switched).length) settings[OPTIONS_KEY] = switched;
      else delete settings[OPTIONS_KEY];
      const own = testSetting(settings);
      const commandBefore = own.off ? false : own.command;
      const commandNext = testCommand === undefined ? commandBefore : testCommand;
      if (commandNext === null) delete settings[TEST_COMMAND_KEY];
      else settings[TEST_COMMAND_KEY] = commandNext;
      const changes = {
        ...Object.fromEntries(KEYS.filter((k) => before[k] !== next[k]).map((k) => [k, { from: before[k], to: next[k] }])),
        ...Object.fromEntries(OPTION_KEYS.filter((k) => optionsBefore[k] !== optionsNext[k]).map((k) => [k, { from: optionsBefore[k], to: optionsNext[k] }])),
        ...(JSON.stringify(commandBefore) !== JSON.stringify(commandNext) ? { [TEST_COMMAND_KEY]: { from: commandBefore, to: commandNext } } : {}),
      };
      if (!Object.keys(changes).length) return;
      this.d.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), now(), projectId);
      this.d.events.append({ projectId, type: 'project.board_settings_changed', payload: { changes }, actor });
    });
    return this.get(projectId);
  }

  /**
   * Archives done work items that have been done for longer than the project's limit
   * (ContentTrail's AutoArchiveDoneTasksCommand: a "done" status and updated_at before the
   * cutoff), by the rules of WorkItemStore.archiveDone.
   */
  autoArchiveDone(actor = 'system', at = Date.now()): string[] {
    const archived: string[] = [];
    const projects = this.d.db.prepare("SELECT id FROM projects WHERE status = 'active'").all() as Array<{ id: string }>;
    for (const { id: projectId } of projects) {
      const days = boardThreshold(this.d.db, projectId, 'autoArchiveDoneDays');
      const cutoff = new Date(at - days * 86_400_000).toISOString();
      archived.push(...this.d.workItems.archiveDone(projectId, actor, { updatedBefore: cutoff }).archived);
    }
    return archived;
  }

  /** Auto-archive at startup and every hour. */
  start(): void {
    const loop = () => {
      try {
        this.autoArchiveDone();
      } catch (error) {
        console.error('auto-archive failed', error);
      }
    };
    loop();
    this.timer = setInterval(loop, HOUR_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private requireProject(projectId: string): { settings: string; repo_path: string } {
    const row = this.d.db.prepare('SELECT settings, repo_path FROM projects WHERE id = ?').get(projectId) as { settings: string; repo_path: string } | undefined;
    if (!row) throw new DomainError('not_found', m.srv_work_project_not_found(), { projectId });
    return row;
  }
}
