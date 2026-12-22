/**
 * Images in Antigravity. agy takes no MCP server per run, only the servers of its own config, and a
 * headless agy run ends at an MCP call it has no grant for. So while Images is on, Orqestria makes sure
 * agy has a stdio server `orqestria_images` that starts this Orqestria's bridge (agyBridge.ts), and the
 * grants of its two tools; a run that gets the tool then hands the bridge its token in agy's environment
 * (McpService). Once Images is off, it takes back exactly what it added. It works as Context7's setup in
 * Antigravity does (context7.ts), in the same queue, with the same CLI runner and grant writer, and keeps
 * what it did in `images_state`:
 *
 * - On: a fresh `agy mcp list` first. A server of that name whose entry in agy's config starts no
 *   Orqestria bridge is the person's own: it is left alone, nothing is written, and agy runs do not get
 *   the tool (`name_taken`). Another Orqestria's bridge (one this database did not record: a scratch
 *   server's, another checkout's) is taken over, with the rules it came with, only by the person's own
 *   Orqestria (`primary`); any other leaves it to that Orqestria (`other_orqestria`), and forgets its own
 *   record when that bridge took the place of its own. Orqestria's own, switched off there by the person,
 *   stays off (`switched_off`).
 *   Then the two grants (only the rules it appended are Orqestria's, `agyGrants`), then `agy mcp add
 *   orqestria_images -- <node> <bridge>` when agy lacks it (`agyAddedByOrqestria`, with the command it was
 *   added with, `agyCommand`). When that command is not this Orqestria's (it runs from another checkout
 *   now, or on another node), the server is removed and added again. The grants come first, so a settings
 *   file that cannot be read stops everything before agy changes, and agy never has the server without its
 *   grants.
 * - Off: the recorded rules come out, then `agy mcp remove orqestria_images`, only when Orqestria added it
 *   and agy's config still starts that bridge: never a server that took its place.
 * - `ready` holds only while agy's config starts this Orqestria's bridge as it was added, so a bridge
 *   removed or replaced since is noticed by the next start or a look at the tile, and no run is given a
 *   tool agy would not start (McpService asks `ready` for every Antigravity run).
 * - What a sync came to is kept (`agyState`, and `agyError`, the reason as a message rendered when somebody
 *   looks), and nothing it meets is thrown. No agy on the PATH is `not_installed`, which is no failure.
 *
 * Only the server's start (syncImagesAtStart, from Orqestria's own data folder) and a click on the switch
 * sync: a test runtime or a branch never writes into the person's real agy config unasked.
 */
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { adapters, addArgs, antigravityGrants, listMcp, removeArgs, type McpServerInfo } from '@orqestria/providers';
import { agyErrorText, grantsError, parseAgyError, reasonOfCli, type AgyError, type AgyTexts } from '../context7.ts';
import { unaskedSyncAllowed, type Context7StartupRuntime } from '../context7Startup.ts';
import { now, transaction, type Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import { layout } from '../layout.ts';
import type { AgyGrants, CliOutcome, McpInstallService } from '../mcpInstall.ts';
import type { ProviderHealthService } from '../providerHealth.ts';
import type { SettingsStore } from '../settings.ts';
import { imageToolNames } from './tools.ts';
import { IMAGES_NAME, type ImageService } from './service.ts';

/** How the end of an Orqestria bridge's path reads: from any checkout, or from a release's bundle (layout.ts). */
const BRIDGE_TAILS = ['/packages/server/src/images/agyBridge.ts', '/runtime/agy-bridge.mjs'];
/** A node binary, as an Orqestria bridge is started with (process.execPath). */
const NODE_PROGRAM = /^node(js)?(\.exe)?$/i;

/** What agy starts for the image tool: the node that runs this Orqestria, with its bridge (layout.ts). */
export function bridgeCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [layout.agyBridge] };
}

/** Whether a file is an Orqestria image bridge, from a checkout or a release, on any system. */
export function isOrqestriaBridgeFile(file: string): boolean {
  const path = file.replaceAll('\\', '/');
  return BRIDGE_TAILS.some((tail) => path.endsWith(tail));
}

/** Images in Antigravity, as the tile shows it. `error` is there for `failed` only, in the language of the request. */
export interface ImagesAgyView {
  state: 'off' | 'pending' | 'ready' | 'switched_off' | 'name_taken' | 'other_orqestria' | 'not_installed' | 'failed';
  error?: string;
}

export interface ImagesAntigravityDeps {
  db: Db;
  events: EventStore;
  settings: SettingsStore;
  /** McpInstallService: its queue, and its CLI runner (30 s, output cleaned up). */
  install: Pick<McpInstallService, 'exclusive' | 'cli'>;
  /** The writer of Antigravity's permission rules, the one the installs and Context7 use. */
  grants: AgyGrants;
  /** Where agy runs: Orqestria's data folder, as for an install that belongs to no project. */
  dataDir: string;
  /** The person's home, where agy keeps its servers (`.gemini/config/mcp_config.json`). */
  home: string;
  /** Whether agy is installed. */
  providers: Pick<ProviderHealthService, 'get'>;
  /** Lists agy's servers (tests replace it). */
  list?: typeof listMcp;
  /**
   * Whether this is the person's own Orqestria (its default data folder, agents on the real CLIs:
   * unaskedSyncAllowed), the only one that takes over a bridge another Orqestria added to agy.
   */
  primary: boolean;
}

// The rows of images_state.
/** 'true' while agy's `orqestria_images` is the one Orqestria added; 'false' once it took it back. */
const AGY_ADDED = 'agyAddedByOrqestria';
/** The command it was added with (a JSON list: the program, then its arguments). */
const AGY_COMMAND = 'agyCommand';
/** The grant rules Orqestria wrote (a JSON list), and only those. */
const AGY_GRANTS = 'agyGrants';
/** What the last sync came to: off, ready, switched_off, name_taken, other_orqestria, not_installed or failed. */
const AGY_STATE = 'agyState';
/** Why the last sync failed: a message and what goes into it (AgyError, as JSON). */
const AGY_ERROR = 'agyError';

/** The rules that let a headless agy run call the two tools (a run that may write has both). */
const ruleOf = (tool: string): string => `mcp(${IMAGES_NAME}/${tool})`;
const agyRules = (): string[] => imageToolNames('workspace_write').map(ruleOf);
/** A sync goes round again when the switch changed while it ran; at most this often. */
const MAX_ROUNDS = 3;
const IMAGES_AGY_TEXTS: AgyTexts = {
  unexpected: () => m.srv_mcp_images_agy_unexpected(),
  addFailed: (reason) => m.srv_mcp_images_agy_add_failed({ reason }),
  removeFailed: (reason) => m.srv_mcp_images_agy_remove_failed({ reason }),
};

type Outcome = { state: Exclude<ImagesAgyView['state'], 'pending' | 'failed'> } | { state: 'failed'; error: AgyError };
const failed = (error: AgyError): Outcome => ({ state: 'failed', error });

/** The bridge's command as it is kept, so another one is noticed. */
const commandText = (): string => {
  const { command, args } = bridgeCommand();
  return JSON.stringify([command, ...args]);
};

export class ImagesAntigravity {
  private readonly d: ImagesAntigravityDeps;

  constructor(d: ImagesAntigravityDeps) {
    this.d = d;
  }

  /**
   * A failure as it was kept, else what the switch and the last sync say. `ready` only while agy's own config
   * still starts this Orqestria's bridge as it was added: one removed, replaced or added from another checkout
   * since is `pending`, so the next start or a look at the tile sets it up again.
   */
  view(): ImagesAgyView {
    const stored = this.state(AGY_STATE);
    if (stored === 'failed') return { state: 'failed', error: this.shownError() };
    if (!this.enabled()) return { state: 'off' };
    if (stored === 'switched_off' || stored === 'name_taken' || stored === 'other_orqestria' || stored === 'not_installed') return { state: stored };
    return stored === 'ready' && this.inStep() ? { state: 'ready' } : { state: 'pending' };
  }

  /** Whether agy starts this Orqestria's bridge, with the grants it wrote, as the last sync left it (the switch on). */
  ready(): boolean {
    return this.view().state === 'ready';
  }

  /**
   * Whether what is in agy is not what the switch asks for: while it is on, anything but `ready` with this
   * Orqestria's bridge in agy's config (so also `not_installed`, `name_taken` and `other_orqestria`, looked at
   * again at every start); while it is off, anything Orqestria still has there, or a state other than off.
   */
  needsSync(): boolean {
    if (this.enabled()) return this.state(AGY_STATE) !== 'ready' || !this.inStep();
    return this.state(AGY_ADDED) === 'true' || this.recordedGrants().length > 0 || (this.state(AGY_STATE) ?? 'off') !== 'off';
  }

  /**
   * Sets the bridge up in agy, or takes back what Orqestria added there, for the switch as it is when its
   * turn in McpInstallService's queue comes. Never throws: what it came to is the state it returns.
   */
  async sync(actor: string): Promise<ImagesAgyView> {
    try {
      await this.d.install.exclusive(async () => {
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const on = this.enabled();
          let outcome: Outcome;
          try {
            outcome = on ? await this.setUp() : await this.takeDown();
          } catch {
            outcome = failed({ id: 'unexpected' });
          }
          this.settle(outcome, actor);
          // Switched while it ran: once more, for the switch as it is now.
          if (this.enabled() === on) break;
        }
      });
      // In the context of the caller: a reason is rendered in the language of the request that waited.
      return this.view();
    } catch {
      // The database itself failed: nothing could be kept, or read back, so it is only said.
      return { state: 'failed', error: String(m.srv_mcp_images_agy_unexpected()) };
    }
  }

  private enabled(): boolean {
    return this.d.settings.get('images.enabled');
  }

  /** Whether Orqestria added the server with this Orqestria's bridge, and agy's config still starts exactly that. */
  private inStep(): boolean {
    const wanted = commandText();
    return this.state(AGY_ADDED) === 'true' && this.state(AGY_COMMAND) === wanted && this.bridgeIn() === wanted;
  }

  /**
   * On: a fresh list; a server of that name that is no Orqestria bridge, or another Orqestria's bridge here
   * where this is not the person's own Orqestria, left alone; one switched off left off; the grants; then the
   * bridge when agy lacks it or starts another one.
   */
  private async setUp(): Promise<Outcome> {
    // The binary is not on the PATH: the probe says so (the list's error could be anything), and that is no failure.
    if (!(await this.agyInstalled())) return { state: 'not_installed' };
    const listed = await this.agyServers();
    if (listed === null) return failed({ id: 'listing_failed' });
    let present = listed.find((server) => server.name === IMAGES_NAME);
    if (present) {
      const entry = this.bridgeIn();
      // No Orqestria bridge: the person's own server, perhaps in place of the one Orqestria added. Left alone.
      if (entry === null) {
        if (this.state(AGY_ADDED) === 'true') this.forgetServer();
        return { state: 'name_taken' };
      }
      if (this.state(AGY_ADDED) !== 'true' || this.state(AGY_COMMAND) !== entry) {
        // Another Orqestria's bridge: a scratch server's, another checkout's, or the one that took this one's
        // place. Only the person's own Orqestria takes it over, with the rules it came with; any other leaves
        // it, and those rules, to the Orqestria it belongs to.
        if (!this.d.primary) {
          this.handOver();
          return { state: 'other_orqestria' };
        }
        this.recordServer(entry);
        this.adoptRules();
      }
      if (present.status === 'off') return { state: 'switched_off' };
    }

    try {
      this.grant();
    } catch (error) {
      return failed(grantsError(error));
    }

    const command = commandText();
    if (present && this.state(AGY_COMMAND) !== command) {
      // Orqestria's server, but it starts another bridge: out, then in again with this one.
      const removed = await this.removeOwn();
      if (removed !== 'gone' && !removed.ok) return failed({ id: 'remove_failed', reason: reasonOfCli(removed) });
      this.forgetServer();
      present = undefined;
    }
    if (!present) {
      const { command: program, args } = bridgeCommand();
      const added = await this.agy(addArgs('antigravity', { name: IMAGES_NAME, kind: 'local', command: program, args: args.map((value) => ({ value })) }));
      if (!added.ok) {
        if (added.timedOut !== true) return failed({ id: 'add_failed', reason: reasonOfCli(added) });
        // Out of time, but perhaps after agy wrote it: the list says.
        const after = await this.agyServers();
        if (after === null) {
          // Nobody can say. Counted as Orqestria's, so switching off takes it back if it is there.
          this.recordServer(command);
          return failed({ id: 'timeout_unknown' });
        }
        if (!after.some((server) => server.name === IMAGES_NAME)) return failed({ id: 'add_failed', reason: reasonOfCli(added) });
      }
      this.recordServer(command);
    }
    return { state: 'ready' };
  }

  /** Writes the grant rules agy lacks, and keeps the ones it wrote; a rule written but not recorded is taken out again. */
  private grant(): void {
    const written = this.d.grants.add(agyRules());
    if (written.length === 0) return;
    try {
      this.setState(AGY_GRANTS, JSON.stringify([...new Set([...this.recordedGrants(), ...written])]));
    } catch (error) {
      try {
        this.d.grants.remove(written);
      } catch {
        // They stay in the file as the person's own.
      }
      throw error;
    }
  }

  /**
   * Off: the recorded rules out, then Orqestria's server, only while agy's config still starts the bridge it
   * added: a server of the person's in its place is left alone, and another Orqestria's bridge, with the rules
   * it needs, is left to that one. A file that cannot be changed stops it before agy changes; with no agy on
   * the PATH the server stays recorded, for a later sync once agy is back.
   */
  private async takeDown(): Promise<Outcome> {
    const entry = this.bridgeIn();
    if (this.state(AGY_ADDED) === 'true' && entry !== null && entry !== this.state(AGY_COMMAND)) {
      this.handOver();
      return { state: 'off' };
    }
    const recorded = this.recordedGrants();
    if (recorded.length > 0) {
      try {
        this.d.grants.remove(recorded);
      } catch (error) {
        return failed(grantsError(error));
      }
      this.deleteState(AGY_GRANTS);
    }
    if (this.state(AGY_ADDED) === 'true') {
      if (!(await this.agyInstalled())) return { state: 'not_installed' };
      const removed = await this.removeOwn();
      if (removed !== 'gone' && !removed.ok) {
        // agy said no: when it no longer lists the server, the person removed it by hand. A timeout proves nothing.
        const listed = removed.answered === true ? await this.agyServers() : null;
        if (listed === null || listed.some((server) => server.name === IMAGES_NAME)) return failed({ id: 'remove_failed', reason: reasonOfCli(removed) });
      }
      this.forgetServer();
    }
    return { state: 'off' };
  }

  /**
   * `agy mcp remove orqestria_images`, only while agy's config still starts the bridge Orqestria recorded:
   * never a server of the person's or another Orqestria's that took its place. `gone` when it no longer does.
   */
  private async removeOwn(): Promise<CliOutcome | 'gone'> {
    if (this.bridgeIn() !== this.state(AGY_COMMAND)) return 'gone';
    return this.agy(removeArgs('antigravity', IMAGES_NAME));
  }

  /** Leaves the bridge in agy, and the rules it needs, to the Orqestria it belongs to: this one forgets its record of them. */
  private handOver(): void {
    transaction(this.d.db, () => {
      if (this.state(AGY_ADDED) === 'true') this.setState(AGY_ADDED, 'false');
      this.deleteState(AGY_COMMAND);
      this.deleteState(AGY_GRANTS);
    });
  }

  /** The tools' rules agy has now, as Orqestria writes them: a bridge taken over brings them along, and switching off takes them back. */
  private adoptRules(): void {
    const granted = Object.entries(antigravityGrants(this.d.home)).find(([server]) => server === IMAGES_NAME)?.[1];
    const rules = Array.isArray(granted) ? imageToolNames('workspace_write').filter((tool) => granted.includes(tool)).map(ruleOf) : [];
    if (rules.length) this.setState(AGY_GRANTS, JSON.stringify([...new Set([...this.recordedGrants(), ...rules])]));
  }

  /**
   * The command of agy's `orqestria_images` (as it is kept, AGY_COMMAND) when it starts an Orqestria bridge:
   * a node binary with a last argument `…/packages/server/src/images/agyBridge.ts`, in `mcpServers` of agy's
   * mcp_config.json. Null for anything else, and when the file cannot be read.
   */
  private bridgeIn(): string | null {
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(join(this.d.home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    } catch {
      return null;
    }
    const servers = (config as { mcpServers?: unknown } | null)?.mcpServers;
    const definition = servers && typeof servers === 'object' && Object.hasOwn(servers, IMAGES_NAME) ? (servers as Record<string, unknown>)[IMAGES_NAME] : undefined;
    const { command, args } = (definition && typeof definition === 'object' ? definition : {}) as { command?: unknown; args?: unknown };
    if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) return null;
    const file = args.at(-1);
    const bridge = NODE_PROGRAM.test(basename(command)) && file !== undefined && isOrqestriaBridgeFile(file);
    return bridge ? JSON.stringify([command, ...args]) : null;
  }

  /** Whether there is an `agy` on the PATH, as the health probe says. */
  private async agyInstalled(): Promise<boolean> {
    const health = (await this.d.providers.get()).find((h) => h.provider === 'antigravity');
    return health?.installed === true;
  }

  /** Runs one agy command in the data folder; the command holds no secret. */
  private agy(args: string[]) {
    return this.d.install.cli('antigravity', args, this.d.dataDir, []);
  }

  /** agy's servers now, or null when it could not say (an error, even a partial list: the name could be in the part it missed). */
  private async agyServers(): Promise<McpServerInfo[] | null> {
    try {
      const listing = await (this.d.list ?? listMcp)(adapters.antigravity, this.d.dataDir);
      return listing.error !== undefined ? null : listing.servers;
    } catch {
      return null;
    }
  }

  private recordServer(command: string): void {
    transaction(this.d.db, () => {
      this.setState(AGY_ADDED, 'true');
      this.setState(AGY_COMMAND, command);
    });
  }

  private forgetServer(): void {
    transaction(this.d.db, () => {
      this.setState(AGY_ADDED, 'false');
      this.deleteState(AGY_COMMAND);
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

  /** The kept reason of a failure, in the language of the request being handled. */
  private shownError(): string {
    const kept = this.state(AGY_ERROR);
    return agyErrorText((kept === null ? null : parseAgyError(kept)) ?? { id: 'unexpected' }, IMAGES_AGY_TEXTS);
  }

  /** Keeps what a round came to, and says so in an event (the state only). */
  private settle(outcome: Outcome, actor: string): void {
    transaction(this.d.db, () => {
      this.setState(AGY_STATE, outcome.state);
      if (outcome.state === 'failed') this.setState(AGY_ERROR, JSON.stringify(outcome.error));
      else this.deleteState(AGY_ERROR);
      this.d.events.append({ projectId: null, type: 'images.antigravity', payload: { state: outcome.state }, actor });
    });
  }

  private state(key: string): string | null {
    const row = this.d.db.prepare('SELECT value FROM images_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.d.db.prepare('INSERT INTO images_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value, now());
  }

  private deleteState(key: string): void {
    this.d.db.prepare('DELETE FROM images_state WHERE key = ?').run(key);
  }
}

/**
 * At the server's start: the sync, once, in the background, when what Orqestria recorded in agy is not what
 * the switch says (a new install, a switch changed while it was down, another checkout's bridge, agy
 * installed since). Only where Context7's start may sync too (unaskedSyncAllowed: the default data folder,
 * agents on the real CLIs), and only a failure is said in the log.
 */
export function syncImagesAtStart(
  runtime: Pick<Context7StartupRuntime, 'backend' | 'config'> & { images: Pick<ImageService, 'needsAntigravitySync' | 'syncAntigravity'> },
  options: { defaultHome?: string } = {},
): Promise<void> | null {
  if (!unaskedSyncAllowed(runtime, options)) return null;
  if (!runtime.images.needsAntigravitySync()) return null;
  return runtime.images.syncAntigravity('system').then((agy) => {
    if (agy.state === 'failed') console.error(`Images in Antigravity: ${agy.error ?? ''}`);
  });
}
