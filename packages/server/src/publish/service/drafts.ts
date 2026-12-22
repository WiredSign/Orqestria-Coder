/**
 * The wizard on the server (design §9.3, D12): one draft per project, environment and component,
 * stored on its target. The wizard module (wizard.ts) decides which question comes next from the
 * draft and a context; this part builds that context from what Orqestria knows, checks every answer
 * against the question it answers, and does what the wizard itself never does:
 *
 * - **Opening a draft** creates its target (state `draft`; the host is Vercel until the hosting
 *   answers say otherwise, the column cannot be empty) and starts the analysis it waits for
 *   (analysis.ts). A GET therefore writes, once: opening the wizard is how setup starts.
 * - **The context.** The analysis; the CLI (probed, a found one remembered for 15 s); the sign-in:
 *   the one the page started last for that CLI, else what the private folder says (a folder that is
 *   signed in already is "done", and the person confirms it once, Ruling 53); the connection the
 *   adapter reports (remembered for 15 s per sign-in state); the Test target's value names on Live;
 *   each host's capabilities (the adapter's, or FIXED_CAPABILITIES); whether the repository has a
 *   git remote.
 * - **Answers** are checked against the question on screen (`checkAnswer`): an offered option, a
 *   trimmed text of at most 100 characters, `true` to acknowledge. A question that is not the one on
 *   screen is refused with `version_conflict`, like a stale version.
 * - **`use_another`** starts a fresh sign-in (`LoginSessions.start(tool, { fresh: true })`); the
 *   question stays until it is done. **A chosen package** is analysed again at once.
 * - **Generated values (D35)** are made with `crypto.randomBytes` in the analysis's format when the
 *   wizard reaches the values screen, kept per environment in SecretStore, never returned and never
 *   logged. **Values from the local `.env`** are Test only and read on the server.
 * - **Reading a draft again changes nothing** (Ruling 72): the target is made once, an analysis is
 *   started only when none runs or is done for the commit, values are generated once, and the plan
 *   is kept while what it is made from stays the same.
 * - **The team** the person picks (`connect.scope`) is kept with the account (`accountRef.id` and
 *   `.scope`, its slug), which the adapter passes as `--scope` (Ruling 70).
 * - **The provider project's name** comes suggested, made from the Orqestria project's name
 *   (`vercelProjectName`, Ruling 111); the person's own answer is what the plan uses.
 * - **The plan.** On the plan screen the target is brought up to date with the answers (host,
 *   project name, business use, account) and a plan is made, and made again only when what it is
 *   made from changed since (a fingerprint of the target, its value names and the tip of the default
 *   branch, taken after planning, which may move the target to the planned commit's analysis; the
 *   engine supersedes the older plan). A new plan raises the draft's version, so a window that
 *   showed the old one is refused. A required value of the person that has no value blocks the plan
 *   (`missing_secret`).
 * - **The approval** (Ruling 74) is the answer `{ approve: true, planHash }` with the hash the plan
 *   screen showed. Only that plan is approved: a hash that is not the current plan's is `conflict`
 *   `plan_changed`, and the page shows the plan as it is now. Then the engine approves it and starts
 *   the run, the target is `ready`, and a Live Vercel target brings its Test target with it (D29:
 *   same account and project, its own generated values, no wizard).
 * - **A Vercel connection that is done** limits every Vercel MCP server that allows all its tools to the
 *   read-only ones for agent runs (mcpGuard.ts, D2 and D28). "Done" is the wizard's own: a sign-in made in
 *   the page, or `use_this` for a folder that was signed in already. It is checked whenever the draft is
 *   looked at, answered or taken back, and acts once per connection of a draft (idempotent anyway); the next
 *   view carries `mcp_set_read_only` (the names it limited) and `mcp_not_restricted` (the names it could not
 *   limit) in `notices`, once. At the plan's approval it acts again, right before the run starts, so a server
 *   added since is covered too (the engine does the same for any run: `beforeRun`).
 * - **A new sign-in** (`use_another`, or the sign-in route) is refused while an active run
 *   publishes through the same CLI (Ruling 75): it rewrites the CLI's private folder.
 * - **The way back into setup** (Ruling 94), which a plan's blockers and a failed step's action open:
 *   - a set-up target whose approved plan has run (no run holds it) shows the plan again instead of
 *     the run that ended: the approval is dropped when its setup is opened;
 *   - the Test target Vercel brings with Live (`configuration.followsLive`) has no wizard of its own:
 *     it shows its values only (`valuesOnly`), with the sign-in first when the CLI is signed out;
 *   - a sign-in the CLI no longer has is forgotten, so the page starts a new one; a folder signed in to
 *     another account is offered, and Use This Account makes it the target's account.
 *
 * Every draft operation runs under the runtime's lock for its slot, so two windows take turns.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { isUniqueViolation, transaction } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import { git } from '../../git.ts';
import { parseDotenv } from '../../launch/workspace.ts';
import type { Capabilities, ConnectionCheck } from '../adapters/contract.ts';
import { vercelProjectName } from '../adapters/vercel.ts';
import { canonicalJson } from '../approvals.ts';
import { normalizeDomain } from '../domains/names.ts';
import type { LoginSession } from '../login.ts';
import { emptyWizard, type TargetPatch } from '../store.ts';
import type { ToolId } from '../tools.ts';
import type { DeploymentPlan, DeploymentTarget, Environment, Json, PlanNotice, ProviderKind } from '../types.ts';
import {
  answer,
  answerOf,
  back,
  canGoBack,
  chosenProvider,
  isConnected,
  nextQuestion,
  phases,
  type Question,
  type QuestionId,
  type WizardContext,
} from '../wizard.ts';
import type { Analyses } from './analysis.ts';
import { analysisOf, assertNoRunUses, ensureGenerated, FIXED_CAPABILITIES, isObject, PUBLISH_ACTOR, PUBLISH_RUN_KINDS, TOOL_OF, targetChanged, valueList, type PublishCore } from './core.ts';
import { nameRefused } from './domains.ts';
import { limitVercelMcp } from './mcpGuard.ts';

/** The wizard's state as the page shows it. Values are never in it: `secrets` says only which names are set. */
export interface DraftView {
  targetId: string;
  question: Question;
  phases: ReturnType<typeof phases>;
  canGoBack: boolean;
  version: number;
  environment: Environment;
  component: string;
  notices: PlanNotice[];
  /** The stored answer to the question on screen (Back keeps it), or null. */
  answer: Json | null;
  secrets: Array<{ name: string; set: boolean }>;
  /** The sign-in the page follows (`GET /api/publish/logins/:id`), when one was started for the host's CLI. */
  loginId: string | null;
  /** The run the approval started, else the target's active run, else (after the approval) its latest. */
  runId: string | null;
  /**
   * The target was set up without a wizard of its own (the Test target Vercel brings with Live): the
   * page shows its values and then goes back to the overview; there is no plan to approve (Ruling 94).
   */
  valuesOnly: boolean;
}

/** A text answer is at most this long, trimmed. */
const MAX_TEXT = 100;
/** A value is at most this long. */
export const MAX_VALUE = 10_000;
/** A pasted address (the domain question) is at most this long; the domain in it is checked by its own rules. */
const MAX_ADDRESS = 2048;
/** How long a found CLI and a connection check are taken as they were. */
const REMEMBER_MS = 15_000;
/** A plan that runs out sooner than this is made again for the screen. */
const PLAN_MARGIN_MS = 60_000;
/** The local `.env` is read up to this size. */
const MAX_DOTENV_BYTES = 1024 * 1024;

/** The answer that approves the plan on screen: its hash as `question.params.planHash` showed it. */
export interface PlanApproval {
  approve: true;
  planHash: string;
}

/** What a draft operation knows once it looked: the target as it is now, the context, the question on screen. */
interface Shown {
  target: DeploymentTarget;
  ctx: WizardContext;
  question: Question;
  /** On the plan screen: the plan on screen. */
  plan: DeploymentPlan | null;
}

const PLAN_HASH = /^[0-9a-f]{64}$/;

function invalidAnswer(): DomainError {
  return new DomainError('validation_error', m.srv_publish_answer_invalid());
}

/**
 * The answer as it is stored, when it fits the question on screen; else `validation_error`
 * (`srv_publish_answer_invalid`). An option must be offered and enabled; a text is trimmed, not empty
 * and at most 100 characters (the domain name is normalized instead, `domainName`); an `info` or `values` screen is acknowledged with `true`; the plan
 * (`review`) with a `PlanApproval`, `{ approve: true, planHash }` and nothing else. A screen with
 * nothing to answer (the analysis running, a dead end, the CLI install, a sign-in not done, a secret
 * field) takes no answer.
 */
export function checkAnswer(question: Question, value: unknown): Json {
  if (question.id === 'domain.name') return domainName(value);
  const offered = (): string => {
    const option = (question.options ?? []).find((candidate) => candidate.value === value && candidate.disabled === undefined);
    if (option === undefined) throw invalidAnswer();
    return option.value;
  };
  if (question.id === 'hosting.unavailable') throw invalidAnswer();
  switch (question.kind) {
    case 'ssh_setup':
    case 'do_setup':
    case 'file_setup':
      if (value !== true || question.params?.ready !== 1) throw invalidAnswer();
      return true;
    case 'choice':
    case 'pick':
      return offered();
    case 'login':
      // Use This Account / Use Another Account are offered only once a sign-in is done.
      return offered();
    case 'text': {
      if (typeof value !== 'string') throw invalidAnswer();
      const text = value.trim();
      if (text === '' || text.length > MAX_TEXT) throw invalidAnswer();
      return text;
    }
    case 'info':
    case 'values':
      if (value !== true) throw invalidAnswer();
      return true;
    case 'review': {
      if (!isObject(value) || Object.keys(value).sort().join(',') !== 'approve,planHash') throw invalidAnswer();
      const { approve, planHash } = value;
      if (approve !== true || typeof planHash !== 'string' || !PLAN_HASH.test(planHash)) throw invalidAnswer();
      return { approve: true, planHash };
    }
    default:
      throw invalidAnswer();
  }
}

/**
 * The answer to `domain.name`: what the person typed or pasted (an address with a scheme and a path is
 * fine), stored normalized as the domain service reads it: ASCII (punycode), lower case, no trailing dot,
 * with a typed `www.` kept, since only the zone tells whether it is the apex's www or part of the name
 * (M2-5). What is no domain of the person's is refused with its own text (Review Focus 2). Nothing is
 * asked of DNS here: the zone is asked when the domain is connected.
 */
function domainName(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_ADDRESS) throw invalidAnswer();
  const name = normalizeDomain(value);
  if (!name.ok) throw nameRefused(name.code);
  return name.www ? `www.${name.ascii}` : name.ascii;
}

/** The project's local `.env`, parsed on the server; empty when there is none to read. */
function localDotenv(repoPath: string): Map<string, string> {
  const file = join(repoPath, '.env');
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > MAX_DOTENV_BYTES) return new Map();
    return parseDotenv(readFileSync(file, 'utf8'));
  } catch {
    return new Map();
  }
}

export class Drafts {
  private readonly core: PublishCore;
  private readonly analyses: Analyses;
  /** The plan last made for each target's plan screen, and what it was made from. */
  private readonly plans = new Map<string, { fingerprint: string; planId: string }>();
  private readonly found = new Map<ToolId, number>();
  private readonly connections = new Map<string, { key: string; at: number; check: ConnectionCheck | null }>();
  /** The targets whose connection is done and whose Vercel MCP servers were limited since it became done. */
  private readonly limited = new Set<string>();
  /** What was done on a target's behalf and the page has not been told yet: the next view carries it, once. */
  private readonly pending = new Map<string, PlanNotice[]>();

  constructor(core: PublishCore, analyses: Analyses) {
    this.core = core;
    this.analyses = analyses;
  }

  draft(projectId: string, env: Environment, component: string, actor: string): Promise<DraftView> {
    return this.locked(projectId, env, component, async () => this.view(await this.show(this.slot(projectId, env, component, actor), actor)));
  }

  /**
   * Try Again and Edit Setup… on a blocker of the plan screen (Ruling 103): the plan kept for the screen
   * is let go, and the view makes a new one, which asks the host again. A plain read keeps the plan while
   * nothing changed, so a blocker that is not about the answers (the host could not be asked, a project
   * name freed since) would show on until the plan ran out. Anywhere but on the plan screen it changes nothing.
   */
  renewPlan(projectId: string, env: Environment, component: string, actor: string): Promise<DraftView> {
    return this.locked(projectId, env, component, async () => {
      const slot = this.slot(projectId, env, component, actor);
      this.plans.delete(slot.id);
      return this.view(await this.show(slot, actor));
    });
  }

  answer(projectId: string, env: Environment, component: string, questionId: string, value: unknown, version: number, actor: string): Promise<DraftView> {
    return this.locked(projectId, env, component, async () => {
      const slot = this.slot(projectId, env, component, actor);
      if (slot.wizard.version !== version) throw new DomainError('version_conflict', m.srv_publish_draft_changed());
      const shown = await this.show(slot, actor);
      if (shown.question.id !== questionId) throw new DomainError('version_conflict', m.srv_publish_question_changed(), { questionId: shown.question.id });
      const checked = checkAnswer(shown.question, value);
      if (shown.question.id === 'review.plan') return this.approve(shown, checked as unknown as PlanApproval, actor);

      const id = shown.question.id;
      let target = shown.target;
      const freshSignIn = id === 'connect.login' && checked === 'use_another' ? this.toolOf(target, shown.ctx) : undefined;
      // Refused before anything is stored: the folder must not change under a run.
      if (freshSignIn !== undefined) assertNoRunUses(this.core, freshSignIn);
      const wizard = answer(target.wizard, id, checked, version);
      const provider = chosenProvider(wizard, shown.ctx.liveAnswers);
      target = this.save(target, { wizard, ...(provider !== null && provider !== target.provider ? { provider } : {}) });
      if (freshSignIn !== undefined) this.signInAgain(target, freshSignIn);
      if (id === 'connect.login' && checked === 'use_this') {
        // The folder is signed in to another account than the target's, and the person takes it (Ruling 94).
        const connection = shown.ctx.connection;
        if (connection?.ok === false && connection.error?.params?.cause === 'other_account' && connection.account) {
          target = this.save(target, { accountRef: { id: connection.account.id, name: connection.account.name } });
        }
      }
      if (id === 'connect.scope') {
        // The team's slug goes with every CLI call for this target from now on (Ruling 70).
        const accountRef = accountFor(target, shown.ctx, checked);
        if (canonicalJson(accountRef) !== canonicalJson(target.accountRef)) target = this.save(target, { accountRef });
      }
      if (id === 'project.component' && typeof checked === 'string') {
        // The analysis runs again for the chosen package before the page hears back. The answer is
        // stored either way: a start that fails is tried again when the wizard is next looked at.
        try {
          await this.analyses.start(target.projectId, { ...(shown.ctx.analysis ? { sha: shown.ctx.analysis.commitSha } : {}), root: checked });
        } catch (error) {
          console.error('publish: the analysis for the chosen package could not start', error); // i18n-ignore: a log line for the developer
        }
        target = this.target(target.id);
      }
      return this.view(await this.show(target, actor));
    });
  }

  back(projectId: string, env: Environment, component: string, version: number, actor: string): Promise<DraftView> {
    return this.locked(projectId, env, component, async () => {
      const slot = this.slot(projectId, env, component, actor);
      if (slot.wizard.version !== version) throw new DomainError('version_conflict', m.srv_publish_draft_changed());
      const shown = await this.show(slot, actor);
      if (shown.question.id === 'project.analyzing') return this.view(shown);
      const moved = back(shown.target.wizard, shown.ctx, shown.question.id);
      if (moved === shown.target.wizard) return this.view(shown);
      return this.view(await this.show(this.save(shown.target, { wizard: moved }), actor));
    });
  }

  /** Stores a value the person gives for one of the project's `person` names. The value goes to SecretStore only. */
  setSecret(projectId: string, env: Environment, component: string, name: string, value: string, actor: string): Promise<{ set: string[] }> {
    return this.locked(projectId, env, component, async () => {
      const target = this.slot(projectId, env, component, actor);
      const asked = (analysisOf(this.core, target)?.envNames ?? []).some((envName) => envName.name === name && envName.class === 'person');
      if (!asked) throw new DomainError('validation_error', m.srv_publish_value_unknown({ name }), { name });
      if (typeof value !== 'string' || value === '' || value.length > MAX_VALUE) throw invalidAnswer();
      this.putValues(target, { [name]: value }, actor);
      return { set: [name] };
    });
  }

  /**
   * Test only (D35): the project's `person` values found in its local `.env`, stored as the target's
   * values. Only names come back. Live is refused: a local development key is not silently promoted.
   */
  async valuesFromLocalEnv(projectId: string, env: Environment, component: string, actor: string): Promise<{ set: string[] }> {
    if (env === 'live') throw new DomainError('validation_error', m.srv_publish_local_env_test_only());
    return this.locked(projectId, env, component, async () => {
      const target = this.slot(projectId, env, component, actor);
      const analysis = analysisOf(this.core, target);
      if (analysis === null) return { set: [] };
      const local = localDotenv(this.core.projects.get(projectId).repoPath);
      const values: Record<string, string> = {};
      for (const envName of analysis.envNames) {
        const value = local.get(envName.name);
        if (envName.class === 'person' && value !== undefined && value !== '' && value.length <= MAX_VALUE) values[envName.name] = value;
      }
      if (Object.keys(values).length > 0) this.putValues(target, values, actor);
      return { set: Object.keys(values) };
    });
  }

  /** A sign-in the page started: the wizard of the CLI's hosts follows it. */
  followSignIn(tool: ToolId, sessionId: string): void {
    this.core.lastLogin.set(tool, sessionId);
  }

  /** The CLI was installed or changed: look again. */
  forgetTool(tool: ToolId): void {
    this.found.delete(tool);
  }

  // ------------------------------------------------------------ looking

  private locked<T>(projectId: string, env: Environment, component: string, fn: () => Promise<T>): Promise<T> {
    return this.core.locks.run(`publish-draft:${projectId}:${env}:${component}`, fn);
  }

  /** The draft's target, made on first use. */
  private slot(projectId: string, environment: Environment, component: string, actor: string): DeploymentTarget {
    this.core.projects.get(projectId);
    const existing = this.core.store.targetFor(projectId, environment, component);
    if (existing) return existing;
    return transaction(this.core.db, () => {
      const created = this.core.store.createTarget({ projectId, environment, component, provider: 'vercel', state: 'draft', wizard: emptyWizard() });
      targetChanged(this.core, created, { state: 'draft', change: 'created' }, actor);
      return created;
    });
  }

  private target(id: string): DeploymentTarget {
    const target = this.core.store.target(id);
    if (!target) throw new Error(`deployment target ${id} is gone`); // i18n-ignore: our own bug, never shown
    return target;
  }

  private save(target: DeploymentTarget, patch: TargetPatch): DeploymentTarget {
    return this.core.store.updateTarget(target.id, anotherAccountLetsGo(target, patch));
  }

  /**
   * The question on screen, after what reaching it does: the analysis it waits for, the values it makes,
   * the plan it shows. A set-up target whose approved plan has run, and that no run holds now, shows
   * the plan again (Ruling 94): the approval is dropped, unless this is the view the approval itself
   * returns (`approved`), whose run may have ended already.
   */
  private async show(start: DeploymentTarget, actor: string, approved = false): Promise<Shown> {
    let target = start;
    const chosen = answerOf(target.wizard, this.liveAnswers(target), 'project.component');
    this.analyses.ensure(target, typeof chosen === 'string' ? chosen : undefined);
    let ctx = await this.context(target);
    // The target as it is after the wait (a plan of another request may have changed it), before anything is written.
    target = this.target(target.id);
    const selected = chosenProvider(target.wizard, ctx.liveAnswers);
    if (selected && selected !== target.provider) target = this.save(target, { provider: selected });
    if (!approved) target = this.dropRunApproval(target);
    this.limitMcp(target, ctx);
    let question = nextQuestion(target.wizard, ctx);
    if (question.id === 'review.values' || question.id === 'review.plan') {
      target = ensureGenerated(this.core, target, ctx.analysis, actor);
      ctx = { ...ctx, secretsSet: new Set(Object.keys(target.secretRefs)) };
    }
    if (question.id !== 'review.plan') return { target, ctx, question, plan: null };
    const shown = await this.planFor(target, ctx, actor);
    ctx = { ...ctx, plan: shown.plan };
    question = nextQuestion(shown.target.wizard, ctx);
    return { target: shown.target, ctx, question, plan: shown.plan };
  }

  private view(shown: Shown, runId: string | null = null): DraftView {
    const { target, ctx, question } = shown;
    const tool = this.toolOf(target, ctx);
    const approved = Object.hasOwn(target.wizard.answers, 'review.plan');
    return {
      targetId: target.id,
      question,
      phases: phases(target.wizard, question),
      // Back from the analysis screen would land on a question it is about to answer again.
      canGoBack: question.id !== 'project.analyzing' && canGoBack(target.wizard, ctx, question.id),
      version: target.wizard.version,
      environment: target.environment,
      component: target.component,
      notices: [...analysisFailed(this.analyses.failure(target)), ...this.told(target.id)],
      answer: Object.hasOwn(target.wizard.answers, question.id) ? (target.wizard.answers[question.id] ?? null) : null,
      secrets: valueList(target, ctx.analysis),
      loginId: tool === undefined ? null : (this.core.lastLogin.get(tool) ?? null),
      // The publish run only: a domain run of the target is never the wizard's (Ruling 13).
      runId: runId ?? this.core.store.activeRunFor(target.id, PUBLISH_RUN_KINDS)?.id ?? (approved ? (this.core.store.latestRun(target.id, PUBLISH_RUN_KINDS)?.id ?? null) : null),
      valuesOnly: ctx.valuesOnly === true,
    };
  }

  /** The approval of a set-up target's plan once its run ended (no publish run holds the target; a domain run is not one): the plan is shown again. */
  private dropRunApproval(target: DeploymentTarget): DeploymentTarget {
    if (target.state !== 'ready' || !Object.hasOwn(target.wizard.answers, 'review.plan') || this.core.store.activeRunFor(target.id, PUBLISH_RUN_KINDS)) return target;
    const answers = Object.fromEntries(Object.entries(target.wizard.answers).filter(([id]) => id !== 'review.plan'));
    const history = target.wizard.history.filter((id) => id !== 'review.plan');
    return this.save(target, { wizard: { ...target.wizard, answers, history, current: null, version: target.wizard.version + 1 } });
  }

  private liveAnswers(target: DeploymentTarget): Record<string, Json> | null {
    if (target.environment !== 'test') return null;
    return this.core.store.targetFor(target.projectId, 'live', target.component)?.wizard.answers ?? null;
  }

  private toolOf(target: DeploymentTarget, ctx: WizardContext): ToolId | undefined {
    const provider = chosenProvider(target.wizard, ctx.liveAnswers);
    return provider === null ? undefined : TOOL_OF[provider];
  }

  /**
   * Limits the Vercel MCP servers (mcpGuard.ts) once the target's Vercel connection is done: a sign-in made in the
   * page, or the account confirmed. Once per connection: while it is not done the target is forgotten, so a new
   * sign-in is limited again; the policy writes are idempotent anyway. The notices wait for the next view.
   */
  private limitMcp(target: DeploymentTarget, ctx: WizardContext): void {
    if (!this.core.mcp) return;
    const connected = chosenProvider(target.wizard, ctx.liveAnswers) === 'vercel' && isConnected(target.wizard, ctx);
    if (!connected) {
      this.limited.delete(target.id);
      return;
    }
    if (this.limited.has(target.id)) return;
    this.tell(target.id, limitVercelMcp(this.core.mcp, PUBLISH_ACTOR));
    this.limited.add(target.id);
  }

  private tell(targetId: string, notices: PlanNotice[]): void {
    if (notices.length > 0) this.pending.set(targetId, [...(this.pending.get(targetId) ?? []), ...notices]);
  }

  /** The notices that wait for this target, and forget them. */
  private told(targetId: string): PlanNotice[] {
    const notices = this.pending.get(targetId) ?? [];
    this.pending.delete(targetId);
    return notices;
  }

  private async context(target: DeploymentTarget): Promise<WizardContext> {
    const project = this.core.projects.get(target.projectId);
    const liveAnswers = this.liveAnswers(target);
    const provider = chosenProvider(target.wizard, liveAnswers);
    const tool = provider === null ? undefined : TOOL_OF[provider];
    const toolState = tool === undefined ? { installed: false, meetsMinimum: false } : await this.toolState(tool);
    let login: LoginSession | null = null;
    let connection: ConnectionCheck | null = null;
    if (provider !== null && tool !== undefined && toolState.installed && toolState.meetsMinimum) {
      let session = this.session(tool);
      connection = await this.connection(target, provider, session);
      // A sign-in made earlier that the CLI no longer has (signed out since): forgotten, so the page starts a new one (Ruling 94).
      if (session?.state === 'done' && signedOut(connection)) {
        this.core.lastLogin.delete(tool);
        session = null;
      }
      login = session ?? signedInAlready(tool, connection, this.core.now());
    }
    const test = target.environment === 'live' ? this.core.store.targetFor(target.projectId, 'test', target.component) : null;
    return {
      environment: target.environment,
      analysis: analysisOf(this.core, target),
      sshReady: isObject(target.configuration) && isObject(target.configuration.ssh)
        && target.configuration.ssh.ready === true && target.configuration.ssh.policyConfirmed === true,
      fileReady: isObject(target.configuration) && isObject(target.configuration.files)
        && target.configuration.files.ready === true && target.configuration.files.folderVerified === true && target.configuration.files.policyConfirmed === true,
      doReady: isObject(target.configuration) && isObject(target.configuration.digitalOcean)
        && target.configuration.digitalOcean.ready === true && target.configuration.digitalOcean.policyConfirmed === true,
      tool: toolState,
      login,
      connection,
      liveAnswers,
      plan: null,
      secretsSet: new Set([...Object.keys(target.secretRefs), ...((provider === 'do_app' && isObject(target.configuration) && isObject(target.configuration.digitalOcean) && target.configuration.digitalOcean.ready === true) ? analysisOf(this.core, target)?.database.value?.envNames ?? [] : [])]),
      ...(test ? { testSecretsSet: new Set(Object.keys(test.secretRefs)) } : {}),
      available: (Object.keys(this.core.adapters) as ProviderKind[]).filter((kind) => this.core.adapters[kind] !== undefined),
      capabilities: await this.capabilities(target),
      hasGitRemote: await hasGitRemote(project.repoPath),
      valuesOnly: valuesOnlyOf(target),
      // What the provider project would be called after the project, for the person to take or change (Ruling 111).
      ...(provider === 'vercel' ? { suggestedProjectName: await vercelProjectName(project.name, async () => false) } : {}),
      // The page's language: the agent's sentences on the parts are shown only in the one they were written in.
      locale: getLocale(),
    };
  }

  /** Whether the CLI is there and new enough. A found one is remembered for a while; a missing one is looked for every time. */
  private async toolState(tool: ToolId): Promise<{ installed: boolean; meetsMinimum: boolean }> {
    const at = this.found.get(tool);
    if (at !== undefined && this.core.now().getTime() - at < REMEMBER_MS) return { installed: true, meetsMinimum: true };
    const status = await this.core.tools.status(tool);
    if (status.installed && status.meetsMinimum) this.found.set(tool, this.core.now().getTime());
    return { installed: status.installed, meetsMinimum: status.meetsMinimum };
  }

  private session(tool: ToolId): LoginSession | null {
    const id = this.core.lastLogin.get(tool);
    return id === undefined ? null : this.core.logins.get(id);
  }

  /** What the adapter says about the sign-in: remembered per target and sign-in state for a while. */
  private async connection(target: DeploymentTarget, provider: ProviderKind, session: LoginSession | null): Promise<ConnectionCheck | null> {
    const adapter = this.core.adapters[provider];
    if (!adapter) return null;
    const key = `${provider}|${session?.id ?? ''}:${session?.state ?? ''}|${canonicalJson(target.accountRef)}`;
    const now = this.core.now().getTime();
    const known = this.connections.get(target.id);
    if (known && known.key === key && now - known.at < REMEMBER_MS) return known.check;
    let check: ConnectionCheck | null;
    try {
      check = await adapter.validateConnection(structuredClone(target));
    } catch (error) {
      console.error('publish: the connection check failed', error); // i18n-ignore: a log line for the developer
      check = null;
    }
    this.connections.set(target.id, { key, at: now, check });
    return check;
  }

  private async capabilities(target: DeploymentTarget): Promise<Partial<Record<ProviderKind, Capabilities>>> {
    const all: Partial<Record<ProviderKind, Capabilities>> = { ...FIXED_CAPABILITIES };
    for (const kind of Object.keys(this.core.adapters) as ProviderKind[]) {
      const adapter = this.core.adapters[kind];
      if (adapter) all[kind] = await adapter.capabilities(structuredClone(target));
    }
    return all;
  }

  // ------------------------------------------------------------ doing

  /** `use_another`: the folder is signed out and a new sign-in starts; the page follows it. */
  private signInAgain(target: DeploymentTarget, tool: ToolId): void {
    const session = this.core.logins.start(tool, { fresh: true });
    this.core.lastLogin.set(tool, session.id);
    this.connections.delete(target.id);
  }

  /** Values of the person's, each in SecretStore; a replaced one's old file goes. Not while a run uses the target's values. */
  private putValues(target: DeploymentTarget, values: Record<string, string>, actor: string): DeploymentTarget {
    if (this.core.store.activeRunFor(target.id)) throw new DomainError('conflict', m.srv_publish_run_active(), { reason: 'run_active' });
    const refs = { ...target.secretRefs };
    const replaced: string[] = [];
    for (const [name, value] of Object.entries(values)) {
      const old = Object.hasOwn(refs, name) ? refs[name] : undefined;
      if (old !== undefined) replaced.push(old);
      refs[name] = this.core.secrets.put(value);
    }
    const updated = transaction(this.core.db, () => {
      const saved = this.core.store.updateTarget(target.id, { secretRefs: refs });
      targetChanged(this.core, target, { change: 'values', names: Object.keys(values) }, actor);
      return saved;
    });
    for (const ref of replaced) this.core.secrets.delete(ref);
    return updated;
  }

  /**
   * The plan for the plan screen: the target brought up to date with the answers, and the plan made
   * from it, made again only when that changed (or the plan is about to run out). Once approved, the
   * plan that ran.
   */
  private async planFor(start: DeploymentTarget, ctx: WizardContext, actor: string): Promise<{ target: DeploymentTarget; plan: DeploymentPlan | null }> {
    if (Object.hasOwn(start.wizard.answers, 'review.plan')) {
      // The newest publish plan: a domain plan made meanwhile (or a rollback) is never this screen's (Ruling 12).
      return { target: start, plan: this.core.store.plansFor(start.id).find((plan) => plan.kind === 'publish') ?? null };
    }
    const target = await this.prepare(start, ctx);
    const project = this.core.projects.get(target.projectId);
    const tip = await tipOf(project.repoPath, project.defaultBranch);
    const fingerprint = fingerprintOf(target, tip);
    const known = this.plans.get(target.id);
    const plan = known?.fingerprint === fingerprint ? this.core.store.plan(known.planId) : null;
    const open = plan !== null && (plan.state === 'awaiting_approval' || plan.state === 'approved');
    if (plan !== null && open && Date.parse(plan.expiresAt) - this.core.now().getTime() > PLAN_MARGIN_MS) return { target, plan };
    const made = await this.core.engine.createPlan(target.id, 'publish', actor);
    // Planning may have moved the target to the planned commit's analysis (and made its values): what the plan was made from.
    const after = this.target(target.id);
    // A window that still shows the plan before is now behind: its version is refused (Ruling 74).
    const bumped = this.save(after, { wizard: { ...after.wizard, version: after.wizard.version + 1 } });
    this.plans.set(target.id, { fingerprint: fingerprintOf(bumped, made.sourceRevision.sha), planId: made.id });
    return { target: bumped, plan: made };
  }

  /**
   * The target as the answers configure it: the host, the provider project's name, business use
   * (D37), the health path, and the account with the chosen team (`accountFor`).
   */
  private async prepare(target: DeploymentTarget, ctx: WizardContext): Promise<DeploymentTarget> {
    const value = (id: QuestionId): Json | undefined => answerOf(target.wizard, ctx.liveAnswers, id);
    const provider = chosenProvider(target.wizard, ctx.liveAnswers) ?? target.provider;
    const configuration: Record<string, Json> = { ...(isObject(target.configuration) ? target.configuration : {}) };
    const name = value('connect.project');
    const before = configuration['projectName'];
    if (typeof name === 'string') configuration['projectName'] = provider === 'vercel' ? await vercelProjectName(name, async () => false) : name;
    configuration['business'] = value('hosting.business') === 'business';
    if (ctx.analysis) configuration['healthPath'] = ctx.analysis.healthPath.value;
    if (provider === 'ssh_docker') {
      const ssh = isObject(configuration.ssh) ? configuration.ssh : {};
      configuration.ssh = { ...ssh, port: ssh.portOverride ?? ctx.analysis?.port.value ?? null,
        domain: value('domain.choice') === 'have_domain' ? value('domain.name') ?? null : null };
    }
    const accountRef = accountFor(target, ctx, value('connect.scope'));
    const patch: TargetPatch = {};
    // Another project name is another provider project: the id a run confirmed for the old one is let go (Ruling 99, M5).
    if (typeof before === 'string' && before !== configuration['projectName'] && target.remoteResourceId !== null) patch.remoteResourceId = null;
    if (provider !== target.provider) patch.provider = provider;
    if (canonicalJson(configuration) !== canonicalJson(target.configuration)) patch.configuration = configuration;
    if (canonicalJson(accountRef) !== canonicalJson(target.accountRef)) patch.accountRef = accountRef;
    return Object.keys(patch).length === 0 ? target : this.save(target, patch);
  }

  /**
   * The approval of the plan on screen (the last question): only the plan whose hash the page
   * showed. The engine approves it and starts the run, the answer is stored, the target is set up,
   * and Vercel's Live brings its Test.
   */
  private async approve(shown: Shown, approval: PlanApproval, actor: string): Promise<DraftView> {
    const { plan } = shown;
    if (plan === null || plan.planHash !== approval.planHash) {
      throw new DomainError('conflict', m.srv_publish_plan_renewed(), { reason: 'plan_changed', ...(plan ? { planId: plan.id, planHash: plan.planHash } : {}) });
    }
    // A Vercel MCP server added since the connection is limited before the run starts (the engine does it too, for any start).
    if (this.core.mcp && shown.target.provider === 'vercel') this.tell(shown.target.id, limitVercelMcp(this.core.mcp, PUBLISH_ACTOR));
    this.core.engine.approve(plan.id, approval.planHash, actor);
    const run = this.core.engine.start(plan.id, approval.planHash, actor);
    const target = transaction(this.core.db, () => {
      const wizard = answer(shown.target.wizard, 'review.plan', { approve: true, planHash: approval.planHash }, shown.target.wizard.version);
      const saved = this.save(shown.target, { wizard, state: 'ready' });
      if (shown.target.state !== 'ready') targetChanged(this.core, saved, { state: 'ready' }, actor);
      return saved;
    });
    this.bringTest(target, actor);
    return this.view(await this.show(target, actor, true), run.id);
  }

  /** D29: Vercel's Test comes with Live, in the same project and account, with values of its own and no wizard. */
  private bringTest(live: DeploymentTarget, actor: string): void {
    if (live.environment !== 'live' || live.provider !== 'vercel') return;
    if (this.core.store.targetFor(live.projectId, 'test', live.component)) return;
    let test: DeploymentTarget;
    try {
      test = transaction(this.core.db, () => {
        const created = this.core.store.createTarget({
          projectId: live.projectId, environment: 'test', component: live.component, provider: 'vercel', state: 'ready',
          accountRef: live.accountRef, configuration: { ...(isObject(live.configuration) ? live.configuration : {}), followsLive: true },
          capabilitySnapshot: live.capabilitySnapshot,
          remoteResourceId: live.remoteResourceId, region: live.region, analysisId: live.analysisId,
        });
        targetChanged(this.core, created, { state: 'ready', change: 'created', from: live.id }, actor);
        return created;
      });
    } catch (error) {
      // Another window opened the Test wizard meanwhile: that target stays as it is.
      if (isUniqueViolation(error)) return;
      throw error;
    }
    ensureGenerated(this.core, test, analysisOf(this.core, test), PUBLISH_ACTOR);
  }
}

/**
 * Another account owns other provider projects (Ruling 104): when the patch moves the target to an account
 * with another id (Use This Account on a folder signed in to someone else, a sign-in as someone else, a
 * team chosen instead), the project id a run confirmed for the earlier account is let go, as on a rename.
 * Kept, it would block every plan from the second publish on, as a project that was replaced.
 */
function anotherAccountLetsGo(target: DeploymentTarget, patch: TargetPatch): TargetPatch {
  if (patch.accountRef === undefined || patch.remoteResourceId !== undefined || target.remoteResourceId === null) return patch;
  return accountIdOf(patch.accountRef) === accountIdOf(target.accountRef) ? patch : { ...patch, remoteResourceId: null };
}

/** The id of an account reference (`accountRef.id`), or null for none. */
function accountIdOf(ref: Json): string | null {
  return isObject(ref) && typeof ref['id'] === 'string' ? ref['id'] : null;
}

/**
 * The account the target publishes with. It is taken from the connection the first time, and again
 * only after a sign-in made in the page: a folder that signed in to another account on its own is
 * left to the adapter's plan, which blocks it. A team the person chose (`connect.scope`) makes it
 * that team's: its id, and its slug as `scope`, which the adapter passes as `--scope` (Ruling 70).
 */
function accountFor(target: DeploymentTarget, ctx: WizardContext, chosenScope: Json | undefined): Json {
  const account = ctx.connection?.account;
  const pageSignIn = ctx.login?.state === 'done' && ctx.login.link !== null;
  const ref: Json = account && (!isObject(target.accountRef) || pageSignIn) ? { id: account.id, name: account.name } : target.accountRef;
  if (typeof chosenScope !== 'string' || !isObject(ref)) return ref;
  const team = ctx.connection?.scopes?.find((scope) => scope.id === chosenScope);
  return team ? { ...ref, id: team.id, scope: team.slug ?? team.id, teamName: team.name } : ref;
}

/** The notice of an analysis that failed, with the reason it was refused for when there is one (Ruling 99, M1). */
function analysisFailed(failure: { reason?: string } | null): PlanNotice[] {
  if (failure === null) return [];
  return [failure.reason === undefined ? { code: 'analysis_failed' } : { code: 'analysis_failed', params: { reason: failure.reason } }];
}

/** The CLI is signed out, as the adapter says it (`login_expired` without another account: that one is signed in). */
function signedOut(connection: ConnectionCheck | null): boolean {
  return connection?.ok === false && connection.error?.reason === 'login_expired' && connection.error.params?.['cause'] !== 'other_account';
}

/**
 * A target set up without a wizard of its own (Ruling 94): the Test target Vercel brings with Live
 * (`configuration.followsLive`), as long as no plan of its own was approved in a wizard.
 */
function valuesOnlyOf(target: DeploymentTarget): boolean {
  const configuration = isObject(target.configuration) ? target.configuration : {};
  return target.environment === 'test' && configuration['followsLive'] === true && !Object.hasOwn(target.wizard.answers, 'review.plan');
}

/** A folder that was signed in already, as a sign-in that is done (Ruling 53): no link, so the person confirms it once. */
function signedInAlready(tool: ToolId, connection: ConnectionCheck | null, now: Date): LoginSession | null {
  const account = connection?.account;
  if (!account) return null;
  return { id: 'signed-in', tool, state: 'done', link: null, code: null, account: { id: account.id, name: account.name }, error: null, expiresAt: now.toISOString() };
}

/** What a plan of the target is made from, the commit (`sha`) included: when it changes, the plan on screen is made again. */
function fingerprintOf(target: DeploymentTarget, sha: string): string {
  const { provider, configuration, accountRef, remoteResourceId, region, analysisId } = target;
  const values = provider === 'do_app' ? target.secretRefs : Object.keys(target.secretRefs).sort();
  return createHash('sha256').update(canonicalJson({ provider, configuration, accountRef, remoteResourceId, region, analysisId, values, sha })).digest('hex');
}

/** The commit the default branch points at (a plan publishes it), or '' when git cannot say. */
async function tipOf(repoPath: string, branch: string): Promise<string> {
  const tip = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { allowFailure: true });
  return tip.exitCode === 0 ? tip.stdout.trim() : '';
}

async function hasGitRemote(repoPath: string): Promise<boolean> {
  const listed = await git(repoPath, ['remote'], { allowFailure: true });
  return listed.exitCode === 0 && listed.stdout.trim() !== '';
}
