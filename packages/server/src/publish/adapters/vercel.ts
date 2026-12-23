/**
 * The Vercel adapter (design §8.2): publishes a project's committed code to Vercel through the
 * official CLI, which PublishTools (tools.ts) runs with Orqestria's private sign-in, `--non-interactive`
 * and a scrubbed environment. Test is a preview deployment and Live a production one, in the same
 * Vercel project (D29). Every command and every parsed shape is one spike S1 measured
 * (docs/superpowers/specs/2026-10-21-publish-spikes.md); where S1 measured nothing, the code takes
 * the careful path and says so.
 *
 * The steps of a publish plan, in order:
 *
 * | key | kind | effect | retry | what it does |
 * |---|---|---|---|---|
 * | `vercel.preflight` | preflight | none | safe | `whoami` is the target's account; the project is (still) as the plan found it |
 * | `vercel.project` | prepare_resources | remote | reconcile | only when the project is missing: `project create`, read back by name |
 * | `vercel.env` | settings | remote | safe | per value: `env rm NAME --environment <env> --yes`, then `env add NAME --environment <env>` with the value on stdin; read back with `env ls --json` |
 * | `vercel.bypass` | settings | remote | safe | Test, protected, no automation-bypass secret yet: `project protection enable <name> --protection-bypass` (D29, Ruling 16) |
 * | `vercel.upload` | upload | remote | reconcile | `deploy --project <name> --no-wait [--prod]` from the exported commit; the deployment id is recorded the moment its `Inspect` line arrives, and any failure after that is transient, so the id is followed; on Live it is `continueOnCancel`, one unit with the release (Ruling 98) |
 * | `vercel.release` | release | remote | reconcile | records the upload's deployment id, then `inspect <id> --json` until it is ready (a release) or ended in an error (`build_failed`, with the build log); Live is released only once `inspect <production host>` shows it, else `production_not_moved` after 24 polls; on Live a read that fails after the id is recorded is transient (Ruling 96) |
 * | `vercel.alias` | release | remote | safe | Test only: `alias set <deployment> <project>-test-<scope>.vercel.app`, checked with `inspect <alias>` |
 * | `vercel.verify` | verify_app | none | safe | Live: `verifyApp` on the production address (a page with no marker at all: `version_unchecked`). Test: through `vercel curl`, or, without the bypass step, Vercel's own state only (`checked_through_provider`) |
 *
 * A `dns` plan (M2) is about one domain binding of a Live target that has published (its project id is
 * `remoteResourceId`). Its steps, by the plan's action:
 *
 * | key | kind | effect | retry | what it does |
 * |---|---|---|---|---|
 * | `vercel.domain_add` | domain_dns | remote | reconcile | connect: lists the project's domains (`vercel api /v9/projects/<id>/domains`) and runs `domains add <host> <project>` for each host not there (an apex and its www, or a subdomain alone; M2-5), then lists again. Output `{ attached, ownership }`: the TXT Vercel asks for when another account has the domain, else null |
 * | `vercel.domain_redirect` | domain_dns | remote | safe | connect of an apex, redirect: one host stops redirecting, then the other redirects to it with a 308 (`vercel api … -X PATCH`); read back from the list; an apex kept with the current host for its mail is listed as waiting (R24) |
 * | `vercel.domain_records` | domain_dns | none | safe | connect: `domains verify <host> --project <name> --json` for each host. Output `{ wanted, ownership }`: rank 1 only, the A values for the zone apex, the CNAME for any other name (M2-3) |
 * | `vercel.dns_apply` | domain_dns | dns | reconcile | records, only on Vercel DNS (M2-4): lists the zone (`dns ls <zone> --json`), adds the planned records (`dns add`), removes only the web records a replace line names (`dns rm <id> --yes`), lists again. Output `{ applied }`. A zone the account cannot list blocks the plan as `vercel_dns_zone_unlisted` (I2) |
 * | `vercel.domain_detach` | domain_dns | remote | reconcile | disconnect: `vercel api /v9/projects/<id>/domains/<host> -X DELETE` for each host, the redirecting one first; never `domains rm`, which takes the domain and its Vercel DNS zone out of the account (M2-9) |
 *
 * Every domain step first checks that the target's account is signed in and its project is the plan's.
 * Its output is in its checkpoint too: the engine keeps no step output, and the domain service reads it
 * there. What the CLI prints about domains is read in vercelDomains.ts; the CLI's error JSON becomes
 * `domain_in_other_account` (`domain_not_owned`, `scope_not_accessible`), `subdomain_needs_project`,
 * `invalid_domain` or `provider_unavailable`. Its `next[]` (S1 saw `domains buy` there) is never run, and
 * nothing here buys, transfers or removes a domain, or changes a nameserver (M2-10).
 *
 * A rollback plan is `vercel.preflight`, `vercel.rollback` (`rollback <id> --yes` to
 * `plan.rollbackPlan.previousReleaseId`, at most once per run, read back by inspecting the
 * production address; a read that fails once the command went out is transient, Ruling 96) and
 * `vercel.verify`. Only Live rolls back; Test has no recorded command for it.
 *
 * Rules that hold throughout:
 *
 * - `vercel link` never runs: it creates projects and connects git remotes (spikes §4). `deploy`
 *   names the project with `--project`; every other project command runs in `<workDir>/vercel-link`,
 *   which holds a `.vercel/project.json` the adapter writes (Ruling 25), and so do the domain steps'
 *   `vercel api` calls. The exported commit gets none.
 * - A value goes to the CLI on stdin only. Every step registers the target's values for masking
 *   before the CLI prints anything, and a log tail is masked and redacted before it is kept.
 * - Output that holds the protection-bypass secrets (`vercel api /v9/projects/…`,
 *   `project protection --json`) is parsed for yes/no facts and never logged.
 * - Exit 0 is not proof (spikes §0): what a mutation did is read back.
 * - `deploy --verify` is never used; it reports 200 for Vercel's login page.
 * - Every CLI child a step starts has its process group recorded (`ctx.recordProcess`): it can
 *   outlive a stopped Orqestria, and recovery stops it before asking Vercel anything.
 * - `inspect <host or alias>` is source-only (spikes §16): every recorded `inspect` is by an id.
 * - A team the person chose (`accountRef.scope`, its slug) goes with every CLI call the adapter
 *   makes for that target, as the global option `--scope <slug>` (before a `--`). Each public method
 *   runs in that target's scope (an AsyncLocalStorage), so no helper can forget it. Without a chosen
 *   team, no `--scope` is passed and the CLI's own current team is used (Ruling 70). A stored team
 *   that is not a valid slug is refused before any call (Ruling 77).
 *
 * What it reads from the target: `configuration.projectName` (the Vercel project, made with
 * `vercelProjectName`), `configuration.business` (D37 cost line), `configuration.automationBypass`
 * (`false` when the person declined the bypass secret: Test is then checked through Vercel only),
 * `configuration.healthPath` (for `verify()` outside a run), `accountRef.id` (the account
 * `validateConnection` reported: the team id, else the username; the chosen team's id when there is
 * one), `accountRef.scope` (the chosen team's slug), `remoteResourceId` (the project id, which the
 * preflight and the project step report once they confirm the project, Ruling 99 M5) and the names
 * of `secretRefs` (the env values).
 *
 * A Live plan into a project that already exists, and that the target has no project id of yet
 * (`remoteResourceId`, stored once a run confirms the project), warns `vercel_project_exists`: the
 * person may have typed the name of another site of theirs (Rulings 66, 97).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { domainToUnicode } from 'node:url';
import { m } from '@orqestria/i18n';
import type { RunResult } from '@orqestria/providers';
import { DomainError } from '../../errors.ts';
import { analysisNotices } from '../analysis/compat.ts';
import type { ProjectAnalysis } from '../analysis/types.ts';
import type { WantedRecord } from '../domains/checks.ts';
import { apexKept, mailThroughIn, movedNames, planRecords, withoutApex, type DnsChange } from '../domains/plan.ts';
import { ownsOperation } from '../recovery.ts';
import { pause } from '../retry.ts';
import { failureReason, logTailOf, stripControlSequences, type PublishTools, type ToolRunOptions } from '../tools.ts';
import type {
  DeploymentRelease,
  DeploymentStep,
  DeploymentTarget,
  DomainBinding,
  ErrorReason,
  Json,
  PlanDraft,
  PlanNotice,
  PlannedStep,
  SanitizedError,
  SourceRevision,
  WwwMode,
} from '../types.ts';
import { verifyApp, type VersionMarker } from '../verify.ts';
import type { Capabilities, ConnectionCheck, DeployAdapter, PlanInput, Presence, StepContext, StepOutcome, VerificationResult } from './contract.ts';
import {
  appliedOf,
  changeSetOf,
  changesOf,
  projectDomainsOf,
  recordsOf,
  zonePageOf,
  zoneSettled,
  type NameChange,
  type Ownership,
  type ProjectDomain,
  type ZoneEntry,
} from './vercelDomains.ts';

export interface VercelAdapterOptions {
  tools: PublishTools;
  /** The fetch of the Live check (tests pass their own). Default: the global fetch. */
  fetch?: typeof fetch;
  /** The wait between two looks at a build that is still running (default 5 s). */
  pollMs?: number;
}

const STEP = {
  preflight: 'vercel.preflight', project: 'vercel.project', env: 'vercel.env', bypass: 'vercel.bypass', upload: 'vercel.upload',
  release: 'vercel.release', alias: 'vercel.alias', rollback: 'vercel.rollback', verify: 'vercel.verify',
  domainAdd: 'vercel.domain_add', domainRedirect: 'vercel.domain_redirect', domainRecords: 'vercel.domain_records',
  dnsApply: 'vercel.dns_apply', domainDetach: 'vercel.domain_detach', takeDown: 'vercel.take_down',
} as const;

const POLL_MS = 5000;
/** How many polls a step waits for production to show a deployment (Rulings 61, 63): 2 minutes at 5 s. */
const PRODUCTION_POLLS = 24;
/** How often the project step reads back a project it created before it gives up (one minute by default). */
const PROJECT_READBACK_POLLS = 12;
/** `deploy --no-wait` returns once the files are up; a large folder takes a while. */
const DEPLOY_TIMEOUT_MS = 15 * 60_000;
/** A check through `vercel curl` is two CLI runs, each with a sign-in and an API call. */
const CURL_CHECK_TIMEOUT_MS = 90_000;
/** The deployment meta that carries the upload's idempotency key (`deploy --meta`, `list --meta`: CLI source). */
const META_KEY = 'orqestriaStep';
const LINK_FOLDER = 'vercel-link';
const LIST_LIMIT = '20';
const TAIL_LINES = 20;
const MASK = '••••'; // i18n-ignore: the run log's own mask
/** A multi-line value's lines are masked on their own from this length (as the run log does). */
const MIN_MASKED_PART = 6;

/** What Vercel accepts as a project name (spikes §4), starting with a letter or digit so it can never read as a flag. */
const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const MAX_PROJECT_NAME = 100;
const FALLBACK_PROJECT_NAME = 'site';
const MAX_SUFFIX = 1000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A team slug (or id) for `--scope`: it starts with a letter or digit, so it can never read as a flag. */
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]+$/;
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const RECORD_ID = /^rec_[A-Za-z0-9]+$/;
/** How a redirecting host answers (M2-5): permanent, and the method kept. */
const REDIRECT_STATUS = 308;
/** `dns ls` gives at most 100 records a page (CLI source); a zone of more than this many pages is not read as a whole. */
const ZONE_PAGE = '100';
const ZONE_PAGES = 10;
/**
 * Why `dns ls` could not list a zone that means this account cannot set its records (I2): the zone is in another
 * account or team, or the answer is not a list this adapter reads. The guide shows the records instead.
 */
const ZONE_UNLISTED: ReadonlySet<string> = new Set(['domain_in_other_account', 'unknown']);
/** An API error for something that is not there, as `vercel api` prints it ("Error: <message> (<status>)"). */
const API_NOT_FOUND = /\(404\)/;
/** The `Inspect` line of `deploy` on stderr (spikes §6); the id is `dpl_` + group 1. */
const INSPECT_LINE = /^[ \t]*Inspect[ \t]+https:\/\/vercel\.com\/[^/\s]+\/[^/\s]+\/([A-Za-z0-9]+)[ \t]*$/;
const DEPLOYMENT_NOT_FOUND = /Can't find the deployment/i;

const SIGNED_OUT = /No existing credentials found|\bLogged out\b|token is not valid|token (?:has )?expired|invalid token|not (?:logged|signed) in/i;
const PAYMENT_REQUIRED = /\(402\)/;
const FORBIDDEN = /\(403\)|\bForbidden\b|don't have (?:permission|access)|do not have permission|Not authorized/i;
const RATE_LIMITED = /\(429\)|Too many requests|rate limit/i;
const UNAVAILABLE = /\(5\d\d\)|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout/i;

const BUILDING_STATES: ReadonlySet<string> = new Set(['INITIALIZING', 'QUEUED', 'BUILDING']);
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
const FOLDED: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };

type VerifyMethod = 'fetch' | 'curl' | 'provider';

/** What a failed CLI call means, before it becomes a step's error. */
interface Failure { reason: ErrorReason; transient: boolean; params?: Record<string, string | number>; logTail?: string }

/** A CLI call that failed, thrown through the helpers to the step, which turns it into its outcome. */
class CliFailure extends Error {
  readonly failure: Failure;
  readonly result: RunResult | null;

  constructor(failure: Failure, result: RunResult | null = null) {
    super(`vercel: ${failure.reason}`); // i18n-ignore: never shown; the step's outcome carries the typed reason
    this.failure = failure;
    this.result = result;
  }
}

interface Account { id: string; name: string; plan: string | null; teamId: string | null; scope: string; teams: Array<{ id: string; name: string; slug?: string }> }
interface Project { id: string; name: string; productionUrl: string | null }
interface ProjectSettings { gitLinked: boolean; productionBranch: string | null; protected: boolean; automationBypass: boolean }
interface Deployment { id: string; url: string; readyState: string; createdAt: number }
interface Listed { url: string; state: string; target: string | null; createdAt: number }
/** Where an earlier step left the deployment that is (or goes) live: its id, its address, and its own URL. */
interface Released { deploymentId: string; url: string; deploymentUrl: string }

/** One call of a step: its context, its input and the values to mask in what it keeps. */
interface StepRun { ctx: StepContext; input: Input; masks: string[] }

/** A step's input, as the plan wrote it. */
interface Input {
  projectName: string;
  accountId?: string;
  project?: 'existing' | 'create';
  projectId?: string | null;
  environment?: string;
  names?: string[];
  production?: boolean;
  alias?: string;
  method?: VerifyMethod;
  healthPath?: string | null;
  productionUrl?: string;
  zone?: string;
  hosts?: string[];
  redirects?: Array<{ host: string; to: string | null }>;
  changes?: DnsChange[];
  url?: string;
}

/** A domain step's input: the account, the project id and the zone are always there. */
interface DomainInput extends Input { accountId: string; projectId: string; zone: string }
interface DomainRun extends StepRun { input: DomainInput }

// ------------------------------------------------------------ project names

/**
 * The Vercel project name for a person's project name (Review Focus 4): accents folded
 * (`Tavaszi Kampány` → `tavaszi-kampany`), lowercase letters, digits, `.`, `_` and single hyphens
 * only, at most 100 characters, and `-2`, `-3`, … while `taken` says the name is in use.
 */
export async function vercelProjectName(name: string, taken: (name: string) => Promise<boolean>): Promise<string> {
  const base = slugOf(name);
  if (!(await taken(base))) return base;
  for (let n = 2; n <= MAX_SUFFIX; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${trimEnd(base.slice(0, MAX_PROJECT_NAME - suffix.length))}${suffix}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(`No free Vercel project name for ${JSON.stringify(name)}`); // i18n-ignore: a thousand taken names is a bug, not a case
}

function slugOf(name: string): string {
  const folded = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[ßæœøđðłþı]/g, (c) => FOLDED[c] ?? '');
  const slug = folded.replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[._-]+/, '');
  return trimEnd(slug.slice(0, MAX_PROJECT_NAME)) || FALLBACK_PROJECT_NAME;
}

function trimEnd(text: string): string {
  return text.replace(/[._-]+$/, '');
}

// ------------------------------------------------------------ the adapter

export class VercelAdapter implements DeployAdapter {
  readonly id = 'vercel' as const;
  readonly takesDown = true;
  private readonly tools: PublishTools;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly pollMs: number;
  /** The team every CLI call of the current target goes to (`--scope`), or null for the CLI's own. */
  private readonly scoped = new AsyncLocalStorage<string | null>();

  constructor(options: VercelAdapterOptions) {
    this.tools = options.tools;
    this.fetchFn = options.fetch;
    this.pollMs = options.pollMs ?? POLL_MS;
  }

  async capabilities(target?: DeploymentTarget): Promise<Capabilities> {
    return {
      runtimes: ['static', 'node'],
      // Frameworks run as Vercel's functions (compat.ts knows which); none of these runs on Vercel as such.
      features: { serverProcess: false, persistentDisk: false, workers: false, cron: false, websockets: false },
      rollback: await this.rollbackCapabilities(target),
      environments: ['test', 'live'],
      // A domain the person has is connected to the project (M2); none is ever bought (M2-10).
      dns: true,
      purchase: false,
    };
  }

  /** Live rolls back to an earlier production deployment; Test is a preview, and no recorded command puts an older one back. */
  async rollbackCapabilities(target?: DeploymentTarget): Promise<'code' | 'files_limited' | 'none'> {
    return target?.environment === 'test' ? 'none' : 'code';
  }

  validateConnection(target: DeploymentTarget): Promise<ConnectionCheck> {
    return this.within(target, () => this.connectionOf(target));
  }

  private async connectionOf(target: DeploymentTarget): Promise<ConnectionCheck> {
    try {
      const who = await this.whoami();
      if (!who) return { ok: false, error: { reason: 'login_expired' } };
      const account = { id: who.id, name: who.name, ...(who.plan ? { plan: who.plan } : {}) };
      const expected = accountIdOf(target);
      if (expected !== null && expected !== who.id) {
        return { ok: false, account, scopes: who.teams, error: { reason: 'login_expired', params: { cause: 'other_account' } } };
      }
      return { ok: true, account, scopes: who.teams };
    } catch (error) {
      if (error instanceof CliFailure) return { ok: false, error: sanitized(error.failure) };
      throw error;
    }
  }

  inspectTarget(target: DeploymentTarget): Promise<Json> {
    return this.within(target, () => this.targetFacts(target));
  }

  private async targetFacts(target: DeploymentTarget): Promise<Json> {
    try {
      const who = await this.whoami();
      const name = projectNameOf(target);
      const project = who && typeof name === 'string' ? await this.findProject(name) : null;
      const settings = project ? await this.projectSettings(project.name) : null;
      return {
        signedIn: who !== null,
        account: who ? { id: who.id, name: who.name, plan: who.plan } : null,
        project: project ? { id: project.id, name: project.name, productionUrl: project.productionUrl, ...settings } : null,
      };
    } catch (error) {
      if (error instanceof CliFailure) return { error: error.failure.reason };
      throw error;
    }
  }

  /**
   * The Vercel project called `name` in the signed-in scope, or null. `project list --filter` matches
   * substrings, so only an exact name counts; a page that may hide it is an answer nobody can give.
   */
  async findProject(name: string, ctx?: StepContext): Promise<Project | null> {
    // A name Vercel refuses names no project; it never reaches argv, where `-…` would read as a flag.
    if (!PROJECT_NAME.test(name)) return null;
    const result = await this.cli(['project', 'list', '--json', '--filter', name], { cwd: this.neutral(), ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    if (result.exitCode !== 0 || !isObject(data) || !Array.isArray(data['projects'])) throw new CliFailure(classify(result, data), result);
    const hit = data['projects'].find((entry): entry is Record<string, unknown> => isObject(entry) && entry['name'] === name && typeof entry['id'] === 'string');
    if (hit) return { id: hit['id'] as string, name, productionUrl: productionUrlOf(hit['latestProductionUrl']) };
    const next = isObject(data['pagination']) ? data['pagination']['next'] : null;
    if (next !== null && next !== undefined) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'lookup_incomplete' } });
    return null;
  }

  // ------------------------------------------------------------ plans

  plan(input: PlanInput): Promise<PlanDraft> {
    return this.within(input.target, () => this.draftOf(input));
  }

  private async draftOf(input: PlanInput): Promise<PlanDraft> {
    const { target, analysis, kind } = input;
    const caps = await this.capabilities(target);
    const dns = kind === 'dns';
    const publishes = !dns && kind !== 'take_down';
    // A domain or take-down plan publishes nothing: what the analysis says about the code, and what the site costs, are not its business.
    const notices = !publishes ? { warnings: [], blockers: [] } : analysisNotices(analysis, 'vercel', caps);
    const draft: PlanDraft = {
      steps: [], resourceDiff: [], dnsDiff: [], cost: publishes ? costOf(target) : [], quoteRefs: [], migrationPlan: null,
      rollbackPlan: { capability: caps.rollback, previousReleaseId: null }, downtime: 'none',
      warnings: [...notices.warnings], blockers: [...notices.blockers],
    };
    const refused = dns ? dnsRefusal(input) : null;
    if (refused) {
      draft.blockers.push(refused);
      return draft;
    }
    const name = projectNameOf(target);
    if (name === null || name === false) {
      draft.blockers.push({ code: name === null ? 'vercel_project_name_missing' : 'vercel_project_name_invalid' });
      return draft;
    }
    const accountId = accountIdOf(target);
    if (accountId === null) {
      draft.blockers.push({ code: 'vercel_account_missing' });
      return draft;
    }
    try {
      const who = await this.whoami();
      if (!who) {
        draft.blockers.push({ code: 'vercel_signed_out' });
        return draft;
      }
      if (who.id !== accountId) {
        draft.blockers.push({ code: 'vercel_other_account', params: { name: who.name } });
        return draft;
      }
      if (dns) return await this.dnsDraft(draft, input as DnsPlanInput, name, accountId);
      if (kind === 'take_down') return await this.takeDownDraft(draft, input, name, accountId);
      const project = await this.findProject(name);
      if (project && target.remoteResourceId && project.id !== target.remoteResourceId) {
        draft.blockers.push({ code: 'vercel_project_mismatch', params: { name } });
        return draft;
      }
      const preflight = step(STEP.preflight, 'preflight', 'none', 'safe', true, {
        projectName: name, accountId, project: project ? 'existing' : 'create', projectId: project?.id ?? null, environment: target.environment,
      });
      if (kind === 'rollback') return await this.rollbackDraft(draft, target, name, project, preflight, analysis);
      if (kind !== 'publish') {
        draft.blockers.push({ code: 'plan_kind_unsupported', params: { kind } });
        return draft;
      }
      return await this.publishDraft(draft, { target, analysis, name, who, project, preflight });
    } catch (error) {
      if (!(error instanceof CliFailure)) throw error;
      draft.blockers.push({ code: 'provider_check_failed', params: { provider: 'vercel', reason: error.failure.reason } });
      return draft;
    }
  }

  private async publishDraft(draft: PlanDraft, facts: {
    target: DeploymentTarget; analysis: ProjectAnalysis; name: string; who: Account; project: Project | null; preflight: PlannedStep;
  }): Promise<PlanDraft> {
    const { target, analysis, name, who, project, preflight } = facts;
    const live = target.environment === 'live';
    // The first deployment of a project becomes production, whatever was asked (spikes §6).
    if (!live && !project?.productionUrl) draft.blockers.push({ code: 'vercel_needs_live_first' });
    // Typing the name of a project the person already has uses it (Ruling 66), and that is said out loud
    // (Ruling 97): one this target has not published to yet (it has no project id of its own) has its Live
    // address replaced. A Test preview replaces nothing.
    if (live && project && target.remoteResourceId !== project.id) draft.warnings.push({ code: 'vercel_project_exists', params: { name } });
    let settings: ProjectSettings | null = null;
    if (project) {
      try {
        settings = await this.projectSettings(name);
      } catch (error) {
        if (!(error instanceof CliFailure)) throw error;
        // Ruling 60: publishing does not need the link; the person is told it is not known.
        draft.warnings.push({ code: 'provider_link_unknown' });
      }
    }
    if (settings?.gitLinked) {
      draft.warnings.push({ code: 'provider_deploys_on_push', params: { provider: 'Vercel', ...(settings.productionBranch ? { branch: settings.productionBranch } : {}) } }); // i18n-ignore: a product name
    }
    const names = Object.keys(target.secretRefs).sort();
    for (const bad of names.filter((envName) => !ENV_NAME.test(envName))) draft.blockers.push({ code: 'vercel_invalid_env_name', params: { name: bad } });

    draft.steps.push(preflight);
    if (!project) {
      draft.steps.push(step(STEP.project, 'prepare_resources', 'remote', 'reconcile', false, { projectName: name }));
      draft.resourceDiff.push({ action: 'create', item: 'vercel_project', name, paid: false });
    }
    if (names.length > 0) {
      draft.steps.push(step(STEP.env, 'settings', 'remote', 'safe', false, { projectName: name, names, environment: live ? 'production' : 'preview' }));
      for (const envName of names) draft.resourceDiff.push({ action: 'change', item: 'vercel_env', name: envName, paid: false });
    }
    const method = this.testCheck(draft, target, name, settings);
    // Vercel puts a `--prod` deployment live by itself once it is built: a stop must not fall between the
    // upload and the release, which would say "Cancelled" while the version goes live (Ruling 98).
    const upload = step(STEP.upload, 'upload', 'remote', 'reconcile', false, { projectName: name, production: live });
    draft.steps.push(live ? { ...upload, continueOnCancel: true } : upload);
    draft.resourceDiff.push({ action: 'create', item: 'vercel_deployment', name, paid: false });
    draft.steps.push(step(STEP.release, 'release', 'remote', 'reconcile', false, { projectName: name, production: live }));
    const label = `${name}-test-${who.scope}`;
    if (!live && DNS_LABEL.test(label)) {
      const alias = `${label}.vercel.app`;
      draft.steps.push(step(STEP.alias, 'release', 'remote', 'safe', false, { projectName: name, alias }));
      draft.resourceDiff.push({ action: 'change', item: 'vercel_alias', name: alias, paid: false });
    }
    draft.steps.push(step(STEP.verify, 'verify_app', 'none', 'safe', true, { projectName: name, method, healthPath: analysis.healthPath.value }));
    return draft;
  }

  /**
   * How a deployment is checked, and the bypass step a protected Test needs first (D29, Ruling 16).
   * Live is the public production address. A Test preview behind Vercel's protection is checked
   * through `vercel curl`, which needs the automation-bypass secret: an approved step creates it
   * when it is missing, unless the person declined, and then only Vercel's own state is read.
   * A project whose settings could not be read counts as protected.
   */
  private testCheck(draft: PlanDraft, target: DeploymentTarget, name: string, settings: ProjectSettings | null): VerifyMethod {
    if (target.environment === 'live') return 'fetch';
    if (settings && !settings.protected) return 'fetch';
    if (settings?.automationBypass) return 'curl';
    if (configurationOf(target)['automationBypass'] === false) {
      draft.warnings.push({ code: 'checked_through_provider' });
      return 'provider';
    }
    draft.steps.push(step(STEP.bypass, 'settings', 'remote', 'safe', false, { projectName: name }));
    draft.resourceDiff.push({ action: 'create', item: 'vercel_protection_bypass', name, paid: false });
    return 'curl';
  }

  /**
   * A rollback to the production deployment before the current one, the only one Hobby allows
   * (spikes §8): the newest ready production deployment older than the one the production address
   * serves now.
   */
  private async rollbackDraft(
    draft: PlanDraft, target: DeploymentTarget, name: string, project: Project | null, preflight: PlannedStep, analysis: ProjectAnalysis,
  ): Promise<PlanDraft> {
    if (target.environment !== 'live') {
      draft.blockers.push({ code: 'vercel_rollback_live_only' });
      return draft;
    }
    const productionUrl = project?.productionUrl ?? null;
    const current = productionUrl ? await this.inspectDeployment(hostOf(productionUrl)) : null;
    if (!productionUrl || !current) {
      draft.blockers.push({ code: 'vercel_nothing_to_roll_back' });
      return draft;
    }
    const candidate = (await this.listDeployments(name))
      .filter((entry) => entry.target === 'production' && entry.state === 'READY' && entry.url !== hostOf(current.url) && entry.createdAt < current.createdAt)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const previous = candidate ? await this.inspectDeployment(candidate.url) : null;
    if (!previous) {
      draft.blockers.push({ code: 'vercel_nothing_to_roll_back' });
      return draft;
    }
    draft.rollbackPlan = { capability: 'code', previousReleaseId: previous.id };
    draft.steps.push(preflight);
    draft.steps.push(step(STEP.rollback, 'release', 'remote', 'reconcile', false, { projectName: name, productionUrl, deploymentUrl: previous.url }));
    draft.resourceDiff.push({ action: 'change', item: 'vercel_production', name: previous.id, paid: false });
    draft.steps.push(step(STEP.verify, 'verify_app', 'none', 'safe', true, { projectName: name, method: 'fetch', healthPath: analysis.healthPath.value }));
    return draft;
  }

  /**
   * A plan for a domain binding (see the header). Every step names the account, the target's project id
   * and the zone, so each can check that nothing moved since the plan; the engine adds the subject.
   */
  private async dnsDraft(draft: PlanDraft, input: DnsPlanInput, name: string, accountId: string): Promise<PlanDraft> {
    const { target, subject, binding } = input;
    const projectId = target.remoteResourceId;
    const project = await this.findProject(name);
    if (project === null || project.id !== projectId) {
      draft.blockers.push({ code: 'vercel_project_mismatch', params: { name } });
      return draft;
    }
    const base = { projectName: name, accountId, projectId, zone: binding.zone };
    const hosts = hostsOf(binding);
    // The way www should redirect once the plan ran: the one asked for (Make Primary), else the binding's own.
    const mode = subject.wwwMode ?? binding.wwwMode;
    switch (subject.action) {
      case 'connect': {
        draft.steps.push(step(STEP.domainAdd, 'domain_dns', 'remote', 'reconcile', false, { ...base, hosts }));
        for (const host of hosts) draft.resourceDiff.push({ action: 'create', item: 'vercel_domain', name: host, paid: false });
        if (binding.kind === 'apex') redirectStep(draft, binding, base, mode);
        draft.steps.push(step(STEP.domainRecords, 'domain_dns', 'none', 'safe', true, { ...base, hosts }));
        return draft;
      }
      case 'records':
        return this.recordsDraft(draft, binding, base);
      case 'redirect':
        if (binding.kind === 'apex') redirectStep(draft, binding, base, mode);
        else draft.blockers.push({ code: 'domain_redirect_apex_only' });
        return draft;
      case 'disconnect': {
        // The host that redirects goes first, so no host ever redirects to one that is gone.
        const detach = binding.kind === 'apex' ? redirectsOf(binding).map((redirect) => redirect.host).reverse() : hosts;
        draft.steps.push(step(STEP.domainDetach, 'domain_dns', 'remote', 'reconcile', false, { ...base, hosts: detach }));
        for (const host of detach) draft.resourceDiff.push({ action: 'remove', item: 'vercel_domain', name: host, paid: false });
        return draft;
      }
      default:
        draft.blockers.push({ code: 'plan_kind_unsupported', params: { kind: 'dns' } });
        return draft;
    }
  }

  /**
   * The records a binding on Vercel DNS needs (M2-4), against the zone as Vercel lists it: planRecords' lines
   * are the plan's dnsDiff, and the apply step does exactly them. Any other DNS host gets the guide, not a plan.
   */
  private async recordsDraft(draft: PlanDraft, binding: DomainBinding, base: { [key: string]: Json }): Promise<PlanDraft> {
    if (!binding.facts?.dnsHost.vercel) {
      draft.blockers.push({ code: 'domain_not_on_vercel_dns' });
      return draft;
    }
    if (binding.wanted.length === 0) {
      draft.blockers.push({ code: 'domain_records_unknown' });
      return draft;
    }
    let zone: ZoneEntry[];
    try {
      zone = await this.zoneRecords(binding.zone);
    } catch (error) {
      // The zone is in another account or team, or the list is not one this adapter reads: Orqestria cannot set its
      // records, and the guide shows them for the person to set where the zone is managed (I2). Anything passing
      // (the network, a sign-in) stays a check to make again.
      if (!(error instanceof CliFailure) || !ZONE_UNLISTED.has(error.failure.reason)) throw error;
      draft.blockers.push({ code: 'vercel_dns_zone_unlisted', params: { zone: binding.zone } });
      return draft;
    }
    const ownership: WantedRecord[] = binding.ownership ? [{ type: 'TXT', name: binding.ownership.name, values: [binding.ownership.value] }] : [];
    // Mail that goes through the apex keeps the apex as it is when www is the address (I3): only www is set.
    const wanted = apexKept(binding.facts, binding.wwwMode) ? withoutApex(binding.wanted) : binding.wanted;
    let changes: DnsChange[];
    try {
      changes = planRecords({ facts: binding.facts, wanted: [...wanted, ...ownership], existing: zone });
    } catch (error) {
      if (error instanceof DomainError && error.details?.['reason'] === 'mail_on_apex') {
        draft.blockers.push({ code: 'mail_on_apex', params: mailParams(binding.zone, error.details['host'], error.details['alias']) });
        return draft;
      }
      const refused = protectedRecordOf(error);
      if (!refused) throw error;
      draft.blockers.push({ code: 'dns_protected_record', params: refused });
      return draft;
    }
    // A record Vercel made itself is never removed (vercelDomains.ts, changeSetOf).
    const set = changeSetOf(changes, zone);
    if ('problem' in set) {
      draft.blockers.push({ code: set.problem === 'system_record' ? 'vercel_dns_system_record' : 'dns_zone_changed', params: { name: set.name } });
      return draft;
    }
    const lines = changes.map(jsonOfChange);
    draft.dnsDiff = lines;
    draft.steps.push(step(STEP.dnsApply, 'domain_dns', 'dns', 'reconcile', false, { ...base, changes: lines }));
    return draft;
  }

  // ------------------------------------------------------------ steps

  applyStep(ctx: StepContext): Promise<StepOutcome> {
    return this.within(ctx.target, () => this.perform(ctx));
  }

  /** The steps of a rollback plan; the same steps as applyStep runs them. */
  rollback(ctx: StepContext): Promise<StepOutcome> {
    return this.within(ctx.target, () => this.perform(ctx));
  }

  private async perform(ctx: StepContext): Promise<StepOutcome> {
    const input = inputOf(ctx.step.input);
    if (!input) return failed({ reason: 'unknown', transient: false, params: { cause: 'bad_input' } });
    const run: StepRun = { ctx, input, masks: this.masksOf(ctx) };
    try {
      switch (ctx.step.key) {
        case STEP.preflight: return await this.preflight(run);
        case STEP.project: return await this.project(run);
        case STEP.env: return await this.env(run);
        case STEP.bypass: return await this.bypass(run);
        case STEP.upload: return await this.upload(run);
        case STEP.release: return await this.release(run);
        case STEP.alias: return await this.alias(run);
        case STEP.rollback: return await this.rollbackStep(run);
        case STEP.verify: return await this.verifyStep(run);
        case STEP.domainAdd: return await this.domainAdd(domainRunOf(run));
        case STEP.domainRedirect: return await this.domainRedirect(domainRunOf(run));
        case STEP.domainRecords: return await this.domainRecords(domainRunOf(run));
        case STEP.dnsApply: return await this.dnsApply(domainRunOf(run));
        case STEP.domainDetach: return await this.domainDetach(domainRunOf(run));
        case STEP.takeDown: return await this.takeDown(run);
        default: return failed({ reason: 'unknown', transient: false, params: { cause: 'unknown_step' } });
      }
    } catch (error) {
      if (!(error instanceof CliFailure)) throw error;
      const { failure, result } = error;
      return failed(result ? { ...failure, logTail: tailOf(result.stderr, run.masks) } : failure);
    }
  }

  /**
   * The target's values, registered with the run log before the CLI prints anything (the build log
   * of a project may echo one), and kept to mask what a step keeps. A value that is missing is the
   * env step's to report.
   */
  private masksOf(ctx: StepContext): string[] {
    const values: string[] = [];
    for (const name of Object.keys(ctx.target.secretRefs)) {
      try {
        values.push(ctx.secret(name));
      } catch {
        // Missing: only the env step needs every value, and it asks for each again.
      }
    }
    return values;
  }

  /** The signed-in account when it is the plan's, else the step's failure. */
  private async plannedAccount({ ctx, input }: StepRun): Promise<{ who: Account } | { refused: StepOutcome }> {
    const who = await this.whoami(ctx);
    if (!who) return { refused: failed({ reason: 'login_expired', transient: false }) };
    if (who.id !== input.accountId) return { refused: failed({ reason: 'login_expired', transient: false, params: { cause: 'other_account' } }) };
    return { who };
  }

  /**
   * Deletes the project (`project rm --yes`) whose stored id still answers under the planned name, reads
   * back that the id is gone, then waits for the address to stop answering: Vercel may serve a stored copy
   * for a while, which is said (`addressAnswers`) and never called a failure, since the project is gone.
   */
  private async takeDown(run: StepRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const id = input.projectId;
    if (!id) return failed({ reason: 'unknown', transient: false, params: { cause: 'bad_input' } });
    const account = await this.plannedAccount(run);
    if ('refused' in account) return account.refused;
    const project = await this.projectById(id, ctx);
    if (project) {
      if (project.name !== input.projectName) return failed({ reason: 'plan_changed', transient: false, params: { cause: 'project_replaced' } });
      ctx.recordOperation(id);
      const removed = await this.cli(['project', 'rm', project.name, '--yes'], { cwd: this.neutral(), ctx });
      if (removed.exitCode !== 0) throw new CliFailure(classify(removed), removed);
      for (let poll = 0; await this.projectById(id, ctx); poll++) {
        if (poll >= PROJECT_READBACK_POLLS || !(await pause(this.pollMs, ctx.signal))) return { state: 'outcome_unknown' };
      }
    }
    ctx.checkpoint({ addressAnswers: input.url ? await this.stillAnswers(input.url, ctx.signal) : false });
    return { state: 'succeeded' };
  }

  /** Whether the address still answers after a minute of looks: Vercel answers 404 for a deployment it does not have. */
  private async stillAnswers(url: string, signal: AbortSignal): Promise<boolean> {
    let answers = false;
    for (let poll = 0; ; poll++) {
      try {
        const response = await (this.fetchFn ?? fetch)(url, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
        await response.body?.cancel();
        answers = response.status !== 404;
        if (!answers) return false;
      } catch {
        // No answer says nothing about the site: the next look may.
      }
      if (poll >= PROJECT_READBACK_POLLS || !(await pause(this.pollMs, signal))) return answers;
    }
  }

  private async preflight(run: StepRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const account = await this.plannedAccount(run);
    if ('refused' in account) return account.refused;
    const { who } = account;
    const project = await this.findProject(input.projectName, ctx);
    if (input.project === 'existing') {
      if (!project) return failed({ reason: 'plan_changed', transient: false, params: { cause: 'project_missing' } });
      if (input.projectId && project.id !== input.projectId) return failed({ reason: 'plan_changed', transient: false, params: { cause: 'project_replaced' } });
    } else if (project) {
      // Someone made a project of that name since the plan: deploying into it would publish over theirs.
      return failed({ reason: 'plan_changed', transient: false, params: { cause: 'project_exists' } });
    }
    if (input.environment === 'test' && !project?.productionUrl) {
      return failed({ reason: 'plan_changed', transient: false, params: { cause: 'vercel_needs_live_first' } });
    }
    ctx.checkpoint({ orgId: who.teamId, scope: who.scope, projectId: project?.id ?? null });
    // The project is confirmed: its id goes on the target, so a project replaced later is told apart (M5).
    return project ? { state: 'succeeded', remoteResourceId: project.id } : { state: 'succeeded' };
  }

  /** Looks the name up first (`project create` on a taken name says "added" and reuses it), creates it, and reads it back. */
  private async project({ ctx, input }: StepRun): Promise<StepOutcome> {
    const owned = ownsOperation(ctx.step);
    let project = await this.findProject(input.projectName, ctx);
    if (!project && !owned) {
      const created = await this.cli(['project', 'create', input.projectName], { cwd: this.neutral(), ctx });
      if (created.exitCode !== 0) throw new CliFailure(classify(created), created);
      project = await this.readBack(input.projectName, ctx);
    }
    if (!project) return failed({ reason: 'unknown', transient: false, params: { cause: 'project_not_created' } });
    if (!owned) ctx.recordOperation(project.id);
    ctx.checkpoint({ projectId: project.id });
    return { state: 'succeeded', output: { projectId: project.id }, remoteResourceId: project.id };
  }

  /**
   * A project Vercel has just created shows in `project list` a few seconds later (Task 22's real run:
   * the read-back right after `project create` found nothing). Asks again for up to
   * PROJECT_READBACK_POLLS polls before the step calls it not created.
   */
  private async readBack(name: string, ctx: StepContext): Promise<Project | null> {
    for (let poll = 0; ; poll++) {
      const project = await this.findProject(name, ctx);
      if (project || poll >= PROJECT_READBACK_POLLS || !(await pause(this.pollMs, ctx.signal))) return project;
    }
  }

  /**
   * Each value in one environment only: `env rm` without `--environment` removes the name from
   * every environment, and the positional `env add NAME preview` adds nothing without a terminal
   * (spikes §5, §15.2). The value goes on stdin, then the list is read back.
   */
  private async env({ ctx, input, masks }: StepRun): Promise<StepOutcome> {
    const environment = input.environment === 'production' ? 'production' : 'preview';
    const names = input.names ?? [];
    const values = names.map((name) => [name, ctx.secret(name)] as const);
    const folder = await this.linkFolder(ctx, input.projectName);
    for (const [name, value] of values) {
      const removed = await this.cli(['env', 'rm', name, '--environment', environment, '--yes'], { cwd: folder, ctx });
      if (removed.exitCode !== 0 && reasonOf(parseJson(removed.stdout)) !== 'env_not_found') throw new CliFailure(classify(removed), removed);
      const added = await this.cli(['env', 'add', name, '--environment', environment], { cwd: folder, ctx, stdin: value });
      if (added.exitCode !== 0) throw new CliFailure(classify(added), added);
    }
    const listed = await this.cli(['env', 'ls', '--json'], { cwd: folder, ctx });
    const data = parseJson(listed.stdout);
    if (listed.exitCode !== 0 || !isObject(data) || !Array.isArray(data['envs'])) throw new CliFailure(classify(listed, data), listed);
    const envs = data['envs'].filter(isObject);
    const missing = names.find((name) => !envs.some((entry) => entry['key'] === name && Array.isArray(entry['target']) && entry['target'].includes(environment)));
    if (missing !== undefined) return failed({ reason: 'unknown', transient: false, params: { cause: 'env_not_saved', name: mask(missing, masks) } });
    return { state: 'succeeded', output: { names } };
  }

  /**
   * Creates the project's automation-bypass secret, once (D29, Ruling 16): `vercel curl` would make
   * one by itself on first use, unasked. The command S1 recorded prints no secret; the read-back
   * (`project protection --json`, which prints the secrets as keys) is never logged.
   */
  private async bypass({ ctx, input }: StepRun): Promise<StepOutcome> {
    const folder = await this.linkFolder(ctx, input.projectName);
    if (await this.hasBypass(folder, ctx)) return { state: 'succeeded' };
    const enabled = await this.cli(['project', 'protection', 'enable', input.projectName, '--protection-bypass', '--json'], { cwd: folder, ctx });
    if (enabled.exitCode !== 0) throw new CliFailure(classify(enabled), enabled);
    if (!(await this.hasBypass(folder, ctx))) return failed({ reason: 'unknown', transient: false, params: { cause: 'bypass_not_created' } });
    return { state: 'succeeded' };
  }

  /**
   * Uploads the exported commit and records the deployment id the moment the `Inspect` line names
   * it, before the upload ends: a crash or a dropped connection after that is followed up by that
   * id, never by a second deploy. `--meta` carries the attempt's idempotency key, so an attempt
   * that died before any id came can still be found. With the id recorded, it only collects.
   */
  private async upload({ ctx, input, masks }: StepRun): Promise<StepOutcome> {
    const attempt = ctx.step.attempt;
    if (ownsOperation(ctx.step) && ctx.step.providerOperationId) {
      const id = ctx.step.providerOperationId;
      const deployment = await this.inspectDeployment(id, ctx);
      if (!deployment) return failed({ reason: 'unknown', transient: false, params: { cause: 'deployment_missing' } });
      ctx.checkpoint({ deploymentId: id, url: deployment.url, attempt });
      return { state: 'succeeded', output: { deploymentId: id, url: deployment.url } };
    }
    const folder = await ctx.source();
    const key = ctx.step.idempotencyKey;
    const args = ['deploy', '--project', input.projectName, '--no-wait', ...(key ? ['--meta', `${META_KEY}=${key}`] : []), ...(input.production ? ['--prod'] : [])];
    let id: string | null = null;
    const found = (candidate: string): void => {
      if (id !== null || !DEPLOYMENT_ID.test(candidate)) return;
      id = candidate;
      ctx.recordOperation(candidate);
      ctx.checkpoint({ deploymentId: candidate, attempt });
    };
    const result = await this.cli(args, {
      cwd: folder, ctx, timeoutMs: DEPLOY_TIMEOUT_MS,
      onLine: (line, stream) => {
        const match = stream === 'stderr' ? INSPECT_LINE.exec(line) : null;
        if (match) found(`dpl_${match[1]}`);
      },
    });
    const data = parseJson(result.stdout);
    const deployment = isObject(data) && isObject(data['deployment']) ? data['deployment'] : null;
    if (typeof deployment?.['id'] === 'string') found(deployment['id']);
    if (isObject(data) && data['status'] === 'ok' && id !== null && typeof deployment?.['url'] === 'string') {
      const url = httpsOf(deployment['url']);
      ctx.checkpoint({ deploymentId: id, url, attempt });
      return { state: 'succeeded', output: { deploymentId: id, url } };
    }
    if (reasonOf(data) === 'build_failed') return failed({ reason: 'build_failed', transient: false, logTail: tailOf(result.stderr, masks) });
    // Vercel has the deployment (Ruling 62): whatever went wrong after that, the engine follows the
    // recorded id and collects or polls it; a permanent failure would leave a `--prod` deployment
    // going live behind a failed run.
    if (id !== null) return failed({ ...classify(result, data), transient: true, logTail: tailOf(result.stderr, masks) });
    if (reasonOf(data) === 'project_not_found') return failed({ reason: 'plan_changed', transient: false, params: { cause: 'project_missing' } });
    throw new CliFailure(classify(result, data), result);
  }

  /**
   * Records the upload's deployment id as its own operation at once (Ruling 34), so a success the
   * provider confirms always comes back here to be collected, then waits for the build: ready is
   * the release; an error is `build_failed` with the build log.
   */
  private async release(run: StepRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const owned = ownsOperation(ctx.step) && ctx.step.providerOperationId !== null;
    const id = owned ? ctx.step.providerOperationId : await this.uploadedDeployment(ctx, input.projectName);
    if (!id) return failed({ reason: 'unknown', transient: false, params: { cause: 'no_deployment' } });
    if (!owned) ctx.recordOperation(id);
    if (!input.production) return this.released(run, id);
    // A Live deployment goes to production by itself: from here on a read that fails is transient, so the
    // engine follows the recorded id and asks again, and a lookup that cannot answer is left to the person
    // (Ruling 96, the class of Ruling 62). A permanent failure would end the run while production moves.
    try {
      return await this.released(run, id);
    } catch (error) {
      if (error instanceof CliFailure) return transientFailure(error, run.masks);
      throw error;
    }
  }

  /** The release step once its deployment id is recorded: waits for the build, then (Live) for production to show it. */
  private async released(run: StepRun, id: string): Promise<StepOutcome> {
    const { ctx, input } = run;
    const deployment = await this.inspectDeployment(id, ctx);
    if (!deployment) return failed({ reason: 'unknown', transient: false, params: { cause: 'deployment_missing' } });
    if (BUILDING_STATES.has(deployment.readyState)) return { state: 'waiting_provider', pollAfterMs: this.pollMs };
    if (deployment.readyState === 'ERROR') {
      // The build log is on stderr, and `inspect --logs` exits 1 for a failed deployment (spikes §6).
      const logs = await this.cli(['inspect', id, '--logs'], { cwd: this.neutral(), ctx });
      return failed({ reason: 'build_failed', transient: false, logTail: tailOf(logs.stderr, run.masks) });
    }
    if (deployment.readyState !== 'READY') return failed({ reason: 'unknown', transient: false, params: { cause: 'deployment_state', state: deployment.readyState } });
    let url = deployment.url;
    if (input.production) {
      // Ready is no proof that production moved (Ruling 61): the domains are assigned after it, or not
      // at all when the project is set so. Live is released once its address serves this deployment.
      const production = await this.productionServing(input.projectName, ctx);
      if (production?.deploymentId !== id) {
        const since = sinceOf(ctx.step.checkpoint, id, 'productionSince') ?? new Date().toISOString();
        if (elapsedMs(since) >= this.waitLimitMs()) {
          return failed({ reason: 'provider_unavailable', transient: false, params: { cause: 'production_not_moved' } });
        }
        ctx.checkpoint({ deploymentId: id, productionSince: since });
        return { state: 'waiting_provider', pollAfterMs: this.pollMs };
      }
      url = production.url;
    }
    ctx.checkpoint({ deploymentId: id, url, deploymentUrl: deployment.url });
    return { state: 'succeeded', release: { providerReleaseId: id, url }, output: { deploymentId: id, url } };
  }

  /** The project's production address and the deployment it serves now (`inspect <host>`, source-only), or null when it has none. */
  private async productionServing(projectName: string, ctx?: StepContext): Promise<{ url: string; deploymentId: string | null } | null> {
    const url = (await this.findProject(projectName, ctx))?.productionUrl ?? null;
    if (!url) return null;
    return { url, deploymentId: (await this.inspectDeployment(hostOf(url), ctx))?.id ?? null };
  }

  /** How long a step waits for production to show a deployment: PRODUCTION_POLLS polls (2 minutes by default). */
  private waitLimitMs(): number {
    return PRODUCTION_POLLS * this.pollMs;
  }

  /**
   * The deployment the upload made: from its checkpoint (of its last attempt), its operation id, or,
   * for an upload Vercel confirmed by its idempotency key alone, by that key in the deployment meta.
   */
  private async uploadedDeployment(ctx: StepContext, projectName: string): Promise<string | null> {
    const upload = ctx.earlier(STEP.upload);
    if (!upload) return null;
    const saved = isObject(upload.checkpoint) ? upload.checkpoint : null;
    if (typeof saved?.['deploymentId'] === 'string' && saved['attempt'] === upload.attempt) return saved['deploymentId'];
    if (upload.providerOperationId && ownsOperation(upload)) return upload.providerOperationId;
    if (!upload.idempotencyKey) return null;
    const [listed] = await this.deploymentsByKey(projectName, upload.idempotencyKey, ctx);
    return listed ? (await this.inspectDeployment(listed.url, ctx))?.id ?? null : null;
  }

  /** Points the stable Test address at the preview (D29) and checks that it does. */
  private async alias({ ctx, input }: StepRun): Promise<StepOutcome> {
    const released = releasedOf(ctx);
    const alias = input.alias ?? '';
    if (!released || !HOST.test(alias)) return failed({ reason: 'unknown', transient: false, params: { cause: 'no_deployment' } });
    const folder = await this.linkFolder(ctx, input.projectName);
    const set = await this.cli(['alias', 'set', released.deploymentUrl, alias], { cwd: folder, ctx });
    if (set.exitCode !== 0) throw new CliFailure(classify(set), set);
    const now = await this.inspectDeployment(alias, ctx);
    if (now?.id !== released.deploymentId) return failed({ reason: 'unknown', transient: true, params: { cause: 'alias_not_moved' } });
    const address = `https://${alias}`;
    ctx.checkpoint({ alias: address });
    // The release answers at the stable address from now on: Open goes there (D29, Ruling 99 M3).
    return { state: 'succeeded', output: { alias: address }, release: { providerReleaseId: released.deploymentId, url: address } };
  }

  /**
   * Rolls production back to `plan.rollbackPlan.previousReleaseId` (spikes §8), at most once per run
   * (Ruling 63). The target is recorded as the operation first, and every attempt reads where the
   * production address points before anything else: there already, the step is done. Once the
   * command went out (checkpoint `commandSent`), it is never sent again; the step waits until
   * production shows the deployment, and `inspectOperation` says how long that may take.
   */
  private async rollbackStep(run: StepRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const id = ctx.plan.rollbackPlan.previousReleaseId;
    const productionUrl = input.productionUrl ?? '';
    if (!id || !DEPLOYMENT_ID.test(id) || !HOST.test(hostOf(productionUrl))) {
      return failed({ reason: 'unknown', transient: false, params: { cause: 'no_deployment' } });
    }
    const owned = ownsOperation(ctx.step);
    if (!owned) ctx.recordOperation(id);
    // Once the command went out, production may have moved: a read that fails is transient then, so the
    // engine asks Vercel about it and leaves an answer nobody can give to the person (Ruling 96). Before
    // the command, nothing changed and a failure stands.
    let sent = sinceOf(ctx.step.checkpoint, id, 'sentAt') !== null;
    try {
      // Every attempt looks first (Ruling 63): production already there needs no command.
      let now = await this.inspectDeployment(hostOf(productionUrl), ctx);
      if (now?.id !== id && !owned && !sent) {
        const folder = await this.linkFolder(ctx, input.projectName);
        const result = await this.cli(['rollback', id, '--yes'], { cwd: folder, ctx });
        if (result.exitCode !== 0) {
          // Hobby rolls back only to the previous production deployment (spikes §8).
          if (PAYMENT_REQUIRED.test(result.stderr)) {
            return failed({ reason: 'permission_denied', transient: false, params: { plan: 'hobby' }, logTail: tailOf(result.stderr, run.masks) });
          }
          throw new CliFailure(classify(result), result);
        }
        // Sent: never again in this run. Until production shows it, the step waits (inspectOperation).
        ctx.checkpoint({ deploymentId: id, commandSent: true, sentAt: new Date().toISOString() });
        sent = true;
        now = await this.inspectDeployment(hostOf(productionUrl), ctx);
      }
      if (now?.id !== id) return { state: 'waiting_provider', pollAfterMs: this.pollMs };
      ctx.checkpoint({ deploymentId: id, url: productionUrl, deploymentUrl: now.url });
      return { state: 'succeeded', release: { providerReleaseId: id, url: productionUrl }, output: { deploymentId: id, url: productionUrl } };
    } catch (error) {
      if (sent && error instanceof CliFailure) return transientFailure(error, run.masks);
      throw error;
    }
  }

  /**
   * D18 for what was just released: the answer must carry the deployment id. The result is kept in
   * the checkpoint (`verifiedBy`: `app` when the app's answer was read, `provider` when only
   * Vercel's own state was), which is how the run later tells a checked Test from one checked
   * through Vercel (D29 option 3).
   */
  private async verifyStep({ ctx, input }: StepRun): Promise<StepOutcome> {
    const released = releasedOf(ctx);
    if (!released) return failed({ reason: 'unknown', transient: false, params: { cause: 'no_deployment' } });
    const healthPath = input.healthPath ?? null;
    const versionMarker: VersionMarker = { bodyAttribute: 'data-deployment-id', value: released.deploymentId };
    let verifiedBy: 'app' | 'provider' = 'app';
    let result: VerificationResult;
    let cliError: CliFailure | null = null;
    if (input.method === 'provider') {
      verifiedBy = 'provider';
      const deployment = await this.inspectDeployment(released.deploymentId, ctx);
      const ok = deployment?.readyState === 'READY';
      result = { ok, checks: [{ code: 'checked_through_provider', ok }] };
    } else if (input.method === 'curl') {
      const folder = await this.linkFolder(ctx, input.projectName);
      const curl = this.curlFetch(folder, ctx, (error) => {
        cliError ??= error;
      });
      result = await verifyApp({ url: released.deploymentUrl, healthPath, versionMarker, provider: 'vercel', fetch: curl, timeoutMs: CURL_CHECK_TIMEOUT_MS });
    } else {
      result = await verifyApp({ url: released.url, healthPath, versionMarker, provider: 'vercel', ...(this.fetchFn ? { fetch: this.fetchFn } : {}) });
      if (ctx.target.environment === 'live') result = markerOptional(result);
    }
    if (cliError !== null) throw cliError;
    ctx.checkpoint({ verifiedBy, ok: result.ok, checks: result.checks as Json });
    if (result.ok) return { state: 'succeeded', output: { verifiedBy, checks: result.checks as Json } };
    return failed(verificationFailure(result));
  }

  /**
   * A fetch for verifyApp that asks through `vercel curl`, which carries the bypass secret past
   * Vercel's protection: the status first, then the body, in the forms S1 recorded (no
   * `--non-interactive`, which would reach curl; `-Q` before the `--`, which PublishTools does).
   */
  private curlFetch(folder: string, ctx: StepContext, report: (error: CliFailure) => void): typeof fetch {
    return async (address, init) => {
      const url = new URL(String(address instanceof Request ? address.url : address));
      const base = ['curl', `${url.pathname}${url.search}`, '--deployment', url.origin];
      const signal = init?.signal ?? ctx.signal;
      const options = { cwd: folder, timeoutMs: CURL_CHECK_TIMEOUT_MS, ...(signal ? { signal } : {}) };
      const status = await this.cli([...base, '--', '-s', '-o', '/dev/null', '-w', '%{http_code}'], options);
      const code = Number(status.stdout.trim());
      if (status.exitCode !== 0 || !Number.isInteger(code) || code < 200 || code > 599) {
        if (status.exitCode !== 0) report(new CliFailure(classify(status), status));
        throw new Error('vercel curl gave no status'); // i18n-ignore: verifyApp turns it into a failed check
      }
      const body = await this.cli([...base, '--', '-s'], options);
      if (body.exitCode !== 0) {
        report(new CliFailure(classify(body), body));
        throw new Error('vercel curl gave no body'); // i18n-ignore: verifyApp turns it into a failed check
      }
      return new Response(NULL_BODY_STATUSES.has(code) ? null : body.stdout, { status: code });
    };
  }

  // ------------------------------------------------------------ domain steps

  /**
   * Attaches each host the project does not have yet (`domains add <host> <project>`) and reads the list
   * back: a host there already is not added again (a retry, a second window). The operation is recorded
   * once Vercel took the first host, as the project step records its project: from then on an attempt that
   * owns it only collects, and a failure is transient, so the engine asks the list how far it got (the
   * Ruling 62 class). A refusal before that changed nothing and stands. When another account has the
   * domain, the TXT Vercel offers instead (its project domain list, or `domains verify`) makes the step
   * succeed with `ownership` set, also when a later host's refusal offers none; without one it fails
   * `domain_in_other_account`.
   */
  private async domainAdd(run: DomainRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const folder = await this.domainLink(run);
    const hosts = input.hosts ?? [];
    let offered: Ownership | null = null;
    if (!ownsOperation(ctx.step)) {
      const before = await this.projectDomains(input, folder, ctx);
      let recorded = false;
      try {
        for (const host of hosts.filter((candidate) => !before.has(candidate))) {
          const added = await this.addDomain(host, run, offered !== null);
          if (added === 'added' && !recorded) {
            ctx.recordOperation(hosts.join(','));
            recorded = true;
          }
          if (added !== 'added') offered ??= added;
        }
      } catch (error) {
        if (recorded && error instanceof CliFailure) return transientFailure(error, run.masks);
        throw error;
      }
    }
    const after = await this.projectDomains(input, folder, ctx);
    const attached = hosts.filter((host) => after.has(host));
    const ownership = offered ?? hosts.map((host) => after.get(host)?.ownership ?? null).find((found) => found !== null) ?? null;
    const output = { attached, ownership };
    ctx.checkpoint(output);
    if (attached.length === hosts.length || ownership !== null) return { state: 'succeeded', output };
    // Vercel said yes but does not list it (yet): the engine asks again, and a new attempt adds what is missing.
    return failed({ reason: 'unknown', transient: true, params: { cause: 'domain_not_attached' } });
  }

  /**
   * `domains add`: `added` once Vercel took it (the list says whether it is there), else, when another
   * account has the domain, the TXT Vercel offers, or null when it offers none but an earlier host's TXT
   * stands (`offeredBefore`). Any other refusal throws.
   */
  private async addDomain(host: string, run: DomainRun, offeredBefore: boolean): Promise<'added' | Ownership | null> {
    const result = await this.cli(['domains', 'add', host, run.input.projectName], { cwd: this.neutral(), ctx: run.ctx });
    if (result.exitCode === 0) return 'added';
    const failure = domainFailure(result, parseJson(result.stdout));
    if (failure.reason !== 'domain_in_other_account') throw new CliFailure(failure, result);
    // The refusal's next[] names `domains buy` and `transfer-in`: never run. Only the TXT is asked for.
    const offered = recordsOf((await this.verifyDomain(host, run)).data, host, run.input.zone).ownership;
    if (offered === null && !offeredBefore) throw new CliFailure(failure, result);
    return offered;
  }

  /**
   * Turns the redirects in the plan's order (the host that stops redirecting first, so there is never a loop),
   * each by `vercel api … -X PATCH` only where it is not so already, and reads them back. A host the connect
   * could not attach yet because Vercel asked for its ownership TXT is passed over.
   */
  private async domainRedirect(run: DomainRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const folder = await this.domainLink(run);
    const redirects = input.redirects ?? [];
    const pending = ownershipPending(ctx);
    const before = await this.projectDomains(input, folder, ctx);
    for (const { host, to } of redirects) {
      const now = before.get(host);
      if (!now && pending) continue;
      if (!now) return failed({ reason: 'unknown', transient: false, params: { cause: 'domain_not_attached' } });
      if (redirectIs(now, to)) continue;
      const fields = to === null ? ['-F', 'redirect=null', '-F', 'redirectStatusCode=null'] : ['-f', `redirect=${to}`, '-F', `redirectStatusCode=${REDIRECT_STATUS}`];
      const result = await this.cli(['api', `/v9/projects/${input.projectId}/domains/${host}`, '-X', 'PATCH', ...fields, '--raw'], { cwd: folder, ctx });
      if (result.exitCode !== 0) throw new CliFailure(classify(result, parseJson(result.stdout)), result);
    }
    const after = await this.projectDomains(input, folder, ctx);
    const unsaved = redirects.some(({ host, to }) => {
      const now = after.get(host);
      return now ? !redirectIs(now, to) : !pending;
    });
    if (unsaved) return failed({ reason: 'unknown', transient: true, params: { cause: 'redirect_not_saved' } });
    const output = { redirects: redirects.map(({ host, to }) => ({ host, to })) };
    ctx.checkpoint(output);
    return { state: 'succeeded', output };
  }

  /**
   * The records Vercel names for each host (`domains verify --json`, rank 1, M2-3), relative to the zone.
   * A domain another account has gives its ownership TXT first and no records; with neither, the step fails.
   */
  private async domainRecords(run: DomainRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    await this.account(run);
    const wanted: WantedRecord[] = [];
    let ownership: Ownership | null = null;
    for (const host of input.hosts ?? []) {
      const { result, data } = await this.verifyDomain(host, run);
      const found = recordsOf(data, host, input.zone);
      ownership ??= found.ownership;
      if (found.wanted) wanted.push(found.wanted);
      else if (!found.ownership) throw new CliFailure(withCause(domainFailure(result, data), 'no_recommendation'), result);
    }
    const output = { wanted: wanted.map(({ type, name, values, accepted }) => ({ type, name, values: [...values], ...(accepted && { accepted: accepted.map((set) => [...set]) }) })), ownership };
    ctx.checkpoint(output);
    return { state: 'succeeded', output };
  }

  /**
   * Sets the planned records in Vercel DNS (M2-4, M2-8): lists the zone, works out from it what is left to
   * do (vercelDomains.ts, changeSetOf: only the planned names, only the web records a replace line names,
   * never a record Vercel made, and a zone that changed beside the plan stops it before any change), does it
   * name by name, and lists the zone again. The operation (the zone) is recorded before the first change;
   * from then on a failure is transient, and the engine asks the zone how far it got.
   */
  private async dnsApply(run: DomainRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    await this.account(run);
    const planned = input.changes ?? [];
    if (!ownsOperation(ctx.step)) {
      const zone = await this.zoneRecords(input.zone, ctx);
      // Mail that reaches the apex since the plan was made: the apex's address is not moved (I3).
      const moved = movedNames(planned);
      const carriers = mailThroughIn(input.zone, zone, moved.map((move) => move.name));
      const mail = moved.find((move) => carriers.has(move.name));
      if (mail) {
        const hosts = carriers.get(mail.name) ?? [];
        const host = mail.name === '@' ? input.zone : `${mail.name}.${input.zone}`;
        return failed({ reason: 'unknown', transient: false, params: { cause: 'mail_on_apex', ...mailParams(input.zone, mail.name === '@' ? undefined : host, hosts.includes(host) ? undefined : hosts[0]) } });
      }
      const set = changeSetOf(planned, zone);
      if ('problem' in set) {
        return failed({ reason: set.problem === 'zone_changed' ? 'plan_changed' : 'unknown', transient: false, params: { cause: set.problem, name: set.name } });
      }
      if (set.changes.length > 0) ctx.recordOperation(input.zone);
      try {
        for (const change of set.changes) await this.changeName(input.zone, change, ctx);
      } catch (error) {
        if (error instanceof CliFailure) return transientFailure(error, run.masks);
        throw error;
      }
    }
    const after = await this.zoneRecords(input.zone, ctx);
    const applied = zoneSettled(planned, after) ? appliedOf(planned, after) : null;
    if (applied === null) return failed({ reason: 'unknown', transient: true, params: { cause: 'records_not_applied' } });
    const output = { applied };
    ctx.checkpoint(output);
    return { state: 'succeeded', output };
  }

  /** One name's records: the new ones in before the old ones go, so the name never stands empty, unless a CNAME (or ALIAS) cannot share it. */
  private async changeName(zone: string, change: NameChange, ctx: StepContext): Promise<void> {
    const add = async (): Promise<void> => {
      for (const record of change.add) {
        const result = await this.cli(['dns', 'add', zone, change.name, record.type, record.value], { cwd: this.neutral(), ctx });
        if (result.exitCode !== 0) throw new CliFailure(domainFailure(result, parseJson(result.stdout)), result);
      }
    };
    const remove = async (): Promise<void> => {
      for (const record of change.remove) {
        if (!RECORD_ID.test(record.id)) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'record_id' } });
        const result = await this.cli(['dns', 'rm', record.id, '--yes'], { cwd: this.neutral(), ctx });
        const data = parseJson(result.stdout);
        // Gone already (an earlier attempt): what was asked for is so. Vercel says it with a general reason and this
        // exact message (S5), so nothing else that reason covers passes.
        const gone = reasonOf(data) === 'api_error' && isObject(data) && data['message'] === `Record ${record.id} not found.`;
        if (result.exitCode !== 0 && !gone) throw new CliFailure(domainFailure(result, data), result);
      }
    };
    if (change.removeFirst) {
      await remove();
      await add();
    } else {
      await add();
      await remove();
    }
  }

  /**
   * Takes each host off the project (M2-9), the redirecting one first: `vercel api /v9/projects/<id>/domains/<host>
   * -X DELETE`, nothing else. Never `domains rm`, which removes the domain from the account with its Vercel DNS
   * zone, email records included; the registration is never touched. The CLI refuses a DELETE without a
   * terminal unless it is told not to ask: `--dangerously-skip-permissions` (measured, S5). A host another one
   * still redirects to cannot go first (409, S5), hence the order. A host already gone (404) counts as
   * detached; the list read back says.
   */
  private async domainDetach(run: DomainRun): Promise<StepOutcome> {
    const { ctx, input } = run;
    const folder = await this.domainLink(run);
    const hosts = input.hosts ?? [];
    if (!ownsOperation(ctx.step)) {
      const before = await this.projectDomains(input, folder, ctx);
      const attached = hosts.filter((host) => before.has(host));
      if (attached.length > 0) ctx.recordOperation(hosts.join(','));
      try {
        for (const host of attached) {
          const result = await this.cli(['api', `/v9/projects/${input.projectId}/domains/${host}`, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw'], { cwd: folder, ctx });
          if (result.exitCode !== 0 && !API_NOT_FOUND.test(stripControlSequences(result.stderr))) throw new CliFailure(classify(result, parseJson(result.stdout)), result);
        }
      } catch (error) {
        // A DELETE may have gone through: the engine asks the list, and a new attempt removes what is left.
        if (error instanceof CliFailure) return transientFailure(error, run.masks);
        throw error;
      }
    }
    const after = await this.projectDomains(input, folder, ctx);
    if (hosts.some((host) => after.has(host))) return failed({ reason: 'unknown', transient: true, params: { cause: 'domain_still_attached' } });
    const output = { detached: hosts };
    ctx.checkpoint(output);
    return { state: 'succeeded', output };
  }

  /** What every domain step checks first: the target's account is the one signed in, and its project is the one the plan named. */
  private async account({ ctx, input }: DomainRun): Promise<Account> {
    const who = await this.whoami(ctx);
    if (!who) throw new CliFailure({ reason: 'login_expired', transient: false });
    if (who.id !== input.accountId) throw new CliFailure({ reason: 'login_expired', transient: false, params: { cause: 'other_account' } });
    if (ctx.target.remoteResourceId !== input.projectId) throw new CliFailure({ reason: 'plan_changed', transient: false, params: { cause: 'project_replaced' } });
    return who;
  }

  /** account(), then the folder its `vercel api` calls run in: the target's project in the account's team, written by hand (Ruling 25). */
  private async domainLink(run: DomainRun): Promise<string> {
    const who = await this.account(run);
    if (!who.teamId) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'no_team' } });
    return writeLink(run.ctx.workDir, { projectId: run.input.projectId, orgId: who.teamId, projectName: run.input.projectName });
  }

  /** The project's domains by name (`vercel api /v9/projects/<id>/domains`); a list with a further page is an answer nobody can give. */
  private async projectDomains(input: { projectId: string; zone: string }, cwd: string, ctx?: StepContext): Promise<Map<string, ProjectDomain>> {
    const result = await this.cli(['api', `/v9/projects/${input.projectId}/domains`, '--raw'], { cwd, ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    const listed = result.exitCode === 0 ? projectDomainsOf(data, input.zone) : null;
    if (!listed) throw new CliFailure(classify(result, data), result);
    if (!listed.complete) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'lookup_incomplete' } });
    return listed.domains;
  }

  /** `domains verify <host> --project <name> --json`: its JSON is on stdout whatever the exit code (1 while the domain is not set up). */
  private async verifyDomain(host: string, run: DomainRun): Promise<{ result: RunResult; data: unknown }> {
    const result = await this.cli(['domains', 'verify', host, '--project', run.input.projectName, '--json'], { cwd: this.neutral(), ctx: run.ctx });
    return { result, data: parseJson(result.stdout) };
  }

  /** Every record of the zone in Vercel DNS (`dns ls <zone> --json`, page by page); a zone Vercel does not have here is `domain_in_other_account`. */
  private async zoneRecords(zone: string, ctx?: StepContext): Promise<ZoneEntry[]> {
    const records: ZoneEntry[] = [];
    let next: number | null = null;
    for (let page = 0; page < ZONE_PAGES; page++) {
      const args = ['dns', 'ls', zone, '--json', '--limit', ZONE_PAGE, ...(next === null ? [] : ['--next', String(next)])];
      const result = await this.cli(args, { cwd: this.neutral(), ...(ctx && { ctx }) });
      const data = parseJson(result.stdout);
      const listed = result.exitCode === 0 ? zonePageOf(data, zone) : null;
      if (!listed) throw new CliFailure(domainFailure(result, data), result);
      records.push(...listed.records);
      if (listed.next === null) return records;
      next = listed.next;
    }
    throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'lookup_incomplete' } });
  }

  // ------------------------------------------------------------ outside a run

  /**
   * How the step's operation is going (design §5.4): by the operation id its attempt recorded, else
   * by its idempotency key. For the release step, `succeeded` means the build has ended: the collect
   * call tells a release from a failed build, which the engine could only call `unknown`.
   */
  inspectOperation(target: DeploymentTarget, stepRow: DeploymentStep): Promise<'succeeded' | 'failed' | 'running' | 'unknown'> {
    return this.within(target, () => this.operationOf(stepRow));
  }

  private async operationOf(stepRow: DeploymentStep): Promise<'succeeded' | 'failed' | 'running' | 'unknown'> {
    const input = inputOf(stepRow.input);
    if (!input) return 'unknown';
    const id = stepRow.providerOperationId;
    try {
      switch (stepRow.key) {
        case STEP.project: {
          const project = await this.findProject(input.projectName);
          return project && (id === null || project.id === id) ? 'succeeded' : 'failed';
        }
        case STEP.upload: {
          if (id) return (await this.inspectDeployment(id)) ? 'succeeded' : 'failed';
          if (!stepRow.idempotencyKey) return 'unknown';
          return (await this.deploymentsByKey(input.projectName, stepRow.idempotencyKey)).length > 0 ? 'succeeded' : 'failed';
        }
        case STEP.release: {
          // A release starts nothing at Vercel before it records the id: with none, a new attempt is safe.
          if (!id) return 'failed';
          const deployment = await this.inspectDeployment(id);
          if (!deployment) return 'failed';
          if (BUILDING_STATES.has(deployment.readyState)) return 'running';
          if (!input.production || deployment.readyState !== 'READY') return 'succeeded';
          // Live (Ruling 61): running until production shows the deployment. Without a wait on record,
          // or past its limit, the collect call looks itself (and fails `production_not_moved` then).
          if ((await this.productionServing(input.projectName))?.deploymentId === id) return 'succeeded';
          const since = sinceOf(stepRow.checkpoint, id, 'productionSince');
          return since !== null && elapsedMs(since) < this.waitLimitMs() ? 'running' : 'succeeded';
        }
        case STEP.domainAdd:
        case STEP.domainDetach: {
          const domain = domainInputOf(input);
          if (!domain) return 'unknown';
          const listed = await this.projectDomains(domain, this.neutral());
          const attached = (domain.hosts ?? []).filter((host) => listed.has(host)).length;
          if (stepRow.key === STEP.domainAdd) return attached === (domain.hosts ?? []).length ? 'succeeded' : 'failed';
          return attached === 0 ? 'succeeded' : 'failed';
        }
        case STEP.takeDown: return input.projectId && (await this.projectById(input.projectId)) === null ? 'succeeded' : 'failed';
        case STEP.dnsApply: {
          const domain = domainInputOf(input);
          if (!domain) return 'unknown';
          // The plan's own lines are the step's input: nothing left to do is done; anything left, a new attempt does.
          return zoneSettled(domain.changes ?? [], await this.zoneRecords(domain.zone)) ? 'succeeded' : 'failed';
        }
        case STEP.rollback: {
          if (!id || !input.productionUrl) return 'failed';
          if ((await this.inspectDeployment(hostOf(input.productionUrl)))?.id === id) return 'succeeded';
          // Ruling 63: a rollback that was sent is never sent again; it is waited for, then left to the person.
          const sent = sinceOf(stepRow.checkpoint, id, 'sentAt');
          if (sent === null) return 'failed';
          return elapsedMs(sent) < this.waitLimitMs() ? 'running' : 'unknown';
        }
        default:
          return 'unknown';
      }
    } catch (error) {
      if (error instanceof CliFailure) return 'unknown';
      throw error;
    }
  }

  /**
   * Checks a release outside a run: Live by its production address, Test by Vercel's own state only,
   * because `vercel curl` would create the bypass secret by itself, a change no plan approved.
   */
  verify(target: DeploymentTarget, release: DeploymentRelease): Promise<VerificationResult> {
    return this.within(target, () => this.verifyRelease(target, release));
  }

  private async verifyRelease(target: DeploymentTarget, release: DeploymentRelease): Promise<VerificationResult> {
    const id = release.providerReleaseId;
    if (!id) return { ok: false, checks: [{ code: 'checked_through_provider', ok: false }] };
    if (target.environment === 'live' && release.url) {
      const configured = configurationOf(target)['healthPath'];
      const healthPath = typeof configured === 'string' && configured.startsWith('/') ? configured : null;
      return markerOptional(await verifyApp({
        url: release.url, healthPath, versionMarker: { bodyAttribute: 'data-deployment-id', value: id }, provider: 'vercel',
        ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
      }));
    }
    try {
      const ok = (await this.inspectDeployment(id))?.readyState === 'READY';
      return { ok, checks: [{ code: 'checked_through_provider', ok }] };
    } catch (error) {
      if (!(error instanceof CliFailure)) throw error;
      return { ok: false, checks: [{ code: 'checked_through_provider', ok: false, params: { reason: error.failure.reason } }] };
    }
  }

  // ------------------------------------------------------------ CLI reads

  /** Who is signed in, from `whoami --json` (spikes §3); null when nobody is. */
  private async whoami(ctx?: StepContext): Promise<Account | null> {
    const result = await this.cli(['whoami', '--json'], { cwd: this.neutral(), ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    if (isObject(data) && data['loggedIn'] === false) return null;
    if (result.exitCode !== 0) {
      const failure = classify(result, data);
      if (failure.reason === 'login_expired') return null;
      throw new CliFailure(failure, result);
    }
    if (!isObject(data) || typeof data['username'] !== 'string' || data['username'] === '') {
      throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'whoami_unreadable' } }, result);
    }
    const username = data['username'];
    const team = isObject(data['team']) ? data['team'] : null;
    const teamId = typeof team?.['id'] === 'string' && team['id'] !== '' ? team['id'] : null;
    const slug = typeof team?.['slug'] === 'string' && team['slug'] !== '' ? team['slug'] : username;
    const teams = (Array.isArray(data['teams']) ? data['teams'] : []).filter(isObject).flatMap((entry) => {
      if (typeof entry['id'] !== 'string') return [];
      const name = typeof entry['name'] === 'string' ? entry['name'] : typeof entry['slug'] === 'string' ? entry['slug'] : entry['id'];
      const slug = typeof entry['slug'] === 'string' && entry['slug'] !== '' ? entry['slug'] : undefined;
      return [{ id: entry['id'], name, ...(slug ? { slug } : {}) }];
    });
    return { id: teamId ?? username, name: username, plan: typeof data['plan'] === 'string' ? data['plan'] : null, teamId, scope: slug, teams };
  }

  /**
   * The project object (`vercel api /v9/projects/<name> --raw`, spikes §3): whether git is linked
   * (and to which production branch), whether previews are protected, and whether an
   * automation-bypass secret exists. The object holds those secrets as keys, so it is never logged
   * and only yes/no facts leave this method.
   */
  private async projectSettings(name: string): Promise<ProjectSettings> {
    const result = await this.cli(['api', `/v9/projects/${name}`, '--raw'], { cwd: this.neutral() });
    const data = parseJson(result.stdout);
    if (result.exitCode !== 0 || !isObject(data)) throw new CliFailure(classify(result));
    const link = isObject(data['link']) ? data['link'] : null;
    const branch = link?.['productionBranch'];
    return {
      gitLinked: link !== null,
      productionBranch: typeof branch === 'string' && branch !== '' ? branch : null,
      protected: isObject(data['ssoProtection']) || isObject(data['passwordProtection']),
      automationBypass: hasAutomationBypass(data['protectionBypass']),
    };
  }

  /** The project with this id, under whatever name it has now, or null when Vercel says there is none. */
  private async projectById(id: string, ctx?: StepContext): Promise<{ name: string } | null> {
    if (!PROJECT_ID.test(id)) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'bad_input' } });
    const result = await this.cli(['api', `/v9/projects/${id}`, '--raw'], { cwd: this.neutral(), ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    if (result.exitCode === 0 && isObject(data) && data['id'] === id && typeof data['name'] === 'string') return { name: data['name'] };
    if (result.exitCode !== 0 && API_NOT_FOUND.test(stripControlSequences(result.stderr))) return null;
    throw new CliFailure(classify(result, data), result);
  }

  /** Asked as the target's own account only: to another one a project that exists is "not found" too. */
  presence(target: DeploymentTarget, release: DeploymentRelease): Promise<Presence> {
    return this.within(target, async () => {
      const id = target.remoteResourceId;
      if (!id || (await this.whoami())?.id !== accountIdOf(target)) return 'unknown';
      if (!(await this.projectById(id))) return 'gone';
      // A version deleted while another one serves its address is still a site that is online.
      if (!release.providerReleaseId || !release.url || (await this.inspectDeployment(release.providerReleaseId))) return 'present';
      return (await this.inspectDeployment(hostOf(release.url))) ? 'present' : 'version_gone';
    }).catch((): Presence => 'unknown');
  }

  /** Deletes the project by its stored id; the name is only what the CLI takes, and what the person reads. */
  private async takeDownDraft(draft: PlanDraft, { target, release }: PlanInput, name: string, accountId: string): Promise<PlanDraft> {
    const id = target.remoteResourceId;
    const project = id ? await this.projectById(id) : null;
    if (!project || project.name !== name) {
      draft.blockers.push({ code: 'vercel_project_mismatch', params: { name } });
      return draft;
    }
    draft.resourceDiff.push({ action: 'remove', item: 'vercel_project', name, paid: false });
    draft.steps.push(
      step(STEP.preflight, 'preflight', 'none', 'safe', true, { projectName: name, accountId, project: 'existing', projectId: id }),
      step(STEP.takeDown, 'settings', 'destructive', 'reconcile', false, { projectName: name, accountId, project: 'existing', projectId: id, url: release?.url ?? null }),
    );
    return draft;
  }

  /** Whether the linked project has an automation-bypass secret (`project protection --json`: its stdout holds the secrets as keys and is never logged; stderr is). */
  private async hasBypass(folder: string, ctx: StepContext): Promise<boolean> {
    const result = await this.cli(['project', 'protection', '--json'], { cwd: folder, ctx });
    const data = parseJson(result.stdout);
    if (result.exitCode !== 0 || !isObject(data)) throw new CliFailure(classify(result));
    return hasAutomationBypass(data['protectionBypass']);
  }

  /**
   * A deployment by its id (spikes §6) or by a host (source-only, spikes §16), or null when Vercel
   * has none; `inspect` exits 1 for an errored one and still prints it.
   */
  private async inspectDeployment(what: string, ctx?: StepContext): Promise<Deployment | null> {
    if (!DEPLOYMENT_ID.test(what) && !HOST.test(what)) return null;
    const result = await this.cli(['inspect', what, '--json'], { cwd: this.neutral(), ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    if (isObject(data) && typeof data['id'] === 'string' && typeof data['readyState'] === 'string' && typeof data['url'] === 'string') {
      return { id: data['id'], url: httpsOf(data['url']), readyState: data['readyState'], createdAt: numberOf(data['createdAt']) };
    }
    if (DEPLOYMENT_NOT_FOUND.test(stripControlSequences(result.stderr))) return null;
    throw new CliFailure(classify(result, data), result);
  }

  /** The project's newest deployments (`list <name> --json --limit N`, spikes §6), optionally only those whose meta carries `key`. */
  private async listDeployments(projectName: string, key?: string, ctx?: StepContext): Promise<Listed[]> {
    const meta = key === undefined ? [] : ['--meta', `${META_KEY}=${key}`];
    const result = await this.cli(['list', projectName, '--json', '--limit', LIST_LIMIT, ...meta], { cwd: this.neutral(), ...(ctx && { ctx }) });
    const data = parseJson(result.stdout);
    if (result.exitCode !== 0 || !isObject(data) || !Array.isArray(data['deployments'])) throw new CliFailure(classify(result, data), result);
    return data['deployments'].filter(isObject).flatMap((entry) => {
      const host = typeof entry['url'] === 'string' ? hostOf(entry['url']) : '';
      if (!HOST.test(host)) return [];
      // The CLI filters by the meta; a version that ignored the flag must not make another deployment ours.
      if (key !== undefined && !(isObject(entry['meta']) && entry['meta'][META_KEY] === key)) return [];
      return [{ url: host, state: String(entry['state'] ?? ''), target: typeof entry['target'] === 'string' ? entry['target'] : null, createdAt: numberOf(entry['createdAt']) }];
    });
  }

  private deploymentsByKey(projectName: string, key: string, ctx?: StepContext): Promise<Listed[]> {
    return this.listDeployments(projectName, key, ctx);
  }

  /**
   * The folder project commands run in: `<workDir>/vercel-link` with a `.vercel/project.json` of the
   * team and the project (Ruling 25), never the exported commit and never `vercel link`.
   */
  private async linkFolder(ctx: StepContext, projectName: string): Promise<string> {
    const checked = ctx.earlier(STEP.preflight)?.checkpoint;
    const created = ctx.earlier(STEP.project)?.checkpoint;
    let orgId = isObject(checked) && typeof checked['orgId'] === 'string' ? checked['orgId'] : null;
    let projectId = isObject(checked) && typeof checked['projectId'] === 'string' ? checked['projectId']
      : isObject(created) && typeof created['projectId'] === 'string' ? created['projectId'] : null;
    orgId ??= (await this.whoami(ctx))?.teamId ?? null;
    projectId ??= (await this.findProject(projectName, ctx))?.id ?? null;
    if (!orgId || !projectId) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: orgId ? 'project_missing' : 'no_team' } });
    return writeLink(ctx.workDir, { projectId, orgId, projectName });
  }

  /** Runs `fn` with the target's chosen team as the scope of every CLI call it makes; a stored team that is not valid is refused before any call. */
  private async within<T>(target: DeploymentTarget, fn: () => Promise<T>): Promise<T> {
    const scope = scopeOf(target);
    return this.scoped.run(scope, fn);
  }

  /** A folder that is not a project of anyone's, for commands that read only (`whoami`, `inspect`, `list`, `api`). */
  private neutral(): string {
    return this.tools.configDir('vercel');
  }

  /**
   * Runs the CLI. With a step's context its process group is recorded (Ruling 65), and its stderr
   * lines go to the run log (whole lines, so each is masked).
   */
  private cli(args: string[], options: {
    cwd: string; ctx?: StepContext; stdin?: string; timeoutMs?: number; signal?: AbortSignal; onLine?: ToolRunOptions['onLine'];
  }): Promise<RunResult> {
    const { ctx, onLine } = options;
    const run: ToolRunOptions = { cwd: options.cwd };
    if (options.stdin !== undefined) run.stdin = options.stdin;
    if (options.timeoutMs !== undefined) run.timeoutMs = options.timeoutMs;
    const signal = options.signal ?? ctx?.signal;
    if (signal) run.signal = signal;
    // A step's CLI has its own process group and may outlive Orqestria: recovery stops it first (Ruling 65).
    if (ctx) run.onSpawn = (pgid) => ctx.recordProcess(pgid);
    if (ctx || onLine) {
      run.onLine = (line, stream) => {
        if (ctx && stream === 'stderr') ctx.log(line);
        onLine?.(line, stream);
      };
    }
    return this.tools.run('vercel', withScope(args, this.scoped.getStore() ?? null), run);
  }
}

// ------------------------------------------------------------ helpers

function step(key: string, kind: PlannedStep['kind'], effect: PlannedStep['effect'], retry: PlannedStep['retry'], abortable: boolean, input: { [key: string]: Json }): PlannedStep {
  return { key, kind, effect, retry, abortable, input };
}

function costOf(target: DeploymentTarget): PlanDraft['cost'] {
  const business = configurationOf(target)['business'] === true;
  return [{ kind: 'usage_based', item: 'vercel_usage' }, ...(business ? [{ kind: 'billed_elsewhere' as const, item: 'vercel_pro' }] : [])];
}

function configurationOf(target: DeploymentTarget): Record<string, Json> {
  return isObject(target.configuration) ? (target.configuration as Record<string, Json>) : {};
}

/** The configured project name; null when there is none, false when Vercel would refuse it. */
function projectNameOf(target: DeploymentTarget): string | null | false {
  const name = configurationOf(target)['projectName'];
  if (typeof name !== 'string' || name === '') return null;
  return PROJECT_NAME.test(name) && !name.includes('---') ? name : false;
}

/**
 * The chosen team's slug (`accountRef.scope`), or null when the person has no team of their choosing.
 * A stored team that is not a valid slug is refused (`validation_error`): publishing to the CLI's own
 * team instead would be publishing somewhere the person did not choose.
 */
function scopeOf(target: DeploymentTarget): string | null {
  const ref = target.accountRef;
  const scope = isObject(ref) ? ref['scope'] : undefined;
  if (scope === undefined || scope === null) return null;
  if (typeof scope === 'string' && SCOPE.test(scope)) return scope;
  throw new DomainError('validation_error', m.srv_publish_scope_invalid(), { reason: 'unknown', cause: 'scope_invalid' });
}

/** `--scope <slug>` after the command's own arguments, before a `--` (whose rest `vercel curl` hands to curl). */
function withScope(args: string[], scope: string | null): string[] {
  if (scope === null) return args;
  const split = args.indexOf('--');
  return split === -1 ? [...args, '--scope', scope] : [...args.slice(0, split), '--scope', scope, ...args.slice(split)];
}

function accountIdOf(target: DeploymentTarget): string | null {
  const ref = target.accountRef;
  return isObject(ref) && typeof ref['id'] === 'string' && ref['id'] !== '' ? ref['id'] : null;
}

/** A step's input as the plan wrote it, or null when it cannot be one. */
function inputOf(json: Json): Input | null {
  if (!isObject(json)) return null;
  const name = json['projectName'];
  if (typeof name !== 'string' || !PROJECT_NAME.test(name)) return null;
  const input: Input = { projectName: name };
  const text = (key: string): string | undefined => (typeof json[key] === 'string' ? (json[key] as string) : undefined);
  const accountId = text('accountId');
  if (accountId !== undefined) input.accountId = accountId;
  if (json['project'] === 'existing' || json['project'] === 'create') input.project = json['project'];
  if (typeof json['projectId'] === 'string' || json['projectId'] === null) input.projectId = json['projectId'] as string | null;
  const environment = text('environment');
  if (environment !== undefined) input.environment = environment;
  const names = json['names'];
  if (Array.isArray(names)) {
    if (!names.every((entry): entry is string => typeof entry === 'string' && ENV_NAME.test(entry))) return null;
    input.names = names;
  }
  if (typeof json['production'] === 'boolean') input.production = json['production'];
  const alias = text('alias');
  if (alias !== undefined) input.alias = alias;
  const method = json['method'];
  if (method === 'fetch' || method === 'curl' || method === 'provider') input.method = method;
  const healthPath = json['healthPath'];
  if (typeof healthPath === 'string' || healthPath === null) input.healthPath = healthPath;
  const productionUrl = text('productionUrl');
  if (productionUrl !== undefined) input.productionUrl = productionUrl;
  const url = text('url');
  if (url !== undefined) input.url = url;
  const zone = text('zone');
  if (zone !== undefined) {
    if (!HOST.test(zone)) return null;
    input.zone = zone.toLowerCase();
  }
  const hosts = json['hosts'];
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || !hosts.every(isHost)) return null;
    input.hosts = hosts.map((host) => host.toLowerCase());
  }
  const redirects = json['redirects'];
  if (redirects !== undefined) {
    if (!Array.isArray(redirects)) return null;
    const parsed = redirects.map((entry) => (isObject(entry) && isHost(entry['host']) && (entry['to'] === null || isHost(entry['to']))
      ? { host: entry['host'].toLowerCase(), to: entry['to'] === null ? null : entry['to'].toLowerCase() }
      : null));
    if (parsed.some((entry) => entry === null)) return null;
    input.redirects = parsed as Array<{ host: string; to: string | null }>;
  }
  if (json['changes'] !== undefined) {
    const changes = changesOf(json['changes']);
    if (changes === null) return null;
    input.changes = changes;
  }
  return input;
}

/** A host name that is safe in an API path and as an argv word (never `-…`). */
function isHost(value: unknown): value is string {
  return typeof value === 'string' && HOST.test(value);
}

/** A step input that names what every domain step needs (the account, the target's project id and the zone), or null. */
function domainInputOf(input: Input): DomainInput | null {
  const { accountId, projectId, zone } = input;
  if (typeof accountId !== 'string' || typeof projectId !== 'string' || !PROJECT_ID.test(projectId) || zone === undefined) return null;
  return { ...input, accountId, projectId, zone };
}

function domainRunOf(run: StepRun): DomainRun {
  const input = domainInputOf(run.input);
  if (!input) throw new CliFailure({ reason: 'unknown', transient: false, params: { cause: 'bad_input' } });
  return { ...run, input };
}

// ------------------------------------------------------------ domain plans

/** A dns plan's input, once dnsRefusal let it through: it has its subject and its binding. */
type DnsPlanInput = PlanInput & Required<Pick<PlanInput, 'subject' | 'binding'>>;

/** Why a dns plan cannot be made for its binding at all, before the CLI is asked anything (M2-1: Live only, once it published). */
function dnsRefusal({ target, subject, binding }: PlanInput): PlanNotice | null {
  if (!subject || !binding) return { code: 'domain_binding_missing' };
  if (target.environment !== 'live') return { code: 'domain_live_only' };
  if (binding.detachedAt !== null) return { code: 'domain_detached' };
  if (!target.remoteResourceId || !PROJECT_ID.test(target.remoteResourceId)) return { code: 'domain_publish_first' };
  if (!HOST.test(binding.host) || !HOST.test(binding.zone) || hostsOf(binding).some((host) => !HOST.test(host))) return { code: 'domain_invalid' };
  return null;
}

/** The hosts a binding connects (M2-5): an apex and its www, or a subdomain alone. */
function hostsOf(binding: DomainBinding): string[] {
  return binding.kind === 'apex' ? [binding.host, `www.${binding.host}`] : [binding.host];
}

/**
 * An apex binding's redirects (M2-5) for `mode` (default: as the binding is now): the primary host stops
 * redirecting first, then the other one redirects to it. www goes to the apex, or, once www is the primary
 * (Make Primary, `to_www`), the apex to www.
 */
function redirectsOf(binding: DomainBinding, mode: WwwMode = binding.wwwMode): Array<{ host: string; to: string | null }> {
  const [apex = binding.host, www = `www.${binding.host}`] = hostsOf(binding);
  const [primary, other] = mode === 'to_www' ? [www, apex] : [apex, www];
  return [{ host: primary, to: null }, { host: other, to: primary }];
}

function redirectStep(draft: PlanDraft, binding: DomainBinding, base: { [key: string]: Json }, mode: WwwMode): void {
  const redirects = redirectsOf(binding, mode);
  draft.steps.push(step(STEP.domainRedirect, 'domain_dns', 'remote', 'safe', false, { ...base, redirects }));
  // An apex kept with the current host for its mail does not point here, so Vercel's redirect on it takes effect only
  // once it does: the plan says so, and never that the apex redirects (R24).
  const item = apexKept(binding.facts, mode) ? 'vercel_domain_redirect_waiting' : 'vercel_domain_redirect';
  for (const { host, to } of redirects) if (to !== null) draft.resourceDiff.push({ action: 'change', item, name: host, paid: false });
}

/** Whether a project domain redirects as wanted: not at all, or to `to` with a 308. */
function redirectIs(domain: ProjectDomain, to: string | null): boolean {
  return to === null ? domain.redirect === null : domain.redirect === to && domain.redirectStatusCode === REDIRECT_STATUS;
}

/** The connect's attach step got an ownership TXT to set instead of an attach: there is nothing to redirect yet. */
function ownershipPending(ctx: StepContext): boolean {
  const added = ctx.earlier(STEP.domainAdd)?.checkpoint;
  return isObject(added) && isObject(added['ownership']);
}

/**
 * The params of a refusal to move a name while mail goes through it: the domain; the name that would move, unless it is
 * the apex; and the alias of it the mail goes to when the name itself is no MX target (Ruling 25).
 */
function mailParams(zone: string, host: unknown, alias: unknown): { domain: string; host?: string; alias?: string } {
  return { domain: domainToUnicode(zone), ...(typeof host === 'string' && { host: domainToUnicode(host) }), ...(typeof alias === 'string' && { alias: domainToUnicode(alias) }) };
}

/** The record the planner refused (planRecords, assertWebOnly), or null for any other error. */
function protectedRecordOf(error: unknown): { type: string; name: string } | null {
  if (!(error instanceof DomainError) || error.details?.['reason'] !== 'protected_record') return null;
  return { type: String(error.details['type'] ?? ''), name: String(error.details['name'] ?? '') };
}

/** A planned record line as plan JSON. */
function jsonOfChange(change: DnsChange): { [key: string]: Json } {
  return { action: change.action, type: change.type, name: change.name, value: change.value, ttl: change.ttl, current: [...change.current] };
}

/** The `.vercel/project.json` of Ruling 25 in the run's own folder, and that folder. */
function writeLink(workDir: string, link: { projectId: string; orgId: string; projectName: string }): string {
  const folder = join(workDir, LINK_FOLDER);
  mkdirSync(join(folder, '.vercel'), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, '.vercel', 'project.json'), `${JSON.stringify({ projectId: link.projectId, orgId: link.orgId, projectName: link.projectName })}\n`, { mode: 0o600 });
  return folder;
}

/**
 * What a domain command's error JSON means (spikes §1.5, §9; the CLI source for `domains add`, `domains verify`
 * and `dns`): another account has the domain, a subdomain needs a project, the name is not one Vercel takes,
 * or Vercel could not answer. Anything else is classify's.
 */
function domainFailure(result: RunResult, data: unknown): Failure {
  switch (reasonOf(data)) {
    case 'domain_not_owned':
    case 'scope_not_accessible':
    case 'domain_not_found':
      return { reason: 'domain_in_other_account', transient: false };
    case 'project_required_for_subdomain':
      return { reason: 'subdomain_needs_project', transient: false };
    case 'invalid_domain':
      return { reason: 'invalid_domain', transient: false };
    case 'api_error':
    case 'timeout':
    case 'unexpected_dns_response': {
      const failure = classify(result, data);
      return failure.reason === 'unknown' ? { reason: 'provider_unavailable', transient: true } : failure;
    }
    default:
      return classify(result, data);
  }
}

/** A failure without a cause of its own gets `cause`. */
function withCause(failure: Failure, cause: string): Failure {
  return failure.reason === 'unknown' && failure.params?.['cause'] === undefined ? { ...failure, params: { ...failure.params, cause } } : failure;
}

/** The deployment the release (or rollback) step put live, from its checkpoint. */
function releasedOf(ctx: StepContext): Released | null {
  const saved = (ctx.earlier(STEP.release) ?? ctx.earlier(STEP.rollback))?.checkpoint;
  if (!isObject(saved)) return null;
  const { deploymentId, url, deploymentUrl } = saved;
  if (typeof deploymentId !== 'string' || typeof url !== 'string' || typeof deploymentUrl !== 'string') return null;
  return { deploymentId, url, deploymentUrl };
}

/**
 * A Live page that carries no `data-deployment-id` at all (Ruling 59): S1 saw the marker on preview
 * pages only, so on production its absence says nothing. The version check becomes the warning
 * `version_unchecked`; a page that carries another id still fails, and so does one whose first MiB
 * did not hold the attribute (it may be further down).
 */
function markerOptional(result: VerificationResult): VerificationResult {
  const checks = result.checks.map((check) => {
    const absent = check.code === 'version_matches' && !check.ok && check.params?.['found'] === undefined && check.params?.['limitBytes'] === undefined;
    return absent ? { code: 'version_unchecked', ok: true } : check;
  });
  return { ok: checks.every((check) => check.ok), checks };
}

/** A check that did not pass, as the step's failure. */
function verificationFailure(result: VerificationResult): Failure {
  const failing = result.checks.filter((check) => !check.ok);
  const elsewhere = failing.find((check) => check.code === 'redirected_elsewhere');
  const host = String(elsewhere?.params?.['host'] ?? '');
  // Vercel's protection sends a visitor to its login (spikes §7): the address is not public.
  if (elsewhere && (host === 'vercel.com' || host.endsWith('.vercel.com'))) {
    return { reason: 'permission_denied', transient: false, params: { cause: 'deployment_protection' } };
  }
  const [first] = failing;
  // The edge may still serve the deployment before for a few seconds: a new attempt looks again.
  if (failing.length === 1 && first?.code === 'version_matches') return { reason: 'version_mismatch', transient: true, ...(first.params ? { params: first.params } : {}) };
  return { reason: 'health_check_failed', transient: true, params: { check: first?.code ?? 'unknown', ...first?.params } };
}

/** What a failed CLI call means (spikes §1.5, Task 13 Step 3); the patterns S1 did not record are the CLI's usual texts. */
function classify(result: RunResult, data?: unknown): Failure {
  if (result.timedOut) return { reason: 'network', transient: true, params: { cause: 'timeout' } };
  if (result.cancelled) return { reason: 'unknown', transient: false, params: { cause: 'cancelled' } };
  if (result.exitCode === null && result.signal === null) return { reason: 'tool_missing', transient: false };
  const message = isObject(data) && typeof data['message'] === 'string' ? data['message'] : '';
  const text = `${stripControlSequences(result.stderr)}\n${message}`;
  if ((isObject(data) && data['loggedIn'] === false) || SIGNED_OUT.test(text)) return { reason: 'login_expired', transient: false };
  if (PAYMENT_REQUIRED.test(text)) return { reason: 'permission_denied', transient: false, params: { cause: 'payment_required' } };
  if (FORBIDDEN.test(text)) return { reason: 'permission_denied', transient: false };
  if (RATE_LIMITED.test(text)) return { reason: 'rate_limited', transient: true };
  if (failureReason(text) === 'network') return { reason: 'network', transient: true };
  if (UNAVAILABLE.test(text)) return { reason: 'provider_unavailable', transient: true };
  const cause = reasonOf(data);
  return { reason: 'unknown', transient: false, ...(cause ? { params: { cause } } : {}) };
}

function failed(failure: Failure): StepOutcome {
  return { state: 'failed', error: sanitized(failure), transient: failure.transient };
}

/** A CLI call that failed after production may have changed: transient, whatever its reason, with its masked log tail (Ruling 96). */
function transientFailure(error: CliFailure, masks: string[]): StepOutcome {
  const { failure, result } = error;
  return failed({ ...failure, transient: true, ...(result ? { logTail: tailOf(result.stderr, masks) } : {}) });
}

function sanitized(failure: Failure): SanitizedError {
  const error: SanitizedError = { reason: failure.reason };
  if (failure.params) error.params = failure.params;
  if (failure.logTail) error.logTail = failure.logTail;
  return error;
}

/** The end of a CLI's stderr, masked and redacted, for a step's `logTail`. */
function tailOf(stderr: string, masks: string[]): string {
  const lines = stripControlSequences(stderr).split(/\r\n|\r|\n/).filter((line) => line.trim() !== '').slice(-TAIL_LINES);
  return logTailOf(lines.map((line) => mask(line, masks)));
}

function mask(text: string, values: string[]): string {
  const parts = values.flatMap((value) => [value, ...value.split(/\r\n|\r|\n/).filter((part) => part.length >= MIN_MASKED_PART)]);
  return parts.filter((part) => part !== '').sort((a, b) => b.length - a.length).reduce((masked, part) => masked.split(part).join(MASK), text);
}

function hasAutomationBypass(map: unknown): boolean {
  return isObject(map) && Object.values(map).some((entry) => isObject(entry) && entry['scope'] === 'automation-bypass');
}

/** `latestProductionUrl` is `"--"` for a project with no production deployment (spikes §4): only an https address counts. */
function productionUrlOf(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('https://') && HOST.test(hostOf(value)) ? value : null;
}

function reasonOf(data: unknown): string | null {
  return isObject(data) && typeof data['reason'] === 'string' ? data['reason'] : null;
}

function httpsOf(url: string): string {
  return url.startsWith('https://') ? url : `https://${url.replace(/^http:\/\//, '')}`;
}

function hostOf(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

/** A time the step saved for deployment `id` in its checkpoint under `key`, or null. */
function sinceOf(checkpoint: Json, id: string, key: 'productionSince' | 'sentAt'): string | null {
  if (!isObject(checkpoint) || checkpoint['deploymentId'] !== id) return null;
  const at = checkpoint[key];
  return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null;
}

function elapsedMs(since: string): number {
  return Date.now() - Date.parse(since);
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseJson(text: string): unknown {
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
