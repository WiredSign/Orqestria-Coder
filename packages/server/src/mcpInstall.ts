/**
 * Installing an MCP server through each CLI's own `mcp add`, and removing the ones Orqestria
 * installed. The person describes the server once (a McpServerSpec); for every CLI they chose, the
 * service checks that the CLI can take it, that the name is free there, runs the CLI's add command
 * (argv, never a shell string) and remembers the install in mcp_installs. One CLI's failure never
 * stops the others: each gets its own result.
 *
 * A row in mcp_installs says which server it was and who installed it, never how it was set up: no
 * URL, command, argument, header or environment value is stored, emitted or logged. What a CLI
 * says when it fails is shown, so it first loses every secret of the spec, then goes through
 * `redact`, loses its URLs (a query holds tokens) and is cut to its last lines.
 *
 * Remove works only for servers listed in mcp_installs: it runs the CLI's remove, and only when the
 * CLI confirms deletes the row, the server's tool policy and its assignments. Install and remove
 * run one after the other, so two requests cannot both pass the name check.
 *
 * A server installed is a new server: a tool policy left under its name and scope (from an earlier
 * server the person removed by hand) is deleted, with the Antigravity rules recorded in it, so it
 * starts at All tools. A row whose server the person removed outside Orqestria is forgotten as soon
 * as a complete listing of that CLI lacks it (forgetMissing: a refresh, the install's name check, and
 * a remove, which then has nothing to run). An empty listing proves nothing (a CLI update that keeps
 * its servers elsewhere would otherwise make Orqestria forget every install and take back its
 * grants): after one, only a remove the CLI itself answered with a failure forgets that install.
 *
 * A CLI that runs out of time may have added the server already: Codex 0.155.0 writes a remote
 * server that offers OAuth, then opens the browser and waits for the sign-in. When a fresh list has
 * the name after such a timeout, the server counts as installed, with a note saying so; when that
 * list cannot be read, the result says the server may have been added.
 *
 * A server installed into Antigravity also gets `mcp(<name>/*)` in its permission settings, or a
 * headless run would stop at its first tool call. The rules actually written are kept in the server's
 * tool policy (grants_written) and are the only ones a remove takes back. A grant that cannot be
 * written does not undo the install: that CLI's result says so, and the server stays listed so it can
 * be removed once the person has fixed the file.
 *
 * Other setups of the same CLI configs (the built-in Context7 in Antigravity) run in the same queue
 * (`exclusive`) and run their commands as installs do (`cli`).
 */
import { randomUUID } from 'node:crypto';
import { m, type LocalizedString } from '@orqestria/i18n';
import {
  addArgs,
  adapters,
  installSupport,
  listMcp,
  previewCommand,
  redact,
  removeArgs,
  runProcess,
  validateSpec,
  whichBinary,
  withoutEmptyValues,
  type McpListing,
  type McpServerInfo,
  type McpServerSpec,
  type ProviderId,
  type SpecProblem,
} from '@orqestria/providers';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { CLI_LABEL, type McpService } from './mcp.ts';
import { policyProjectId } from './mcpTools.ts';
import type { Project, ProjectRegistry } from './projects.ts';
import type { ProviderHealth, ProviderHealthService } from './providerHealth.ts';

/** Runs a CLI to the end (tests replace it, so no test starts a CLI). `timedOut`: it was stopped after `timeoutMs`. */
export type CliRunner = (binary: string, args: string[], cwd: string, timeoutMs: number) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/**
 * What one CLI command came to. `reason` is what to show: a translated message, or what the CLI said,
 * cleaned up. `timedOut`: it was stopped at the limit. `answered`: the CLI ran to its end and said no
 * (a non-zero exit), unlike a timeout or a start that failed. `said`: the reason is the CLI's own
 * words and not a translated message, which a caller that keeps the reason to show it later in another
 * language needs to know (only a timeout, a silent no and a start that failed are Orqestria's wording).
 */
export type CliOutcome = { ok: true } | { ok: false; reason: string; timedOut?: true; answered?: true; said?: true };

/**
 * What one CLI came to. `reason` is a translated message, or what the CLI said (cleaned up); it is
 * given for everything but `installed`. An `installed` or `removed` server has one only as a note:
 * the CLI ran out of time after it had added the server, or the Antigravity grant is still in the
 * person's settings file.
 */
export interface InstallResult {
  provider: ProviderId;
  outcome: 'installed' | 'removed' | 'failed' | 'skipped';
  reason?: string;
}

/** A server Orqestria installed. Where it applies: Claude's local scope belongs to one project, everything else to all. */
export interface McpInstall {
  id: string;
  provider: ProviderId;
  name: string;
  /** Claude Code only; null for the other CLIs. */
  scope: 'user' | 'local' | null;
  /** Set only for Claude's local scope. */
  projectId: string | null;
  description: string | null;
  source: 'form' | 'registry' | 'readme';
  /** The registry entry the form was filled from. */
  registryId: string | null;
  installedBy: string;
  installedAt: string;
}

/**
 * The Antigravity permission rules (`mcp(<server>/<tool>)`) Orqestria writes for the servers it
 * installs. `add` returns the rules it actually added (a rule the person already had is theirs, not
 * ours), and `remove` takes back exactly the rules given.
 */
export interface AgyGrants {
  add(rules: string[]): string[];
  remove(rules: string[]): void;
}

export interface McpInstallDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  providers: ProviderHealthService;
  mcp: McpService;
  /** The person's home, where the CLIs keep their config files. */
  home: string;
  /** The Orqestria data folder: where a CLI runs when its server does not belong to a project folder. */
  dataDir: string;
  /** Runs the CLIs (tests replace it). */
  run?: CliRunner;
  /** Lists a CLI's MCP servers (tests replace it). */
  list?: typeof listMcp;
  grants?: AgyGrants;
}

export interface McpInstallInput {
  spec: McpServerSpec;
  /** Run one after the other, in this order. */
  providers: ProviderId[];
  source: McpInstall['source'];
  registryId?: string;
}

interface InstallRow {
  id: string;
  provider: ProviderId;
  name: string;
  scope: 'user' | 'local' | null;
  project_id: string | null;
  description: string | null;
  source: McpInstall['source'];
  registry_id: string | null;
  installed_by: string;
  installed_at: string;
}

/** Each CLI command gets this long. */
const CLI_TIMEOUT_MS = 30_000;
/** How much of what a failed CLI said is kept: its last lines, and at most this many characters. */
const REASON_LINES = 3;
const REASON_MAX = 300;
/** A secret shorter than this is not looked for in a CLI's text: it would mangle every word that holds it. */
const MIN_SECRET_LENGTH = 4;
const MASK = '••••';

const SOURCES: ReadonlyArray<McpInstall['source']> = ['form', 'registry', 'readme'];
const CLAUDE_SCOPES: ReadonlyArray<NonNullable<McpServerSpec['claudeScope']>> = ['user', 'local'];

const PROBLEM_TEXT: Record<SpecProblem, () => LocalizedString> = {
  name: () => m.srv_mcp_spec_name(),
  url: () => m.srv_mcp_spec_url(),
  command: () => m.srv_mcp_spec_command(),
  header_name: () => m.srv_mcp_spec_header_name(),
  env_name: () => m.srv_mcp_spec_env_name(),
  missing_url: () => m.srv_mcp_spec_missing_url(),
  missing_command: () => m.srv_mcp_spec_missing_command(),
  description_too_long: () => m.srv_mcp_spec_description_too_long(),
  control_chars: () => m.srv_mcp_spec_control_chars(),
};

const SUPPORT_TEXT: Record<'codex_headers', () => LocalizedString> = {
  codex_headers: () => m.srv_mcp_install_codex_headers(),
};

/** What the form's preview shows for one CLI: the command (secrets masked), or null when the spec has problems or the CLI cannot take it, and why not. */
export interface McpPreviewCommand {
  provider: ProviderId;
  command: string | null;
  support: { ok: true } | { ok: false; reason: 'codex_headers'; message: string };
}

/**
 * The preview of an install: the spec's problems, and each CLI's command as `previewCommand` shows
 * it (every secret masked). The rows left empty are dropped first, as the install drops them. No
 * value of the spec comes back other than inside that masked command.
 */
export function previewInstall(spec: McpServerSpec, providers: readonly ProviderId[]): { problems: SpecProblem[]; commands: McpPreviewCommand[] } {
  const cleaned = withoutEmptyValues(spec);
  const problems = validateSpec(cleaned);
  const commands = providers.map((provider): McpPreviewCommand => {
    const support = installSupport(provider, cleaned);
    if (!support.ok) return { provider, command: null, support: { ok: false, reason: support.reason, message: SUPPORT_TEXT[support.reason]() } };
    if (problems.length > 0) return { provider, command: null, support };
    try {
      return { provider, command: previewCommand(provider, cleaned), support };
    } catch {
      // A spec that passed validateSpec builds; a gap there shows no command rather than an error.
      return { provider, command: null, support };
    }
  });
  return { problems, commands };
}

/** The default runner: finds the binary on PATH and runs it with the person's own environment (the CLIs look for their config there). */
export const runCli: CliRunner = async (binary, args, cwd, timeoutMs) => {
  const path = await whichBinary(binary);
  if (!path) return { exitCode: null, stdout: '', stderr: m.srv_mcp_install_binary_missing({ binary }), timedOut: false };
  const run = await runProcess(path, args, { cwd, timeoutMs });
  return { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, timedOut: run.timedOut };
};

/**
 * Every text of the spec that a CLI could repeat in an error and that must not be shown: the header
 * and environment values, the secret arguments and the URL's query, each whole and in pieces (a
 * header value like `Bearer <token>` is echoed as either). Longest first.
 */
function secretTexts(spec: McpServerSpec): string[] {
  const whole = [
    ...(spec.headers ?? []).map((header) => header.value),
    ...(spec.env ?? []).map((variable) => variable.value),
    ...(spec.args ?? []).filter((arg) => arg.secret).map((arg) => arg.value),
  ];
  const query = spec.url?.includes('?') ? spec.url.slice(spec.url.indexOf('?') + 1).split('#')[0] : undefined;
  if (query) whole.push(query);
  const pieces = whole.flatMap((value) => [value, ...value.split(/[\s=:;,&]+/)]);
  return [...new Set(pieces.filter((text) => text.length >= MIN_SECRET_LENGTH))].sort((a, b) => b.length - a.length);
}

/** What a CLI said, as it may be shown and kept: without the spec's secrets, redacted, without URLs and colours, the last lines, at most 300 characters. */
function cliReason(text: string, secrets: readonly string[]): string {
  let said = text;
  for (const secret of secrets) said = said.split(secret).join(MASK);
  said = redact(said)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\bhttps?:\/\/\S+/gi, '<url>');
  const lines = said.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.slice(-REASON_LINES).join('\n').slice(-REASON_MAX).trim();
}

function installOf(row: InstallRow): McpInstall {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    scope: row.scope,
    projectId: row.project_id,
    description: row.description,
    source: row.source,
    registryId: row.registry_id,
    installedBy: row.installed_by,
    installedAt: row.installed_at,
  };
}

/** The rule that lets Antigravity call every tool of a server. The name is validated before it gets here (no `/` or `)`). */
const grantRule = (name: string): string => `mcp(${name}/*)`;

/** A JSON list of strings from the database; anything else reads as empty. */
function ruleList(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((rule): rule is string => typeof rule === 'string') : [];
  } catch {
    return [];
  }
}

const skipped = (provider: ProviderId, reason: string): InstallResult => ({ provider, outcome: 'skipped', reason });
const failed = (provider: ProviderId, reason: string): InstallResult => ({ provider, outcome: 'failed', reason });

/** How far one CLI's install got, so an unexpected error can say what is known (install's guard). */
interface Progress {
  /** Its add command was started. */
  ran: boolean;
  /** Its add command added the server. */
  added: boolean;
  /** Its row is in mcp_installs. */
  recorded: boolean;
}

/** What forgetting one install came to: the row, and the Antigravity rules still in the file, with why. */
interface Forgotten {
  row: InstallRow;
  left?: { rules: string[]; reason: string };
}

export class McpInstallService {
  private readonly d: McpInstallDeps;
  /** The install or remove that was asked for last: the next one waits for it. */
  private queue: Promise<unknown> = Promise.resolve();
  /** When this process wrote each install row (performance.now()), so a listing that started before it does not forget it. */
  private readonly written = new Map<string, number>();

  constructor(d: McpInstallDeps) {
    this.d = d;
  }

  /** Every server Orqestria installed, oldest first. */
  installs(): McpInstall[] {
    return (this.d.db.prepare('SELECT * FROM mcp_installs ORDER BY installed_at, rowid').all() as unknown as InstallRow[]).map(installOf);
  }

  /**
   * Installs the server into each CLI in turn, in the order given (a CLI named twice is run once).
   * The header and environment rows left empty are dropped first (`withoutEmptyValues`), and the
   * rest is what each CLI is checked against. Nothing runs for a spec that does not validate; that
   * is an error. After that every CLI has a result of its own: skipped (not installed or signed out,
   * it cannot take this server, the name is taken, or its servers could not be read first), failed
   * (with what the CLI said), or installed.
   */
  async install(projectId: string, given: McpInstallInput, actor: string): Promise<InstallResult[]> {
    const project = this.d.projects.get(projectId);
    // A header or environment row left empty is not set: it is not passed on (the preview leaves it out too).
    const input: McpInstallInput = { ...given, spec: withoutEmptyValues(given.spec) };
    const problems = validateSpec(input.spec);
    if (problems.length > 0) throw new DomainError('validation_error', PROBLEM_TEXT[problems[0]!](), { problems });
    const providers = [...new Set(input.providers)];
    if (providers.length === 0) throw new DomainError('validation_error', m.srv_mcp_install_no_cli());
    if (providers.some((provider) => !Object.hasOwn(adapters, provider))) throw new DomainError('validation_error', m.srv_mcp_no_such_cli());
    if (!SOURCES.includes(input.source)) throw new DomainError('validation_error', m.srv_mcp_install_bad_source());
    if (input.spec.claudeScope !== undefined && !CLAUDE_SCOPES.includes(input.spec.claudeScope)) throw new DomainError('validation_error', m.srv_mcp_install_bad_scope());

    return this.serial(async () => {
      const health = await this.d.providers.get();
      const results: InstallResult[] = [];
      for (const provider of providers) results.push(await this.guarded(project, provider, input, actor, health));
      return results;
    });
  }

  /**
   * Forgets the installs this complete listing of a CLI no longer has: the person removed them in the
   * CLI itself (McpService calls it after each refresh). A listing with an error proves nothing, and
   * neither does an empty one: a CLI whose update keeps its servers elsewhere, or prints them where the
   * parser finds none, would otherwise make Orqestria forget every install and take back its grants.
   * A row this process wrote after `startedAt` (performance.now() when the listing started) may not be
   * in the listing yet, so it stays.
   */
  forgetMissing(projectId: string, provider: ProviderId, listing: Pick<McpListing, 'servers' | 'error'>, startedAt?: number): void {
    if (listing.error !== undefined || listing.servers.length === 0) return;
    this.forgetAbsent(projectId, provider, new Set(listing.servers.map((server) => server.name)), startedAt === undefined ? {} : { listedFrom: startedAt });
  }

  /**
   * Removes a server Orqestria installed, through the CLI it went into. A server Orqestria did not
   * install has no id here, so it cannot be removed. A Claude local-scope server can only be removed
   * from the project it belongs to. The row, the server's tool policy and its assignments go only
   * after the CLI confirmed (exit 0), or when the CLI no longer has the server: a complete list without
   * it, or an empty list and a remove the CLI answered with a failure. Otherwise everything stays and
   * the CLI's text is the reason.
   */
  async remove(projectId: string, installId: string, actor: string): Promise<InstallResult> {
    const project = this.d.projects.get(projectId);
    return this.serial(async () => {
      const row = this.d.db.prepare('SELECT * FROM mcp_installs WHERE id = ?').get(installId) as InstallRow | undefined;
      if (!row || (row.project_id !== null && row.project_id !== project.id)) {
        throw new DomainError('not_found', m.srv_mcp_install_not_found(), { installId });
      }
      const { provider } = row;
      const label = CLI_LABEL[provider];
      const forget = async (): Promise<InstallResult | null> => {
        const gone = this.forgetAbsent(project.id, provider, new Set(), { removing: row.id, only: row.id, actor })[0];
        if (!gone) return null;
        await this.refreshList(project.id, provider, actor);
        const reason = gone.left
          ? m.srv_mcp_install_forgotten_grant_left({ name: row.name, cli: label, rules: gone.left.rules.join(', '), reason: gone.left.reason })
          : m.srv_mcp_install_forgotten({ name: row.name, cli: label });
        return { provider, outcome: 'removed' as const, reason };
      };
      // A fresh list first: a server the CLI no longer has was removed by hand, so there is nothing to run.
      // An empty list is not enough on its own (see forgetMissing): then the CLI's remove runs, and only
      // a failure the CLI answered with (not a timeout or a start that failed) means the server is gone.
      const listed = await this.listed(provider, project.repoPath);
      const absent = listed !== null && !listed.some((server) => server.name === row.name);
      if (absent && listed.length > 0) {
        const result = await forget();
        if (result) return result;
      }
      const cwd = row.project_id !== null ? project.repoPath : this.d.dataDir;
      const ran = await this.execute(provider, removeArgs(provider, row.name, row.scope ?? undefined), cwd, []);
      if (!ran.ok) return (absent && ran.answered ? await forget() : null) ?? failed(provider, ran.reason);

      const note = transaction(this.d.db, () => {
        // The Antigravity grants go first: the policy row below is where Orqestria remembers them.
        const left = provider === 'antigravity' ? this.grantsRemoved(row) : undefined;
        this.d.db.prepare("DELETE FROM mcp_tool_policies WHERE provider = ? AND server_name = ? AND COALESCE(project_id, '') = ?").run(provider, row.name, row.project_id ?? '');
        this.deleteAssignments(row);
        this.d.db.prepare('DELETE FROM mcp_installs WHERE id = ?').run(row.id);
        this.written.delete(row.id);
        this.d.events.append({ projectId: project.id, type: 'mcp.removed', payload: { provider, name: row.name }, actor });
        return left;
      });
      await this.refreshList(project.id, provider, actor);
      return { provider, outcome: 'removed' as const, ...(note !== undefined ? { reason: note } : {}) };
    });
  }

  /**
   * Runs `task` in the queue of installs and removes, so it overlaps none of them and no other task
   * given here: for another setup of the same CLI configs (the built-in Context7 in Antigravity). A
   * task that fails does not hold up the ones after it. A task must not call install, remove or
   * exclusive itself, since it would wait for itself; it runs its commands through `cli`.
   */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.serial(task);
  }

  /**
   * Runs one CLI command as an install does: in `cwd`, for at most 30 seconds, with what the CLI says
   * on a failure cleaned up (every text of `secrets` masked first, longest first, then redacted,
   * without URLs, its last lines). Not queued: call it inside `exclusive`.
   */
  cli(provider: ProviderId, args: string[], cwd: string, secrets: readonly string[]): Promise<CliOutcome> {
    // Longest first, so a secret inside a longer one (a key inside its header) is not masked in pieces.
    return this.execute(provider, args, cwd, [...secrets].sort((x, y) => y.length - x.length));
  }

  /**
   * One CLI's install, where an unexpected error (the database, say) is that CLI failing: the others
   * still run and report. When the CLI has already added the server, Orqestria still tries to remember
   * it (only the row), so it can be removed later.
   */
  private async guarded(project: Project, provider: ProviderId, input: McpInstallInput, actor: string, health: ProviderHealth[]): Promise<InstallResult> {
    const progress: Progress = { ran: false, added: false, recorded: false };
    try {
      return await this.installInto(project, provider, input, actor, health, progress);
    } catch {
      const label = CLI_LABEL[provider];
      if (!progress.ran) return failed(provider, m.srv_mcp_install_unexpected_before({ cli: label }));
      if (progress.added && !progress.recorded) {
        try {
          this.record(project, provider, input, actor, false);
        } catch {
          try {
            this.insertRow(project, provider, input, actor);
          } catch {
            // Nothing more to do: the result says to look at the CLI's list.
          }
        }
      }
      await this.refreshList(project.id, provider, actor);
      return failed(provider, m.srv_mcp_install_unexpected_after({ cli: label }));
    }
  }

  private async installInto(project: Project, provider: ProviderId, input: McpInstallInput, actor: string, health: ProviderHealth[], progress: Progress): Promise<InstallResult> {
    const { spec } = input;
    const label = CLI_LABEL[provider];
    const state = health.find((h) => h.provider === provider);
    if (!state?.installed) return skipped(provider, m.srv_mcp_install_not_installed({ cli: label }));
    // 'unknown' is allowed: some CLIs cannot say whether they are signed in, and say so when they are not.
    if (state.auth.state === 'logged_out') return skipped(provider, m.srv_mcp_install_not_signed_in({ cli: label }));
    if (state.auth.state === 'error') return skipped(provider, m.srv_mcp_install_check_failed({ cli: label }));
    const support = installSupport(provider, spec);
    if (!support.ok) return skipped(provider, SUPPORT_TEXT[support.reason]());

    // A fresh list, in the project's folder: the CLI may "add" over a server with the same name, and that would be the person's own.
    const existing = await this.listed(provider, project.repoPath);
    if (existing === null) return skipped(provider, m.srv_mcp_install_listing_failed({ cli: label }));
    // What Orqestria installed and the CLI no longer lists was removed by hand: forgotten before anything runs
    // (not after an empty list, which proves nothing; see forgetMissing).
    if (existing.length > 0) this.forgetAbsent(project.id, provider, new Set(existing.map((server) => server.name)));
    if (existing.some((server) => server.name === spec.name)) return skipped(provider, m.srv_mcp_install_exists({ cli: label }));

    // Claude's local scope is kept per project folder; every other add runs where no folder matters.
    const local = provider === 'claude-code' && spec.claudeScope === 'local';
    progress.ran = true;
    const ran = await this.execute(provider, addArgs(provider, spec), local ? project.repoPath : this.d.dataDir, secretTexts(spec));
    let note: string | undefined;
    if (!ran.ok) {
      if (ran.timedOut !== true) return failed(provider, ran.reason);
      // Out of time, but perhaps after the server was written (Codex waiting for a sign-in): the list says.
      const now = await this.listed(provider, project.repoPath);
      if (now === null) {
        // Nobody can say whether it is there; the page reads the CLI's list again, to show it once it can be read.
        await this.refreshList(project.id, provider, actor);
        return failed(provider, m.srv_mcp_install_timeout_unknown({ cli: label }));
      }
      if (!now.some((server) => server.name === spec.name)) return failed(provider, ran.reason);
      note = m.srv_mcp_install_timeout_listed({ cli: label });
    }
    progress.added = true;

    // A new server: the policy left under this name and scope goes (it starts at All tools), with the
    // Antigravity rules recorded in it; one that cannot be taken out of the file stays recorded below.
    const leftover = this.takeBackPolicy(provider, spec.name, this.policyProject(project, provider, spec));
    this.record(project, provider, input, actor, true);
    progress.recorded = true;
    // The server IS installed from here on: a grant that cannot be written only changes this CLI's line.
    const grantProblem = provider === 'antigravity' ? this.grantInstalled(spec.name, leftover) : undefined;
    await this.refreshList(project.id, provider, actor);
    if (grantProblem !== undefined) return failed(provider, m.srv_mcp_install_grant_failed({ cli: label, reason: grantProblem }));
    return { provider, outcome: 'installed', ...(note !== undefined ? { reason: note } : {}) };
  }

  /**
   * Allows the server's tools in Antigravity and keeps the rules actually written (not the ones the
   * person already had) in the server's policy row, which is created with mode "all" when there is
   * none. `leftover`: rules of the server's old policy that are still in the file and stay
   * Orqestria's. Returns why that could not be done, or undefined.
   */
  private grantInstalled(name: string, leftover: string[]): string | undefined {
    const { grants } = this.d;
    if (!grants) return undefined;
    let written: string[] = [];
    try {
      written = grants.add([grantRule(name)]);
      if (written.length > 0 || leftover.length > 0) this.recordGrants(name, [...leftover, ...written]);
      return undefined;
    } catch (error) {
      // A rule is Orqestria's only while it is recorded: take back what was written but could not be recorded.
      if (written.length > 0) {
        try {
          grants.remove(written);
        } catch {
          // The rule stays in the file as the person's own.
        }
      }
      if (leftover.length > 0) {
        try {
          this.recordGrants(name, leftover);
        } catch {
          // Those rules stay in the file as the person's own.
        }
      }
      return error instanceof DomainError ? error.message : m.srv_mcp_grants_io();
    }
  }

  /**
   * Takes the Antigravity rules recorded in the policy under this key out of the file, exactly those,
   * before an install replaces that policy. Returns the rules that could not be taken out (still in
   * the file, and so still Orqestria's); the other CLIs have none.
   */
  private takeBackPolicy(provider: ProviderId, name: string, projectId: string | null): string[] {
    if (provider !== 'antigravity' || !this.d.grants) return [];
    const row = this.d.db.prepare("SELECT grants_written FROM mcp_tool_policies WHERE provider = ? AND server_name = ? AND COALESCE(project_id, '') = ?")
      .get(provider, name, projectId ?? '') as { grants_written: string } | undefined;
    const rules = row ? ruleList(row.grants_written) : [];
    if (rules.length === 0) return [];
    try {
      this.d.grants.remove(rules);
      return [];
    } catch {
      return rules;
    }
  }

  /** Where an install's tool policy is kept: its project for Claude's local scope, shared otherwise (policyProjectId). */
  private policyProject(project: Project, provider: ProviderId, spec: McpServerSpec): string | null {
    return policyProjectId(provider, provider === 'claude-code' ? (spec.claudeScope ?? 'user') : null, project.id);
  }

  /** Remembers an install: its row, without the policy left under its name and scope, and (`announce`) its event. */
  private record(project: Project, provider: ProviderId, input: McpInstallInput, actor: string, announce: boolean): void {
    const policyProject = this.policyProject(project, provider, input.spec);
    transaction(this.d.db, () => {
      this.d.db.prepare("DELETE FROM mcp_tool_policies WHERE provider = ? AND server_name = ? AND COALESCE(project_id, '') = ?").run(provider, input.spec.name, policyProject ?? '');
      this.insertRow(project, provider, input, actor);
      if (announce) this.d.events.append({ projectId: project.id, type: 'mcp.installed', payload: { provider, name: input.spec.name }, actor });
    });
  }

  /** The install's row; one left by an earlier server of this name and scope gives way to it. */
  private insertRow(project: Project, provider: ProviderId, input: McpInstallInput, actor: string): void {
    const { spec } = input;
    const local = provider === 'claude-code' && spec.claudeScope === 'local';
    const id = randomUUID();
    this.written.set(id, performance.now());
    this.d.db.prepare(`
      INSERT OR REPLACE INTO mcp_installs (id, provider, name, scope, project_id, description, source, registry_id, installed_by, installed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      provider,
      spec.name,
      provider === 'claude-code' ? (spec.claudeScope ?? 'user') : null,
      local ? project.id : null,
      spec.description?.trim() || null,
      input.source,
      input.registryId ?? null,
      actor,
      now(),
    );
  }

  /**
   * Forgets the installs of this CLI that a complete listing in this project lacks (R17): the shared
   * ones and this project's Claude local-scope ones, never another project's (its folder lists them).
   * Each goes with its tool policy and the Antigravity rules recorded in it, exactly those.
   * `listedFrom`: when the listing started (performance.now()); a row this process wrote since then
   * stays. A row whose rules cannot be taken out of the file stays for a later listing. `removing`: the
   * install the person asked to remove, which goes anyway (saying which rules are left) and takes its
   * assignments with it, as a remove does. `only`: that install alone, whatever else the list lacks.
   * `actor`: who asked, else the system.
   */
  private forgetAbsent(projectId: string, provider: ProviderId, listed: ReadonlySet<string>, options: { listedFrom?: number; removing?: string; only?: string; actor?: string } = {}): Forgotten[] {
    const rows = this.d.db.prepare('SELECT * FROM mcp_installs WHERE provider = ? AND (project_id IS NULL OR project_id = ?) ORDER BY installed_at, rowid')
      .all(provider, projectId) as unknown as InstallRow[];
    const forgotten: Forgotten[] = [];
    const since = options.listedFrom;
    for (const row of rows) {
      if (options.only !== undefined && row.id !== options.only) continue;
      const written = this.written.get(row.id);
      if (listed.has(row.name) || (since !== undefined && written !== undefined && written >= since)) continue;
      const done = transaction(this.d.db, (): Forgotten | null => {
        const removing = options.removing === row.id;
        let left: Forgotten['left'];
        if (provider === 'antigravity' && this.d.grants) {
          const recorded = this.d.db.prepare("SELECT grants_written FROM mcp_tool_policies WHERE provider = 'antigravity' AND server_name = ? AND COALESCE(project_id, '') = ?")
            .get(row.name, row.project_id ?? '') as { grants_written: string } | undefined;
          const rules = recorded ? ruleList(recorded.grants_written) : [];
          try {
            if (rules.length > 0) this.d.grants.remove(rules);
          } catch (error) {
            if (!removing) return null;
            left = { rules, reason: error instanceof DomainError ? error.message : m.srv_mcp_grants_io() };
          }
        }
        this.d.db.prepare("DELETE FROM mcp_tool_policies WHERE provider = ? AND server_name = ? AND COALESCE(project_id, '') = ?").run(provider, row.name, row.project_id ?? '');
        if (removing) this.deleteAssignments(row);
        this.d.db.prepare('DELETE FROM mcp_installs WHERE id = ?').run(row.id);
        this.d.events.append({ projectId, type: 'mcp.install_forgotten', payload: { provider, name: row.name }, actor: options.actor ?? 'system' });
        return { row, ...(left ? { left } : {}) };
      });
      if (done) {
        this.written.delete(row.id);
        forgotten.push(done);
      }
    }
    return forgotten;
  }

  /** The assignments of a removed server: of every project for a shared one, of its own project for a local one. */
  private deleteAssignments(row: InstallRow): void {
    if (row.project_id === null) this.d.db.prepare('DELETE FROM mcp_assignments WHERE provider = ? AND server_name = ?').run(row.provider, row.name);
    else this.d.db.prepare('DELETE FROM mcp_assignments WHERE provider = ? AND server_name = ? AND project_id = ?').run(row.provider, row.name, row.project_id);
  }

  private recordGrants(name: string, written: string[]): void {
    transaction(this.d.db, () => {
      const where = "provider = 'antigravity' AND server_name = ? AND COALESCE(project_id, '') = ''";
      const row = this.d.db.prepare(`SELECT grants_written FROM mcp_tool_policies WHERE ${where}`).get(name) as { grants_written: string } | undefined;
      if (!row) {
        this.d.db.prepare("INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, grants_written, updated_at) VALUES ('antigravity', ?, NULL, 'all', ?, ?)")
          .run(name, JSON.stringify(written), now());
        return;
      }
      const merged = [...new Set([...ruleList(row.grants_written), ...written])];
      this.d.db.prepare(`UPDATE mcp_tool_policies SET grants_written = ?, updated_at = ? WHERE ${where}`).run(JSON.stringify(merged), now(), name);
    });
  }

  /**
   * Takes back the Antigravity grants recorded for this server, and only those. A file that cannot be
   * changed does not keep the server listed (the CLI no longer has it): it returns a note naming the
   * rules that are left, or undefined.
   */
  private grantsRemoved(row: InstallRow): string | undefined {
    const { grants } = this.d;
    if (!grants) return undefined;
    const recorded = this.d.db.prepare("SELECT grants_written FROM mcp_tool_policies WHERE provider = 'antigravity' AND server_name = ? AND COALESCE(project_id, '') = ?")
      .get(row.name, row.project_id ?? '') as { grants_written: string } | undefined;
    const rules = recorded ? ruleList(recorded.grants_written) : [];
    if (rules.length === 0) return undefined;
    try {
      grants.remove(rules);
      return undefined;
    } catch (error) {
      const reason = error instanceof DomainError ? error.message : m.srv_mcp_grants_io();
      return m.srv_mcp_remove_grant_left({ cli: CLI_LABEL.antigravity, rules: rules.join(', '), reason });
    }
  }

  /** Runs a CLI command; `secrets` are the spec's, which the CLI may repeat when it complains (CliOutcome). */
  private async execute(provider: ProviderId, args: string[], cwd: string, secrets: readonly string[]): Promise<CliOutcome> {
    const label = CLI_LABEL[provider];
    let result: Awaited<ReturnType<CliRunner>>;
    try {
      result = await (this.d.run ?? runCli)(adapters[provider].binary, args, cwd, CLI_TIMEOUT_MS);
    } catch {
      // Whatever it threw may quote the command line, so none of it is shown.
      return { ok: false, reason: m.srv_mcp_install_failed_silent({ cli: label }) };
    }
    if (result.timedOut) return { ok: false, reason: m.srv_mcp_install_timeout({ cli: label }), timedOut: true };
    if (result.exitCode === 0) return { ok: true };
    // Only stderr: stdout is what the command reports on success, and it can repeat the secrets it was given.
    const said = cliReason(result.stderr, secrets);
    return said ? { ok: false, reason: said, answered: true, said: true } : { ok: false, reason: m.srv_mcp_install_failed_silent({ cli: label }), answered: true };
  }

  /** The servers the CLI lists now; null when it could not say (an error, even a partial list: the name could be in the part it missed). */
  private async listed(provider: ProviderId, cwd: string): Promise<McpServerInfo[] | null> {
    try {
      const listing = await (this.d.list ?? listMcp)(adapters[provider], cwd);
      return listing.error !== undefined ? null : listing.servers;
    } catch {
      return null;
    }
  }

  /** Reads the CLI's list again for the project. The CLI has done its part: a list that cannot be read is no reason to undo or fail it. */
  private async refreshList(projectId: string, provider: ProviderId, actor: string): Promise<void> {
    try {
      await this.d.mcp.refresh(projectId, provider, actor);
    } catch {
      // The page shows the previous list until the next Refresh.
    }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
