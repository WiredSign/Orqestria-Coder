/** A target-scoped Docker release: upload -> isolated candidate -> health -> switch -> verify. */
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { resolve, join, relative, sep } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { verifyApp } from '../verify.ts';
import { analysisNotices } from '../analysis/compat.ts';
import type { DeploymentRelease, DeploymentStep, DeploymentTarget, Json, PlanDraft, PlannedStep } from '../types.ts';
import type { Capabilities, ConnectionCheck, DeployAdapter, PlanInput, Presence, StepContext, StepOutcome, VerificationResult } from './contract.ts';
import { SSH_RUNNER_VERSION, connectionOf, isObject, parseSshInspection, sshConfiguration, sshOperationId, type SshRunnerRequest, type SshRunnerResult, type SshSourceFile } from '../ssh/connection.ts';
import { checkSshIdentity, evaluateSshPolicy, parseSshPolicy, sshIdentityOf } from '../ssh/permissions.ts';
import { SshTransportError, type SshTransport } from '../ssh/transport.ts';

export interface SshDockerAdapterOptions { transport: SshTransport; credential: (keyRef: string) => string | Promise<string>; fetch?: typeof fetch; resolveAddress?: (host: string) => Promise<Array<{address: string; family: number}>> }
export class SshDockerAdapter implements DeployAdapter {
  readonly id = 'ssh_docker' as const;
  readonly takesDown = true;
  private readonly options: SshDockerAdapterOptions;
  constructor(options: SshDockerAdapterOptions) { this.options = options; }
  async capabilities(): Promise<Capabilities> { return { runtimes: ['static','node','php','python','other'], features: { serverProcess: true, persistentDisk: true, workers: false, cron: false, websockets: true }, rollback: 'code', environments: ['test','live'], dns: false, purchase: false }; }
  async rollbackCapabilities(): Promise<'code'> { return 'code'; }
  async validateConnection(target: DeploymentTarget): Promise<ConnectionCheck> {
    try { const info = await this.inspect(target); return { ok: info.authenticated && info.targetId === target.id, account: { id: target.id, name: connectionOf(target).host } }; }
    catch { return { ok: false, error: { reason: 'not_signed_in' } }; }
  }
  async inspectTarget(target: DeploymentTarget): Promise<Json> { return JSON.parse(JSON.stringify(await this.inspect(target))) as Json; }
  /** The server says which release is active; it is asked only when the person lets it be read without a click. */
  async presence(target: DeploymentTarget): Promise<Presence> {
    try {
      const policy = parseSshPolicy(sshConfiguration(target)['policy']);
      if (!policy || evaluateSshPolicy(policy, ['server.inspect']).decision !== 'allow') return 'unknown';
      const info = await this.inspect(target);
      if (!info.authenticated || info.targetId !== target.id || !info.ready) return 'unknown';
      return info.activeRelease === null ? 'version_gone' : 'present';
    } catch { return 'unknown'; }
  }
  private async inspect(target: DeploymentTarget) { const connection = connectionOf(target); return this.options.transport.inspect(connection, await this.options.credential(connection.keyRef)); }
  async plan({ target, analysis, revision, kind, sshOperation }: PlanInput): Promise<PlanDraft> {
    const caps = await this.capabilities();
    const notices = kind === 'publish' ? analysisNotices(analysis, this.id, caps) : { warnings: [], blockers: [] };
    const draft: PlanDraft = { steps: [], resourceDiff: [], dnsDiff: [], cost: [{ kind: 'billed_elsewhere', item: 'ssh_server' }], quoteRefs: [], migrationPlan: null, rollbackPlan: { capability: 'code', previousReleaseId: null }, downtime: 'none', ...notices };
    const config = sshConfiguration(target); const policy = parseSshPolicy(config['policy']);
    let connection; try { connection = connectionOf(target); } catch { draft.blockers.push({ code: 'ssh_setup_required' }); return draft; }
    if (!policy) { draft.blockers.push({ code: 'ssh_setup_required' }); return draft; }
    const identity = JSON.parse(JSON.stringify(sshIdentityOf(target, connection, policy))) as Json;
    const add = (key: string, type: PlannedStep['kind'], operation: string, operations: string[], payload: Record<string, Json> = {}, effect: PlannedStep['effect'] = 'remote') => {
      draft.steps.push({ key: `ssh.${key}`, kind: type, effect, retry: effect === 'none' ? 'safe' : 'reconcile', abortable: effect === 'none', input: { operation, operations, sshIdentity: identity, payload } });
    };
    if (!['publish','rollback','bootstrap','settings','take_down'].includes(kind)) { draft.blockers.push({ code: 'plan_kind_unsupported', params: { kind } }); return draft; }
    if (kind === 'take_down' && evaluateSshPolicy(policy, ['app.remove']).decision === 'deny') { draft.blockers.push({ code: 'ssh_permission_denied', params: { operation: 'app.remove' } }); return draft; }
    const inspectPermission = evaluateSshPolicy(policy, ['server.inspect']).decision;
    if (inspectPermission === 'deny') { draft.blockers.push({ code: 'ssh_permission_denied', params: { operation: 'server.inspect' } }); return draft; }
    let info;
    if (inspectPermission === 'ask') {
      const saved = parseSshInspection(config['inspection'], target.id);
      const check = config['check']; const checkedAt = isObject(check) && typeof check['checkedAt'] === 'string' ? Date.parse(check['checkedAt']) : NaN;
      if (!saved || config['inspectionConnection'] !== JSON.stringify(connection) || !Number.isFinite(checkedAt) || Date.now() - checkedAt > 30 * 60_000 || checkedAt > Date.now()) {
        draft.blockers.push({ code: 'ssh_inspection_required' }); return draft;
      }
      info = saved;
    } else {
      try { info = await this.inspect(target); } catch { draft.blockers.push({ code: 'provider_check_failed', params: { provider: 'ssh_docker', reason: 'network' } }); return draft; }
    }
    if (info.runnerVersion !== SSH_RUNNER_VERSION) draft.blockers.push({ code: 'ssh_runner_version' });
    add('preflight','preflight','server.inspect',['server.inspect'],{},'none');
    if (kind === 'take_down') {
      add('take_down','settings','app.remove',['app.remove'],{},'destructive');
      draft.resourceDiff.push({ action: 'remove', item: 'ssh_application', name: connection.host, paid: false });
      return draft;
    }
    if (kind === 'settings') {
      if (!sshOperation || !validMaintenance(sshOperation.operation, sshOperation.payload)) { draft.blockers.push({ code: 'ssh_operation_invalid' }); return draft; }
      const { operation } = sshOperation;
      if (operation === 'db.restore' && info.database?.kind === 'mysql') draft.warnings.push({ code: 'ssh_mysql_restore_tables' });
      const payload = { ...sshOperation.payload };
      const changesDatabase = ['db.write','db.delete','db.schema','db.restore','db.drop'].includes(operation);
      const requiresBackup = evaluateSshPolicy(policy, [operation]).requiresBackup;
      if (changesDatabase) {
        payload['backupRequired'] = requiresBackup;
        if (requiresBackup) add('backup','backup','db.backup',['db.backup']);
      }
      const destructive = ['db.delete','db.restore','db.drop','volume.delete','app.remove','files.delete'].includes(operation);
      const readonly = ['server.inspect','app.logs','db.read'].includes(operation);
      add('operation','settings',operation,[operation],payload,readonly ? 'none' : destructive ? 'destructive' : 'remote');
      add('operation_verify','verify_app','server.inspect',['server.inspect'],{},'none');
      draft.resourceDiff.push({ action: destructive ? 'remove' : readonly ? 'change' : 'change', item: 'ssh_operation', name: operation, paid: false });
      return draft;
    }
    if (kind === 'bootstrap') {
      if (!info.os.supported) draft.blockers.push({ code: 'ssh_os_unsupported' });
      if (!info.ports.http || !info.ports.https) draft.blockers.push({ code: 'ssh_ports_occupied' });
      add('bootstrap','prepare_resources','server.bootstrap',['server.bootstrap']);
      add('setup_verify','verify_app','server.inspect',['server.inspect'],{},'none');
      draft.resourceDiff.push({ action: 'create', item: 'ssh_runtime', name: connection.host, paid: false });
      return draft;
    }
    if (!info.ready) draft.blockers.push({ code: 'ssh_setup_required' });
    const host = connection.host.includes(':') ? `[${connection.host}]` : connection.host;
    if (kind === 'rollback') {
      if (!info.previousRelease) { draft.blockers.push({ code: 'ssh_previous_release_missing' }); return draft; }
      draft.rollbackPlan.previousReleaseId = info.previousRelease;
      add('rollback','release','app.rollback',['app.rollback'],{ releaseId: info.previousRelease, host });
      add('verify','verify_app','app.verify',['server.inspect','app.rollback'],{ releaseId: info.previousRelease, compensateTo: info.activeRelease, originalPrevious: info.previousRelease, host });
      return draft;
    }
    const root = analysis.root.value ?? '.';
    if (!analysis.existingConfig.some(path => path === 'Dockerfile' || path === `${root}/Dockerfile`)) draft.blockers.push({ code: 'ssh_dockerfile_missing' });
    const port = config['portOverride'] ?? analysis.port.value;
    if (!Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) draft.blockers.push({ code: 'ssh_port_required' });
    const releaseId = sshOperationId(`${target.id}:${revision.sha}:${revision.treeHash}:${randomUUID()}`).slice(0, 40);
    const domain = typeof config['domain'] === 'string' ? config['domain'] : '';
    if (!domain) draft.warnings.push({ code: 'ssh_http_test_only' });
    else {
      const resolveAddress = this.options.resolveAddress ?? (async (host: string) => lookup(host, { all: true }));
      const addresses = isIP(connection.host) ? [{ address: connection.host, family: isIP(connection.host) }] : await resolveAddress(connection.host).catch(() => []);
      const current = await resolveAddress(domain).catch(() => []);
      if (!addresses.length) draft.blockers.push({ code: 'ssh_dns_address_unavailable', params: { host: connection.host } });
      for (const address of addresses.slice(0, 4)) {
        if (!current.some(entry => entry.address === address.address)) draft.warnings.push({ code: 'ssh_dns_manual', params: { domain, type: address.family === 6 ? 'AAAA' : 'A', address: address.address } });
      }
    }
    if (target.environment === 'live' && !domain) draft.blockers.push({ code: 'ssh_live_domain_required' });
    add('upload','upload','release.upload',['app.publish'],{ releaseId, root });
    const database = analysis.database.value;
    if (database && !['postgres','mysql'].includes(database.kind)) draft.blockers.push({ code: 'ssh_database_unsupported' });
    if (database && ['postgres','mysql'].includes(database.kind)) {
      if (info.database === null || (info.database?.initializing === true && !info.database.ready)) {
        add('database','prepare_resources','db.prepare',['db.schema'],{ kind: database.kind });
        const step = draft.steps.at(-1)!; if (isObject(step.input)) step.input['backupExempt'] = 'initial_database';
      } else if (!info.database || info.database.kind !== database.kind || !info.database.ready) draft.blockers.push({ code: 'ssh_database_needs_attention' });
    }
    const persistentPaths = analysis.persistentFiles.value ?? [];
    for (const path of persistentPaths) draft.resourceDiff.push({ action: 'change', item: 'ssh_persistent_storage', name: path, paid: false });
    if (database && ['postgres','mysql'].includes(database.kind)) draft.resourceDiff.push({ action: info.database?.ready ? 'change' : 'create', item: 'ssh_database', name: database.kind, paid: false });
    if (persistentPaths.some(path => !/^[A-Za-z0-9_./-]+$/.test(path) || path.split('/').includes('..') || path === '/')) draft.blockers.push({ code: 'ssh_persistent_path_required' });
    const settings: Record<string, Json> = { releaseId, port: Number(port) || 3000, domain, healthPath: analysis.healthPath.value ?? '/', persistentPaths, database: database?.kind ?? null };
    if (isObject(config['migration'])) settings['deferHealth'] = true;
    add('prepare','build','release.prepare',['app.publish'],settings);
    const migration = isObject(config['migration']) ? config['migration'] : null;
    if (migration) {
      const command = migration['command']; const classification = migration['class'];
      if (!Array.isArray(command) || !command.length || !command.every(value => typeof value === 'string') || !['backward_compatible','destructive'].includes(String(classification))) draft.blockers.push({ code: 'ssh_migration_invalid' });
      else if (classification === 'destructive') draft.blockers.push({ code: 'ssh_migration_maintenance_required' });
      else {
        const operations = ['db.schema','db.write','db.delete']; // Arbitrary migration code may exercise all three, regardless of its label.
        const requiresBackup = evaluateSshPolicy(policy, operations).requiresBackup;
        if (requiresBackup) add('backup','backup','db.backup',['db.backup']);
        add('migrate','migrate','db.migrate',operations,{ releaseId, command: command as string[], class: 'backward_compatible', backupRequired: requiresBackup },'remote');
        draft.migrationPlan = { command: command as string[], position: 'before_switch', class: classification as 'backward_compatible' | 'destructive' };
        draft.warnings.push({ code: 'ssh_code_rollback_only' });
      }
    }
    add('release','release','app.publish',['app.publish'],{ releaseId, host });
    add('verify','verify_app','app.verify',['server.inspect','app.publish'],{ releaseId, compensateTo: info.activeRelease, originalPrevious: info.previousRelease, host });
    draft.resourceDiff.push({ action: info.activeRelease ? 'change' : 'create', item: 'ssh_application', name: connection.host, paid: false });
    draft.rollbackPlan.previousReleaseId = info.activeRelease;
    return draft;
  }
  async applyStep(ctx: StepContext): Promise<StepOutcome> {
    const input = ctx.step.input;
    if (!isObject(input) || !isObject(input['payload']) || typeof input['operation'] !== 'string') return failure('plan_changed');
    const config = sshConfiguration(ctx.target); const policy = parseSshPolicy(config['policy']);
    const connection = connectionOf(ctx.target);
    if (!policy || !checkSshIdentity(input['sshIdentity'], sshIdentityOf(ctx.target, connection, policy))) return failure('plan_changed');
    const operation = input['operation'];
    const readonly = ['server.inspect','app.logs','db.read','app.verify'].includes(operation);
    const payload = { ...input['payload'] } as Record<string, Json>;
    const operationId = ctx.step.providerOperationId ?? sshOperationId(ctx.step.idempotencyKey ?? `${ctx.runId}:${ctx.step.key}:${ctx.step.attempt}`);
    try {
      const key = await this.options.credential(connection.keyRef);
      if (ctx.step.providerOperationId && (!readonly || operation === 'app.verify')) {
        const receipt = await this.receipt(ctx.target, operationId, ctx.signal, ctx.authorize);
        if (!receipt || receipt.state === 'unknown') return { state: 'outcome_unknown' };
        if (receipt.state === 'running') return { state: 'waiting_provider', pollAfterMs: 3000 };
        if (operation === 'app.verify') return this.compensationOutcome(ctx, receipt);
        return this.outcome(ctx, receipt, operation);
      }
      if (operation === 'release.prepare') {
        const env: Record<string, Json> = {};
        for (const name of Object.keys(ctx.target.secretRefs)) env[name] = ctx.secret(name);
        env['ORQESTRIA_RELEASE_ID'] = String(payload['releaseId']);
        payload['env'] = env;
      }
      if (operation.startsWith('db.') && payload['backupRequired'] === true) {
        const backup = ctx.earlier('ssh.backup')?.checkpoint;
        if (isObject(backup) && typeof backup['backupId'] === 'string') payload['backupId'] = backup['backupId'];
      }
      if (!readonly) ctx.recordOperation(operationId);
      ctx.checkpoint({ operationId, operation });
      let result: SshRunnerResult;
      if (operation === 'release.upload') {
        const files = await sourceFiles(await ctx.source(), String(payload['root'] ?? '.'));
        ctx.authorize?.();
        result = await this.options.transport.upload(connection, key, { operationId, releaseId: String(payload['releaseId']), files, planDigest: ctx.plan.planHash, policyVersion: policy.version }, ctx.signal);
      } else {
        const request: SshRunnerRequest = { operation, operationId, targetId: connection.targetId, planDigest: ctx.plan.planHash, policyVersion: policy.version, payload };
        ctx.authorize?.();
        result = await this.options.transport.execute(connection, key, request, ctx.signal);
      }
      if (operation === 'app.verify') {
        const released = (ctx.earlier('ssh.release') ?? ctx.earlier('ssh.rollback'))?.checkpoint;
        const url = isObject(released) && typeof released['url'] === 'string' ? released['url'] : null;
        const verified = result.ok ? await this.publicVerification(ctx.target, String(payload['releaseId']), url, result.result['healthPath']) : { ok: false, checks: [{ code: 'ssh_release_healthy', ok: false }] };
        ctx.checkpoint({ operationId, verifiedBy: 'app', checks: verified.checks as Json });
        if (verified.ok) return { state: 'succeeded' };
        const compensationId = sshOperationId(`${operationId}:compensate`);
        ctx.authorize?.();
        ctx.recordOperation(compensationId);
        ctx.checkpoint({ operationId: compensationId, operation: 'app.compensate', verifiedBy: 'app', checks: verified.checks as Json });
        const compensation = await this.options.transport.execute(connection, key, { operation: 'app.compensate', operationId: compensationId, targetId: ctx.target.id, planDigest: ctx.plan.planHash, policyVersion: policy.version,
          payload: { candidate: payload['releaseId'] ?? null, previous: payload['compensateTo'] ?? null, originalPrevious: payload['originalPrevious'] ?? null, host: payload['host'] ?? connection.host } }, ctx.signal);
        return this.compensationOutcome(ctx, compensation);
      }
      return this.outcome(ctx, result, operation);
    } catch (error) {
      if (error instanceof SshTransportError && error.reason === 'outcome_unknown') return { state: 'outcome_unknown' };
      if (error instanceof DomainError && !(error instanceof SshTransportError)) return failure('plan_changed');
      return failure(error instanceof SshTransportError && error.reason === 'host_changed' ? 'plan_changed' : 'network');
    }
  }
  private compensationOutcome(ctx: StepContext, result: SshRunnerResult): StepOutcome {
    if (result.state === 'unknown') return { state: 'outcome_unknown' };
    if (result.state === 'running') return { state: 'waiting_provider', pollAfterMs: 3000 };
    if (!result.ok || result.result['compensated'] !== true) return { state: 'failed', transient: false, error: { reason: 'health_check_failed', params: { cause: 'compensation_failed' } } };
    const releaseId = result.result['releaseId']; const url = result.result['url'];
    if (!(releaseId === null || typeof releaseId === 'string') || !(url === null || typeof url === 'string')) return { state: 'outcome_unknown' };
    ctx.checkpoint({ operationId: result.operationId, operation: 'app.compensate', compensated: true, releaseId, url });
    return { state: 'failed', transient: false, error: { reason: 'health_check_failed' }, compensatedRelease: { providerReleaseId: releaseId, url } };
  }
  private outcome(ctx: StepContext, result: SshRunnerResult, operation: string): StepOutcome {
    if (result.state === 'running') return { state: 'waiting_provider', pollAfterMs: 3000 };
    if (result.state === 'unknown') return { state: 'outcome_unknown' };
    if (!result.ok) return { state: 'failed', transient: false, error: { reason: result.error === 'health_check_failed' ? 'health_check_failed' : ['build_failed','container_start_failed'].includes(result.error ?? '') ? 'build_failed' : 'unknown', params: { cause: result.error ?? 'runner_failed' } } };
    ctx.checkpoint({ operationId: result.operationId, operation, ...result.result });
    if (operation === 'app.publish' || operation === 'app.rollback') return { state: 'succeeded', output: result.result, remoteResourceId: ctx.target.id, release: { providerReleaseId: String(result.result['releaseId']), url: typeof result.result['url'] === 'string' ? result.result['url'] : null } };
    return { state: 'succeeded', output: result.result, remoteResourceId: ctx.target.id };
  }
  async inspectOperation(target: DeploymentTarget, step: DeploymentStep): Promise<'succeeded' | 'failed' | 'running' | 'unknown'> {
    try { return (await this.receipt(target, step.providerOperationId ?? sshOperationId(step.idempotencyKey ?? ''))) ?.state ?? 'unknown'; } catch { return 'unknown'; }
  }
  private async receipt(target: DeploymentTarget, operationId: string, signal?: AbortSignal, authorize?: () => void): Promise<SshRunnerResult | null> {
    const connection = connectionOf(target);
    const key = await this.options.credential(connection.keyRef); authorize?.();
    const result = await this.options.transport.execute(connection, key, { operation: 'operation.inspect', operationId: sshOperationId(`inspect:${operationId}`), targetId: target.id, payload: { operationId } }, signal);
    const receipt = result.result['receipt'];
    return isObject(receipt) && typeof receipt['state'] === 'string' ? receipt as unknown as SshRunnerResult : null;
  }
  async verify(target: DeploymentTarget, release: DeploymentRelease): Promise<VerificationResult> {
    try {
      const connection = connectionOf(target);
      const result = await this.options.transport.execute(connection, await this.options.credential(connection.keyRef), { operation: 'app.verify', operationId: sshOperationId(`verify:${release.id}:${Date.now()}`), targetId: target.id, payload: { releaseId: release.providerReleaseId } });
      if (!result.ok) return { ok: false, checks: [{ code: 'ssh_release_healthy', ok: false }] };
      return this.publicVerification(target, release.providerReleaseId ?? '', release.url, result.result['healthPath']);
    } catch { return { ok: false, checks: [{ code: 'ssh_release_healthy', ok: false }] }; }
  }
  private async publicVerification(target: DeploymentTarget, releaseId: string, url: string | null, reportedHealthPath?: Json): Promise<VerificationResult> {
    if (!url) return { ok: false, checks: [{ code: 'ssh_release_healthy', ok: false }] };
    if (target.environment === 'live' && !url.startsWith('https://')) return { ok: false, checks: [{ code: 'https_required', ok: false }] };
    const config = isObject(target.configuration) ? target.configuration : {};
    const healthPath = typeof reportedHealthPath === 'string' ? reportedHealthPath : typeof config['healthPath'] === 'string' ? config['healthPath'] : null;
    return verifyApp({ url, healthPath,
      versionMarker: { header: 'X-Orqestria-Release', value: releaseId }, provider: 'ssh_docker', fetch: this.options.fetch });
  }
  rollback(ctx: StepContext): Promise<StepOutcome> { return this.applyStep(ctx); }
}
function failure(reason: 'plan_changed' | 'network'): StepOutcome { return { state: 'failed', transient: false, error: { reason } }; }
export async function sourceFiles(exported: string, appRoot: string): Promise<SshSourceFile[]> {
  const base = resolve(exported); const root = resolve(base, appRoot);
  const invalid = () => new DomainError('validation_error', m.srv_ssh_source_unsafe());
  if (root !== base && !root.startsWith(base + sep)) throw invalid();
  if ((await lstat(root)).isSymbolicLink()) throw invalid();
  const files: SshSourceFile[] = []; let total = 0;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || /^\.env(?:\.|$)/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw invalid();
      if (entry.isDirectory()) await walk(path);
      else {
        const info = await lstat(path); total += info.size;
        if (total > 64 * 1024 * 1024 || files.length >= 20_000) throw invalid();
        files.push({ path: relative(root, path).split(sep).join('/'), content: (await readFile(path)).toString('base64'), executable: (info.mode & 0o111) !== 0 });
      }
    }
  };
  await walk(root);
  if (!files.some(file => file.path === 'Dockerfile')) throw invalid();
  return files;
}

/** Reject unsupported operations and extra authority before the user approves a plan. */
export function validMaintenance(operation: string, payload: Record<string, Json>): boolean {
  const fields: Record<string, string[]> = {
    'server.inspect': [], 'app.logs': [], 'app.restart': [], 'app.remove': [], 'db.backup': [], 'db.drop': [],
    'release.cleanup': ['releaseIds'], 'files.delete': ['paths'], 'volume.delete': ['volume'],
    'db.read': ['table','columns','where','limit'], 'db.write': ['table','values','where','mode'],
    'db.delete': ['table','where'], 'db.schema': ['table','columns','action'], 'db.restore': ['restoreBackupId'],
  };
  const allowed = fields[operation];
  if (!allowed || Object.keys(payload).some(key => !allowed.includes(key))) return false;
  const strings = (value: unknown, max = 100): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= max && value.every(item => typeof item === 'string');
  const identifier = (value: unknown) => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value);
  const scalarMap = (value: unknown, required: boolean) => isObject(value) && (!required || Object.keys(value).length > 0) && Object.keys(value).length <= 30 && Object.entries(value).every(([key,entry]) => identifier(key) && (entry === null || ['string','number','boolean'].includes(typeof entry)));
  if (operation === 'release.cleanup') return strings(payload['releaseIds']) && payload['releaseIds'].every(value => /^[a-f0-9]{12,64}$/.test(value));
  if (operation === 'files.delete') return strings(payload['paths']) && payload['paths'].every(value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').some(part => !part || part === '..' || part === '.'));
  if (operation === 'volume.delete') return typeof payload['volume'] === 'string' && /^[a-f0-9]{24}$/.test(payload['volume']);
  if (operation === 'db.restore') return typeof payload['restoreBackupId'] === 'string' && /^[a-f0-9]{40}$/.test(payload['restoreBackupId']);
  if (['db.read','db.write','db.delete','db.schema'].includes(operation) && !identifier(payload['table'])) return false;
  if (operation === 'db.read') return strings(payload['columns'],30) && payload['columns'].every(identifier) && (payload['where'] === undefined || scalarMap(payload['where'],false)) && (payload['limit'] === undefined || (Number.isInteger(payload['limit']) && Number(payload['limit']) > 0 && Number(payload['limit']) <= 100));
  if (operation === 'db.write') return scalarMap(payload['values'],true) && (payload['mode'] === 'insert' || (payload['mode'] === 'update' && scalarMap(payload['where'],true)));
  if (operation === 'db.delete') return scalarMap(payload['where'],true);
  if (operation === 'db.schema') return ['create_table','add_columns'].includes(String(payload['action'])) && isObject(payload['columns']) && Object.keys(payload['columns']).length > 0 && Object.keys(payload['columns']).length <= 30 && Object.entries(payload['columns']).every(([key,value]) => identifier(key) && ['text','integer','bigint','boolean','timestamp'].includes(String(value)));
  return true;
}
