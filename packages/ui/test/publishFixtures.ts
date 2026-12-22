/**
 * Shapes for the Publish UI tests (publishPage, publishWizard, publishRunView,
 * publishTargetSettings): the wire types as the server sends them, with what a test does not care
 * about filled in. Not a test file itself.
 */
import { vi } from 'vitest';
import type { OrqestriaClient } from '../src/client/api';
import type {
  DeploymentPlan, DeploymentRelease, DeploymentRule, DeploymentRun, DeploymentStep, DomainBindingView, DomainFacts, DraftView, Phase, Question, RunView,
  TargetView,
} from '../app/publish/types';

export const LOCALES = ['en', 'hu', 'de'] as const;
export type Locale = (typeof LOCALES)[number];

export function setLocale(locale: Locale): void {
  localStorage.setItem('orqestria.locale', locale);
}

export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
/** Lets every pending promise and the timers at 0 ms run (several rounds: a fetch, then a render, then a fetch…). */
export async function settle(rounds = 6): Promise<void> {
  for (let n = 0; n < rounds; n += 1) await tick();
}

export const HASH = 'a'.repeat(64);

export function aRelease(over: Partial<DeploymentRelease> = {}): DeploymentRelease {
  return {
    id: 'rel-1', targetId: 'target-live', runId: 'run-1', revision: '1234567890abcdef1234567890abcdef12345678', providerReleaseId: 'dpl_1',
    url: 'https://shop.vercel.app', state: 'live', createdAt: '2026-10-21T10:30:00.000Z', ...over,
  };
}

export function aRun(over: Partial<DeploymentRun> = {}): DeploymentRun {
  return {
    id: 'run-1', planId: 'plan-1', targetId: 'target-live', state: 'succeeded', currentStep: null, previousReleaseId: null, releaseId: 'rel-1',
    verification: null, leftBehind: [], notices: [], startedAt: '2026-10-21T10:28:00.000Z', finishedAt: '2026-10-21T10:30:00.000Z', ...over,
  };
}

export function aRule(over: Partial<DeploymentRule> = {}): DeploymentRule {
  return {
    id: 'rule-1', projectId: 'p1', targetId: 'target-live', environment: 'live', allowed: ['new_release'],
    costLimit: { amount: 20, currency: 'EUR', period: 'month' }, requireTestFirst: true, createdBy: 'user', expiresAt: null, revokedAt: null, ...over,
  };
}

export function aTarget(over: Partial<TargetView> = {}): TargetView {
  return {
    id: 'target-live', environment: 'live', component: 'app', provider: 'vercel', state: 'ready', account: { name: 'Acme' },
    secrets: [{ name: 'STRIPE_KEY', set: true }, { name: 'SENTRY_DSN', set: false }],
    liveRelease: aRelease(), activeRun: null, lastRun: aRun(), rollback: 'code', rules: [], region: null,
    lastPublish: { runId: 'run-1', at: '2026-10-21T10:30:00.000Z', sha: '1234567890abcdef1234567890abcdef12345678', subject: 'Fix the header', approval: 'plan' },
    ...over,
  };
}

/** A Test target that has never been published. */
export function aTestTarget(over: Partial<TargetView> = {}): TargetView {
  return aTarget({ id: 'target-test', environment: 'test', liveRelease: null, lastRun: null, lastPublish: null, rollback: 'none', ...over });
}

export function aPlan(over: Partial<DeploymentPlan> = {}): DeploymentPlan {
  return {
    id: 'plan-1', targetId: 'target-live', kind: 'publish',
    sourceRevision: { sha: '1234567890abcdef1234567890abcdef12345678', subject: 'Fix the header', date: '2026-10-21T10:00:00.000Z' },
    planHash: HASH, state: 'awaiting_approval', expiresAt: '2026-10-22T10:00:00.000Z', createdAt: '2026-10-21T10:00:00.000Z',
    steps: [
      { key: 'vercel.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true },
      { key: 'vercel.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false },
      { key: 'vercel.verify', kind: 'verify_app', effect: 'none', retry: 'safe', abortable: true },
    ],
    resourceDiff: [
      { action: 'create', item: 'vercel_project', name: 'shop', paid: false },
      { action: 'create', item: 'vercel_deployment', name: 'shop', paid: true },
    ],
    dnsDiff: [],
    cost: [{ kind: 'usage_based', item: 'vercel_usage' }],
    migrationPlan: null,
    rollbackPlan: { capability: 'code', previousReleaseId: null },
    downtime: 'none',
    warnings: [],
    blockers: [],
    ...over,
  };
}

export function aStep(over: Partial<DeploymentStep> = {}): DeploymentStep {
  return {
    key: 'vercel.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, runId: 'run-1', position: 0, state: 'succeeded',
    attempt: 1, error: null, startedAt: '2026-10-21T10:28:00.000Z', finishedAt: '2026-10-21T10:28:04.000Z', ...over,
  };
}

export function aRunView(over: Partial<RunView> = {}): RunView {
  return {
    ...aRun(),
    steps: [
      aStep(),
      aStep({ key: 'vercel.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, position: 1 }),
      aStep({ key: 'vercel.verify', kind: 'verify_app', position: 2 }),
    ],
    ...over,
  };
}

const PHASES: Phase[] = ['project', 'hosting', 'connect', 'domain', 'review', 'publish'];

export function aQuestion(over: Partial<Question> & Pick<Question, 'id' | 'kind'>): Question {
  return { phase: 'hosting', dependsOn: [], ...over };
}

export function aDraft(question: Question, over: Partial<DraftView> = {}): DraftView {
  const at = PHASES.indexOf(question.phase);
  return {
    targetId: 'target-live', question,
    phases: PHASES.map((phase, index) => ({ phase, state: index < at ? 'done' : index === at ? 'current' : 'todo' })),
    canGoBack: true, version: 1, environment: 'live', component: 'app', notices: [], answer: null, secrets: [], loginId: null, runId: null,
    ...over,
  };
}

/** A client whose Publish methods are spies; `over` replaces some. Methods a test does not set reject, so a stray call shows. */
export function stubClient<T extends Record<string, unknown>>(over: T): OrqestriaClient & T {
  const missing = (name: string) => vi.fn(async () => {
    throw new Error(`unexpected call: ${name}`);
  });
  const names = [
    'publishOverview', 'startPublishAnalysis', 'publishDraft', 'answerPublishQuestion', 'renewPublishPlan', 'publishBack', 'setPublishSecret', 'publishValuesFromLocalEnv', 'publishTools',
    'installPublishTool', 'publishInstallJob', 'startPublishLogin', 'publishLogin', 'restartPublishLogin', 'createPublishPlan', 'publishPlan', 'approvePublishPlan',
    'startPublishRun', 'publishRun', 'publishRunLog', 'cancelPublishRun', 'resumePublishRun', 'decidePublishStep', 'explainPublishFailure',
    'createPublishRollbackPlan', 'createPublishRule', 'revokePublishRule', 'goLiveStatus', 'setGoLive',
    'createDomainBinding', 'domainBinding', 'createDomainPlan', 'checkDomainBinding', 'makeDomainPrimary',
  ];
  const client: Record<string, unknown> = {};
  for (const name of names) client[name] = missing(name);
  return Object.assign(client, over) as unknown as OrqestriaClient & T;
}

/** What detection finds for pelda.hu: its registrar not known (as for .hu), a DNS host of its own, an old A, and email. */
export function someFacts(over: Partial<DomainFacts> = {}): DomainFacts {
  return {
    host: 'pelda.hu', zone: 'pelda.hu', kind: 'apex', nameservers: ['ns1.rackhost.hu', 'ns2.rackhost.hu'],
    dnsHost: { name: 'Rackhost', vercel: false },
    registrar: { name: null, expiresAt: null, source: null },
    web: { a: ['185.10.10.10'], aaaa: [], cname: null, www: { a: [], cname: 'pelda.hu.' } },
    email: { mx: ['mx1.pelda.hu', 'mx2.pelda.hu'], spf: 'v=spf1 include:_spf.google.com ~all', dmarc: 'v=DMARC1; p=none' },
    ...over,
  };
}

/** The apex pelda.hu of the Live target, its facts in, not connected yet. */
export function aBinding(over: Partial<DomainBindingView> = {}): DomainBindingView {
  return {
    id: 'bind-1', projectId: 'p1', targetId: 'target-live', host: 'pelda.hu', name: 'pelda.hu', zone: 'pelda.hu', kind: 'apex',
    hosts: ['pelda.hu', 'www.pelda.hu'], address: 'pelda.hu', wwwMode: 'to_apex', primary: true,
    attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', detection: 'done', facts: someFacts(), automatic: false,
    records: [], ownership: null, changes: [], refused: null, activeRunId: null, lastRunId: null, lastChange: null,
    check: { checkedAt: null, nextAt: null, watchingSince: null, couldNotCheck: false, records: [], https: [] },
    detachedAt: null, createdAt: '2026-10-22T09:00:00.000Z', updatedAt: '2026-10-22T09:00:00.000Z',
    ...over,
  };
}

/** pelda.hu connected: Vercel named its records (an ownership TXT first); the guide's lines replace the old A. */
export function aConnectedBinding(over: Partial<DomainBindingView> = {}): DomainBindingView {
  return aBinding({
    attachState: 'attached', dnsState: 'missing',
    ownership: { type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,abc123' },
    records: [
      { type: 'TXT', name: '_vercel', values: ['vc-domain-verify=pelda.hu,abc123'] },
      { type: 'A', name: '@', values: ['76.76.21.21'] },
      { type: 'CNAME', name: 'www', values: ['cname.vercel-dns-017.com.'] },
    ],
    changes: [
      { action: 'add', type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,abc123', ttl: 3600, current: [] },
      { action: 'replace', type: 'A', name: '@', value: '76.76.21.21', ttl: 3600, current: ['185.10.10.10'] },
      { action: 'replace', type: 'CNAME', name: 'www', value: 'cname.vercel-dns-017.com.', ttl: 3600, current: ['pelda.hu.'] },
    ],
    check: { checkedAt: null, nextAt: '2026-10-22T09:11:00.000Z', watchingSince: '2026-10-22T09:10:00.000Z', couldNotCheck: false, records: [], https: [] },
    ...over,
  });
}

/** A plan of kind dns: connect, records, redirect or disconnect of pelda.hu. */
export function aDnsPlan(action: 'connect' | 'records' | 'redirect' | 'disconnect', over: Partial<DeploymentPlan> = {}): DeploymentPlan {
  const steps: Record<typeof action, DeploymentPlan['steps']> = {
    connect: [
      { key: 'vercel.domain_add', kind: 'domain_dns', effect: 'remote', retry: 'reconcile', abortable: false },
      { key: 'vercel.domain_redirect', kind: 'domain_dns', effect: 'remote', retry: 'safe', abortable: false },
      { key: 'vercel.domain_records', kind: 'domain_dns', effect: 'none', retry: 'safe', abortable: true },
    ],
    records: [{ key: 'vercel.dns_apply', kind: 'domain_dns', effect: 'dns', retry: 'reconcile', abortable: false }],
    redirect: [{ key: 'vercel.domain_redirect', kind: 'domain_dns', effect: 'remote', retry: 'safe', abortable: false }],
    disconnect: [{ key: 'vercel.domain_detach', kind: 'domain_dns', effect: 'remote', retry: 'reconcile', abortable: false }],
  };
  const resourceDiff: Record<typeof action, DeploymentPlan['resourceDiff']> = {
    connect: [
      { action: 'create', item: 'vercel_domain', name: 'pelda.hu', paid: false },
      { action: 'create', item: 'vercel_domain', name: 'www.pelda.hu', paid: false },
      { action: 'change', item: 'vercel_domain_redirect', name: 'www.pelda.hu', paid: false },
    ],
    records: [],
    redirect: [{ action: 'change', item: 'vercel_domain_redirect', name: 'pelda.hu', paid: false }],
    disconnect: [
      { action: 'remove', item: 'vercel_domain', name: 'www.pelda.hu', paid: false },
      { action: 'remove', item: 'vercel_domain', name: 'pelda.hu', paid: false },
    ],
  };
  return aPlan({
    id: `plan-${action}`, kind: 'dns', steps: steps[action], resourceDiff: resourceDiff[action], cost: [],
    rollbackPlan: { capability: 'none', previousReleaseId: null }, ...over,
  });
}
