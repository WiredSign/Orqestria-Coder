/**
 * Global runtime settings (table `settings`), allow-listed and validated. Skill folders keep their
 * own key in skills.ts; everything a person may tune at runtime is listed here with its default.
 */
import { isLocale, locales, m } from '@orqestria/i18n';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';

export interface RuntimeSettings {
  /** Global power switch, changed only through RuntimePower. */
  'runtime.enabled': boolean;
  /** A provider is held (not scheduled) while a reported window is at or above this percentage. */
  'quota.holdPercent': number;
  /** Above this percentage, other providers are preferred for new work. */
  'quota.softPercent': number;
  /** Agent CLI processes per provider at the same time, across all projects. */
  'providers.maxConcurrent': number;
  /** Hours between automatic database backups; 0 turns them off. */
  'backups.intervalHours': number;
  /** Backups kept; older ones are deleted. */
  'backups.keep': number;
  /** The machine is busy while its CPU use (20 s average) is at or above this; 100 never limits. */
  'load.cpuPercent': number;
  /** The same for memory use. */
  'load.ramPercent': number;
  /** Agent processes at the same time, across all CLIs, while the machine is busy. */
  'load.maxAgentsWhenBusy': number;
  /** Screenshots of the running app after the tests and before a person decides (preview.ts). */
  'previews.enabled': boolean;
  /** Context7, the documentation MCP server, goes into agent runs while this is on (context7.ts). */
  'context7.enabled': boolean;
  /** Context7 goes into this CLI's runs while the switch above is on. */
  'context7.claude-code': boolean;
  'context7.codex': boolean;
  'context7.antigravity': boolean;
  /** Images, the image-making tool (images/service.ts), goes into agent runs while this is on. */
  'images.enabled': boolean;
  /** PDF Studio renders and delivers documents through run-scoped tools. */
  'documents.enabled': boolean;
  /** Notices of an agent that waits for a quota go to the macOS Notification Center too (notices.ts). */
  'notices.mac': boolean;
  /**
   * The language of those notices: the page's language the last time a page followed the events.
   * Orqestria's own; the settings route takes numbers and switches only, so no person sets it.
   */
  'notices.locale': string;
  /**
   * Set once the default team's engines of an earlier version were brought up to date (defaultTeam.ts), or the
   * team was born with the current ones. Orqestria's own: the settings route refuses it.
   */
  'team.enginesUpgraded': boolean;
  /** Prepare the Agent Hub's ideas in the background; off leaves only the fills an opened agent asks for. */
  'hub.suggestions': boolean;
  /** Orqestria's commits carry its own address, which the Git hosts can link to it (commitIdentity.ts); off uses a local one. */
  'commits.linkAuthor': boolean;
  /**
   * Each run's structural record goes to orqestria.com when it ends (learning/share.ts): counts, costs,
   * verdicts and settings, never code, prompts, names or text. Off until the person turns it on.
   */
  'learning.share': boolean;
  /** The anonymous id those records carry: a UUID learning/share.ts makes once. Orqestria's own: the settings route refuses it. */
  'learning.installationId': string;
  /**
   * The desktop app sends Orqestria's own errors to orqestria.com, which passes them to the developers' error
   * tracker (packages/mac/src/errorReports.ts): scrubbed machine text under the same anonymous id, never the
   * person's work. Asked beside the terms when a licence is activated; off until the person says yes.
   */
  'errors.report': boolean;
  /**
   * A person paused this CLI by hand: no new run starts on it until they resume it. Set only through
   * ProviderMonitor.setPaused, which also wakes the work waiting for it: the settings route refuses it.
   */
  'pause.claude-code': boolean;
  'pause.codex': boolean;
  'pause.antigravity': boolean;
  /** Keeps the computer from sleeping while Remote Control is enabled (remote/service.ts). */
  'remote.preventSleep': boolean;
  /**
   * The person has a subscription for this CLI: marked in the first setup and on the System page. One
   * that is not marked leaves the header's quota strip; nothing else follows from it.
   */
  'subscription.claude-code': boolean;
  'subscription.codex': boolean;
  'subscription.antigravity': boolean;
  /**
   * The installed app keeps the agent CLIs up to date, checked, and puts back a version that breaks a call
   * (cliUpdate/service.ts). Off: it still checks a version change it sees, and never updates.
   */
  'cli.autoUpdate': boolean;
}

/** Settings only the runtime writes: a person's patch (PATCH /api/settings) is refused for these. */
export const INTERNAL_SETTINGS: ReadonlySet<string> = new Set(['runtime.enabled', 'team.enginesUpgraded', 'learning.installationId', 'pause.claude-code', 'pause.codex', 'pause.antigravity']);

export const SETTING_DEFAULTS: RuntimeSettings = {
  'runtime.enabled': true,
  'quota.holdPercent': 95,
  'quota.softPercent': 80,
  'providers.maxConcurrent': 3,
  'backups.intervalHours': 24,
  'backups.keep': 7,
  'load.cpuPercent': 85,
  'load.ramPercent': 90,
  'load.maxAgentsWhenBusy': 1,
  'previews.enabled': true,
  'context7.enabled': true,
  'context7.claude-code': true,
  'context7.codex': true,
  'context7.antigravity': true,
  'images.enabled': true,
  'documents.enabled': true,
  'notices.mac': true,
  'notices.locale': 'en',
  'team.enginesUpgraded': false,
  'hub.suggestions': true,
  'commits.linkAuthor': true,
  'learning.share': false,
  'learning.installationId': '',
  'errors.report': false,
  'pause.claude-code': false,
  'pause.codex': false,
  'pause.antigravity': false,
  'remote.preventSleep': false,
  'subscription.claude-code': true,
  'subscription.codex': true,
  'subscription.antigravity': true,
  'cli.autoUpdate': true,
};

type NumberSetting = { [K in keyof RuntimeSettings]: RuntimeSettings[K] extends number ? K : never }[keyof RuntimeSettings];

const LIMITS: Record<NumberSetting, [number, number]> = {
  'quota.holdPercent': [50, 100],
  'quota.softPercent': [10, 100],
  'providers.maxConcurrent': [1, 20],
  'backups.intervalHours': [0, 24 * 30],
  'backups.keep': [1, 100],
  'load.cpuPercent': [10, 100],
  'load.ramPercent': [10, 100],
  'load.maxAgentsWhenBusy': [1, 20],
};

export class SettingsStore {
  private readonly db: Db;
  private readonly events: EventStore;

  constructor(db: Db, events: EventStore) {
    this.db = db;
    this.events = events;
  }

  get<K extends keyof RuntimeSettings>(key: K): RuntimeSettings[K] {
    return this.saved(key) ?? SETTING_DEFAULTS[key];
  }

  /** The value saved for `key`, or null while it has its default. */
  saved<K extends keyof RuntimeSettings>(key: K): RuntimeSettings[K] | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    const value = JSON.parse(row.value) as unknown;
    return typeof value === typeof SETTING_DEFAULTS[key] ? value as RuntimeSettings[K] : null;
  }

  all(): RuntimeSettings {
    const out = { ...SETTING_DEFAULTS };
    for (const key of Object.keys(SETTING_DEFAULTS) as Array<keyof RuntimeSettings>) (out as Record<string, unknown>)[key] = this.get(key);
    return out;
  }

  update(patch: Partial<Record<string, unknown>>, actor: string): RuntimeSettings {
    const next = { ...this.all() };
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in SETTING_DEFAULTS)) throw new DomainError('validation_error', m.srv_core_setting_unknown({ key }));
      if (typeof SETTING_DEFAULTS[key as keyof RuntimeSettings] === 'boolean') {
        if (typeof value !== 'boolean') throw new DomainError('validation_error', m.srv_core_setting_boolean({ key }));
        (next as Record<string, unknown>)[key] = value;
        continue;
      }
      if (typeof SETTING_DEFAULTS[key as keyof RuntimeSettings] === 'string') {
        if (key === 'learning.installationId') {
          // Orqestria's own (INTERNAL_SETTINGS): learning/share.ts writes it once; a person's patch never gets here.
          if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw new TypeError('learning.installationId is a UUID'); // i18n-ignore: a programming error
        } else if (!isLocale(value)) {
          // notices.locale, the one text setting a page sets: a language Orqestria speaks.
          throw new DomainError('validation_error', m.srv_core_setting_locale({ key, locales: locales.join(', ') }));
        }
        (next as Record<string, unknown>)[key] = value;
        continue;
      }
      const [min, max] = LIMITS[key as NumberSetting];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new DomainError('validation_error', m.srv_core_setting_range({ key, min, max }));
      }
      (next as Record<string, unknown>)[key] = value;
    }
    if (next['quota.softPercent'] > next['quota.holdPercent']) throw new DomainError('validation_error', m.srv_core_setting_quota_order());
    transaction(this.db, () => {
      for (const [key, value] of Object.entries(patch)) {
        this.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
          .run(key, JSON.stringify(value), now());
      }
      this.events.append({ projectId: null, type: 'settings.changed', payload: { changes: patch }, actor });
    });
    return this.all();
  }
}
