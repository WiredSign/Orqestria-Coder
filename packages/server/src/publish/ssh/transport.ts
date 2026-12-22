/** Pinned SSH transport. No agent socket, port forwarding, PTY or caller supplied shell commands. */
import { bootstrapCommand } from './runner.ts';
import { randomUUID } from 'node:crypto';
import ssh2 from 'ssh2';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { fingerprintOf } from './keys.ts';
import { isObject, parseSshInspection, sshOperationId, type SshConnection, type SshInspection, type SshRunnerRequest, type SshRunnerResult, type SshSourceFile } from './connection.ts';

export interface SshTransport {
  provision?(connection: SshConnection, credentials: { privateKey?: string; password?: string; passphrase?: string }, publicKey: string, signal?: AbortSignal): Promise<void>;
  probeFingerprint(connection: Pick<SshConnection, 'host' | 'port'>, signal?: AbortSignal): Promise<string>;
  inspect(connection: SshConnection, privateKey: string, signal?: AbortSignal): Promise<SshInspection>;
  execute(connection: SshConnection, privateKey: string, request: SshRunnerRequest, signal?: AbortSignal): Promise<SshRunnerResult>;
  upload(connection: SshConnection, privateKey: string, request: { operationId: string; releaseId: string; files: SshSourceFile[]; planDigest?: string; policyVersion?: number }, signal?: AbortSignal): Promise<SshRunnerResult>;
}
export class SshTransportError extends DomainError {
  readonly reason: 'network' | 'host_changed' | 'outcome_unknown' | 'invalid_response' | 'authentication';
  constructor(reason: SshTransportError['reason']) {
    super('validation_error', reason === 'host_changed' ? m.srv_ssh_host_changed() : reason === 'outcome_unknown' ? m.srv_ssh_outcome_unknown() : reason === 'invalid_response' ? m.srv_ssh_runner_invalid() : m.srv_ssh_transport_failed(), { reason });
    this.reason = reason;
  }
}
export class NodeSshTransport implements SshTransport {
  private readonly timeoutMs: number;
  private readonly createClient: () => ssh2.Client;
  constructor(options: { timeoutMs?: number; createClient?: () => ssh2.Client } = {}) {
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    this.createClient = options.createClient ?? (() => new ssh2.Client());
  }
  provision(connection: SshConnection, credentials: { privateKey?: string; password?: string; passphrase?: string }, publicKey: string, signal?: AbortSignal): Promise<void> {
    if (!connection.fingerprint || (!credentials.password && !credentials.privateKey)) return Promise.reject(new SshTransportError('authentication'));
    const script = bootstrapCommand(connection, publicKey);
    return new Promise((resolve, reject) => {
      const client = this.createClient(); let settled = false; let dispatched = false; let mismatch = false; let output = ''; let bytes = 0;
      const finish = (ok = false) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); client.destroy(); ok ? resolve() : reject(new SshTransportError(mismatch ? 'host_changed' : dispatched ? 'outcome_unknown' : 'authentication')); };
      const abort = () => finish(); const timer = setTimeout(abort, this.timeoutMs); timer.unref();
      if (signal?.aborted) { finish(); return; } signal?.addEventListener('abort', abort, { once: true });
      client.on('error', () => finish()).on('close', () => finish());
      client.on('ready', () => client.exec('sh', { pty: false }, (error, stream) => {
        if (error) { finish(); return; } dispatched = true;
        stream.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) { finish(); return; } output = (output + chunk.toString('utf8')).slice(-4096); });
        stream.stderr.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) finish(); });
        stream.on('error', () => finish()).on('close', (code: number) => finish(code === 0 && output.includes('ORQESTRIA_SETUP_COMPLETE')));
        stream.end(script);
      }));
      client.connect({ host: connection.host, port: connection.port, username: connection.username, ...credentials, algorithms: { serverHostKey: ['ssh-ed25519'] }, readyTimeout: 20_000, tryKeyboard: false,
        hostVerifier: (key: Buffer) => { const ok = fingerprintOf(key) === connection.fingerprint; mismatch = !ok; return ok; } });
    });
  }
  probeFingerprint(connection: Pick<SshConnection, 'host' | 'port'>, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const client = this.createClient(); let settled = false;
      const finish = (value?: string) => {
        if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); client.destroy();
        value ? resolve(value) : reject(new SshTransportError('network'));
      };
      const abort = () => finish();
      const timer = setTimeout(abort, Math.min(this.timeoutMs, 20_000)); timer.unref();
      if (signal?.aborted) { finish(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      client.on('error', () => finish()).on('close', () => finish());
      client.connect({ ...connection, username: 'orqestria-probe', algorithms: { serverHostKey: ['ssh-ed25519'] }, readyTimeout: 15_000, hostVerifier: (key: Buffer) => { finish(fingerprintOf(key)); return false; }, authHandler: [] });
    });
  }
  async inspect(connection: SshConnection, privateKey: string, signal?: AbortSignal): Promise<SshInspection> {
    const response = await this.execute(connection, privateKey, { operation: 'server.inspect', operationId: sshOperationId(randomUUID()), targetId: connection.targetId }, signal);
    const value = parseSshInspection(response.result, connection.targetId);
    if (!response.ok || !value) throw new SshTransportError('invalid_response');
    return value;
  }
  upload(connection: SshConnection, privateKey: string, request: { operationId: string; releaseId: string; files: SshSourceFile[]; planDigest?: string; policyVersion?: number }, signal?: AbortSignal): Promise<SshRunnerResult> {
    return this.execute(connection, privateKey, { operation: 'release.upload', operationId: request.operationId, targetId: connection.targetId, planDigest: request.planDigest, policyVersion: request.policyVersion, payload: { releaseId: request.releaseId, files: request.files.map(file => ({ ...file })) } }, signal);
  }
  execute(connection: SshConnection, privateKey: string, request: SshRunnerRequest, signal?: AbortSignal): Promise<SshRunnerResult> {
    if (!connection.fingerprint || request.targetId !== connection.targetId) return Promise.reject(new SshTransportError('host_changed'));
    const body = JSON.stringify(request);
    const mutating = !['server.inspect','server.metrics','operation.inspect','app.verify','app.logs','db.read'].includes(request.operation);
    if (Buffer.byteLength(body) > 100 * 1024 * 1024) return Promise.reject(new SshTransportError('invalid_response'));
    return new Promise((resolve, reject) => {
      const client = this.createClient(); let settled = false; let dispatched = false; let mismatched = false;
      let output = ''; let bytes = 0;
      const finish = (value?: SshRunnerResult, reason?: SshTransportError['reason']) => {
        if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); client.destroy();
        if (value) resolve(value); else reject(new SshTransportError(reason ?? (mismatched ? 'host_changed' : dispatched && mutating ? 'outcome_unknown' : 'network')));
      };
      const abort = () => finish();
      const timer = setTimeout(abort, this.timeoutMs); timer.unref();
      if (signal?.aborted) { finish(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      client.on('error', (error: Error & { level?: string }) => finish(undefined, !dispatched && !mismatched && error.level === 'client-authentication' ? 'authentication' : undefined)).on('close', () => finish());
      client.on('ready', () => {
        client.exec('orqestria-runner', { pty: false }, (error, stream) => {
          if (error) { finish(); return; }
          dispatched = true;
          stream.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) { finish(undefined, 'invalid_response'); return; } output += chunk.toString('utf8'); });
          // Never expose raw remote stderr: it can contain build output or environment values.
          stream.stderr.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) finish(undefined, 'invalid_response'); });
          stream.on('error', () => finish());
          stream.on('close', () => {
            try {
              const parsed: unknown = JSON.parse(output);
              if (!isObject(parsed) || typeof parsed['ok'] !== 'boolean' || parsed['operationId'] !== request.operationId || !['succeeded', 'failed', 'running', 'unknown'].includes(String(parsed['state'])) || !isObject(parsed['result'])) throw new Error();
              finish(parsed as unknown as SshRunnerResult);
            } catch { finish(undefined, dispatched && mutating ? 'outcome_unknown' : 'invalid_response'); }
          });
          stream.end(body);
        });
      });
      client.connect({ host: connection.host, port: connection.port, username: connection.username, privateKey, algorithms: { serverHostKey: ['ssh-ed25519'] }, readyTimeout: 20_000, keepaliveInterval: 10_000, keepaliveCountMax: 3, tryKeyboard: false,
        hostVerifier: (key: Buffer) => { const ok = fingerprintOf(key) === connection.fingerprint; mismatched = !ok; return ok; } });
    });
  }
}
