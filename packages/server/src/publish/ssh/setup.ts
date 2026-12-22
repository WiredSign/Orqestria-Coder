/** Owner-driven connection setup. Only public evidence leaves this service. */
import { isIP } from 'node:net';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { isObject, notFound, targetChanged, type PublishCore } from '../service/core.ts';
import type { DeploymentTarget, Json } from '../types.ts';
import { SSH_RUNNER_VERSION, sshPrincipal, parseSshInspection, type SshConnection, type SshInspection } from './connection.ts';
import { bootstrapCommand } from './runner.ts';
import { generateSshKey } from './keys.ts';
import { defaultSshPolicy, parseSshPolicy, type SshOperationPolicy } from './permissions.ts';
import { SshTransportError, type SshTransport } from './transport.ts';

export type SshSetupStage = 'server' | 'access' | 'permissions' | 'setup' | 'ready';
type CheckState = 'unchecked' | 'unreachable' | 'needs_trust' | 'authentication_failed' | 'runner_unavailable' | 'connected' | 'needs_setup' | 'ready';
interface SetupCheck { state: CheckState; checkedAt: string | null; message?: string; checks?: Array<{ code: string; ok: boolean }> }
interface SavedSsh {
  connection?: SshConnection;
  bootstrapUsername?: string;
  publicKey?: string;
  keyFingerprint?: string;
  observedFingerprint?: string;
  hostChanged?: boolean;
  policy?: SshOperationPolicy;
  policyConfirmed?: boolean;
  ready?: boolean;
  port?: number;
  portOverride?: number | null;
  domain?: string;
  inspection?: SshInspection;
  inspectionConnection?: string;
  check?: Omit<SetupCheck, 'message'>;
  bootstrapPlanId?: string;
}
export interface SshSetupView {
  targetId: string; stage: SshSetupStage;
  connection: { host: string; port: number; username: string; accessUsername: string } | null;
  key: { publicKey: string; fingerprint: string; filename: string } | null;
  hostKey: { fingerprint: string; trusted: boolean; changed?: boolean } | null;
  check: SetupCheck; policy: SshOperationPolicy | null;
  guide: { steps: Array<{ id: string; title: string; body?: string; command?: string; executionPlace: string }>; browserAvailable: false } | null;
  applicationPort?: { value: number | null; detected: number | null; override: number | null };
  bootstrapPlanId?: string | null; bootstrapRunId?: string | null; reloadRequired?: boolean; ownerSessionPath?: string;
}
export type SshSetupAction =
  | { action: 'configure'; host: string; port: number; username: string }
  | { action: 'generate_key' | 'check' | 'bootstrap_plan' | 'guide' }
  | { action: 'trust'; fingerprint: string }
  /** One-time login the owner types to install access; used for this one connection and never stored. */
  | { action: 'provision'; password?: string; privateKey?: string; passphrase?: string }
  | { action: 'save_app_port'; port: number | null }
  | { action: 'save_policy'; policy: SshOperationPolicy };

export function sshSettings(target: DeploymentTarget): SavedSsh {
  const config = isObject(target.configuration) ? target.configuration : {};
  return isObject(config.ssh) ? structuredClone(config.ssh) as unknown as SavedSsh : {};
}

/** Extracts data from a pasted SSH command; never evaluates it or accepts remote commands/options. */
export function parseSshAddress(input: { host: string; port: number; username: string }): { host: string; port: number; username: string } {
  let { host, port, username } = input;
  host = host.trim(); username = username.trim();
  if (host.startsWith('ssh ')) {
    const match = /^ssh\s+(?:-p\s+(\d{1,5})\s+)?(?:([a-zA-Z_][a-zA-Z0-9_-]{0,31})@)?(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.:-]+)$/.exec(host);
    if (!match) throw invalid();
    host = match[3]!;
    if (match[1]) port = Number(match[1]);
    if (match[2]) username = match[2];
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!isIP(host) && !/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) throw invalid();
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(username)) throw invalid();
  return { host: host.toLowerCase(), port, username };
}
function invalid(): DomainError { return new DomainError('validation_error', m.srv_ssh_configuration_invalid(), { reason: 'ssh_configuration_invalid' }); }
function required(): DomainError { return new DomainError('validation_error', m.srv_ssh_setup_required(), { reason: 'ssh_setup_required' }); }
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

export class SshSetup {
  private readonly core: PublishCore;
  private readonly transport: SshTransport;
  private readonly enableManaged: () => Promise<boolean>;
  constructor(core: PublishCore, transport: SshTransport,
    /** Activates OS confinement before credentials exist. Returns true if the owner UI must reload its rotated token. */
    enableManaged: () => Promise<boolean>) { this.core = core; this.transport = transport; this.enableManaged = enableManaged; }

  view(targetId: string): SshSetupView {
    const target = this.target(targetId);
    const ssh = sshSettings(target);
    const connection = ssh.connection;
    const check: SetupCheck = { ...(ssh.check ?? { state: 'unchecked', checkedAt: null }) };
    check.message = check.state === 'ready' ? m.srv_ssh_ready() : check.state === 'needs_setup' ? m.srv_ssh_needs_setup()
      : check.state === 'connected' ? m.srv_ssh_connected() : check.state === 'needs_trust' ? m.srv_ssh_trust_required()
      : check.state === 'runner_unavailable' ? m.srv_ssh_runner_unavailable() : check.state === 'authentication_failed' ? m.srv_ssh_authentication_failed()
      : check.state === 'unreachable' ? m.srv_ssh_transport_failed() : undefined;
    const connected = ['connected', 'needs_setup', 'ready'].includes(check.state);
    const stage: SshSetupStage = !connection ? 'server' : !ssh.publicKey || !connection.fingerprint || !connected ? 'access'
      : !ssh.policyConfirmed ? 'permissions' : ssh.ready ? 'ready' : 'setup';
    const policy = parseSshPolicy(ssh.policy) ?? defaultSshPolicy();
    const steps: NonNullable<SshSetupView['guide']>['steps'] = [];
    if (connection && !connected) {
      steps.push({ id: 'fingerprint', title: m.srv_ssh_guide_fingerprint_title(), body: m.srv_ssh_guide_fingerprint_body(),
        command: 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256', executionPlace: m.srv_ssh_guide_console() });
    }
    if (connection && ssh.publicKey && (!connected || ssh.inspection?.runnerVersion !== SSH_RUNNER_VERSION)) steps.push({ id: 'access', title: m.srv_ssh_guide_access_title(), body: m.srv_ssh_guide_access_body(),
      command: bootstrapCommand({ ...connection, username: ssh.bootstrapUsername ?? 'root' }, ssh.publicKey), executionPlace: m.srv_ssh_guide_console() });
    const bootstrap = this.core.store.latestRun(targetId, ['bootstrap']);
    const analysis = target.analysisId ? this.core.store.analysis(target.analysisId)?.result : null;
    const detected = isObject(analysis) && isObject(analysis.port) && typeof analysis.port.value === 'number' ? analysis.port.value : null;
    const override = ssh.portOverride ?? null;
    return {
      targetId, stage, connection: connection ? { host: connection.host, port: connection.port, username: ssh.bootstrapUsername ?? connection.username, accessUsername: connection.username } : null,
      key: ssh.publicKey ? { publicKey: ssh.publicKey, fingerprint: ssh.keyFingerprint ?? '', filename: `orqestria-${target.id}.pub` } : null,
      hostKey: ssh.observedFingerprint ? { fingerprint: ssh.observedFingerprint, trusted: connection?.fingerprint === ssh.observedFingerprint, changed: ssh.hostChanged === true } : null,
      check, policy, guide: steps.length ? { steps, browserAvailable: false } : null,
      applicationPort: { value: override ?? detected, detected, override },
      bootstrapPlanId: ssh.bootstrapPlanId ?? null, bootstrapRunId: bootstrap?.id ?? null,
    };
  }

  async action(targetId: string, action: SshSetupAction, actor: string, guard?: () => void): Promise<SshSetupView> {
    return this.core.locks.run(`publish:${targetId}`, async () => {
      guard?.();
      let target = this.target(targetId);
      let ssh = sshSettings(target);
      let reloadRequired = false;
      const active = this.core.store.activeRunFor(targetId);
      if (active && ['configure', 'generate_key', 'provision', 'trust', 'bootstrap_plan', 'save_app_port'].includes(action.action)) {
        throw new DomainError('conflict', m.srv_publish_run_active(), { reason: 'run_active' });
      }
      if (action.action === 'configure') {
        const address = parseSshAddress(action);
        const changed = !ssh.connection || ssh.connection.host !== address.host || ssh.connection.port !== address.port
          || ssh.bootstrapUsername !== address.username;
        if (changed) {
          ssh = { connection: { ...address, username: sshPrincipal(target.id), fingerprint: '', keyRef: '', targetId },
            bootstrapUsername: address.username, policy: parseSshPolicy(ssh.policy) ?? defaultSshPolicy(), ready: false,
            check: { state: 'unchecked', checkedAt: null } };
          target = this.save(target, ssh, actor, true);
        }
      } else if (action.action === 'generate_key') {
        if (!ssh.connection) throw required();
        if (!ssh.publicKey || !ssh.connection.keyRef) {
          reloadRequired = await this.enableManaged();
          const key = await generateSshKey(targetId);
          const keyRef = this.core.secrets.put(key.privateKey);
          ssh = { ...ssh, connection: { ...ssh.connection, keyRef }, publicKey: key.publicKey, keyFingerprint: key.fingerprint, ready: false };
          target = this.save(target, ssh, actor, true);
        }
        await this.probe(target, actor);
      } else if (action.action === 'trust') {
        if (!ssh.connection || !ssh.publicKey) throw required();
        const observed = await this.transport.probeFingerprint(ssh.connection);
        if (observed !== action.fingerprint || observed !== ssh.observedFingerprint) {
          this.save(target, { ...ssh, observedFingerprint: observed, hostChanged: true, ready: false,
            check: { state: 'needs_trust', checkedAt: this.core.now().toISOString() } }, actor, true);
          throw new DomainError('conflict', m.srv_ssh_host_changed(), { reason: 'ssh_host_changed' });
        }
        ssh = { ...ssh, connection: { ...ssh.connection, fingerprint: observed }, hostChanged: false, ready: false };
        target = this.save(target, ssh, actor, true);
      } else if (action.action === 'provision') {
        await this.provision(target, action);
        await this.check(this.target(targetId), actor);
      } else if (action.action === 'check') {
        await this.check(target, actor);
      } else if (action.action === 'save_app_port') {
        if (action.port !== null && (!Number.isSafeInteger(action.port) || action.port < 1 || action.port > 65535)) throw invalid();
        if ((ssh.portOverride ?? null) !== action.port) {
          delete ssh.port; // Cached analysis must not survive clearing an explicit override.
          this.save(target, { ...ssh, portOverride: action.port }, actor, true);
        }
      } else if (action.action === 'save_policy') {
        const policy = parseSshPolicy(action.policy);
        const old = parseSshPolicy(ssh.policy) ?? defaultSshPolicy();
        if (!policy) throw invalid();
        if (policy.version !== old.version) throw new DomainError('conflict', m.srv_ssh_policy_changed(), { reason: 'ssh_policy_changed' });
        this.save(target, { ...ssh, policy: { ...policy, version: old.version + 1 }, policyConfirmed: true }, actor, true);
      } else if (action.action === 'bootstrap_plan') {
        if (!ssh.policyConfirmed || !ssh.connection?.fingerprint || !ssh.inspection) throw required();
        const policy = parseSshPolicy(ssh.policy);
        if (!policy || policy.operations['server.bootstrap'] === 'deny') throw new DomainError('forbidden', m.srv_ssh_policy_denied({ operation: 'server.bootstrap' }));
        const plan = await this.core.engine.createPlan(target.id, 'bootstrap', actor);
        this.save(this.target(target.id), { ...sshSettings(this.target(target.id)), bootstrapPlanId: plan.id }, actor, false);
      } else if (action.action !== 'guide') {
        throw invalid();
      }
      return { ...this.view(targetId), ...(reloadRequired ? { reloadRequired: true } : {}) };
    });
  }

  /** Installs the generated key with the owner's own login on the pinned host only. The login is never saved or logged. */
  private async provision(target: DeploymentTarget, action: Extract<SshSetupAction, { action: 'provision' }>): Promise<void> {
    const ssh = sshSettings(target);
    if (!ssh.connection?.fingerprint || !ssh.publicKey || !this.transport.provision) throw required();
    if (!action.password === !action.privateKey) throw invalid();
    const credentials = action.password ? { password: action.password }
      : { privateKey: action.privateKey!, ...(action.passphrase ? { passphrase: action.passphrase } : {}) };
    try {
      await this.transport.provision({ ...ssh.connection, username: ssh.bootstrapUsername ?? 'root' }, credentials, ssh.publicKey);
    } catch (error) {
      if (error instanceof SshTransportError && error.reason === 'authentication') {
        throw new DomainError('validation_error', m.srv_ssh_provision_login_failed(), { reason: 'ssh_provision_authentication' });
      }
      if (error instanceof DomainError) throw error;
      // ssh2 refuses an unreadable or wrongly unlocked key before connecting; its message never carries the key.
      throw new DomainError('validation_error', m.srv_ssh_provision_key_invalid(), { reason: 'ssh_provision_key_invalid' });
    }
  }

  private async probe(target: DeploymentTarget, actor: string): Promise<void> {
    const ssh = sshSettings(target);
    if (!ssh.connection) throw required();
    try {
      const observed = await this.transport.probeFingerprint(ssh.connection);
      const changed = !!ssh.connection.fingerprint && observed !== ssh.connection.fingerprint;
      this.save(target, { ...ssh, observedFingerprint: observed, hostChanged: changed,
        ...(changed ? { ready: false, connection: { ...ssh.connection, fingerprint: '' } } : {}),
        check: { state: 'needs_trust', checkedAt: this.core.now().toISOString() } }, actor, changed);
    } catch (error) {
      if (error instanceof DomainError && error.details?.['reason'] === 'ssh_host_changed') throw error;
      this.save(target, { ...ssh, ready: false, check: { state: 'unreachable', checkedAt: this.core.now().toISOString() } }, actor, false);
    }
  }

  private async check(target: DeploymentTarget, actor: string): Promise<void> {
    const ssh = sshSettings(target);
    if (!ssh.connection?.keyRef) throw new DomainError('validation_error', m.srv_ssh_key_required());
    if (!ssh.connection.fingerprint) { await this.probe(target, actor); return; }
    const key = this.core.secrets.get(ssh.connection.keyRef);
    if (!key) throw new DomainError('validation_error', m.srv_ssh_key_required());
    try {
      const inspected = parseSshInspection(await this.transport.inspect(ssh.connection, key), target.id);
      if (!inspected) throw new DomainError('conflict', m.srv_ssh_runner_invalid());
      this.save(target, { ...ssh, inspection: inspected, inspectionConnection: JSON.stringify(ssh.connection), ready: inspected.ready,
        check: { state: inspected.ready ? 'ready' : 'needs_setup', checkedAt: this.core.now().toISOString(),
          checks: [{ code: 'docker', ok: inspected.docker }, { code: 'compose', ok: inspected.compose }, { code: 'space', ok: inspected.freeBytes >= 2 * 1024 ** 3 },
            { code: 'ports', ok: inspected.ports.http && inspected.ports.https }] } }, actor, false);
    } catch (error) {
      const changed = error instanceof DomainError && /host.*changed/.test(String(error.details?.['reason'] ?? ''));
      const state: CheckState = changed ? 'needs_trust' : error instanceof SshTransportError && error.reason === 'authentication' ? 'authentication_failed'
        : error instanceof SshTransportError && error.reason === 'network' ? 'unreachable' : 'runner_unavailable';
      this.save(target, { ...ssh, ready: false, ...(changed ? { connection: { ...ssh.connection, fingerprint: '' }, hostChanged: true } : {}),
        check: { state, checkedAt: this.core.now().toISOString() } }, actor, changed);
    }
  }

  private target(id: string): DeploymentTarget {
    const target = this.core.store.target(id);
    if (!target) throw notFound({ targetId: id });
    if (target.provider !== 'ssh_docker' || target.state === 'archived') throw invalid();
    return target;
  }

  private save(target: DeploymentTarget, ssh: SavedSsh, actor: string, invalidate: boolean): DeploymentTarget {
    // No secret values are part of configuration, event payloads or wizard answers.
    const configuration = { ...(isObject(target.configuration) ? target.configuration : {}), ssh: json(ssh) };
    const wizard = invalidate ? { ...target.wizard, version: target.wizard.version + 1,
      answers: Object.fromEntries(Object.entries(target.wizard.answers).filter(([id]) => id !== 'review.plan')),
      history: target.wizard.history.filter((id) => id !== 'review.plan'), current: null } : target.wizard;
    const saved = this.core.store.updateTarget(target.id, { configuration, wizard });
    if (invalidate) for (const plan of this.core.store.plansFor(target.id, ['awaiting_approval', 'approved'])) this.core.store.setPlanState(plan.id, 'superseded');
    targetChanged(this.core, saved, { change: 'ssh_setup' }, actor);
    return saved;
  }
}
