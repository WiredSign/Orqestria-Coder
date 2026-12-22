/**
 * The Publish wizard's question flow (design §9.3, D12) as pure functions: which question comes
 * next, how an answer is stored, how Back works and which later answers a changed answer
 * invalidates. No database, no clock, no I/O. The service reads the saved draft, builds a
 * `WizardContext` from what it knows (the analysis, the CLI, the sign-in, the connection, the
 * secrets) and calls these; the same inputs always give the same question.
 *
 * **A question is done in one of two ways.** Either the person answered it and the answer sits in
 * `draft.answers`, or the context already knows (the CLI is installed, the sign-in is done, the
 * analysis exists). The next question is the first one in `SPECS` order that applies and is not
 * done. A context that goes bad (a sign-in that expires, an analysis for another package) brings
 * its question back at once, and the draft keeps every answer.
 *
 * **Back.** `draft.history` lists the answered questions in the order they were answered, and
 * `draft.current` is set only by `back()`: the answered question the person returned to. While it
 * is set, `nextQuestion` shows it. Saving an answer clears it, so the flow moves on to the first
 * question that is still open. Questions the context answered are not in the history, so Back
 * never lands on a sign-in that is done.
 *
 * **Changing an answer.** An answer that differs from the one stored clears the answers that depend
 * on it, directly or through other questions (`DEPENDS`), and only those. The first answer to a
 * question clears nothing: it is not a change (a restart can lose a sign-in the person made before
 * answering later questions, and confirming it again must not wipe them). Any answer except the
 * plan's own drops a stored approval of the plan: what was approved is no longer what the person
 * has just seen.
 *
 * **The package question** offers the packages of a monorepo the web can serve, each with what it is
 * (`about`), what it does in the agent's words (`summary`, only to a page in the language the agent
 * wrote in) and the name it gives itself (`title`), and names the kinds it left out (`leftOut`:
 * desktop and mobile apps, tests, shared code).
 * An answer the web can no longer serve is not done, and the question comes back. With nothing left
 * to offer it has no options, and the way out is Back or Save and Continue Later.
 *
 * **Nothing can host the project.** When the hosting question that is open has no option the person
 * can pick (every host is incompatible or not offered yet), the question is `hosting.unavailable`,
 * an `info` with the reasons and no answer that moves on; Back leaves it.
 *
 * **A target set up without a wizard of its own** (`valuesOnly`: the Test target Vercel brings with
 * Live, D29) asks only the analysis, the CLI and the sign-in when one of them is not done, then its
 * values; never the domain or a plan (Ruling 94). The values question is not done while a required
 * value of the person's has none, and the sign-in question is asked only when the host says the
 * sign-in is signed out or another account's: a folder signed in to Live's account is the one to
 * publish with, and is not confirmed again (Ruling 113).
 *
 * **`use_another` on the sign-in question** is a request, not a decision to keep: the service starts
 * a fresh sign-in, and the question stays until one is done. A `secret` answer never comes through
 * here: secrets go to the secret store.
 */
import { isDeepStrictEqual } from 'node:util';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { Capabilities, ConnectionCheck } from './adapters/contract.ts';
import { analysisNotices, compatibility, recommend } from './analysis/compat.ts';
import { isPublishable, summaryCodes } from './analysis/detect.ts';
import type { EnvClass, PackageKind, ProjectAnalysis } from './analysis/types.ts';
import type { LoginSession } from './login.ts';
import type { ToolId } from './tools.ts';
import type { DeploymentPlan, Environment, Json, ProviderKind, WizardDraft } from './types.ts';

export type Phase = 'project' | 'hosting' | 'connect' | 'domain' | 'review' | 'publish';
export type QuestionKind = 'working' | 'info' | 'choice' | 'text' | 'secret' | 'values' | 'tool_install' | 'login' | 'pick' | 'review' | 'ssh_setup' | 'file_setup' | 'do_setup';
export type QuestionId = 'project.analyzing' | 'project.component' | 'project.summary' | 'hosting.has' | 'hosting.unavailable'
  | 'hosting.kind' | 'hosting.provider' | 'hosting.recommend' | 'hosting.business' | 'connect.tool' | 'connect.login' | 'connect.scope'
  | 'connect.project' | 'connect.ssh' | 'connect.files' | 'connect.do' | 'domain.choice' | 'domain.name' | 'review.values' | 'review.plan';

/**
 * One answer to choose from. `disabled`, `recommended` and `about` (what a package is) carry typed
 * codes, and the page gives them their texts. `label` is only for a `pick`, whose values are names
 * from outside (a team, a package folder) and are shown as they are. So are `summary`, the agent's
 * sentence on what a package does (a guess, in the page's language), and `title`, the name a package
 * gives itself (project content).
 */
export interface Option {
  value: string; label?: string; disabled?: { code: string }; recommended?: { code: string }; about?: { code: string };
  summary?: string; title?: string;
}
/** One env name on the `values` screen. `generated` names are `set: true`: Orqestria makes them, and the screen says so. */
export interface ValueField { name: string; class: EnvClass; required: boolean; set: boolean; sameAsTestAvailable: boolean }
export interface Question {
  id: QuestionId; phase: Phase; kind: QuestionKind; dependsOn: QuestionId[]; options?: Option[];
  params?: Record<string, string | number>; fields?: ValueField[];
}

export interface WizardContext {
  sshReady?: boolean;
  fileReady?: boolean;
  doReady?: boolean;
  environment: Environment;
  analysis: ProjectAnalysis | null;
  tool: { installed: boolean; meetsMinimum: boolean };
  login: LoginSession | null;
  connection: ConnectionCheck | null;
  /** The Live draft's answers, for a Test wizard that follows Live (D29); null otherwise. */
  liveAnswers: Record<string, Json> | null;
  plan: DeploymentPlan | null;
  /** Names that have a value for this environment. */
  secretsSet: ReadonlySet<string>;
  /** Names that have a value in the Test target, when there is one: Live offers "same as Test" for them. */
  testSecretsSet?: ReadonlySet<string>;
  /** Providers that have an adapter: the ones the wizard may recommend. */
  available: ProviderKind[];
  /** What each provider can do, for the compatibility check. A provider with no entry is not checked. */
  capabilities: Partial<Record<ProviderKind, Capabilities>>;
  hasGitRemote: boolean;
  /**
   * The target was set up without a wizard of its own (the Test target Vercel brings with Live, D29):
   * only what its values need is asked (the analysis, the CLI, the sign-in, when one is not done), then
   * its values, and never a plan (Ruling 94).
   */
  valuesOnly?: boolean;
  /**
   * The provider project's name made from the Orqestria project's (`vercelProjectName`, Ruling 111):
   * the `connect.project` field comes filled with it, and the person can change it.
   */
  suggestedProjectName?: string;
  /** The language of the page that asks: the agent's sentences on the parts are offered only in the language they were written in. */
  locale?: string;
}

export const PHASES: readonly Phase[] = ['project', 'hosting', 'connect', 'domain', 'review', 'publish'];

// ------------------------------------------------------------------ what this release offers

const PROVIDERS: readonly ProviderKind[] = ['vercel', 'do_app', 'ssh_docker', 'sftp'];
/** The hosts a person can pick in this release; the rest are listed as `not_yet_available`. The one line to change per milestone. */
const RELEASED: ReadonlySet<ProviderKind> = new Set<ProviderKind>(['vercel', 'do_app', 'ssh_docker', 'sftp']);
/** "What kind of hosting do you have?" and the providers each kind leads to. */
const KINDS = { provider_account: ['vercel', 'do_app'], own_server: ['ssh_docker'], file_hosting: ['sftp'] } as const satisfies Record<string, readonly ProviderKind[]>;
type Kind = keyof typeof KINDS;
const KIND_ORDER = Object.keys(KINDS) as Kind[];
/** Providers that are reached through a CLI the page installs and signs in to, and that CLI. */
const TOOL_OF: Partial<Record<ProviderKind, ToolId>> = { vercel: 'vercel' };
const DOMAIN_CHOICES = ['test_address', 'have_domain', 'new_domain'] as const;
/**
 * Live accepts an existing domain. SSH requires one for its HTTPS proxy;
 * Vercel can also provide an address. Test keeps its provider/server address.
 */
const ownDomainOffered = (s: State): boolean => s.ctx.environment === 'live' && (s.provider === 'vercel' || s.provider === 'ssh_docker');
const NOT_YET: { code: string } = { code: 'not_yet_available' };

// ------------------------------------------------------------------ the flow

/** What a question needs to decide about itself: the draft, the context, and the answers as Live and the person left them. */
interface State {
  draft: WizardDraft;
  ctx: WizardContext;
  /** Live's answer to this question is carried over to this (Test) wizard. */
  carried(id: QuestionId): boolean;
  has(id: QuestionId): boolean;
  value(id: QuestionId): Json | undefined;
  /** The host the answers so far lead to, or null while they do not say. */
  provider: ProviderKind | null;
}

interface Spec {
  phase: Phase;
  kind: QuestionKind;
  /**
   * Live's answer carries over to a Test wizard. True for what the person decided about the project
   * and the provider account. False for the domain, the values and the plan (one environment each)
   * and for what the context knows now (the analysis, the CLI, the sign-in): a sign-in that expired
   * since Live is asked again.
   */
  shared: boolean;
  applies(s: State): boolean;
  /** The question needs nothing more from the person: they answered it, or the context did. */
  done(s: State): boolean;
  render?(s: State): Pick<Question, 'options' | 'params' | 'fields'>;
}

/** The direct dependencies: the questions whose answers this one rests on. */
export const DEPENDS: Record<QuestionId, QuestionId[]> = {
  'project.analyzing': [],
  'project.component': [],
  'project.summary': ['project.component'],
  'hosting.has': ['project.summary'],
  'hosting.unavailable': ['hosting.has'],
  'hosting.kind': ['hosting.has'],
  'hosting.provider': ['hosting.kind'],
  'hosting.recommend': ['hosting.has'],
  'hosting.business': ['hosting.recommend', 'hosting.provider'],
  'connect.tool': ['hosting.recommend', 'hosting.kind', 'hosting.provider'],
  'connect.login': ['connect.tool'],
  'connect.scope': ['connect.login'],
  'connect.project': ['connect.scope'],
  'connect.ssh': ['hosting.recommend', 'hosting.kind', 'hosting.provider'],
  'connect.files': ['hosting.recommend', 'hosting.kind', 'hosting.provider'],
  'connect.do': ['hosting.recommend', 'hosting.kind', 'hosting.provider'],
  'domain.choice': ['connect.project', 'connect.ssh', 'connect.files', 'connect.do'],
  'domain.name': ['domain.choice'],
  'review.values': ['connect.project', 'connect.ssh', 'connect.files', 'connect.do'],
  'review.plan': ['domain.choice', 'domain.name', 'review.values', 'hosting.business'],
};

const isProvider = (value: Json | undefined): value is ProviderKind => PROVIDERS.some((provider) => provider === value);
const isKind = (value: Json | undefined): value is Kind => KIND_ORDER.some((kind) => kind === value);

/** The host the answers lead to: the recommendation taken, the provider named, or the one an own server or file hosting stands for. */
function providerOf(value: (id: QuestionId) => Json | undefined): ProviderKind | null {
  const hasHosting = value('hosting.has');
  if (hasHosting === 'no') {
    const chosen = value('hosting.recommend');
    return isProvider(chosen) ? chosen : null;
  }
  if (hasHosting !== 'yes') return null;
  const kind = value('hosting.kind');
  if (!isKind(kind)) return null;
  const providers: readonly ProviderKind[] = KINDS[kind];
  if (providers.length === 1) return providers[0] ?? null;
  const chosen = value('hosting.provider');
  return isProvider(chosen) && providers.includes(chosen) ? chosen : null;
}

/**
 * Why a provider cannot be picked, or undefined when it can. A project that does not fit comes
 * before "not yet". The code is the first requirement that really blocks (a soft one, such as a
 * node server Vercel can adapt, is only a warning and is not named).
 */
function disabledFor(s: State, provider: ProviderKind): { code: string } | undefined {
  const caps = s.ctx.capabilities[provider];
  if (s.ctx.analysis !== null && caps !== undefined) {
    const fit = compatibility(s.ctx.analysis, provider, caps, { hasGitRemote: s.ctx.hasGitRemote });
    if (fit.state === 'incompatible') {
      const blocker = analysisNotices(s.ctx.analysis, provider, caps).blockers.find((notice) => notice.code === 'incompatible');
      return { code: String(blocker?.params?.reason ?? fit.codes[0] ?? 'incompatible') };
    }
  }
  return RELEASED.has(provider) && s.ctx.available.includes(provider) ? undefined : NOT_YET;
}

const providerOption = (s: State, provider: ProviderKind): Option => {
  const disabled = disabledFor(s, provider);
  return disabled === undefined ? { value: provider } : { value: provider, disabled };
};

/** A kind of hosting is open when any of its providers is; otherwise it shows the first one's reason. */
function kindOption(s: State, kind: Kind): Option {
  const reasons = KINDS[kind].map((provider) => disabledFor(s, provider));
  const open = reasons.some((reason) => reason === undefined);
  const reason = reasons[0];
  return open || reason === undefined ? { value: kind } : { value: kind, disabled: reason };
}

function recommendation(s: State): { provider: ProviderKind; reason: string } | null {
  if (s.ctx.analysis === null) return null;
  const offered = s.ctx.available.filter((provider) => RELEASED.has(provider) && disabledFor(s, provider) === undefined);
  return recommend(s.ctx.analysis, offered, { hasGitRemote: s.ctx.hasGitRemote, hasHosting: s.value('hosting.has') === 'yes' });
}

/** Vercel Hobby is for personal projects (D37). */
const onHobby = (ctx: WizardContext): boolean => ctx.connection?.account?.plan?.toLowerCase() === 'hobby';

/** The kinds of package the package question leaves out, in the order the screen names them. */
const LEFT_OUT: readonly PackageKind[] = ['desktop', 'mobile', 'tests', 'library'];

/** A stored text of the analysis, when it is one. */
const textOf = (texts: Record<string, unknown> | undefined, key: string): string | undefined => {
  const text = texts !== undefined && Object.hasOwn(texts, key) ? texts[key] : undefined;
  return typeof text === 'string' && text !== '' ? text : undefined;
};

/**
 * The package question's options, the packages the web can serve with what each is (and, when the
 * analysis has them, the agent's sentence in the page's language and the name the part gives itself),
 * and the kinds it left out. An analysis stored before packages were told apart offers every package,
 * by its folder.
 */
function packageChoices(analysis: ProjectAnalysis | null, locale?: string): { options: Option[]; leftOut: PackageKind[] } {
  const packages = analysis?.packages ?? [];
  const kinds = analysis?.packageKinds;
  if (kinds === undefined) return { options: packages.map((value) => ({ value })), leftOut: [] };
  const names = analysis?.partNames;
  const sentences = names !== undefined && locale !== undefined && names.locale === locale ? names.byPackage : undefined;
  const options = packages.flatMap((value): Option[] => {
    const kind = kinds[value];
    if (kind === undefined || !isPublishable(kind)) return [];
    const summary = textOf(sentences, value);
    const title = textOf(analysis?.partTitles, value);
    return [{ value, about: { code: kind }, ...(summary === undefined ? {} : { summary }), ...(title === undefined ? {} : { title }) }];
  });
  const found = new Set(packages.map((value) => kinds[value]));
  return { options, leftOut: LEFT_OUT.filter((kind) => found.has(kind)) };
}

/** The analysis belongs to the package the person chose, when they chose one. */
function analysisIsCurrent(s: State): boolean {
  const chosen = s.value('project.component');
  return typeof chosen !== 'string' || s.ctx.analysis?.root.value === chosen;
}

/** A required value of the person's has none in this environment: the values question is not done (Ruling 94). */
const requiredMissing = (s: State): boolean => valueFields(s).some((field) => field.class === 'person' && field.required && !field.set);

/**
 * The host says the sign-in is not the one to publish with: signed out, or another account than the
 * target's (`login_expired`, with `cause: other_account`). The sign-in question is asked again then,
 * whatever a sign-in made earlier says (Ruling 94). A host that cannot be reached says nothing about it.
 */
const signInRefused = (ctx: WizardContext): boolean => ctx.connection?.ok === false && ctx.connection.error?.reason === 'login_expired';

/** The env names the person has to look at: their own that have no value yet, and the ones Orqestria will make. */
function valueFields(s: State): ValueField[] {
  const names = s.ctx.analysis?.envNames ?? [];
  const onLive = s.ctx.environment === 'live';
  const person: ValueField[] = names
    .filter((name) => name.class === 'person' && !s.ctx.secretsSet.has(name.name))
    .map((name) => ({ name: name.name, class: name.class, required: name.required, set: false, sameAsTestAvailable: onLive && (s.ctx.testSecretsSet?.has(name.name) ?? false) }));
  const generated: ValueField[] = names
    .filter((name) => name.class === 'generated')
    .map((name) => ({ name: name.name, class: name.class, required: name.required, set: true, sameAsTestAvailable: false }));
  return [...person, ...generated];
}

/** The fields of the analysis the summary screen asks the person to check when they are a guess or not known, in reading order. */
const CHECKED_FIELDS = ['runtime', 'framework', 'build', 'start', 'outputDir', 'database'] as const;

/**
 * What the summary screen shows (Ruling 87): the summary codes (`summaryCodes`) as JSON, and the
 * fields Orqestria guessed or did not find, comma-joined. The page words both (texts.ts).
 */
function summaryParams(analysis: ProjectAnalysis | null): Record<string, string> {
  if (analysis === null) return { summary: '[]', unsure: '' };
  const unsure = CHECKED_FIELDS.filter((field) => analysis[field].certainty !== 'sure');
  return { summary: JSON.stringify(summaryCodes(analysis)), unsure: unsure.join(',') };
}

/** The hosting questions that offer a choice of hosts, in the order they come. */
const HOSTING_CHOICES = ['hosting.kind', 'hosting.provider', 'hosting.recommend'] as const;

/** The options of the hosting question that is open now, when not one of them can be picked; otherwise null. */
function hostingDeadEnd(s: State): Option[] | null {
  for (const id of HOSTING_CHOICES) {
    if (SPECS[id].applies(s) && !isDone(id, s)) {
      const options = SPECS[id].render?.(s).options ?? [];
      return options.every((option) => option.disabled !== undefined) ? options : null;
    }
  }
  return null;
}

const answered = (id: QuestionId) => (s: State): boolean => s.has(id);
/** The person said "use this account" for the folder that was signed in already. */
const accountConfirmed = (s: State): boolean => s.draft.answers['connect.login'] === 'use_this' || s.ctx.liveAnswers?.['connect.login'] === 'use_this';
const always = (): boolean => true;
/** The Connect questions that belong to a provider with a CLI. */
const usesCli = (s: State): boolean => s.provider !== null && TOOL_OF[s.provider] !== undefined;
const toolOf = (s: State): ToolId | undefined => (s.provider === null ? undefined : TOOL_OF[s.provider]);

/** The table of questions, in the order they are asked. */
const SPECS: Record<QuestionId, Spec> = {
  'project.analyzing': {
    phase: 'project', kind: 'working', shared: false,
    applies: always,
    done: (s) => s.ctx.analysis !== null && analysisIsCurrent(s),
  },
  'project.component': {
    phase: 'project', kind: 'pick', shared: true,
    applies: (s) => {
      const analysis = s.ctx.analysis;
      return analysis !== null && ((analysis.root.value === null && analysis.packages.length > 1) || s.has('project.component'));
    },
    // A package chosen when every folder was offered may be one the web cannot serve: then it is asked again.
    done: (s) => packageChoices(s.ctx.analysis).options.some((option) => option.value === s.value('project.component')),
    render: (s) => {
      const { options, leftOut } = packageChoices(s.ctx.analysis, s.ctx.locale);
      return leftOut.length > 0 ? { options, params: { leftOut: leftOut.join(',') } } : { options };
    },
  },
  'project.summary': {
    phase: 'project', kind: 'info', shared: true, applies: always, done: answered('project.summary'),
    render: (s) => ({ params: summaryParams(s.ctx.analysis) }),
  },
  'hosting.has': {
    phase: 'hosting', kind: 'choice', shared: true, applies: always, done: answered('hosting.has'),
    render: () => ({ options: [{ value: 'yes' }, { value: 'no' }] }),
  },
  'hosting.unavailable': {
    phase: 'hosting', kind: 'info', shared: false,
    applies: (s) => hostingDeadEnd(s) !== null,
    // Nothing the person answers moves on; the way out is Back.
    done: () => false,
    render: (s) => ({ params: { reasons: [...new Set((hostingDeadEnd(s) ?? []).map((option) => option.disabled?.code ?? ''))].join(',') } }),
  },
  'hosting.kind': {
    phase: 'hosting', kind: 'choice', shared: true,
    applies: (s) => s.value('hosting.has') === 'yes',
    done: answered('hosting.kind'),
    render: (s) => ({ options: KIND_ORDER.map((kind) => kindOption(s, kind)) }),
  },
  'hosting.provider': {
    phase: 'hosting', kind: 'choice', shared: true,
    // An own server or file hosting stands for one provider, so only a provider account has this question.
    applies: (s) => s.value('hosting.has') === 'yes' && s.value('hosting.kind') === 'provider_account',
    done: answered('hosting.provider'),
    render: (s) => ({ options: KINDS.provider_account.map((provider) => providerOption(s, provider)) }),
  },
  'hosting.recommend': {
    phase: 'hosting', kind: 'choice', shared: true,
    applies: (s) => s.value('hosting.has') === 'no',
    done: answered('hosting.recommend'),
    render: (s) => {
      const top = recommendation(s);
      const options = PROVIDERS.map((provider): Option => {
        const option = providerOption(s, provider);
        return top?.provider === provider && option.disabled === undefined ? { ...option, recommended: { code: top.reason } } : option;
      });
      // The recommended host first; the rest keep their order.
      return { options: options.sort((a, b) => Number(b.recommended !== undefined) - Number(a.recommended !== undefined)) };
    },
  },
  'hosting.business': {
    phase: 'hosting', kind: 'choice', shared: true,
    applies: (s) => s.provider === 'vercel' && onHobby(s.ctx),
    done: answered('hosting.business'),
    render: () => ({ options: [{ value: 'personal' }, { value: 'business' }] }),
  },
  'connect.tool': {
    phase: 'connect', kind: 'tool_install', shared: false,
    applies: usesCli,
    done: (s) => s.ctx.tool.installed && s.ctx.tool.meetsMinimum,
    render: (s) => ({ params: { tool: toolOf(s) ?? '', state: s.ctx.tool.installed ? 'outdated' : 'missing' } }),
  },
  'connect.login': {
    phase: 'connect', kind: 'login', shared: false,
    applies: usesCli,
    // A sign-in the person made in the page (it has a link) is proof enough. A folder that was signed in already is confirmed once, in this wizard or in Live's;
    // a target set up without a wizard of its own publishes with Live's account, which Live's setup took, so there is nothing to confirm (Ruling 113).
    // Each is undone by a host that says the sign-in is not the one to publish with (signed out, another account).
    done: (s) => s.ctx.login?.state === 'done' && (s.ctx.login.link !== null || accountConfirmed(s) || s.ctx.valuesOnly === true) && !signInRefused(s.ctx),
    render: (s) => {
      const login = s.ctx.login;
      const params: Record<string, string | number> = { tool: toolOf(s) ?? '', state: login?.state ?? 'none' };
      if (login?.state !== 'done') return { params };
      if (login.account !== null) params.account = login.account.name;
      return { params, options: [{ value: 'use_this' }, { value: 'use_another' }] };
    },
  },
  'connect.scope': {
    phase: 'connect', kind: 'pick', shared: true,
    // One team, or none to choose from, needs no question.
    applies: (s) => usesCli(s) && (s.ctx.connection?.scopes?.length ?? 0) > 1,
    done: answered('connect.scope'),
    render: (s) => ({ options: (s.ctx.connection?.scopes ?? []).map((scope) => ({ value: scope.id, label: scope.name })) }),
  },
  'connect.project': {
    phase: 'connect', kind: 'text', shared: true, applies: usesCli, done: answered('connect.project'),
    render: (s) => (s.ctx.suggestedProjectName ? { params: { suggested: s.ctx.suggestedProjectName } } : {}),
  },
  'connect.ssh': {
    phase: 'connect', kind: 'ssh_setup', shared: false, applies: (s) => s.provider === 'ssh_docker',
    done: (s) => s.ctx.sshReady === true && s.has('connect.ssh'),
    render: (s) => ({ params: { ready: s.ctx.sshReady === true ? 1 : 0 } }),
  },
  'connect.do': {
    phase: 'connect', kind: 'do_setup', shared: false, applies: (s) => s.provider === 'do_app',
    done: (s) => s.ctx.doReady === true && s.has('connect.do'),
    render: (s) => ({ params: { ready: s.ctx.doReady === true ? 1 : 0 } }),
  },
  'connect.files': {
    phase: 'connect', kind: 'file_setup', shared: false, applies: (s) => s.provider === 'sftp',
    done: (s) => s.ctx.fileReady === true && s.has('connect.files'),
    render: (s) => ({ params: { ready: s.ctx.fileReady === true ? 1 : 0 } }),
  },
  'domain.choice': {
    phase: 'domain', kind: 'choice', shared: false, applies: (s) => s.provider !== 'sftp' && s.provider !== 'do_app', done: answered('domain.choice'),
    render: (s) => ({
      params: { provider: s.provider ?? '' },
      options: DOMAIN_CHOICES.filter(value => value !== 'test_address' || s.provider !== 'ssh_docker' || s.ctx.environment !== 'live')
        .map((value): Option => (value === 'test_address' || (value === 'have_domain' && ownDomainOffered(s)) ? { value } : { value, disabled: NOT_YET })),
    }),
  },
  'domain.name': {
    // The service normalizes and checks the name (service/drafts.ts checkAnswer); the zone is asked when it is connected.
    phase: 'domain', kind: 'text', shared: false,
    applies: (s) => s.provider !== 'sftp' && s.provider !== 'do_app' && s.value('domain.choice') === 'have_domain',
    done: answered('domain.name'),
  },
  'review.values': {
    phase: 'review', kind: 'values', shared: false,
    applies: (s) => valueFields(s).length > 0,
    // Seen is not enough while a required value has none (a newer commit may ask for one): Ruling 94.
    done: (s) => s.has('review.values') && !requiredMissing(s),
    render: (s) => ({ fields: valueFields(s) }),
  },
  'review.plan': {
    phase: 'review', kind: 'review', shared: false, applies: always, done: answered('review.plan'),
    render: (s) => (s.ctx.plan === null ? {} : { params: { planId: s.ctx.plan.id, planHash: s.ctx.plan.planHash } }),
  },
};

const ORDER = Object.keys(SPECS) as QuestionId[];
/** What a target set up without a wizard of its own asks before its values, when it is not done (`valuesOnly`). */
const VALUES_ONLY: readonly QuestionId[] = ['project.analyzing', 'connect.tool', 'connect.login'];
const isQuestionId = (value: string | null): value is QuestionId => value !== null && Object.hasOwn(SPECS, value);

/** Live's answer to `id` is carried over to this (Test) draft. */
const carriedFrom = (liveAnswers: Record<string, Json> | null, id: QuestionId): boolean =>
  SPECS[id].shared && liveAnswers !== null && Object.hasOwn(liveAnswers, id);

/**
 * The answer to `id` as the flow reads it: the draft's own, else the one Live carries over to a Test
 * draft (D29: what was decided about the project and the provider account), else undefined. The
 * service reads the answers it acts on (the project name, the business question) through this.
 */
export function answerOf(draft: WizardDraft, liveAnswers: Record<string, Json> | null, id: QuestionId): Json | undefined {
  if (Object.hasOwn(draft.answers, id)) return draft.answers[id];
  return carriedFrom(liveAnswers, id) ? liveAnswers?.[id] : undefined;
}

/** The host the answers (with Live's carried over) lead to, or null while they do not say. */
export function chosenProvider(draft: WizardDraft, liveAnswers: Record<string, Json> | null): ProviderKind | null {
  return providerOf((id) => answerOf(draft, liveAnswers, id));
}

function stateOf(draft: WizardDraft, ctx: WizardContext): State {
  const carried = (id: QuestionId): boolean => carriedFrom(ctx.liveAnswers, id);
  const has = (id: QuestionId): boolean => Object.hasOwn(draft.answers, id) || carried(id);
  const value = (id: QuestionId): Json | undefined => answerOf(draft, ctx.liveAnswers, id);
  return { draft, ctx, carried, has, value, provider: providerOf(value) };
}

const isDone = (id: QuestionId, s: State): boolean => s.carried(id) || SPECS[id].done(s);

function render(id: QuestionId, s: State): Question {
  const spec = SPECS[id];
  return { id, phase: spec.phase, kind: spec.kind, dependsOn: [...DEPENDS[id]], ...spec.render?.(s) };
}

/**
 * Whether the provider account is connected: the host has a CLI and the sign-in question is done, by a
 * sign-in the person made in the page (it has a link) or by the answer `use_this` to a folder that was
 * signed in already (here, or in Live's wizard). An account the person has not confirmed yet is not.
 */
export function isConnected(draft: WizardDraft, ctx: WizardContext): boolean {
  const s = stateOf(draft, ctx);
  if (s.provider === 'ssh_docker') return ctx.sshReady === true;
  if (s.provider === 'sftp') return ctx.fileReady === true;
  if (s.provider === 'do_app') return ctx.doReady === true;
  return SPECS['connect.login'].applies(s) && isDone('connect.login', s);
}

/**
 * The question to show now. While the analysis is missing or for another package, that is the
 * analysis screen. Otherwise the question Back returned to, when it still applies, and otherwise the
 * first question that applies and is not done. When all are done, the last one (the plan) again:
 * its answer is the approval, and the service moves on to the run.
 */
export function nextQuestion(draft: WizardDraft, ctx: WizardContext): Question {
  const s = stateOf(draft, ctx);
  if (ctx.valuesOnly) return render(VALUES_ONLY.find((id) => SPECS[id].applies(s) && !isDone(id, s)) ?? 'review.values', s);
  const open = ORDER.find((id) => SPECS[id].applies(s) && !isDone(id, s));
  if (open === 'project.analyzing') return render(open, s);
  if (isQuestionId(draft.current) && SPECS[draft.current].applies(s)) return render(draft.current, s);
  return render(open ?? 'review.plan', s);
}

// ------------------------------------------------------------------ answers and Back

/** Every question that depends on `id`, directly or through others. */
function dependentsOf(id: QuestionId): Set<QuestionId> {
  const found = new Set<QuestionId>();
  const walk = (parent: QuestionId): void => {
    for (const candidate of ORDER) {
      if (!found.has(candidate) && DEPENDS[candidate].includes(parent)) {
        found.add(candidate);
        walk(candidate);
      }
    }
  };
  walk(id);
  return found;
}

/**
 * Saves an answer and returns the new draft: the version goes up, the Back target is cleared, and
 * the answers that depended on a changed answer are gone. A draft saved by another window since
 * this one was read (a version that is not `expectedVersion`) is refused with `version_conflict`;
 * the page then reloads the current question. The value is not checked here: the service knows
 * what the question allowed.
 */
export function answer(draft: WizardDraft, id: QuestionId, value: Json, expectedVersion: number): WizardDraft {
  if (draft.version !== expectedVersion) throw new DomainError('version_conflict', m.srv_publish_draft_changed());
  const changed = Object.hasOwn(draft.answers, id) && !isDeepStrictEqual(draft.answers[id], value);
  const cleared = new Set<string>(changed ? dependentsOf(id) : []);
  if (id !== 'review.plan') cleared.add('review.plan');
  const answers: Record<string, Json> = {};
  for (const [key, kept] of Object.entries(draft.answers)) if (!cleared.has(key)) answers[key] = kept;
  answers[id] = value;
  const history = draft.history.filter((entry) => !cleared.has(entry));
  if (!history.includes(id)) history.push(id);
  return { version: draft.version + 1, answers, history, current: null };
}

/**
 * The answered question before the one on screen that still applies in this context, or null when
 * there is none. `shown` is the question on screen (`nextQuestion(...).id`); without it, the Back
 * target `draft.current` stands for it, or the end of the history when there is none. Passing it
 * matters for a question that is on screen and also an answer: the approved plan, or a "use another
 * account" that is waiting for the new sign-in. An answered question that no longer applies (the
 * values are all set now, the account is not on Hobby any more, the team list shrank to one) is
 * passed over: `nextQuestion` would not show it, and Back would not move.
 */
function previousAnswered(draft: WizardDraft, ctx: WizardContext, shown: string | null): string | null {
  const position = shown === null ? -1 : draft.history.indexOf(shown);
  const s = stateOf(draft, ctx);
  for (let at = (position === -1 ? draft.history.length : position) - 1; at >= 0; at -= 1) {
    const id = draft.history[at];
    if (id !== undefined && isQuestionId(id) && SPECS[id].applies(s)) return id;
  }
  return null;
}

export const canGoBack = (draft: WizardDraft, ctx: WizardContext, shown?: QuestionId): boolean =>
  !ctx.valuesOnly && previousAnswered(draft, ctx, shown ?? draft.current) !== null;

/** Back: to the previous answered question that still applies, its answer kept. At the first question the draft comes back as it is. */
export function back(draft: WizardDraft, ctx: WizardContext, shown?: QuestionId): WizardDraft {
  if (ctx.valuesOnly) return draft;
  const target = previousAnswered(draft, ctx, shown ?? draft.current);
  return target === null ? draft : { ...draft, current: target, version: draft.version + 1 };
}

/**
 * The phase indicator: every phase before the question's is done, its own is current, the rest are
 * to do. The plan's answer is the approval, and from then on the person is in the Publish phase.
 */
export function phases(draft: WizardDraft, current: Question): Array<{ phase: Phase; state: 'done' | 'current' | 'todo' }> {
  const phase: Phase = current.id === 'review.plan' && Object.hasOwn(draft.answers, 'review.plan') ? 'publish' : current.phase;
  const at = PHASES.indexOf(phase);
  return PHASES.map((entry, index) => ({ phase: entry, state: index < at ? 'done' : index === at ? 'current' : 'todo' }));
}
