/**
 * Built-in Context7: a documentation MCP server that goes into every agent run (team agents and
 * Cortex) on the CLIs the person ticks. This service keeps what the person decides and what Orqestria
 * itself remembers about it; the runs read it (mcp.ts) and the Antigravity setup builds on it.
 *
 * - The person's choices are booleans in the settings store: `context7.enabled` (the switch) and one
 *   `context7.<cli>` per CLI. All four are on by default.
 * - The optional API key lives only in the SecretStore. The table `context7_state` holds its
 *   reference (`apiKeyRef`), never the key, and neither does an event, a view or a log line.
 * - `context7.changed` says what the person chose and whether a key is set, nothing else.
 *
 * Antigravity takes no MCP server per run, and a headless `agy` run ends at an MCP call that has no
 * grant. So while Context7 is on for it, Orqestria makes sure agy has a `context7` server and the
 * grants for its two tools, and takes back exactly what it added once it is off (syncAntigravity):
 *
 * - On: a fresh `agy mcp list` first. The person's own `context7` is used as it is: when it is
 *   switched off there, nothing is written (`switched_off`). Then the two grants, through the same
 *   AgyGrantWriter as the installs; only the rules it actually appended are Orqestria's
 *   (`agyGrants`). Then, when agy has no `context7`, `agy mcp add [--header "Authorization: Bearer
 *   <key>"] context7 <url>` (`agyAddedByOrqestria`, with the reference of the key it was added with,
 *   `agyKeyRef`). The grants come first, so a settings file that cannot be read stops everything
 *   before agy changes, and agy never has a server of Orqestria's without its grants.
 * - A new or removed key, while the server is Orqestria's: removed and added again with the key as
 *   it is now. In the person's own server a key changes nothing.
 * - Off: the recorded rules come out, then `agy mcp remove context7`, only when Orqestria added it
 *   (with no agy on the PATH that waits, as `not_installed`, until agy is back).
 * - Every sync runs in McpInstallService's queue, so it overlaps no install, remove or other sync,
 *   and works for the settings as they are when its turn comes, and again when they changed while it
 *   ran. What it came to is kept (`agyState`, and `agyError`, the reason) and nothing it meets is thrown.
 * - A reason is kept as a message, not as text: which message and what goes into it (`AgyError`), with
 *   what agy itself said, key masked, as it said it. view() renders it when somebody looks, in the
 *   language of that request, so a failure of the sync at the server's start (which has no request)
 *   does not stay English on a Hungarian tile. A reason an older version kept as plain text is shown
 *   as it is.
 * - Antigravity not being installed (no `agy` on the PATH: the same probe the health check and the
 *   setup page use) is not a failure: the state is `not_installed`, with no reason and no log line.
 *   Every CLI is ticked by default, so people without agy would otherwise see a failure for good.
 */
import { m, type LocalizedString } from '@orqestria/i18n';
import { adapters, addArgs, listMcp, removeArgs, type McpServerInfo, type ProviderId } from '@orqestria/providers';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { AgyGrants, CliOutcome, McpInstallService } from './mcpInstall.ts';
import type { ProviderHealthService } from './providerHealth.ts';
import { PROVIDERS } from './providerMonitor.ts';
import type { SecretStore } from './secrets.ts';
import type { SettingsStore } from './settings.ts';

/** Context7's remote MCP server (streamable HTTP). */
export const CONTEXT7_URL = 'https://mcp.context7.com/mcp';
/** The server's name in every CLI. */
export const CONTEXT7_NAME = 'context7';
/** Its two tools, both marked read-only by the server. */
export const CONTEXT7_TOOLS = ['resolve-library-id', 'query-docs'] as const;
/** The line the MCP block of a prompt carries while Context7 is on for the run. */
export const CONTEXT7_PROMPT_LINE = 'Context7: before every library or API decision, even when you are confident, resolve the library and fetch its current docs; the shared execution policy says what else to check and record. For other library or API questions, look up the current docs here whenever you are unsure.';

/** The longest API key accepted. */
const MAX_KEY_LENGTH = 500;
/** Visible ASCII, no space: a key goes into an HTTP header (fetch refuses anything above 0xFF) and a process environment. */
const KEY_CHARACTERS = /^[\x21-\x7e]+$/;

// The rows of context7_state. None of them holds the key.
const KEY_REF = 'apiKeyRef';
/** 'true' while agy's `context7` is the one Orqestria added; 'false' once it took it back. */
const AGY_ADDED = 'agyAddedByOrqestria';
/** The `apiKeyRef` the server was added with ('' for none), so a new or removed key is noticed. */
const AGY_KEY_REF = 'agyKeyRef';
/** The grant rules Orqestria wrote (a JSON list), and only those. */
const AGY_GRANTS = 'agyGrants';
/** What the last sync came to: off, ready, switched_off or failed. */
const AGY_STATE = 'agyState';
/** Why the last sync failed: a message and what goes into it (AgyError, as JSON), or the sentence itself in a database an older version wrote. */
const AGY_ERROR = 'agyError';

/** A product name, the same in every language. */
const AGY = 'Antigravity'; // i18n-ignore: a product name
/** The rules that let a headless agy run call Context7's two tools. */
const AGY_RULES: readonly string[] = CONTEXT7_TOOLS.map((tool) => `mcp(${CONTEXT7_NAME}/${tool})`);
/** A sync goes round again when the settings changed while it ran; at most this often. */
const MAX_ROUNDS = 3;

type AgyState = Context7View['antigravity']['state'];
/**
 * Why a sync failed, as it is kept: the message and what goes into it, not its text. `add_failed` and
 * `remove_failed` carry what agy came to (`AgyReason`); the others take nothing but the CLI's name.
 * The Images setup in Antigravity (images/agy.ts) keeps its failures the same way.
 */
export type AgyError =
  | { id: 'listing_failed' | 'timeout_unknown' | 'grants_malformed' | 'grants_io' | 'unexpected' }
  | { id: 'add_failed' | 'remove_failed'; reason: AgyReason };
/** What agy came to inside such a message: its own words (`said`, kept as they are), or a wording of Orqestria's that is translated. */
export type AgyReason = { kind: 'said'; text: string } | { kind: 'timeout' } | { kind: 'silent' };
/** The three reasons that name the server being set up, each in the words of its own setup. */
export interface AgyTexts {
  unexpected: () => LocalizedString;
  addFailed: (reason: string) => LocalizedString;
  removeFailed: (reason: string) => LocalizedString;
}
const CONTEXT7_AGY_TEXTS: AgyTexts = {
  unexpected: () => m.srv_mcp_context7_agy_unexpected(),
  addFailed: (reason) => m.srv_mcp_context7_agy_add_failed({ reason }),
  removeFailed: (reason) => m.srv_mcp_context7_agy_remove_failed({ reason }),
};
/** What one round of a sync came to. */
type Outcome = { state: Exclude<AgyState, 'pending' | 'failed'> } | { state: 'failed'; error: AgyError };
/** What a round works for: the switch and tick, and the key agy should have (read once, with its reference). */
interface Wanted {
  active: boolean;
  key: string | null;
  keyRef: string;
}

const failed = (error: AgyError): Outcome => ({ state: 'failed', error });
/** The grant writer refuses with a DomainError (a file that is not JSON, or cannot be read or written); anything else is the file's I/O. */
export const grantsError = (error: unknown): AgyError => ({ id: error instanceof DomainError && error.details?.problem === 'malformed' ? 'grants_malformed' : 'grants_io' });
/** What a CLI command that failed came to, kept without the wording Orqestria translates. */
export const reasonOfCli = (outcome: Extract<CliOutcome, { ok: false }>): AgyReason =>
  outcome.timedOut === true ? { kind: 'timeout' } : outcome.said === true ? { kind: 'said', text: outcome.reason } : { kind: 'silent' };
const AGY_ERROR_IDS: readonly string[] = ['listing_failed', 'timeout_unknown', 'grants_malformed', 'grants_io', 'unexpected', 'add_failed', 'remove_failed'];

/** A kept reason, or null when the text is not one (an older version kept the sentence itself). */
export function parseAgyError(text: string): AgyError | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { id, reason } = value as { id?: unknown; reason?: unknown };
  if (typeof id !== 'string' || !AGY_ERROR_IDS.includes(id)) return null;
  if (id !== 'add_failed' && id !== 'remove_failed') return { id } as AgyError;
  if (typeof reason !== 'object' || reason === null) return null;
  const { kind, text: said } = reason as { kind?: unknown; text?: unknown };
  if (kind === 'timeout' || kind === 'silent') return { id, reason: { kind } };
  return kind === 'said' && typeof said === 'string' ? { id, reason: { kind, text: said } } : null;
}

/** The text of a kept reason, in the language of the request being handled, with `texts` for the ones that name the server. */
export function agyErrorText(error: AgyError, texts: AgyTexts): string {
  switch (error.id) {
    case 'listing_failed': return String(m.srv_mcp_install_listing_failed({ cli: AGY }));
    case 'timeout_unknown': return String(m.srv_mcp_install_timeout_unknown({ cli: AGY }));
    case 'grants_malformed': return String(m.srv_mcp_grants_malformed());
    case 'grants_io': return String(m.srv_mcp_grants_io());
    case 'unexpected': return String(texts.unexpected());
    case 'add_failed': return String(texts.addFailed(agyReasonText(error.reason)));
    case 'remove_failed': return String(texts.removeFailed(agyReasonText(error.reason)));
  }
}

function agyReasonText(reason: AgyReason): string {
  if (reason.kind === 'said') return reason.text;
  return String(reason.kind === 'timeout' ? m.srv_mcp_install_timeout({ cli: AGY }) : m.srv_mcp_install_failed_silent({ cli: AGY }));
}

export interface Context7View {
  /** The switch. */
  enabled: boolean;
  /** The CLIs it is ticked for; they count only while the switch is on. */
  providers: Record<ProviderId, boolean>;
  hasApiKey: boolean;
  /**
   * `not_installed`: there is no `agy` on this machine, which is not a failure. `error` is there for
   * `failed` only, in the language of the request.
   */
  antigravity: { state: 'off' | 'pending' | 'ready' | 'switched_off' | 'not_installed' | 'failed'; error?: string };
}

export interface Context7Update {
  enabled?: boolean;
  providers?: Partial<Record<ProviderId, boolean>>;
  /** Write-only. A string sets or replaces the key; null removes it. */
  apiKey?: string | null;
}

export interface Context7Deps {
  db: Db;
  events: EventStore;
  settings: SettingsStore;
  secrets: SecretStore;
  agy: Context7AgyDeps;
}

/** What the Antigravity setup works with: the same queue, CLI runner and grant writer as the installs. */
export interface Context7AgyDeps {
  /** McpInstallService: its queue, and its CLI runner (30 s, output cleaned up). */
  install: Pick<McpInstallService, 'exclusive' | 'cli'>;
  /** The writer of Antigravity's permission rules, the one the installs use. */
  grants: AgyGrants;
  /** Where agy runs: Orqestria's data folder, as for an install that belongs to no project. */
  dataDir: string;
  /** Whether agy is installed. */
  providers: Pick<ProviderHealthService, 'get'>;
  /** Lists agy's servers (tests replace it). */
  list?: typeof listMcp;
}

const providerSetting = (provider: ProviderId): `context7.${ProviderId}` => `context7.${provider}`;

export class Context7Service {
  private readonly d: Context7Deps;

  constructor(d: Context7Deps) {
    this.d = d;
  }

  view(): Context7View {
    return {
      enabled: this.d.settings.get('context7.enabled'),
      providers: this.providerChoices(),
      hasApiKey: this.apiKey() !== null,
      antigravity: this.antigravity(),
    };
  }

  /**
   * Changes the person's choices. It touches no CLI: when this changed what Antigravity should have
   * (the switch, Antigravity's tick or the key), `needsAntigravitySync()` says so afterwards, and the
   * caller then awaits `syncAntigravity`.
   */
  update(input: Context7Update, actor: string): Context7View {
    const settings = this.settingsPatch(input);
    const key = input.apiKey === undefined || input.apiKey === null ? input.apiKey : this.checkedKey(input.apiKey);
    if (Object.keys(settings).length === 0 && key === undefined) return this.view();

    const previousRef = this.state(KEY_REF);
    let newRef: string | undefined;
    try {
      transaction(this.d.db, () => {
        // First, so a value it refuses leaves nothing behind (not even a secret file).
        if (Object.keys(settings).length > 0) this.d.settings.update(settings, actor);
        if (typeof key === 'string') {
          newRef = this.d.secrets.put(key);
          this.setState(KEY_REF, newRef);
        } else if (key === null) {
          this.deleteState(KEY_REF);
        }
        this.d.events.append({
          projectId: null,
          type: 'context7.changed',
          payload: { enabled: this.d.settings.get('context7.enabled'), providers: this.providerChoices(), hasApiKey: this.state(KEY_REF) !== null },
          actor,
        });
      });
    } catch (error) {
      this.d.secrets.delete(newRef);
      throw error;
    }
    // Only after the new reference is committed, so a failed update never loses the key it had.
    if (key !== undefined && previousRef) this.d.secrets.delete(previousRef);
    return this.view();
  }

  /**
   * Whether what Orqestria set up in Antigravity is not what the settings ask for: while it is on
   * there, anything but `ready` with the key agy was given (so also `not_installed`, which is looked at
   * again at every start: agy may have been installed since); while it is off, anything Orqestria still
   * has there (a rule, its server) or a state other than off. The route asks after an update, the
   * server at its start; another CLI's tick never makes it true.
   */
  needsAntigravitySync(): boolean {
    if (this.activeFor('antigravity')) return this.state(AGY_STATE) !== 'ready' || !this.keyInStep();
    return this.state(AGY_ADDED) === 'true' || this.recordedGrants().length > 0 || (this.state(AGY_STATE) ?? 'off') !== 'off';
  }

  /**
   * Sets Context7 up in Antigravity, or takes back what Orqestria added there, for the settings as they
   * are when its turn in McpInstallService's queue comes (see the top of this file). Never throws: what
   * it came to is the state it returns, and what view() shows from then on.
   */
  async syncAntigravity(actor: string): Promise<Context7View['antigravity']> {
    try {
      await this.d.agy.install.exclusive(async () => {
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const wanted = this.wanted();
          let outcome: Outcome;
          try {
            outcome = wanted.active ? await this.setUp(wanted) : await this.takeDown(wanted);
          } catch {
            outcome = failed({ id: 'unexpected' });
          }
          this.settle(outcome, actor);
          const after = this.wanted();
          // Settings changed while it ran: once more, for them.
          if (after.active === wanted.active && (!after.active || after.keyRef === wanted.keyRef)) break;
        }
      });
      // After the queue, in the context of the caller: a reason is rendered in the language of the request that waited, not of whoever queued the task.
      // Inside the try, since reading it is the database too.
      return this.antigravity();
    } catch {
      // The database itself failed: nothing could be kept, or read back, so it is only said.
      return { state: 'failed', error: String(m.srv_mcp_context7_agy_unexpected()) };
    }
  }

  /** Whether Context7 goes into this provider's runs now: the switch is on and the CLI is ticked. */
  activeFor(provider: ProviderId): boolean {
    return this.d.settings.get('context7.enabled') && this.d.settings.get(providerSetting(provider));
  }

  /** The key for a run, or null. It is never logged, stored in the database or put in an event. */
  apiKey(): string | null {
    return this.d.secrets.get(this.state(KEY_REF));
  }

  /** The Antigravity line of the view: a failure as it was kept, else what the settings and the last sync say. */
  private antigravity(): Context7View['antigravity'] {
    const stored = this.state(AGY_STATE);
    if (stored === 'failed') return { state: 'failed', error: this.shownError() };
    if (!this.activeFor('antigravity')) return { state: 'off' };
    if (stored === 'switched_off') return { state: 'switched_off' };
    if (stored === 'not_installed') return { state: 'not_installed' };
    if (stored === 'ready' && this.keyInStep()) return { state: 'ready' };
    return { state: 'pending' };
  }

  /** The kept reason of a failure, in the language of the request being handled; an older plain-text one as it is. */
  private shownError(): string {
    const kept = this.state(AGY_ERROR);
    if (kept === null) return agyErrorText({ id: 'unexpected' }, CONTEXT7_AGY_TEXTS);
    const error = parseAgyError(kept);
    return error === null ? kept : agyErrorText(error, CONTEXT7_AGY_TEXTS);
  }

  /** The reference of the key a run would get now; '' for none (a reference whose secret is gone counts as none). */
  private keyRef(): string {
    return this.apiKey() === null ? '' : (this.state(KEY_REF) ?? '');
  }

  /** What a round works for. The key is read here and nowhere else in the round, so what is added and what is recorded are the same key. */
  private wanted(): Wanted {
    const key = this.apiKey();
    return { active: this.activeFor('antigravity'), key, keyRef: key === null ? '' : (this.state(KEY_REF) ?? '') };
  }

  /** Whether agy has the key as it is now: always for the person's own server, in which a key changes nothing. */
  private keyInStep(): boolean {
    return this.state(AGY_ADDED) !== 'true' || (this.state(AGY_KEY_REF) ?? '') === this.keyRef();
  }

  /** On: a fresh list, the person's switched-off server left alone, the grants, then the server when agy lacks it (or has Orqestria's with another key). */
  private async setUp(wanted: Wanted): Promise<Outcome> {
    // The binary is not on the PATH: the probe says so (the list's error could be anything), and that is no failure.
    if (!(await this.agyInstalled())) return { state: 'not_installed' };
    const listed = await this.agyServers();
    if (listed === null) return failed({ id: 'listing_failed' });
    let present = listed.find((server) => server.name === CONTEXT7_NAME);
    if (present?.status === 'off') return { state: 'switched_off' };

    try {
      this.grant();
    } catch (error) {
      return failed(grantsError(error));
    }

    const key = wanted.key;
    if (present && this.state(AGY_ADDED) === 'true' && (this.state(AGY_KEY_REF) ?? '') !== wanted.keyRef) {
      // Orqestria's server with another key (or none): out, then in again with this one.
      const removed = await this.agy(removeArgs('antigravity', CONTEXT7_NAME), key);
      if (!removed.ok) return failed({ id: 'remove_failed', reason: reasonOfCli(removed) });
      this.forgetServer();
      present = undefined;
    }
    if (!present) {
      const headers = key === null ? [] : [{ name: 'Authorization', value: `Bearer ${key}` }]; // i18n-ignore: an HTTP header
      const added = await this.agy(addArgs('antigravity', { name: CONTEXT7_NAME, kind: 'remote', url: CONTEXT7_URL, headers }), key);
      if (!added.ok) {
        if (added.timedOut !== true) return failed({ id: 'add_failed', reason: reasonOfCli(added) });
        // Out of time, but perhaps after agy wrote it: the list says.
        const after = await this.agyServers();
        if (after === null) {
          // Nobody can say. Counted as Orqestria's, so switching off takes it back if it is there.
          this.recordServer(wanted.keyRef);
          return failed({ id: 'timeout_unknown' });
        }
        if (!after.some((server) => server.name === CONTEXT7_NAME)) return failed({ id: 'add_failed', reason: reasonOfCli(added) });
      }
      this.recordServer(wanted.keyRef);
    }
    return { state: 'ready' };
  }

  /**
   * Writes the grant rules agy lacks, and keeps the ones it wrote with those it kept before. A rule
   * written but not recorded would be taken for the person's, so it is taken out again.
   */
  private grant(): void {
    const written = this.d.agy.grants.add([...AGY_RULES]);
    if (written.length === 0) return;
    try {
      this.setState(AGY_GRANTS, JSON.stringify([...new Set([...this.recordedGrants(), ...written])]));
    } catch (error) {
      try {
        this.d.agy.grants.remove(written);
      } catch {
        // They stay in the file as the person's own.
      }
      throw error;
    }
  }

  /**
   * Off: the recorded rules out, then Orqestria's server. A file that cannot be changed stops it before
   * agy changes. With no agy on the PATH the server cannot be taken out now, which is no failure either
   * (`not_installed`): it stays recorded as Orqestria's, so a later sync takes it out once agy is back.
   */
  private async takeDown(wanted: Wanted): Promise<Outcome> {
    const recorded = this.recordedGrants();
    if (recorded.length > 0) {
      try {
        this.d.agy.grants.remove(recorded);
      } catch (error) {
        return failed(grantsError(error));
      }
      this.deleteState(AGY_GRANTS);
    }
    if (this.state(AGY_ADDED) === 'true') {
      if (!(await this.agyInstalled())) return { state: 'not_installed' };
      const removed = await this.agy(removeArgs('antigravity', CONTEXT7_NAME), wanted.key);
      if (!removed.ok) {
        // agy said no: when it no longer lists the server, the person removed it by hand. A timeout proves nothing.
        const listed = removed.answered === true ? await this.agyServers() : null;
        if (listed === null || listed.some((server) => server.name === CONTEXT7_NAME)) {
          return failed({ id: 'remove_failed', reason: reasonOfCli(removed) });
        }
      }
      this.forgetServer();
    }
    return { state: 'off' };
  }

  /** Whether there is an `agy` on the PATH, as the health probe says (an entry missing from its answer counts as not installed). */
  private async agyInstalled(): Promise<boolean> {
    const health = (await this.d.agy.providers.get()).find((h) => h.provider === 'antigravity');
    return health?.installed === true;
  }

  /** Runs one agy command in the data folder; whatever agy says has the key masked, also as a header. */
  private agy(args: string[], key: string | null) {
    const secrets = key === null ? [] : [`Authorization: Bearer ${key}`, `Bearer ${key}`, key]; // i18n-ignore: what agy may repeat
    return this.d.agy.install.cli('antigravity', args, this.d.agy.dataDir, secrets);
  }

  /** agy's servers now, or null when it could not say (an error, even a partial list: the name could be in the part it missed). */
  private async agyServers(): Promise<McpServerInfo[] | null> {
    try {
      const listing = await (this.d.agy.list ?? listMcp)(adapters.antigravity, this.d.agy.dataDir);
      return listing.error !== undefined ? null : listing.servers;
    } catch {
      return null;
    }
  }

  private recordServer(keyRef: string): void {
    transaction(this.d.db, () => {
      this.setState(AGY_ADDED, 'true');
      this.setState(AGY_KEY_REF, keyRef);
    });
  }

  private forgetServer(): void {
    transaction(this.d.db, () => {
      this.setState(AGY_ADDED, 'false');
      this.deleteState(AGY_KEY_REF);
    });
  }

  private recordedGrants(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.state(AGY_GRANTS) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((rule): rule is string => typeof rule === 'string') : [];
    } catch {
      return [];
    }
  }

  /** Keeps what a round came to, and says so in an event (the state only: no rule, reason or key). */
  private settle(outcome: Outcome, actor: string): void {
    transaction(this.d.db, () => {
      this.setState(AGY_STATE, outcome.state);
      if (outcome.state === 'failed') this.setState(AGY_ERROR, JSON.stringify(outcome.error));
      else this.deleteState(AGY_ERROR);
      this.d.events.append({ projectId: null, type: 'context7.antigravity', payload: { state: outcome.state }, actor });
    });
  }

  private providerChoices(): Record<ProviderId, boolean> {
    return Object.fromEntries(PROVIDERS.map((provider) => [provider, this.d.settings.get(providerSetting(provider))])) as Record<ProviderId, boolean>;
  }

  /** The settings the update changes, with every name and type checked before anything is written. */
  private settingsPatch(input: Context7Update): Record<string, boolean> {
    const patch: Record<string, boolean> = {};
    if (input.enabled !== undefined) patch['context7.enabled'] = this.checkedFlag('context7.enabled', input.enabled);
    for (const [provider, on] of Object.entries(input.providers ?? {})) {
      if (!PROVIDERS.includes(provider as ProviderId)) throw new DomainError('validation_error', m.srv_mcp_no_such_cli());
      if (on !== undefined) patch[providerSetting(provider as ProviderId)] = this.checkedFlag(providerSetting(provider as ProviderId), on);
    }
    return patch;
  }

  private checkedFlag(key: string, value: unknown): boolean {
    if (typeof value !== 'boolean') throw new DomainError('validation_error', m.srv_core_setting_boolean({ key }));
    return value;
  }

  /** The key as it is stored: without the spaces around it and without a "Bearer " the header adds itself. */
  private checkedKey(value: unknown): string {
    if (typeof value !== 'string') throw new DomainError('validation_error', m.srv_mcp_context7_key_invalid());
    const key = value.trim().replace(/^bearer\s+/i, '').trim();
    if (!KEY_CHARACTERS.test(key)) throw new DomainError('validation_error', m.srv_mcp_context7_key_invalid());
    if (key.length > MAX_KEY_LENGTH) throw new DomainError('validation_error', m.srv_mcp_context7_key_too_long({ max: MAX_KEY_LENGTH }));
    return key;
  }

  private state(key: string): string | null {
    const row = this.d.db.prepare('SELECT value FROM context7_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.d.db.prepare('INSERT INTO context7_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value, now());
  }

  private deleteState(key: string): void {
    this.d.db.prepare('DELETE FROM context7_state WHERE key = ?').run(key);
  }
}
