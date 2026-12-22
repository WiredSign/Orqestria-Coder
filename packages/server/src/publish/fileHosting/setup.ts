/** Owner-only setup. Neither credentials nor arbitrary host responses leave this service. */
import { randomUUID } from 'node:crypto';
import ssh2 from 'ssh2';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { isObject, notFound, targetChanged, type PublishCore } from '../service/core.ts';
import type { DeploymentTarget, Json } from '../types.ts';
import { generateSshKey } from '../ssh/keys.ts';
import { fileAddress, fileCredentials, fileInvalid, filePublicUrl, fileRoot, fileSettings } from './connection.ts';
import { defaultFilePolicy, parseFilePolicy } from './permissions.ts';
import { FileTransportError } from './transport.ts';
import type { FileCheckState, FileSettings, FileSetupAction, FileSetupView, FileTransport } from './types.ts';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export class FileHostingSetup {
  private readonly core: PublishCore;
  private readonly transport: FileTransport;
  private readonly enableManaged: () => Promise<boolean>;
  private readonly fetchFn: typeof fetch;
  constructor(core: PublishCore, transport: FileTransport, enableManaged: () => Promise<boolean>, fetchFn: typeof fetch = fetch) {
    this.core = core; this.transport = transport; this.enableManaged = enableManaged; this.fetchFn = fetchFn;
  }

  view(id: string): FileSetupView {
    const settings = fileSettings(this.target(id)); const connection = settings.connection;
    const check = settings.check ?? { state: 'unchecked' as const, checkedAt: null };
    const messages: Partial<Record<FileCheckState, () => string>> = {
      needs_trust: m.srv_files_trust_required, host_changed: m.srv_files_host_changed, authentication_failed: m.srv_files_authentication_failed,
      unreachable: m.srv_files_transport_failed, tls_failed: m.srv_files_tls_failed, folder_missing: m.srv_files_folder_missing,
      permission_denied: m.srv_files_permission_denied, address_mismatch: m.srv_files_address_mismatch,
      connected: m.srv_files_connected, ready: m.srv_files_ready,
    };
    const credentialSet = !!connection?.credentialRef;
    const stage = !connection ? 'server' : !credentialSet || ['unchecked', 'needs_trust', 'host_changed', 'authentication_failed', 'unreachable', 'tls_failed'].includes(check.state)
      ? 'access' : !settings.folderVerified ? 'folder' : !settings.policyConfirmed ? 'permissions' : settings.ready ? 'ready' : 'folder';
    const steps: FileSetupView['guide']['steps'] = [{ id: 'account', title: m.srv_files_guide_account_title(), body: m.srv_files_guide_account_body() }];
    if (connection?.protocol === 'sftp') {
      if (settings.publicKey) steps.push({ id: 'key', title: m.srv_files_guide_key_title(), body: m.srv_files_guide_key_body() });
      steps.push({ id: 'trust', title: m.srv_files_guide_trust_title(), body: m.srv_files_guide_trust_body() });
    }
    steps.push({ id: 'folder', title: m.srv_files_guide_folder_title(), body: m.srv_files_guide_folder_body() });
    if (connection && connection.auth === 'password') {
      const host = connection.host.includes(':') ? `[${connection.host}]` : connection.host;
      // A connection/listing test only. Passwords are prompted, never embedded in shell history.
      const command = connection.protocol === 'sftp'
        ? `sftp -P ${connection.port} -- ${quote(`${connection.username}@${host}`)}`
        : `curl ${connection.protocol === 'ftps' ? '--ssl-reqd ' : ''}--user ${quote(connection.username)} ${quote(`ftp://${host}:${connection.port}/`)}`;
      steps.push({ id: 'command', title: m.srv_files_guide_command_title(), body: m.srv_files_guide_command_body(), command });
    }
    const publicConnection = connection ? { protocol: connection.protocol, host: connection.host, port: connection.port, username: connection.username,
      root: connection.root, publicUrl: connection.publicUrl, auth: connection.auth, allowPlainFtp: connection.allowPlainFtp } : null;
    return { targetId: id, stage, connection: publicConnection, credentialSet,
      key: settings.publicKey ? { publicKey: settings.publicKey, fingerprint: settings.keyFingerprint ?? '', filename: `orqestria-${id}.pub` } : null,
      hostKey: settings.observedFingerprint ? { fingerprint: settings.observedFingerprint,
        trusted: settings.observedFingerprint === connection?.fingerprint, changed: check.state === 'host_changed' } : null,
      check: { ...check, ...(messages[check.state] ? { message: messages[check.state]!() } : {}) },
      folders: settings.folders ?? [], policy: parseFilePolicy(settings.policy) ?? defaultFilePolicy(), guide: { steps, browserAvailable: false } };
  }

  async action(id: string, action: FileSetupAction, actor: string, guard?: () => void): Promise<FileSetupView> {
    return this.core.locks.run(`publish:${id}`, async () => {
      guard?.();
      let target = this.target(id); let settings = fileSettings(target); let reloadRequired = false;
      if (this.core.store.activeRunFor(id)) throw new DomainError('conflict', m.srv_publish_run_active(), { reason: 'run_active' });
      if (action.action === 'configure') {
        const address = fileAddress(action.host, action.port, action.username);
        if (!['sftp', 'ftps', 'ftp'].includes(action.protocol) || !['password', 'key'].includes(action.auth)
          || (action.protocol !== 'sftp' && action.auth !== 'password') || (action.protocol === 'ftp' && !action.allowPlainFtp)) throw fileInvalid();
        const old = settings.connection;
        const same = old && old.protocol === action.protocol && old.host === address.host && old.port === address.port && old.username === address.username && old.auth === action.auth && old.allowPlainFtp === action.allowPlainFtp;
        if (!same) {
          settings = { policy: parseFilePolicy(settings.policy) ?? defaultFilePolicy(), connection: { ...address, protocol: action.protocol,
            auth: action.auth, allowPlainFtp: action.allowPlainFtp, root: '/', publicUrl: '', credentialRef: '', fingerprint: '' }, check: { state: 'unchecked', checkedAt: null } };
          target = this.save(target, settings, actor, true);
          this.core.secrets.delete(old?.credentialRef); this.core.secrets.delete(old?.passphraseRef);
        }
      } else if (action.action === 'credential' || action.action === 'generate_key') {
        const connection = settings.connection; if (!connection) throw fileInvalid();
        if (action.action === 'generate_key' && (connection.protocol !== 'sftp' || connection.auth !== 'key')) throw fileInvalid();
        if (action.action === 'credential') {
          if (!action.value || action.value.length > 64 * 1024 || (action.passphrase?.length ?? 0) > 4096) throw fileInvalid();
          if (connection.auth === 'key') {
            const parsed = ssh2.utils.parseKey(action.value, action.passphrase);
            if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey()) throw fileInvalid();
          }
        }
        if (action.action === 'credential' || !settings.publicKey || !connection.credentialRef) {
          reloadRequired = await this.enableManaged();
          const key = action.action === 'generate_key' ? generateSshKey(id) : null;
          const value = key?.privateKey ?? (action.action === 'credential' ? action.value : '');
          const oldRef = connection.credentialRef; const oldPassphrase = connection.passphraseRef;
          const credentialRef = this.core.secrets.put(value);
          const passphraseRef = action.action === 'credential' && action.passphrase ? this.core.secrets.put(action.passphrase) : undefined;
          settings = { ...settings, connection: { ...connection, credentialRef, passphraseRef },
            publicKey: key?.publicKey, keyFingerprint: key?.fingerprint, ready: false, folderVerified: false,
            check: { state: 'unchecked', checkedAt: null } };
          target = this.save(target, settings, actor, true);
          this.core.secrets.delete(oldRef); this.core.secrets.delete(oldPassphrase);
        }
        if (settings.connection?.protocol === 'sftp') await this.probe(target, actor);
      } else if (action.action === 'trust') {
        const connection = settings.connection;
        if (!connection || connection.protocol !== 'sftp' || !connection.credentialRef) throw fileInvalid();
        const observed = await this.transport.probeFingerprint(connection);
        if (observed !== action.fingerprint || observed !== settings.observedFingerprint) {
          this.save(target, { ...settings, observedFingerprint: observed, ready: false, folderVerified: false,
            check: { state: 'host_changed', checkedAt: this.core.now().toISOString() } }, actor, true);
          throw new DomainError('conflict', m.srv_files_host_changed());
        }
        this.save(target, { ...settings, connection: { ...connection, fingerprint: observed }, ready: false,
          check: { state: 'unchecked', checkedAt: null } }, actor, true);
      } else if (action.action === 'folder') {
        if (!settings.connection?.credentialRef) throw fileInvalid();
        const root = fileRoot(action.root); const publicUrl = filePublicUrl(action.publicUrl);
        target = this.save(target, { ...settings, connection: { ...settings.connection, root, publicUrl }, ready: false,
          folderVerified: false, check: { state: 'connected', checkedAt: null } }, actor, true);
        await this.check(target, actor);
      } else if (action.action === 'check') {
        await this.check(target, actor);
      } else if (action.action === 'policy') {
        const policy = parseFilePolicy(action.policy); const old = parseFilePolicy(settings.policy) ?? defaultFilePolicy();
        if (!policy) throw fileInvalid();
        if (policy.version !== old.version) throw new DomainError('conflict', m.srv_files_policy_changed());
        if (!settings.folderVerified) throw new DomainError('validation_error', m.srv_files_setup_required());
        this.save(target, { ...settings, policy: { ...policy, version: old.version + 1 }, policyConfirmed: true, ready: true,
          check: { state: 'ready', checkedAt: this.core.now().toISOString() } }, actor, true);
      } else { throw fileInvalid(); }
      return { ...this.view(id), ...(reloadRequired ? { reloadRequired: true } : {}) };
    });
  }

  private async probe(target: DeploymentTarget, actor: string): Promise<void> {
    const settings = fileSettings(target); const connection = settings.connection!;
    try {
      const fingerprint = await this.transport.probeFingerprint(connection);
      const changed = !!connection.fingerprint && fingerprint !== connection.fingerprint;
      this.save(target, { ...settings, observedFingerprint: fingerprint, ready: false,
        check: { state: changed ? 'host_changed' : connection.fingerprint === fingerprint ? 'unchecked' : 'needs_trust', checkedAt: this.core.now().toISOString() } }, actor, changed);
    } catch { this.failed(target, settings, 'unreachable', actor); }
  }

  private async check(target: DeploymentTarget, actor: string): Promise<void> {
    const settings = fileSettings(target); const c = settings.connection;
    if (!c?.credentialRef) throw new DomainError('validation_error', m.srv_files_credential_required());
    if (c.protocol === 'sftp' && !c.fingerprint) { await this.probe(target, actor); return; }
    try {
      const credentials = fileCredentials(c, ref => this.core.secrets.get(ref) ?? '');
      let folders: string[] = []; let folderVerified = false;
      await this.transport.withSession(c, credentials, async session => {
        folders = (await session.list('')).filter(entry => entry.type === 'directory' && !entry.name.startsWith('.')).map(entry => `${c.root === '/' ? '' : c.root}/${entry.name}`);
        if (c.publicUrl) {
          const name = `orqestria-check-${randomUUID()}.txt`; const proof = randomUUID(); let created = false;
          try {
            await session.write(name, Buffer.from(proof)); created = true;
            if ((await session.read(name, 256)).toString() !== proof) throw new FileTransportError('invalid_response');
            const result = await this.fetchFn(new URL(name, c.publicUrl), { redirect: 'manual', signal: AbortSignal.timeout(10_000), cache: 'no-store' });
            const length = Number(result.headers.get('content-length') ?? '0');
            if (!result.ok || length > 1024) { await result.body?.cancel(); throw new Error('address_mismatch'); }
            const reader = result.body?.getReader(); let contents = ''; let bytes = 0;
            if (reader) try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.length; if (bytes > 1024) break; contents += Buffer.from(chunk.value).toString(); } } finally { await reader.cancel().catch(() => {}); }
            if (contents !== proof || bytes > 1024) throw new Error('address_mismatch');
            folderVerified = true;
          } catch (error) {
            if (error instanceof FileTransportError) throw error;
            throw new Error('address_mismatch');
          } finally { if (created) await session.remove(name); }
        }
      });
      const ready = folderVerified && settings.policyConfirmed === true;
      this.save(target, { ...settings, folders, folderVerified, ready, check: { state: ready ? 'ready' : 'connected', checkedAt: this.core.now().toISOString() } }, actor, false);
    } catch (error) {
      const states: Record<string, FileCheckState> = { host_changed: 'host_changed', authentication: 'authentication_failed', tls: 'tls_failed', folder_missing: 'folder_missing', permission_denied: 'permission_denied', network: 'unreachable' };
      const state = error instanceof FileTransportError ? states[error.reason] ?? 'permission_denied'
        : error instanceof Error && error.message === 'address_mismatch' ? 'address_mismatch' : 'unreachable';
      if (state === 'host_changed') {
        try { settings.observedFingerprint = await this.transport.probeFingerprint(c); } catch { /* Keep the last observed fingerprint; never authenticate to discover it. */ }
      }
      this.failed(target, settings, state, actor);
    }
  }
  private failed(target: DeploymentTarget, settings: FileSettings, state: FileCheckState, actor: string): void {
    this.save(target, { ...settings, ready: false, folderVerified: false, check: { state, checkedAt: this.core.now().toISOString() } }, actor, state === 'host_changed');
  }
  private target(id: string): DeploymentTarget {
    const target = this.core.store.target(id); if (!target) throw notFound({ targetId: id });
    if (target.provider !== 'sftp' || target.state === 'archived') throw fileInvalid(); return target;
  }
  private save(target: DeploymentTarget, settings: FileSettings, actor: string, invalidate: boolean): DeploymentTarget {
    const wizard = invalidate ? { ...target.wizard, version: target.wizard.version + 1,
      answers: Object.fromEntries(Object.entries(target.wizard.answers).filter(([id]) => id !== 'review.plan' && id !== 'connect.files')),
      history: target.wizard.history.filter(id => id !== 'review.plan' && id !== 'connect.files'), current: null } : target.wizard;
    const saved = this.core.store.updateTarget(target.id, {
      configuration: { ...(isObject(target.configuration) ? target.configuration : {}), files: json(settings) }, wizard,
      accountRef: settings.connection ? { id: target.id, name: `${settings.connection.username} @ ${settings.connection.host}` } : null,
    });
    if (invalidate) for (const plan of this.core.store.plansFor(target.id, ['awaiting_approval', 'approved'])) this.core.store.setPlanState(plan.id, 'superseded');
    targetChanged(this.core, saved, { change: 'file_hosting_setup' }, actor); return saved;
  }
}
