/**
 * Domain bindings (M2): a domain name of a Live target, the dns plans that connect, point, redirect and
 * disconnect it, and the check loop that watches it until it works. A part of PublishService (service.ts).
 *
 * - **Making one** (M2-1): only for a Live target that has published (its provider project is known). What
 *   the person typed is normalized (Review Focus 2), refused with its own text when it is no domain of
 *   theirs, and its zone asked on the request (a few DNS queries), so a name no zone answers for is refused
 *   at once (Ruling 4): nobody waits on a domain that does not exist. A zone that cannot be asked (a lame
 *   delegation, a timeout) is not "not found": the binding is made with a guessed zone and the detection
 *   "could not check", and Check Again looks again. The binding comes back at once, without facts; the
 *   detection (records, RDAP) runs off the request, and `domain.binding_changed` says when its facts are in.
 *   A name the first detection then cannot find is let go (detached) with the not-found reason; a later lookup that
 *   cannot find it could not check (m4). The first binding of a target is its primary.
 * - **Plans** are the engine's `dns` plans (M2-2), approved and started as any plan. Their outcome reaches
 *   the binding from the engine's settle hook (`settled`, in the transaction that ends the run), from the
 *   checkpoints of the run's steps: `attached` (the hosts the provider lists), `ownership` (a TXT that proves
 *   the domain is the person's), `wanted` (the records the provider names, M2-3), `redirects`, `applied`
 *   and `detached`. Only `attached` makes a binding attached; an attach step that succeeded without a
 *   checkpoint (the provider confirmed it, nothing was collected) is asked about again through the adapter's
 *   inspect path, never read as attached. Only a connect's attach step refused by the provider makes the
 *   attach `failed`; any other run that fails leaves the attach as it is. Every run that ends leaves what it
 *   was and how it ended on the binding (`lastChange`, `lastRunId`); the one that runs is `activeRunId`.
 * - **The watch** (M2-11) starts when a connect leaves something to check (records, or the ownership TXT),
 *   when records were set, and on Check Again: every minute for 30 minutes, then every 15 minutes, up to 48
 *   hours, then it waits for Check Again with the states as last seen. Nothing fails on time alone. HTTPS is
 *   checked only once DNS is ok, with `dnsOk`; a certificate for another name, or none, is still being issued
 *   for 60 minutes after DNS turned ok (pending), and fails with its code after that. A binding that works
 *   (attached, DNS and HTTPS ok) is done, and looked at once a day after that (a break it finds starts the watch
 *   over, m8); one that is not attached yet never is: its ownership TXT in place
 *   (`ownershipInPlace`) waits to be connected again. Records that change (the second connect) start the checks
 *   afresh: the states and what was seen are about the records before. The loop runs on a timer (`start`, `stop`), at most two bindings at a time,
 *   each under the KeyedMutex key `domain:<id>`, which the detection and the inspect path take too.
 * - **Make Primary** (M2-5) names what the person wants (this binding, with its apex or its www as the
 *   address), so asking twice is asking once: `primary` moves to the binding without a provider call, and an
 *   apex whose www should be the other way round gets a redirect plan once it is connected (the one still
 *   waiting, when there is one), or is turned at once before.
 * - Every write is one transaction with its `domain.binding_changed` event (with the binding's project, so
 *   the project stream has it), and the event goes out only when what the page shows changed (the states,
 *   whether the last check could run, each host's HTTPS): a check that finds what the last one found says
 *   nothing.
 *
 * The zone lookup, the detection and both checks are injected (`DomainChecks`), so no test asks DNS, RDAP
 * or a web server. Nothing here holds a secret; the view (`DomainBindingView`) is what the page reads.
 */
import { domainToUnicode } from 'node:url';
import { m, type LocalizedString } from '@orqestria/i18n';
import { afterCommit, isUniqueViolation, transaction } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import { canonicalJson } from '../approvals.ts';
import {
  checkDns,
  checkHttps,
  recordState,
  defaultDnsDeps,
  defaultTlsDeps,
  type DnsCheck,
  type HttpsCheck,
  type HttpsOptions,
  type HttpsProblem,
  type RecordState,
  type WantedRecord,
} from '../domains/checks.ts';
import { createRdapCache, defaultDetectDeps, detectDomain, type DomainFacts } from '../domains/detect.ts';
import { findZone, normalizeDomain, type NameRefusal, type ZoneOf } from '../domains/names.ts';
import { apexAtWanted, apexKept, mailViaApex, planRecords, withoutApex, type DnsChange } from '../domains/plan.ts';
import { dnsSubjectOf } from '../engine.ts';
import { isJsonObject } from '../recovery.ts';
import type { BindingPatch } from '../store.ts';
import type {
  AttachState,
  DeploymentPlan,
  DeploymentRun,
  DeploymentStep,
  DeploymentTarget,
  DnsAction,
  DnsState,
  DomainBinding,
  DomainKind,
  ErrorReason,
  Json,
  RunState,
  TlsState,
  WwwMode,
} from '../types.ts';
import { isObject, PUBLISH_ACTOR, type PublishCore } from './core.ts';

/** How a binding is looked up and watched. The defaults ask real DNS, RDAP and the web; tests inject their own. */
export interface DomainChecks {
  /** The zone of a host (findZone): null when none answers; throws when the zone cannot be asked. */
  zoneOf(host: string): Promise<ZoneOf | null>;
  /** What the domain is today (detectDomain); throws a not-found DomainError, or anything when it cannot ask. */
  detect(host: string): Promise<DomainFacts>;
  dns(input: { zone: string; wanted: WantedRecord[] }): Promise<DnsCheck>;
  https(host: string, path: string, options: HttpsOptions): Promise<HttpsCheck>;
}

/** Real DNS, RDAP (with a bootstrap cache of the service's own) and TLS. */
export function defaultDomainChecks(): DomainChecks {
  const rdapCache = createRdapCache();
  return {
    zoneOf: (host) => findZone(host, defaultDnsDeps.resolver()),
    detect: (host) => detectDomain(host, { ...defaultDetectDeps, rdapCache }),
    dns: (input) => checkDns(input, defaultDnsDeps),
    https: (host, path, options) => checkHttps(host, path, defaultTlsDeps, options),
  };
}

/** The watch (M2-11): its cadence and its end, the certificate's grace, and the loop's own pace. */
export const WATCH = {
  /** How often the loop looks for bindings that are due. */
  tickMs: 15_000,
  fastEveryMs: 60_000,
  fastForMs: 30 * 60_000,
  slowEveryMs: 15 * 60_000,
  forMs: 48 * 60 * 60_000,
  /** After DNS turned ok, how long a missing certificate (or one for another name) is still being issued. */
  certificateGraceMs: 60 * 60_000,
  /** A binding that works is looked at again this often, so a later break shows (m8). */
  workingEveryMs: 24 * 60 * 60_000,
  /** Bindings checked at the same time. */
  atOnce: 2,
} as const;

/** How the detection of the binding's facts went: still running, done, could not ask, or the name is not found. */
export type Detection = 'pending' | 'done' | 'could_not_check' | 'not_found';

/** What the HTTPS check last saw at one host of the binding. */
export interface HttpsResult { host: string; state: 'ok' | 'pending' | 'failed'; code?: HttpsProblem; status?: number }

/**
 * A binding as the page reads it (Tasks 9, 10). Names are ASCII (`host`, `hosts`, `address`, `zone`) with the
 * name to show in Unicode (`name`). It holds no secret: the binding has none.
 */
export interface DomainBindingView {
  id: string;
  projectId: string;
  targetId: string;
  /** ASCII (punycode), lower case, no trailing dot: the name as stored and compared. */
  host: string;
  /** The name to show (domainToUnicode). */
  name: string;
  zone: string;
  kind: DomainKind;
  /** The hosts the binding connects (M2-5): the apex and its www, or a subdomain alone. */
  hosts: string[];
  /** The host visitors end up at: the apex, or its www once www is the primary (`to_www`); a subdomain itself. */
  address: string;
  wwwMode: WwwMode;
  /** The binding the target's address is shown as (at most one per target). */
  primary: boolean;
  attachState: AttachState;
  /**
   * Another account has the domain, and the ownership TXT Vercel asked for is in place at the zone's own servers
   * (I4): the next step is to connect it again. Not attached yet; the watch goes on until it is.
   */
  ownershipInPlace: boolean;
  dnsState: DnsState;
  tlsState: TlsState;
  detection: Detection;
  /** What detection found (zone, DNS host, registrar, today's records), null until it has. */
  facts: DomainFacts | null;
  /**
   * The zone's DNS is Vercel's and this account can set its records: a `records` plan sets them (M2-4); else the guide
   * shows them (another DNS host, or a Vercel DNS zone a records plan found it cannot change, I2).
   */
  automatic: boolean;
  /** The records to set, the ownership TXT first, then those the provider named (empty until a connect said). */
  records: WantedRecord[];
  ownership: { type: 'TXT'; name: string; value: string } | null;
  /** What setting `records` changes, from the records detection saw (planRecords): the guide's lines, one per change. */
  changes: DnsChange[];
  /**
   * Why the guide stops before any record (null when it does not): a record no plan touches is in the way (an email
   * record, `protected_record`), or a name would move while the domain's mail goes through it (`mail_on_apex`, I3,
   * Ruling 25): `name` is that name relative to the zone (`@`, `www`, the subdomain), `host` the host it is when it is not
   * the apex, `alias` the MX host that is a CNAME of it when the name itself is no MX target.
   */
  refused: { type: string; name: string; reason: 'protected_record' | 'mail_on_apex'; host?: string; alias?: string } | null;
  /**
   * The domain's mail is delivered to the apex itself, or to a CNAME of it (I3): moving the apex would stop it. The
   * apex is then kept as it is: with www as the address only www is set and checked; with the apex as the address
   * the guide stops (`refused`) and Use www Instead is the way on.
   */
  mailOnApex: boolean;
  /**
   * What happens to the apex while mail goes through it: `kept` (R24), with www as the address it stays with the current
   * host, so visitors who type it see what that host shows until the host redirects it; `at_vercel` (Ruling 25), it already
   * answers with Vercel's value, so the mail already goes to Vercel and the host must fix the MX first; null otherwise.
   */
  apexMail: 'kept' | 'at_vercel' | null;
  /** The domain run of this binding that is under way (connect, records, redirect, disconnect), if any. */
  activeRunId: string | null;
  /** The domain run of this binding that ended last, and what it was and how it ended (the failed step's reason). */
  lastRunId: string | null;
  /** `params`: the failed step's reason params (the record's name of a changed zone…), or null. */
  lastChange: { action: DnsAction; outcome: RunState; reason: ErrorReason | null; params: Record<string, string | number> | null } | null;
  check: {
    checkedAt: string | null;
    /** The next check, or null when nothing is due (48 hours passed, or nothing to check yet: Check Again). */
    nextAt: string | null;
    watchingSince: string | null;
    /** The watch stopped because 48 hours passed since it started (I4): only then does the page say it stopped checking. */
    watchOver: boolean;
    /** The last check could not ask DNS or a host: its states are the ones before. */
    couldNotCheck: boolean;
    /** The last DNS check, or the detection, reached neither the zone's servers nor the public resolvers, and asked through this computer's network instead (m5). */
    throughNetwork: boolean;
    /** Per record: what the zone's own nameservers and each public resolver answered (Review Focus 3). */
    /** With the server's judgement of each record (`recordState`): the page shows it, and never judges one itself. */
    records: Array<DnsCheck['records'][number] & { state: RecordState; unwanted: string[]; missing: string[] }>;
    https: HttpsResult[];
  };
  detachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What `lastCheck` holds. */
interface LastCheck {
  detection: Detection;
  /** The last domain run of the binding that ended. */
  lastChange: { runId: string; action: DnsAction; outcome: RunState; reason: ErrorReason | null; params?: Record<string, string | number> | null } | null;
  dns: DnsCheck['records'];
  https: HttpsResult[];
  /** When DNS turned ok, for the certificate's grace; null while it is not. */
  dnsOkSince: string | null;
  couldNotCheck: boolean;
  /** The last DNS check, or the last detection, was answered through this computer's own resolver (m5). */
  throughNetwork: boolean;
  /** Vercel runs the zone, but a records plan found this account cannot set its records (I2): the guide shows them, until Check Again. */
  manual: boolean;
}

/** What a dns run's steps reported (their checkpoints), for its binding. */
interface RunOutcome {
  attached: string[] | null;
  /** The TXT the provider asked for; null when it said there is none; undefined when no step said. */
  ownership: DomainBinding['ownership'] | undefined;
  wanted: WantedRecord[] | null;
  redirects: Array<{ host: string; to: string | null }> | null;
  /** A connect's attach step was refused (another account, a subdomain that needs a project, a name the provider takes not). */
  refused: boolean;
  /** The reason of the step that failed (or whose outcome nobody knows), if one did, and its params. */
  reason: ErrorReason | null;
  params: Record<string, string | number> | null;
  /** Attach steps that succeeded with no checkpoint: the provider is asked about them again. */
  ask: DeploymentStep[];
}

const DETECTIONS: ReadonlySet<string> = new Set<Detection>(['pending', 'done', 'could_not_check', 'not_found']);
/** A records plan's blockers that mean Orqestria cannot set the records of a zone on Vercel DNS: the zone cannot be listed, or Vercel's own record is in the way (I2). */
const MANUAL_BLOCKERS: ReadonlySet<string> = new Set(['vercel_dns_zone_unlisted', 'vercel_dns_system_record']);
/** The run failures that mean the provider refused the attach, as opposed to one that did not get that far. */
const REFUSED_ATTACH: ReadonlySet<string> = new Set(['domain_in_other_account', 'subdomain_needs_project', 'invalid_domain']);
const NAME_REFUSALS: Record<NameRefusal, () => LocalizedString> = {
  empty: () => m.srv_publish_domain_empty(),
  invalid: () => m.srv_publish_domain_invalid(),
  ip_address: () => m.srv_publish_domain_ip_address(),
  local_name: () => m.srv_publish_domain_local_name(),
  provider_address: () => m.srv_publish_domain_provider_address(),
  too_long: () => m.srv_publish_domain_too_long(),
};

/** A typed name that is no domain of the person's (Review Focus 2), refused with its own text: here and in the wizard's `domain.name`. */
export function nameRefused(code: NameRefusal): DomainError {
  return new DomainError('validation_error', NAME_REFUSALS[code](), { reason: 'domain_refused', refusal: code });
}

export class Domains {
  private readonly core: PublishCore;
  private readonly checks: DomainChecks;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The tick under way, and whether another was asked for while it ran. */
  private ticking: Promise<void> | null = null;
  private again = false;
  /** What runs in the background (detections, inspects, ticks), for idle(). */
  private readonly pending = new Set<Promise<void>>();

  /** `checks` may be any object with some of the methods (a class instance included): each is called on it; the real one stands in for a missing one. */
  constructor(core: PublishCore, checks: Partial<DomainChecks> = {}) {
    this.core = core;
    const real = defaultDomainChecks();
    this.checks = {
      zoneOf: (host) => (checks.zoneOf ? checks.zoneOf(host) : real.zoneOf(host)),
      detect: (host) => (checks.detect ? checks.detect(host) : real.detect(host)),
      dns: (input) => (checks.dns ? checks.dns(input) : real.dns(input)),
      https: (host, path, options) => (checks.https ? checks.https(host, path, options) : real.https(host, path, options)),
    };
  }

  // ------------------------------------------------------------ making one

  /** Makes a binding of `domain` for the Live target (see the header); its detection runs in the background. */
  async create(targetId: string, domain: string, actor: string): Promise<DomainBinding> {
    this.liveTarget(targetId);
    const name = normalizeDomain(domain);
    if (!name.ok) throw nameRefused(name.code);
    // A typed `www.` names another host when the zone says the rest is a subdomain: that host is known only after the zone.
    if (!name.www) this.assertFree(name.ascii);
    let zone: ZoneOf | null | undefined;
    try {
      zone = await this.checks.zoneOf(name.ascii);
    } catch {
      // Could not ask (a lame delegation, a timeout): not "not found" (Ruling 4).
      zone = undefined;
    }
    if (zone === null) throw new DomainError('validation_error', m.srv_publish_domain_not_found({ domain: name.unicode }), { reason: 'domain_not_found' });
    // Which host a typed `www.` names depends on the zone: never guessed (M2).
    if (zone === undefined && name.www) {
      throw new DomainError('conflict', m.srv_publish_domain_could_not_check({ domain: `www.${name.unicode}` }), { reason: 'domain_could_not_check' });
    }
    // `www.` before a subdomain is part of its name; before an apex it is the apex's own www (M2-5).
    const host = zone?.kind === 'subdomain' && name.www ? `www.${name.ascii}` : name.ascii;
    const where = zone ?? guessedZone(host);
    const created = transaction(this.core.db, () => {
      // As the target and the host are now: the zone was asked meanwhile.
      const target = this.liveTarget(targetId);
      this.assertFree(host);
      const primary = !this.core.store.bindingsFor(target.id).some((binding) => binding.primary && binding.detachedAt === null);
      try {
        const binding = this.core.store.insertBinding({
          // A typed www. before an apex makes www its address (m1, the plan's Task 2 Step 3); Make Primary turns it.
          projectId: target.projectId, targetId: target.id, host, zone: where.zone, kind: where.kind, wwwMode: where.kind === 'apex' ? (name.www ? 'to_www' : 'to_apex') : 'none',
          primary, lastCheck: checkJson({ ...emptyCheck(), detection: zone ? 'pending' : 'could_not_check' }),
        });
        this.changed(binding, actor);
        return binding;
      } catch (error) {
        if (isUniqueViolation(error)) throw hostBound(host);
        throw error;
      }
    });
    if (zone) this.detectLater(created.id, actor);
    return created;
  }

  /** The binding, or not_found. */
  get(id: string): DomainBinding {
    const binding = this.core.store.binding(id);
    if (!binding) throw new DomainError('not_found', m.srv_publish_binding_not_found(), { bindingId: id });
    return binding;
  }

  /** The bindings of these targets that are not detached, each target's oldest first. */
  activeOf(targets: readonly DeploymentTarget[]): DomainBinding[] {
    return targets.flatMap((target) => this.core.store.bindingsFor(target.id).filter((binding) => binding.detachedAt === null));
  }

  // ------------------------------------------------------------ plans

  /**
   * A dns plan for the binding (M2-2): `connect`, `records`, `redirect` or `disconnect`. A connect or a redirect
   * of an apex may name the `wwwMode` it should end in (the address the person chose, Ruling 16); without one, as
   * the binding is. Connecting never touches which binding is the primary. Refused for a binding that is
   * detached, before its facts are in (all but disconnect), a mode for a subdomain or another action, and records
   * the provider has not named yet; the rest is the adapter's (its blockers).
   */
  async plan(id: string, action: DnsAction, wwwMode: Exclude<WwwMode, 'none'> | undefined, actor: string): Promise<DeploymentPlan> {
    const binding = this.active(id);
    if (wwwMode !== undefined && action !== 'redirect' && action !== 'connect') {
      throw new DomainError('validation_error', m.srv_publish_invalid_parameter({ name: 'wwwMode' }), { parameter: 'wwwMode' });
    }
    if (action !== 'disconnect') {
      this.liveTarget(binding.targetId);
      this.assertDetected(binding);
    }
    if ((action === 'redirect' || wwwMode !== undefined) && binding.kind !== 'apex') {
      throw new DomainError('validation_error', m.srv_publish_domain_redirect_apex_only(), { reason: 'domain_redirect_apex_only' });
    }
    if (action === 'records' && binding.wanted.length === 0) {
      throw new DomainError('conflict', m.srv_publish_domain_records_unknown(), { reason: 'domain_records_unknown' });
    }
    const plan = await this.core.engine.createPlan(binding.targetId, 'dns', actor, undefined, { bindingId: id, action, ...(wwwMode && { wwwMode }) });
    // Vercel runs the zone, but this account cannot set its records (I2): from now on the guide shows them.
    if (action === 'records' && plan.blockers.some((blocker) => MANUAL_BLOCKERS.has(blocker.code))) {
      this.write(id, actor, (current) => (lastCheckOf(current).manual ? null : { lastCheck: checkJson({ ...lastCheckOf(current), manual: true }) }));
    }
    return plan;
  }

  /**
   * Make Primary (M2-5): the binding becomes the target's primary, with `primary` its address: the apex or its
   * www (an apex binding only; without it, as the binding is). It names what is wanted, so asking twice is
   * asking once (M3):
   * - another binding of the target was primary: `primary` moves, without a provider call;
   * - an apex whose www should be the other way round: once it is connected, a redirect plan (the one still
   *   waiting for it, when there is one); before, it is turned at once (the provider has nothing to change).
   */
  async makePrimary(id: string, primary: 'apex' | 'www' | undefined, actor: string): Promise<{ binding: DomainBinding; plan: DeploymentPlan | null }> {
    const binding = this.active(id);
    if (primary === 'www' && binding.kind !== 'apex') {
      throw new DomainError('validation_error', m.srv_publish_domain_redirect_apex_only(), { reason: 'domain_redirect_apex_only' });
    }
    let current = binding;
    if (!binding.primary) {
      current = transaction(this.core.db, () => {
        // The old primary first: one primary per target.
        for (const other of this.core.store.bindingsFor(binding.targetId)) {
          if (other.id !== id && other.primary && other.detachedAt === null) this.write(other.id, actor, () => ({ primary: false }));
        }
        return this.write(id, actor, (now) => (now.detachedAt === null ? { primary: true } : null))!;
      });
    }
    const wanted: WwwMode = primary === undefined || current.kind !== 'apex' ? current.wwwMode : primary === 'www' ? 'to_www' : 'to_apex';
    if (wanted === current.wwwMode || wanted === 'none') return { binding: current, plan: null };
    if (current.attachState !== 'attached') return { binding: this.write(id, actor, () => ({ wwwMode: wanted }))!, plan: null };
    return { binding: current, plan: this.waitingRedirect(current, wanted) ?? await this.plan(id, 'redirect', wanted, actor) };
  }

  /** A redirect plan of the binding still waiting (not run, replaced or run out) that ends in `mode`, if there is one. */
  private waitingRedirect(binding: DomainBinding, mode: WwwMode): DeploymentPlan | null {
    const address = mode === 'to_www' ? `www.${binding.host}` : binding.host;
    const now = this.core.now().getTime();
    return this.core.store.plansFor(binding.targetId, ['awaiting_approval', 'approved']).find((plan) => {
      const subject = plan.kind === 'dns' ? dnsSubjectOf(plan.steps) : null;
      if (subject?.bindingId !== binding.id || subject.action !== 'redirect' || plan.blockers.length > 0 || Date.parse(plan.expiresAt) <= now) return false;
      return plan.steps.some((step) => {
        const redirects = isJsonObject(step.input) ? step.input['redirects'] : undefined;
        return Array.isArray(redirects) && redirects.some((entry) => isJsonObject(entry) && entry['to'] === null && entry['host'] === address);
      });
    }) ?? null;
  }

  // ------------------------------------------------------------ what a run leaves

  /**
   * The engine's settle hook: a dns run ended, in the transaction that ends it. What its steps reported goes
   * on its binding (see the header); a connect that leaves something to check, and records that were set,
   * start the watch. The engine runs it in a savepoint: when anything here throws, the binding's write and
   * its event are undone together, and the run still ends.
   */
  settled(run: DeploymentRun, plan: DeploymentPlan): void {
    if (plan.kind !== 'dns') return;
    const subject = dnsSubjectOf(plan.steps);
    if (!subject) return;
    const outcome = outcomeOf(subject.action, this.core.store.steps(run.id));
    const at = this.stamp();
    const updated = this.write(subject.bindingId, PUBLISH_ACTOR, (current) => {
      if (current.detachedAt !== null) return null;
      return patchFor(current, subject.action, run, outcome, at);
    });
    if (!updated || updated.detachedAt !== null) return;
    if (outcome.ask.length > 0) afterCommit(this.core.db, () => this.askLater(updated.id, outcome.ask));
    if (updated.nextCheckAt === at) afterCommit(this.core.db, () => this.kick());
  }

  // ------------------------------------------------------------ the watch

  /**
   * Check Again: the watch starts over when there is something to check (also after it ended), and the
   * facts are looked up again in the background (a zone that could not be asked first among them).
   */
  checkAgain(id: string, actor: string): DomainBinding {
    this.active(id);
    const at = this.stamp();
    // As a new watch: since when DNS was ok is forgotten, so a certificate after a fix gets its 60 minutes (M1). The mark
    // that a records plan could not set the zone's records (I2) is forgotten too: one odd answer must not make a zone
    // manual for good, and a zone that really cannot be listed is marked again by its next records plan (Ruling 25).
    const updated = this.write(id, actor, (current) => {
      const last = lastCheckOf(current);
      const fresh = last.manual ? { ...current, lastCheck: checkJson({ ...last, manual: false }) } : current;
      const watch = watchFrom(fresh, at);
      if (Object.keys(watch).length > 0) return watch;
      return last.manual ? { lastCheck: fresh.lastCheck } : null;
    })!;
    this.detectLater(id, actor);
    this.kick();
    return updated;
  }

  /**
   * Starts the loop's timer (the server, at startup) and checks what is due now. A detection the last process
   * did not finish (its binding still has no facts) runs again.
   */
  resumePower(): void { this.stopped = false; this.start(); }
  start(): void {
    if (this.timer !== null || this.stopped) return;
    this.timer = setInterval(() => this.kick(), WATCH.tickMs);
    this.timer.unref?.();
    for (const binding of this.core.store.bindingsWithoutFacts()) {
      if (lastCheckOf(binding).detection === 'pending') this.detectLater(binding.id, PUBLISH_ACTOR);
    }
    this.kick();
  }

  /** At shutdown: the timer stops, and nothing checks or writes any more. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One round of the loop: every binding that is due, at most WATCH.atOnce at a time. A round asked for while one runs follows it. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      do {
        this.again = false;
        await this.dueRound();
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  /** Resolves once nothing runs in the background (detections, inspects, rounds): for tests, and after stop(). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ------------------------------------------------------------ the view

  view(binding: DomainBinding): DomainBindingView {
    const last = lastCheckOf(binding);
    const records = toCheck(binding);
    let changes: DnsChange[] = [];
    let refused: DomainBindingView['refused'] = null;
    if (binding.facts !== null && records.length > 0) {
      try {
        changes = planRecords({ facts: binding.facts, wanted: records, existing: null });
      } catch (error) {
        const details = error instanceof DomainError && isObject(error.details) ? error.details : null;
        if (details?.['reason'] === 'mail_on_apex') {
          refused = {
            type: String(details['type'] ?? 'A'), name: String(details['name'] ?? '@'), reason: 'mail_on_apex',
            ...(typeof details['host'] === 'string' && { host: details['host'] }), ...(typeof details['alias'] === 'string' && { alias: details['alias'] }),
          };
        }
        else if (details?.['reason'] === 'protected_record') refused = { type: String(details['type']), name: String(details['name']), reason: 'protected_record' };
        else throw error;
      }
    }
    const hosts = hostsOf(binding);
    const mailOnApex = binding.kind === 'apex' && binding.facts !== null && mailViaApex(binding.facts, null).length > 0;
    return {
      id: binding.id, projectId: binding.projectId, targetId: binding.targetId,
      host: binding.host, name: domainToUnicode(binding.host), zone: binding.zone, kind: binding.kind, hosts,
      address: binding.kind === 'apex' && binding.wwwMode === 'to_www' ? hosts[1]! : binding.host,
      wwwMode: binding.wwwMode, primary: binding.primary,
      attachState: binding.attachState, ownershipInPlace: ownershipInPlace(binding, last), dnsState: binding.dnsState, tlsState: binding.tlsState, detection: last.detection,
      facts: binding.facts, automatic: binding.facts?.dnsHost.vercel === true && !last.manual,
      records, ownership: binding.ownership, changes, refused,
      mailOnApex,
      apexMail: mailOnApex && binding.facts !== null && apexAtWanted(binding.facts, binding.wanted) ? 'at_vercel' : apexKept(binding.facts, binding.wwwMode) ? 'kept' : null,
      activeRunId: this.activeRunOf(binding), lastRunId: last.lastChange?.runId ?? null,
      lastChange: last.lastChange && { action: last.lastChange.action, outcome: last.lastChange.outcome, reason: last.lastChange.reason, params: last.lastChange.params ?? null },
      check: {
        checkedAt: binding.lastCheckedAt, nextAt: binding.nextCheckAt, watchingSince: binding.watchingSince,
        watchOver: binding.nextCheckAt === null && binding.watchingSince !== null && this.core.now().getTime() - Date.parse(binding.watchingSince) >= WATCH.forMs,
        couldNotCheck: last.couldNotCheck, throughNetwork: last.throughNetwork,
        records: last.dns.map((record) => ({ ...record, ...recordState(record) })), https: last.https,
      },
      detachedAt: binding.detachedAt, createdAt: binding.createdAt, updatedAt: binding.updatedAt,
    };
  }

  // ------------------------------------------------------------ background work

  /** Looks the binding's facts up, under its lock. */
  private detectLater(id: string, actor: string): void {
    if (this.stopped) return;
    this.track(this.core.locks.run(`domain:${id}`, () => this.detect(id, actor)));
  }

  private async detect(id: string, actor: string): Promise<void> {
    const before = this.core.store.binding(id);
    if (this.stopped || !before || before.detachedAt !== null) return;
    let found: { facts: DomainFacts } | { detection: 'not_found' | 'could_not_check' };
    try {
      found = { facts: await this.checks.detect(before.host) };
    } catch (error) {
      found = { detection: isNotFound(error) ? 'not_found' : 'could_not_check' };
    }
    if (this.stopped) return;
    const at = this.stamp();
    this.write(id, actor, (current) => {
      if (current.detachedAt !== null) return null;
      const last = lastCheckOf(current);
      if ('facts' in found) {
        // Read through this computer's own resolver (m5): the page says so; the mark is about that read, not about the facts.
        const { through, ...facts } = found.facts;
        // The first facts settle where the binding sits: its zone may have been a guess (a zone that could not be asked).
        const place: BindingPatch = current.facts === null && (facts.zone !== current.zone || facts.kind !== current.kind)
          ? { zone: facts.zone, kind: facts.kind, wwwMode: facts.kind === 'apex' ? 'to_apex' : 'none' }
          : {};
        return { ...place, facts, lastCheck: checkJson({ ...last, detection: 'done', throughNetwork: through === 'system' }) };
      }
      // A name no zone answers for is let go only on its first lookup (its facts not in yet), and never once the provider
      // has it attached: later a not-found is a lookup that could not run (a registrar's hiccup), which never drops the
      // binding and its ownership TXT (m4).
      if (found.detection === 'not_found' && current.attachState !== 'attached' && current.facts === null) {
        return { detachedAt: at, primary: false, nextCheckAt: null, lastCheck: checkJson({ ...last, detection: 'not_found' }) };
      }
      if (current.facts !== null) return { lastCheck: checkJson({ ...last, detection: 'could_not_check', couldNotCheck: true }) };
      return { lastCheck: checkJson({ ...last, detection: found.detection }) };
    });
  }

  /**
   * The inspect path (Task 7 caveat B): attach steps that succeeded with no checkpoint are asked about again.
   * Only when the provider confirms every one is the binding attached; anything else leaves it as it is (a
   * new connect finds what is there).
   */
  private askLater(id: string, steps: DeploymentStep[]): void {
    if (this.stopped) return;
    this.track(this.core.locks.run(`domain:${id}`, async () => {
      const binding = this.core.store.binding(id);
      const target = binding === null ? null : this.core.store.target(binding.targetId);
      const adapter = target === null ? undefined : this.core.adapters[target.provider];
      if (this.stopped || !binding || !target || !adapter) return;
      const answers = await Promise.all(steps.map((step) => adapter.inspectOperation(structuredClone(target), structuredClone(step)).catch(() => 'unknown' as const)));
      if (this.stopped || !answers.every((answer) => answer === 'succeeded')) return;
      const listed = new Set(steps.flatMap((step) => hostsIn(step.input)));
      const at = this.stamp();
      const updated = this.write(id, PUBLISH_ACTOR, (current) => {
        if (current.detachedAt !== null || !hostsOf(current).every((host) => listed.has(host))) return null;
        return { attachState: 'attached', ...watchFrom({ ...current, attachState: 'attached' }, at) };
      });
      if (updated?.nextCheckAt === at) this.kick();
    }));
  }

  /** A round of the loop, once the timer runs (start); before that, tests drive tick() themselves. */
  private kick(): void {
    if (this.timer !== null && !this.stopped) this.track(this.tick());
  }

  private async dueRound(): Promise<void> {
    const due = this.core.store.dueBindings(this.stamp());
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!this.stopped && next < due.length) {
        const { id } = due[next++]!;
        await this.core.locks.run(`domain:${id}`, () => this.check(id)).catch((error: unknown) => {
          console.error(`publish: domain ${id} could not be checked`, error); // i18n-ignore: a log line for the developer
        });
      }
    };
    await Promise.all(Array.from({ length: WATCH.atOnce }, worker));
  }

  /** One check of a binding that is due (see the header). */
  private async check(id: string): Promise<void> {
    const before = this.core.store.binding(id);
    if (this.stopped || !before || before.detachedAt !== null || before.nextCheckAt === null) return;
    const now = this.core.now();
    const at = now.toISOString();
    if (Date.parse(before.nextCheckAt) > now.getTime()) return;
    const target = this.core.store.target(before.targetId);
    const records = toCheck(before);
    if (records.length === 0 || !target || target.state === 'archived') {
      this.write(id, PUBLISH_ACTOR, (current) => (current.watchingSince === before.watchingSince ? { nextCheckAt: null } : null));
      return;
    }
    const last = lastCheckOf(before);
    let dns: DnsCheck | null;
    try {
      dns = await this.checks.dns({ zone: before.zone, wanted: records });
    } catch {
      dns = null;
    }
    let couldNotCheck = dns === null;
    const dnsState = dns?.state ?? before.dnsState;
    const dnsOkSince = dns === null ? last.dnsOkSince : dns.state === 'ok' ? (last.dnsOkSince ?? at) : null;
    let tlsState = before.tlsState;
    let https = last.https;
    // HTTPS only once DNS is ok (what answers is the new host), and only for hosts the provider has.
    if (dns?.state === 'ok' && before.attachState === 'attached') {
      const path = healthPathOf(target);
      https = await Promise.all(httpsHostsOf(before).map(async (host): Promise<HttpsResult> => {
        try {
          return judged(host, await this.checks.https(host, path, { dnsOk: true }), dnsOkSince, now);
        } catch {
          couldNotCheck = true;
          return last.https.find((seen) => seen.host === host) ?? { host, state: 'pending' };
        }
      }));
      tlsState = tlsOf(https);
    }
    if (this.stopped) return;
    // Not attached yet (the ownership TXT of a domain another account has) is never done: it waits to be connected again (I4).
    const works = dnsState === 'ok' && before.attachState === 'attached' && tlsState === 'ok';
    // A domain that works is looked at again once a day (m8); a break such a look finds starts the watch over.
    const worked = before.dnsState === 'ok' && before.tlsState === 'ok' && before.attachState === 'attached';
    const watchingSince = !works && worked ? at : before.watchingSince;
    const nextCheckAt = works ? new Date(now.getTime() + WATCH.workingEveryMs).toISOString() : nextCheckOf(watchingSince ?? at, now);
    this.write(id, PUBLISH_ACTOR, (current) => {
      // Changed while it was checked (Check Again, a run's outcome, a disconnect): this answer is about what was.
      const moved = current.detachedAt !== null || current.watchingSince !== before.watchingSince || current.attachState !== before.attachState
        || canonicalJson(toCheck(current)) !== canonicalJson(records);
      if (moved) return null;
      return {
        dnsState, tlsState, lastCheckedAt: at, nextCheckAt, watchingSince,
        lastCheck: checkJson({ ...lastCheckOf(current), dns: dns?.records ?? last.dns, https, dnsOkSince, couldNotCheck, throughNetwork: dns === null ? last.throughNetwork : dns.through === 'system' }),
      };
    });
  }

  // ------------------------------------------------------------ writes and lookups

  /**
   * One write of a binding, in one transaction with its event: `change` gets the binding as it is now and
   * returns the patch (null: nothing to write). The event goes out only when what the page shows changed.
   */
  private write(id: string, actor: string, change: (current: DomainBinding) => BindingPatch | null): DomainBinding | null {
    return transaction(this.core.db, () => {
      const current = this.core.store.binding(id);
      if (!current) return null;
      const patch = change(current);
      if (patch === null) return current;
      const updated = this.core.store.updateBinding(id, patch);
      if (signature(updated) !== signature(current)) this.changed(updated, actor);
      return updated;
    });
  }

  /** `domain.binding_changed`, for the project stream: the states, whether the last check could run, each host's HTTPS; never a value. */
  private changed(binding: DomainBinding, actor: string): void {
    this.core.events.append({
      projectId: binding.projectId, type: 'domain.binding_changed',
      payload: {
        bindingId: binding.id, targetId: binding.targetId, attachState: binding.attachState, dnsState: binding.dnsState, tlsState: binding.tlsState,
        ...told(binding),
      },
      actor,
    });
  }

  /** The id of the target's domain run under way when it is about this binding. */
  private activeRunOf(binding: DomainBinding): string | null {
    const run = this.core.store.activeRunFor(binding.targetId, ['dns']);
    const plan = run === null ? null : this.core.store.plan(run.planId);
    return run !== null && plan !== null && dnsSubjectOf(plan.steps)?.bindingId === binding.id ? run.id : null;
  }

  /** The binding, which must not be detached: a detached one is history (conflict). */
  private active(id: string): DomainBinding {
    const binding = this.get(id);
    if (binding.detachedAt !== null) {
      throw new DomainError('conflict', m.srv_publish_domain_detached({ domain: domainToUnicode(binding.host) }), { reason: 'domain_detached' });
    }
    return binding;
  }

  /** A target a domain can be bound to (M2-1): Live, set up, and published once (its provider project is known). */
  private liveTarget(id: string): DeploymentTarget {
    const target = this.core.store.target(id);
    if (!target || target.state === 'archived') throw new DomainError('not_found', m.srv_publish_target_not_found(), { targetId: id });
    if (target.environment !== 'live') throw new DomainError('validation_error', m.srv_publish_domain_live_only(), { reason: 'domain_live_only' });
    if (!target.remoteResourceId) throw new DomainError('validation_error', m.srv_publish_domain_publish_first(), { reason: 'domain_publish_first' });
    return target;
  }

  private assertFree(host: string): void {
    if (this.core.store.bindingByHost(host)) throw hostBound(host);
  }

  /** A plan is made from the facts: refused while they are being looked up, or could not be. */
  private assertDetected(binding: DomainBinding): void {
    if (binding.facts !== null) return;
    const domain = domainToUnicode(binding.host);
    if (lastCheckOf(binding).detection === 'could_not_check') {
      throw new DomainError('conflict', m.srv_publish_domain_could_not_check({ domain }), { reason: 'domain_could_not_check' });
    }
    throw new DomainError('conflict', m.srv_publish_domain_checking({ domain }), { reason: 'domain_checking' });
  }

  private track(job: Promise<unknown>): void {
    const tracked: Promise<void> = job
      .then(() => undefined, (error: unknown) => {
        console.error('publish: a domain task failed', error); // i18n-ignore: a log line for the developer
      })
      .finally(() => {
        this.pending.delete(tracked);
      });
    this.pending.add(tracked);
  }

  private stamp(): string {
    return this.core.now().toISOString();
  }
}

// ------------------------------------------------------------ pure helpers

function hostBound(host: string): DomainError {
  return new DomainError('conflict', m.srv_publish_domain_host_bound({ domain: domainToUnicode(host) }), { reason: 'domain_bound' });
}

/** A zone that could not be asked: a guess (a name of two labels is a zone, a longer one sits in its parent), until detection finds it. */
function guessedZone(host: string): ZoneOf {
  const labels = host.split('.');
  return labels.length > 2 ? { zone: labels.slice(1).join('.'), kind: 'subdomain' } : { zone: host, kind: 'apex' };
}

function isNotFound(error: unknown): boolean {
  return error instanceof DomainError && isObject(error.details) && error.details['reason'] === 'domain_not_found';
}

/** The hosts a binding connects (M2-5): an apex and its www, or a subdomain alone. */
function hostsOf(binding: Pick<DomainBinding, 'host' | 'kind'>): string[] {
  return binding.kind === 'apex' ? [binding.host, `www.${binding.host}`] : [binding.host];
}

/**
 * What the watch checks: the ownership TXT first, then the records the provider named; without the apex's when the
 * binding keeps its apex for the mail that goes through it (I3).
 */
function toCheck(binding: Pick<DomainBinding, 'ownership' | 'wanted' | 'facts' | 'wwwMode'>): WantedRecord[] {
  const txt: WantedRecord[] = binding.ownership ? [{ type: 'TXT', name: binding.ownership.name, values: [binding.ownership.value] }] : [];
  return [...txt, ...(apexKept(binding.facts, binding.wwwMode) ? withoutApex(binding.wanted) : binding.wanted)];
}

/** The ownership TXT is in place at the zone's own servers while the domain is not attached yet: connect it again (I4). */
function ownershipInPlace(binding: DomainBinding, last: LastCheck): boolean {
  const ownership = binding.ownership;
  if (binding.attachState !== 'not_attached' || ownership === null) return false;
  const seen = last.dns.find((record) => record.wanted.type === 'TXT' && record.wanted.name === ownership.name && record.wanted.values.includes(ownership.value));
  if (!seen) return false;
  const { state } = recordState(seen);
  return state === 'ok' || state === 'propagating';
}

/** The hosts whose HTTPS is checked: the binding's, but not an apex it keeps as it is (I3), which still answers from its old host. */
function httpsHostsOf(binding: DomainBinding): string[] {
  return apexKept(binding.facts, binding.wwwMode) ? hostsOf(binding).slice(1) : hostsOf(binding);
}

/** A watch that starts now, when there is something to check; nothing otherwise. A new start forgets since when DNS was ok. */
function watchFrom(binding: DomainBinding, at: string): BindingPatch {
  if (toCheck(binding).length === 0) return {};
  return { watchingSince: at, nextCheckAt: at, lastCheck: checkJson({ ...lastCheckOf(binding), dnsOkSince: null }) };
}

/**
 * The next check after one at `now` of a watch that started `since` (M2-11): a minute later for the first
 * 30 minutes, then 15 minutes later, never past 48 hours; null once 48 hours are over.
 */
export function nextCheckOf(since: string, now: Date): string | null {
  const start = Date.parse(since);
  const at = now.getTime();
  const elapsed = at - start;
  if (!(elapsed < WATCH.forMs)) return null;
  const every = elapsed < WATCH.fastForMs ? WATCH.fastEveryMs : WATCH.slowEveryMs;
  return new Date(Math.min(at + every, start + WATCH.forMs)).toISOString();
}

/**
 * One host's HTTPS answer, with the certificate's grace: a certificate for another name, or none, is being
 * issued until 60 minutes after DNS turned ok (pending), and a failure with its code after that.
 */
function judged(host: string, result: HttpsCheck, okSince: string | null, now: Date): HttpsResult {
  const issuing = result.code === 'name_mismatch' || result.code === 'no_certificate';
  const late = okSince !== null && now.getTime() - Date.parse(okSince) > WATCH.certificateGraceMs;
  const state = issuing ? (late ? 'failed' : 'pending') : result.state;
  return { host, state, ...(result.code !== undefined && { code: result.code }), ...(result.status !== undefined && { status: result.status }) };
}

function tlsOf(results: readonly HttpsResult[]): TlsState {
  if (results.some((result) => result.state === 'failed')) return 'failed';
  return results.length > 0 && results.every((result) => result.state === 'ok') ? 'ok' : 'pending';
}

function healthPathOf(target: DeploymentTarget): string {
  const path = isObject(target.configuration) ? target.configuration['healthPath'] : undefined;
  return typeof path === 'string' && path.startsWith('/') ? path : '/';
}

function emptyCheck(): LastCheck {
  return { detection: 'pending', lastChange: null, dns: [], https: [], dnsOkSince: null, couldNotCheck: false, throughNetwork: false, manual: false };
}

function checkJson(check: LastCheck): Json {
  return check as unknown as Json;
}

function lastCheckOf(binding: DomainBinding): LastCheck {
  const raw = isJsonObject(binding.lastCheck) ? binding.lastCheck : {};
  const detection = typeof raw['detection'] === 'string' && DETECTIONS.has(raw['detection'])
    ? (raw['detection'] as Detection)
    : binding.facts !== null ? 'done' : 'pending';
  const change = raw['lastChange'];
  return {
    detection,
    lastChange: isJsonObject(change) && typeof change['runId'] === 'string' ? (change as unknown as LastCheck['lastChange']) : null,
    dns: Array.isArray(raw['dns']) ? (raw['dns'] as unknown as DnsCheck['records']) : [],
    https: Array.isArray(raw['https']) ? (raw['https'] as unknown as HttpsResult[]) : [],
    dnsOkSince: typeof raw['dnsOkSince'] === 'string' ? raw['dnsOkSince'] : null,
    couldNotCheck: raw['couldNotCheck'] === true,
    throughNetwork: raw['throughNetwork'] === true,
    manual: raw['manual'] === true,
  };
}

/** What the page shows of a binding: an event goes out only when this changes (not for a check that saw the same). */
function signature(binding: DomainBinding): string {
  return canonicalJson({
    zone: binding.zone, kind: binding.kind, wwwMode: binding.wwwMode, primary: binding.primary, facts: binding.facts, wanted: binding.wanted,
    ownership: binding.ownership, attachState: binding.attachState, dnsState: binding.dnsState, tlsState: binding.tlsState,
    detachedAt: binding.detachedAt, watching: binding.nextCheckAt !== null, detection: lastCheckOf(binding).detection, manual: lastCheckOf(binding).manual,
    throughNetwork: lastCheckOf(binding).throughNetwork,
    ...told(binding), lastRunId: lastCheckOf(binding).lastChange?.runId ?? null,
  });
}

/** What the event tells beside the states (M7): whether the last check could run, and each host's HTTPS state. */
function told(binding: DomainBinding): { couldNotCheck: boolean; https: Array<{ host: string; state: HttpsResult['state'] }> } {
  const last = lastCheckOf(binding);
  return { couldNotCheck: last.couldNotCheck, https: last.https.map(({ host, state }) => ({ host, state })) };
}

/** A connect's attach step: the one the provider confirms and the engine reconciles, naming the hosts it attaches. */
function isAttachStep(step: DeploymentStep): boolean {
  return step.retry === 'reconcile' && hostsIn(step.input).length > 0;
}

function hostsIn(input: Json): string[] {
  const hosts = isJsonObject(input) ? input['hosts'] : undefined;
  return Array.isArray(hosts) ? hosts.filter((host): host is string => typeof host === 'string') : [];
}

function isOwnership(value: Json | undefined): value is { type: 'TXT'; name: string; value: string } {
  return isJsonObject(value) && value['type'] === 'TXT' && typeof value['name'] === 'string' && typeof value['value'] === 'string';
}

function isWanted(value: Json): value is WantedRecord & { [key: string]: Json } {
  if (!isJsonObject(value) || typeof value['name'] !== 'string' || !Array.isArray(value['values'])) return false;
  const accepted = value['accepted'];
  const sets = accepted === undefined || (Array.isArray(accepted) && accepted.every((set) => Array.isArray(set) && set.every((entry) => typeof entry === 'string')));
  return ['A', 'AAAA', 'CNAME', 'TXT'].includes(String(value['type'])) && value['values'].every((entry) => typeof entry === 'string') && sets;
}

/** What the run's steps reported in their checkpoints (the engine keeps no step output), and which attach steps to ask about. */
function outcomeOf(action: DnsAction, steps: readonly DeploymentStep[]): RunOutcome {
  const outcome: RunOutcome = { attached: null, ownership: undefined, wanted: null, redirects: null, refused: false, reason: null, params: null, ask: [] };
  let offered: DomainBinding['ownership'] | undefined;
  for (const step of steps) {
    if ((step.state === 'failed' || step.state === 'outcome_unknown') && outcome.reason === null) {
      outcome.reason = step.error?.reason ?? 'unknown';
      outcome.params = step.error?.params ? { ...step.error.params } : null;
    }
    // Only the attach of a connect is refused for the attach (Important 1): a records run failing the same way says nothing of it.
    if (step.state === 'failed' && action === 'connect' && isAttachStep(step) && REFUSED_ATTACH.has(step.error?.reason ?? '')) outcome.refused = true;
    if (step.state !== 'succeeded') continue;
    const point = step.checkpoint;
    if (!isJsonObject(point)) {
      if (action === 'connect' && isAttachStep(step)) outcome.ask.push(step);
      continue;
    }
    const attached = point['attached'];
    if (Array.isArray(attached)) outcome.attached = attached.filter((host): host is string => typeof host === 'string');
    const wanted = point['wanted'];
    if (Array.isArray(wanted)) {
      outcome.wanted = wanted.filter(isWanted).map(({ type, name, values, accepted }) => ({ type, name, values: [...values], ...(accepted && { accepted: accepted.map((set) => [...set]) }) }));
    }
    if (Object.hasOwn(point, 'ownership')) {
      // The records step's TXT is the one to set; the attach step's stands in when it named none.
      const said = isOwnership(point['ownership']) ? { type: 'TXT' as const, name: point['ownership']['name'], value: point['ownership']['value'] } : null;
      offered = said ?? offered ?? null;
    }
    const redirects = point['redirects'];
    if (Array.isArray(redirects)) {
      outcome.redirects = redirects.flatMap((entry) => (isJsonObject(entry) && typeof entry['host'] === 'string' && (typeof entry['to'] === 'string' || entry['to'] === null)
        ? [{ host: entry['host'], to: entry['to'] }] : []));
    }
  }
  outcome.ownership = offered;
  return outcome;
}

/** What a run's outcome changes on its binding (see the header). */
function patchFor(current: DomainBinding, action: DnsAction, run: DeploymentRun, outcome: RunOutcome, at: string): BindingPatch {
  const lastChange: LastCheck['lastChange'] = { runId: run.id, action, outcome: run.state, reason: outcome.reason, params: outcome.params };
  const said: BindingPatch = { lastCheck: checkJson({ ...lastCheckOf(current), lastChange }) };
  if (action === 'disconnect') {
    return run.state === 'succeeded' ? { ...said, detachedAt: at, primary: false, attachState: 'not_attached', nextCheckAt: null } : said;
  }
  const patch: BindingPatch = { ...said };
  if (outcome.attached !== null) {
    const attached = new Set(outcome.attached);
    patch.attachState = hostsOf(current).every((host) => attached.has(host)) ? 'attached' : 'not_attached';
  } else if (outcome.refused) {
    patch.attachState = 'failed';
  }
  if (outcome.ownership !== undefined) patch.ownership = outcome.ownership;
  if (outcome.wanted !== null) patch.wanted = outcome.wanted;
  const primary = outcome.redirects?.find((redirect) => redirect.to === null)?.host;
  if (current.kind === 'apex' && primary !== undefined) patch.wwwMode = primary === `www.${current.host}` ? 'to_www' : 'to_apex';
  let next = { ...current, ...patch };
  // Other records to check (the second connect of a domain another account has): what the checks saw was about the old ones (I4).
  if (canonicalJson(toCheck(next)) !== canonicalJson(toCheck(current))) {
    Object.assign(patch, {
      dnsState: 'unknown', tlsState: 'unknown',
      lastCheck: checkJson({ ...lastCheckOf(current), lastChange, dns: [], https: [], dnsOkSince: null, couldNotCheck: false, throughNetwork: false }),
    } satisfies BindingPatch);
    next = { ...current, ...patch };
  }
  const connected = action === 'connect' && (outcome.attached !== null || outcome.wanted !== null) && (next.attachState === 'attached' || next.ownership !== null);
  const recordsSet = action === 'records' && run.state === 'succeeded';
  if (connected || recordsSet) Object.assign(patch, watchFrom(next, at));
  return patch;
}
