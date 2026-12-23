/**
 * The Publish wire types: what `/api/projects/:id/publish/*` and `/api/publish/*` serve as JSON
 * (packages/server/src/publish: types.ts, wizard.ts, login.ts, tools.ts, service.ts,
 * service/drafts.ts). The shapes are copied, not imported: the UI does not depend on the server
 * package. Types only.
 *
 * Two rules for what is here.
 *
 * - **No secret value has a field.** A value goes to the server in the body of one call
 *   (`setPublishSecret`) and never comes back: a draft and a target name the values that are set
 *   (`secrets: { name, set }`), nothing more.
 * - **Internal fields are left out.** The server's records carry hashes, idempotency keys, provider
 *   operation ids, checkpoints and the inputs of steps, which only the engine reads. The mirror keeps
 *   what a screen can show or an action needs; an extra field on the wire is harmless.
 */

export type Environment = 'test' | 'live';
export type ProviderKind = 'vercel' | 'do_app' | 'ssh_docker' | 'sftp';
export type TargetState = 'draft' | 'analyzing' | 'needs_input' | 'ready' | 'archived';
export type PlanKind = 'publish' | 'rollback' | 'bootstrap' | 'dns' | 'settings' | 'take_down';
export type PlanState = 'awaiting_approval' | 'approved' | 'used' | 'superseded' | 'expired';
export type RunState = 'running' | 'verifying' | 'needs_decision' | 'succeeded' | 'partially_succeeded'
  | 'failed' | 'cancel_requested' | 'cancelled' | 'rolling_back' | 'rolled_back';
export type StepState = 'pending' | 'running' | 'waiting_user' | 'waiting_provider' | 'succeeded' | 'failed' | 'skipped' | 'outcome_unknown';
export type StepKind = 'preflight' | 'build' | 'prepare_resources' | 'backup' | 'upload' | 'push' | 'settings'
  | 'migrate' | 'release' | 'verify_app' | 'domain_dns' | 'verify_https';
export type StepEffect = 'none' | 'remote' | 'paid' | 'dns' | 'destructive';
export type StepRetry = 'safe' | 'reconcile' | 'never';
/** What a person may decide about a step (`decidePublishStep`). */
export type StepDecision = 'check_again' | 'treat_failed' | 'treat_done' | 'continue';
/** The plans a person can ask for through the API; the rest are made by the server itself. */
export type RequestedPlanKind = Extract<PlanKind, 'publish' | 'rollback' | 'take_down'>;
export type ToolId = 'vercel';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// ------------------------------------------------------------------ own server setup

export type SshSetupStage = 'server' | 'access' | 'permissions' | 'setup' | 'ready';
export type SshPermission = 'allow' | 'ask' | 'deny';
export type SshOperation = 'server.inspect' | 'app.logs' | 'app.restart' | 'app.publish' | 'app.rollback'
  | 'release.cleanup' | 'files.delete' | 'app.remove' | 'db.read' | 'db.write' | 'db.delete' | 'db.schema'
  | 'db.backup' | 'db.restore' | 'db.drop' | 'volume.delete' | 'server.bootstrap' | 'domain.configure';
export interface SshOperationPolicy {
  version: number;
  operations: Record<SshOperation, SshPermission>;
  backupBeforeMutation: boolean;
}
/** Only public connection information is returned; the private SSH key never enters the UI. */
export interface SshSetupView {
  targetId: string;
  stage: SshSetupStage;
  connection: { host: string; port: number; username: string; accessUsername?: string } | null;
  key: { publicKey: string; fingerprint: string; filename: string } | null;
  hostKey: { fingerprint: string; trusted: boolean; changed?: boolean } | null;
  check: {
    state: 'unchecked' | 'unreachable' | 'needs_trust' | 'authentication_failed' | 'runner_unavailable' | 'connected' | 'needs_setup' | 'ready';
    checkedAt: string | null;
    message?: string;
    checks?: Array<{ code: string; ok: boolean }>;
  };
  policy: SshOperationPolicy | null;
  guide: { steps: Array<{ id: string; title: string; body?: string; command?: string; executionPlace: string }>; browserAvailable: false } | null;
  applicationPort?: { value: number | null; detected: number | null; override: number | null };
  bootstrapPlanId?: string | null;
  bootstrapRunId?: string | null;
  /** Owner session rotated when managed credentials were first enabled. Refresh the same saved route. */
  reloadRequired?: boolean;
  ownerSessionPath?: string;
}
export type SshSetupAction =
  | { action: 'configure'; host: string; port: number; username: string }
  | { action: 'generate_key' | 'check' | 'bootstrap_plan' | 'guide' }
  | { action: 'trust'; fingerprint: string }
  | { action: 'provision'; password?: string; privateKey?: string; passphrase?: string }
  | { action: 'save_app_port'; port: number | null }
  | { action: 'save_policy'; policy: SshOperationPolicy };

// ------------------------------------------------------------------ file hosting setup

export type FileProtocol = 'sftp' | 'ftps' | 'ftp';
export type FilePermission = 'allow' | 'ask' | 'deny';
export interface FilePolicy { version: number; publish: FilePermission; overwrite: FilePermission; rollback: FilePermission }
export type FileSetupStage = 'server' | 'access' | 'folder' | 'permissions' | 'ready';
export interface FileSetupView {
  targetId: string;
  stage: FileSetupStage;
  connection: { protocol: FileProtocol; host: string; port: number; username: string; root: string; publicUrl: string; auth: 'password' | 'key'; allowPlainFtp: boolean } | null;
  credentialSet: boolean;
  key: { publicKey: string; fingerprint: string; filename: string } | null;
  hostKey: { fingerprint: string; trusted: boolean; changed: boolean } | null;
  check: { state: 'unchecked' | 'needs_trust' | 'host_changed' | 'authentication_failed' | 'unreachable' | 'tls_failed' | 'folder_missing' | 'permission_denied' | 'address_mismatch' | 'connected' | 'ready'; checkedAt: string | null; message?: string };
  folders: string[];
  policy: FilePolicy;
  guide: { steps: Array<{ id: string; title: string; body: string; command?: string }>; browserAvailable: false };
  reloadRequired?: boolean;
  ownerSessionPath?: string;
}
export type FileSetupAction =
  | { action: 'configure'; protocol: FileProtocol; host: string; port: number; username: string; auth: 'password' | 'key'; allowPlainFtp: boolean }
  | { action: 'credential'; value: string; passphrase?: string }
  | { action: 'generate_key' | 'check' }
  | { action: 'trust'; fingerprint: string }
  | { action: 'folder'; root: string; publicUrl: string }
  | { action: 'policy'; policy: FilePolicy };

export type DoPermission = 'ask' | 'allow' | 'deny';
export interface DoPolicy { version: number; publish: DoPermission; createResources: DoPermission; databaseChanges: DoPermission; rollback: DoPermission }
export interface DoSelection {
  appName: string; region: string; instanceSize: string; registryName: string; registryRegion: string; registryTier: string; createRegistry: boolean;
  database: { mode: 'none' | 'existing' | 'development'; id?: string; name?: string; engine?: 'PG' | 'MYSQL' };
}
export interface DoQuote { appMonthlyUsd: number; registryMonthlyUsd: number; totalMonthlyUsd: number; databaseBilledSeparately: boolean; checkedAt: string; specHash: string }
export interface DoSetupView {
  targetId: string; stage: 'account' | 'resources' | 'permissions' | 'ready'; account: { id: string; name: string } | null;
  selection: DoSelection | null; policy: DoPolicy; quote: DoQuote | null;
  check: { state: 'unchecked' | 'connected' | 'authentication_failed' | 'unreachable' | 'docker_required' | 'ready'; checkedAt: string | null };
  docker: { ready: boolean };
  options: {
    regions: Array<{ slug: string; name: string }>; sizes: Array<{ slug: string; name: string; monthlyUsd: number; memoryBytes: number }>;
    registries: Array<{ name: string; region: string; tier: string }>; registryRegions: string[];
    registryTiers: Array<{ slug: string; monthlyUsd: number; eligible: boolean }>;
    databases: Array<{ id: string; name: string; engine: 'PG' | 'MYSQL'; region: string; status: string }>;
  };
  databaseRequired: 'PG' | 'MYSQL' | null; staticSite: boolean;
  login?: { id: string; url: string; expiresAt: string }; pendingLogin?: { id: string; expiresAt: string };
  reloadRequired?: boolean; ownerSessionPath?: string;
}
export type DoSetupAction = { action: 'oauth_start' | 'check' | 'disconnect' } | { action: 'credential'; token: string }
  | { action: 'configure'; selection: DoSelection } | { action: 'policy'; policy: DoPolicy };

// ------------------------------------------------------------------ errors, notices and costs

export type ErrorReason = 'login_expired' | 'not_signed_in' | 'permission_denied' | 'network' | 'provider_unavailable'
  | 'rate_limited' | 'build_failed' | 'health_check_failed' | 'version_mismatch' | 'plan_changed' | 'plan_expired'
  | 'quote_expired' | 'price_increased' | 'missing_secret' | 'tool_missing' | 'name_taken' | 'domain_in_other_account'
  | 'subdomain_needs_project' | 'invalid_domain' | 'unknown';

/** A failure as the page may show it: a typed reason (worded by the UI), its parameters, and the redacted tail of the output. */
export interface SanitizedError {
  reason: ErrorReason;
  params?: Record<string, string | number>;
  logTail?: string;
  /** Set on a failed step: whether the adapter called the failure transient (a retry may follow). */
  transient?: boolean;
}

/** A warning or a blocker of a plan, typed: the UI words it by `code` and `params`. */
export interface PlanNotice { code: string; params?: Record<string, string | number> }

export type CostLine =
  | { kind: 'fixed'; item: string; amount: number; currency: string; period: 'month' | 'year' | 'once'; source: string; fetchedAt: string }
  | { kind: 'usage_based' | 'unknown' | 'billed_elsewhere'; item: string };

// ------------------------------------------------------------------ plans

export interface SourceRevision { sha: string; subject: string; date: string }
/** A step of a plan, as the plan screen lists it. */
export interface PlannedStep { key: string; kind: StepKind; effect: StepEffect; retry: StepRetry; abortable: boolean }
export interface ResourceChange { action: 'create' | 'change' | 'remove'; item: string; name: string; paid: boolean }

/**
 * What the person approves. `planHash` is what an approval and a run start name: only that plan is
 * approved, and a plan that changed since refuses it (`plan_changed`).
 */
export interface DeploymentPlan {
  id: string;
  targetId: string;
  kind: PlanKind;
  sourceRevision: SourceRevision;
  planHash: string;
  state: PlanState;
  expiresAt: string;
  createdAt: string;
  steps: PlannedStep[];
  resourceDiff: ResourceChange[];
  dnsDiff: Json[];
  cost: CostLine[];
  migrationPlan: { command: string[]; position: 'before_switch' | 'after_switch'; class: 'none' | 'backward_compatible' | 'destructive' } | null;
  rollbackPlan: { capability: 'code' | 'files_limited' | 'none'; previousReleaseId: string | null };
  downtime: 'none' | 'brief' | 'unknown';
  warnings: PlanNotice[];
  blockers: PlanNotice[];
  /** The standing rule that starts this plan without a click, by its id, or null (Ruling 95). */
  coveredByRule?: string | null;
  /** Exact typed operation inputs for the owner to review; never connection secrets or runner identity. */
  sshOperation?: { operation: string; payload: Record<string, Json> };
}

export interface DeploymentApproval {
  id: string;
  planId: string;
  planHash: string;
  actor: string;
  scope: 'plan' | 'rule';
  ruleId: string | null;
  approvedAt: string;
  expiresAt: string;
}

/** The answer to the wizard's plan question (`review.plan`): the hash `question.params.planHash` showed. */
export interface PlanApproval { approve: true; planHash: string }

// ------------------------------------------------------------------ runs and releases

export interface DeploymentRun {
  id: string;
  planId: string;
  targetId: string;
  state: RunState;
  currentStep: string | null;
  previousReleaseId: string | null;
  releaseId: string | null;
  /**
   * What the checks of the app found (Ruling 85), once the verify step ended:
   * `{ ok, verifiedBy?: 'app' | 'provider', checks: [{ code, ok, params? }] }`, else null.
   */
  verification: Json;
  /** Resources a failed or cancelled run created and left on the host. */
  leftBehind: ResourceChange[];
  /** What the run says beside its state (`stop_too_late`, `stop_too_late_test`, `stop_too_late_rollback`: a stop that came too late, Rulings 98, 102). */
  notices?: PlanNotice[];
  startedAt: string;
  finishedAt: string | null;
}

export interface DeploymentStep extends PlannedStep {
  runId: string;
  position: number;
  state: StepState;
  attempt: number;
  error: SanitizedError | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/**
 * A run with its steps, in plan order (`GET /api/publish/runs/:id`). `approval`: who approved the run's plan,
 * a person (`plan`) or a standing rule (`rule`, Ruling 95). `kind` is its plan's; a domain run (`dns`) names
 * its binding and what it does (`subject`), so the page titles it by that and never as a publish (Ruling 13).
 */
export interface RunView extends DeploymentRun {
  steps: DeploymentStep[];
  approval?: 'plan' | 'rule' | null;
  kind?: PlanKind;
  /** `wwwMode`: the address a connect or a redirect of an apex asked for, so Try Again asks it again. */
  subject?: { bindingId: string; action: DnsAction; wwwMode?: 'to_apex' | 'to_www' } | null;
}

export interface DeploymentRelease {
  id: string;
  targetId: string;
  runId: string;
  revision: string;
  providerReleaseId: string | null;
  url: string | null;
  state: 'live' | 'previous' | 'failed' | 'retired';
  createdAt: string;
}

/** The lines after the first `after` ones; `next` is the line count, to pass as `after` the next time. */
export interface RunLogPage { lines: string[]; next: number }

// ------------------------------------------------------------------ standing rules

export interface DeploymentRule {
  id: string;
  projectId: string;
  targetId: string;
  environment: Environment;
  allowed: ['new_release'];
  costLimit: { amount: number; currency: string; period: 'month' };
  requireTestFirst: boolean;
  createdBy: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** The body of `createPublishRule`; the target's project and environment are the server's to fill in. */
export interface PublishRuleInput {
  targetId: string;
  costLimit: DeploymentRule['costLimit'];
  requireTestFirst?: boolean;
  expiresAt?: string | null;
}

// ------------------------------------------------------------------ the overview

export interface TargetView {
  id: string;
  environment: Environment;
  component: string;
  provider: ProviderKind;
  state: TargetState;
  account: { name: string } | null;
  /** Which values are set. Never the values. */
  secrets: Array<{ name: string; set: boolean }>;
  liveRelease: DeploymentRelease | null;
  /** `kind` says it is a take-down; a publish or rollback carries none. */
  activeRun: (DeploymentRun & { kind?: PlanKind }) | null;
  lastRun: DeploymentRun | null;
  rollback: 'code' | 'files_limited' | 'none';
  rules: DeploymentRule[];
  /** Where the host runs the app, when the target names a region; null for a host that picks its own (Vercel). */
  region: string | null;
  /**
   * The publish that put the live version up, for the card: when, the commit (its subject when the
   * plan knows it), and whether a person (`plan`) or a standing rule (`rule`) approved it. Null
   * before the first release.
   */
  lastPublish: LastPublish | null;
  /** The target's domain run that is active, else the one that started last, with its binding and what it does (M2). */
  domainRun?: DomainRunView | null;
  /** The domain the Live wizard was given (`domain.name`), in Unicode: the page offers to connect it once the app is online. */
  domainName?: string | null;
  /** Why a published site is not online any more, and since when: taken down here, or found deleted at the provider. */
  offline?: Offline | null;
  /** Why the live site cannot be taken offline from here (a notice code); null when it can. */
  takeDownRefusal?: string | null;
}

export interface Offline { reason: 'taken_down' | 'gone'; at: string }

export interface LastPublish { runId: string; at: string; sha: string; subject: string | null; approval: 'plan' | 'rule' | null }

/** A run of a `dns` plan, with the binding it is about and what it does to it. */
export interface DomainRunView extends DeploymentRun { bindingId: string; action: DnsAction }

/** `domains`: the bindings of those targets that are not detached, each target's oldest first (M2; absent from an older server). */
export interface PublishOverview { projectId: string; targets: TargetView[]; domains?: DomainBindingView[] }

// ------------------------------------------------------------------ domains (M2: packages/server/src/publish/service/domains.ts)

/** What a `dns` plan does to its binding: attach it, set its records, turn its www redirect, or detach it. */
export type DnsAction = 'connect' | 'records' | 'redirect' | 'disconnect';
export type WwwMode = 'none' | 'to_apex' | 'to_www';
/** Whether the host is added to the provider's project: `failed` is an attach the provider refused. */
export type AttachState = 'not_attached' | 'attached' | 'failed';
/** What the DNS check last saw (`propagating`: right at the zone's own nameservers, not yet everywhere). */
export type DnsState = 'unknown' | 'missing' | 'wrong' | 'propagating' | 'ok';
export type TlsState = 'unknown' | 'pending' | 'ok' | 'failed';
/** `pending`: still looking it up; `not_found`: let go (detached). */
export type Detection = 'pending' | 'done' | 'could_not_check' | 'not_found';
export type HttpsProblem = 'no_certificate' | 'name_mismatch' | 'expired' | 'not_reachable' | 'bad_status';

/** A record the provider wants. `name` is relative to the zone, `@` for the apex; `accepted`: other value sets the check takes as right too (m2). */
export interface WantedRecord { type: 'A' | 'AAAA' | 'CNAME' | 'TXT'; name: string; values: string[]; accepted?: string[][] }

/** One line of a DNS plan (domains/plan.ts planRecords): `current` holds what a `replace` replaces, or what a `keep` keeps. */
export interface DnsChange { action: 'add' | 'replace' | 'keep'; type: WantedRecord['type']; name: string; value: string; ttl: number; current: string[] }

/** What detection found (domains/detect.ts). Product names (the DNS host's, the registrar's) are shown as they are. */
export interface DomainFacts {
  host: string;
  zone: string;
  kind: 'apex' | 'subdomain';
  nameservers: string[];
  dnsHost: { name: string | null; vercel: boolean };
  /** `expiresAt` is an ISO time; all null, `source` too, when RDAP did not say. */
  registrar: { name: string | null; expiresAt: string | null; source: 'rdap' | null };
  web: { a: string[]; aaaa: string[]; cname: string | null; www?: { a: string[]; cname: string | null } };
  /**
   * At the zone apex: the MX hosts by priority, the SPF TXT and the DMARC TXT; `mxToApex`, those mail reaches through the apex
   * itself (I3), `mxVia` the same for the other names the binding sets, by name relative to the zone (Ruling 25).
   */
  email: { mx: string[]; spf: string | null; dmarc: string | null; mxToApex?: string[]; mxVia?: Record<string, string[]> };
}

export interface HttpsResult { host: string; state: 'ok' | 'pending' | 'failed'; code?: HttpsProblem; status?: number }

/**
 * One record as the last check saw it: the zone's own nameservers, then each public resolver, and the
 * server's judgement of it (`state`; `unwanted`: the values there that are not wanted, an old A beside the
 * new one). The page shows that judgement and never makes one of its own.
 */
export interface RecordCheck {
  wanted: WantedRecord;
  authoritative: string[];
  public: string[][];
  ok: boolean;
  state?: 'ok' | 'propagating' | 'wrong' | 'missing';
  unwanted?: string[];
  /** The wanted values not there yet while others are (one of a pair, m7). */
  missing?: string[];
}

/** A domain of a Live target and how far it is from working (`GET /api/domain-bindings/:id`). It holds no secret. */
export interface DomainBindingView {
  id: string;
  projectId: string;
  targetId: string;
  /** ASCII (punycode), lower case: as stored and compared. */
  host: string;
  /** The name to show (Unicode). */
  name: string;
  zone: string;
  kind: 'apex' | 'subdomain';
  /** `[apex, www.apex]` or `[subdomain]`. */
  hosts: string[];
  /** Where visitors end up: the apex, or its www when `wwwMode` is `to_www`; a subdomain itself. */
  address: string;
  wwwMode: WwwMode;
  primary: boolean;
  attachState: AttachState;
  /** Another account has the domain, and the ownership TXT Vercel asked for is in place: connect it again (I4). */
  ownershipInPlace?: boolean;
  dnsState: DnsState;
  tlsState: TlsState;
  detection: Detection;
  facts: DomainFacts | null;
  /** The zone's DNS is Vercel's: a `records` plan sets the records (M2-4); else the guide shows them. */
  automatic: boolean;
  /** The ownership TXT first, then the records the provider named. */
  records: WantedRecord[];
  ownership: { type: 'TXT'; name: string; value: string } | null;
  /** The guide's lines, from the records detection saw. */
  changes: DnsChange[];
  /**
   * The guide stops before any record: a record no plan touches is in the way (an email record), or a name would move while
   * mail goes through it (`mail_on_apex`): `name` relative to the zone (`@`, `www`, the subdomain), `host` that name when
   * it is not the apex, `alias` the MX host that is a CNAME of it (Ruling 25).
   */
  refused: { type: string; name: string; reason?: 'protected_record' | 'mail_on_apex'; host?: string; alias?: string } | null;
  /** The domain's mail is delivered to the apex itself (I3): the apex is kept as it is, and www is the way on. */
  mailOnApex?: boolean;
  /**
   * Mail goes through the apex: with www the address it stays with the current host, which answers visitors who type it
   * (`kept`, R24); or it already answers with Vercel's value, so the mail already goes to Vercel (`at_vercel`, Ruling 25).
   */
  apexMail?: 'kept' | 'at_vercel' | null;
  activeRunId: string | null;
  lastRunId: string | null;
  /** `params`: the failed step's reason params (the record's name of a changed zone…). */
  lastChange: { action: DnsAction; outcome: RunState; reason: ErrorReason | null; params?: Record<string, string | number> | null } | null;
  check: {
    checkedAt: string | null;
    /** Null: nothing is due (48 hours passed, or nothing to check yet): Check Again. */
    nextAt: string | null;
    watchingSince: string | null;
    /** The watch stopped because 48 hours passed (I4): only then does the page say it stopped checking. */
    watchOver?: boolean;
    /** The last check could not ask DNS or a host: its states are the earlier ones. */
    couldNotCheck: boolean;
    /** The last DNS check was asked through this computer's own network, the domain's servers and the public resolvers out of reach (m5). */
    throughNetwork?: boolean;
    records: RecordCheck[];
    https: HttpsResult[];
  };
  detachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------------ the wizard

export type Phase = 'project' | 'hosting' | 'connect' | 'domain' | 'review' | 'publish';
export type PhaseState = 'done' | 'current' | 'todo';
export type QuestionKind = 'working' | 'info' | 'choice' | 'text' | 'secret' | 'values' | 'tool_install' | 'login' | 'pick' | 'review' | 'ssh_setup' | 'file_setup' | 'do_setup';
export type QuestionId = 'project.analyzing' | 'project.component' | 'project.summary' | 'hosting.has' | 'hosting.unavailable'
  | 'hosting.kind' | 'hosting.provider' | 'hosting.recommend' | 'hosting.business' | 'connect.tool' | 'connect.login' | 'connect.scope'
  | 'connect.project' | 'connect.ssh' | 'connect.files' | 'connect.do' | 'domain.choice' | 'domain.name' | 'review.values' | 'review.plan';
export type EnvClass = 'generated' | 'derived' | 'platform' | 'person';

/**
 * One answer to choose from. `disabled`, `recommended` and `about` (what a package is) carry typed
 * codes, and the UI words them. `label` is only for a `pick`, whose values are names from outside (a
 * team, a package folder) and are shown as they are. So are a package's `summary` (the agent's
 * sentence on what it does, already in the page's language) and `title` (the name it gives itself).
 */
export interface Option {
  value: string; label?: string; disabled?: { code: string }; recommended?: { code: string }; about?: { code: string };
  summary?: string; title?: string;
}

/** One env name on the `values` screen. A `generated` name is `set: true`: Orqestria makes it. */
export interface ValueField { name: string; class: EnvClass; required: boolean; set: boolean; sameAsTestAvailable: boolean }

export interface Question {
  id: QuestionId;
  phase: Phase;
  kind: QuestionKind;
  dependsOn: QuestionId[];
  options?: Option[];
  /** What the question words itself with; on `review.plan`, `planId` and `planHash`. */
  params?: Record<string, string | number>;
  fields?: ValueField[];
}

/**
 * An answer, as `answerPublishQuestion` sends it: the value of an offered option or the text of a
 * `text` question, `true` to acknowledge an `info` or `values` screen, and for the plan the approval.
 */
export type PublishAnswer = string | true | PlanApproval;

/** The wizard's state for one project, environment and component. */
export interface DraftView {
  targetId: string;
  question: Question;
  phases: Array<{ phase: Phase; state: PhaseState }>;
  canGoBack: boolean;
  /** Sent back with the next answer; a draft changed in another window refuses it (`version_conflict`). */
  version: number;
  environment: Environment;
  component: string;
  notices: PlanNotice[];
  /** The stored answer to the question on screen (Back keeps it), or null. */
  answer: Json | null;
  secrets: Array<{ name: string; set: boolean }>;
  /** The sign-in to follow (`publishLogin`), when one was started for the host's CLI. */
  loginId: string | null;
  /** The run the approval started, else the target's active run, else (after the approval) its latest. */
  runId: string | null;
  /**
   * The target was set up without a wizard of its own (the Test target Vercel brings with Live): its
   * values are shown, and Continue goes back to the overview; there is no plan (Ruling 94).
   */
  valuesOnly?: boolean;
}

// ------------------------------------------------------------------ the CLI and its sign-in

export interface ToolStatus { installed: boolean; version: string | null; path: string | null; meetsMinimum: boolean }

export interface InstallJob {
  id: string;
  tool: ToolId;
  state: 'running' | 'done' | 'failed';
  /** What the installer printed, redacted; the last 500 lines. */
  log: string[];
  error: SanitizedError | null;
}

export type LoginState = 'starting' | 'waiting' | 'done' | 'expired' | 'failed';

export interface LoginSession {
  id: string;
  tool: ToolId;
  state: LoginState;
  /** The page where the person approves; opened on a click, never by itself. */
  link: string | null;
  /** The code the person confirms there. */
  code: string | null;
  account: { id: string; name: string } | null;
  error: SanitizedError | null;
  /** When the code stops being good (ISO time): the page counts down to it. */
  expiresAt: string;
}

// ------------------------------------------------------------------ targets and analysis

/** What `validatePublishTarget` found out about the connection. */
export interface ConnectionCheck {
  ok: boolean;
  account?: { id: string; name: string; plan?: string };
  scopes?: Array<{ id: string; name: string; slug?: string }>;
  error?: SanitizedError;
}

export type AnalysisState = 'running' | 'done' | 'failed';

/**
 * What Publish learned about a commit. `result` is the analysis itself: null while it runs; after it
 * failed, null, or `{ reason }` for a start that was refused (the draft's `analysis_failed` notice says it).
 */
export interface AnalysisRecord {
  id: string;
  projectId: string;
  commitSha: string;
  state: AnalysisState;
  result: Json | null;
  createdAt: string;
  updatedAt: string;
}
