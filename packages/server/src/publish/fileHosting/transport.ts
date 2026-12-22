/** Bounded file-only transports. Client path validation does not replace a server-side account jail. */
import { posix } from 'node:path';
import { isIP } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { Client as FtpClient } from 'basic-ftp';
import ssh2, { type SFTPWrapper, type Stats, type ServerHostKeyAlgorithm } from 'ssh2';
import { fingerprintOf } from '../ssh/keys.ts';
import type { FileConnection, FileCredentials, FileEntry, FileSession, FileSystemCapacity, FileTransport } from './types.ts';

export type FileTransportReason = 'network' | 'host_changed' | 'authentication' | 'tls' | 'folder_missing' | 'permission_denied' | 'invalid_path' | 'invalid_response' | 'too_large' | 'already_exists' | 'plain_ftp_disabled' | 'aborted' | 'outcome_unknown';
/** Internal reason only: the setup/operation boundary supplies the translated message. */
export class FileTransportError extends Error {
  readonly reason: FileTransportReason;
  constructor(reason: FileTransportReason) {
    super('file_transport_error'); // i18n-ignore internal marker, never render remote responses or credentials
    this.name = 'FileTransportError'; this.reason = reason;
  }
}

const HOST_KEYS: ServerHostKeyAlgorithm[] = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'];
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const error = (reason: FileTransportReason): FileTransportError => new FileTransportError(reason);
function errorCode(value: unknown): unknown { return value && typeof value === 'object' && 'code' in value ? value.code : undefined; }
function mapError(value: unknown, mutating = false): FileTransportError {
  if (value instanceof FileTransportError) return value;
  const code = errorCode(value);
  if (code === 530 || (value && typeof value === 'object' && 'level' in value && value.level === 'client-authentication')) return error('authentication');
  if (code === 3 || code === 550 || code === 553 || code === 'EACCES' || code === 'EPERM') return error('permission_denied');
  if (code === 2 || code === 'ENOENT') return error('folder_missing');
  if (typeof code === 'number' && ((code >= 1 && code <= 8) || (code >= 400 && code < 600))) return error('invalid_response');
  return error(mutating ? 'outcome_unknown' : 'network');
}
function relativePath(value: string, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > 2048 || /[\\\x00-\x1f\x7f]/u.test(value) || value.startsWith('/') || (!value && !allowEmpty)) throw error('invalid_path');
  if (value && value.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255)) throw error('invalid_path');
  return value;
}
function rootPath(value: string): string {
  if (value === '.' || value === '') return '.';
  if (value === '/') return '/';
  const absolute = value.startsWith('/');
  const path = value.endsWith('/') ? value.slice(0, -1) : value;
  relativePath(absolute ? path.slice(1) : path);
  return path;
}
function canonicalPath(value: string): string {
  if (!value.startsWith('/') || rootPath(value) !== value) throw error('invalid_response');
  return value;
}
function inRoot(root: string, value: string): boolean { return value === root || value.startsWith(root === '/' ? '/' : root + '/'); }
function readLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_FILE_BYTES) throw error('too_large');
  return value;
}
function validateEntry(entry: FileEntry): FileEntry {
  relativePath(entry.name);
  if (entry.name.includes('/') || !Number.isSafeInteger(entry.size) || entry.size < 0) throw error('invalid_response');
  return entry;
}
function validateConnection(connection: FileConnection): void {
  if (!['sftp', 'ftps', 'ftp'].includes(connection.protocol) || !connection.host || /[\s\x00-\x1f\x7f/\\]/u.test(connection.host) || !Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535 || !connection.username || /[\x00-\x1f\x7f]/u.test(connection.username)) throw error('invalid_response');
  rootPath(connection.root);
  if (connection.protocol === 'ftp' && !connection.allowPlainFtp) throw error('plain_ftp_disabled');
}

/** A timeout/abort closes the socket and poisons queued work; an uncertain write is never retried. */
class Lifetime {
  readonly failure: Promise<never>;
  private rejectFailure!: (reason: FileTransportError) => void;
  private ended = false;
  private failed?: FileTransportError;
  private readonly close: () => void;
  private readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  mutating = false;
  constructor(close: () => void, timeoutMs: number, signal?: AbortSignal) {
    this.close = close; this.timeoutMs = timeoutMs; this.signal = signal;
    this.failure = new Promise<never>((_resolve, reject) => { this.rejectFailure = reject; });
    void this.failure.catch(() => {});
    signal?.addEventListener('abort', this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }
  private abort = () => this.fail(error(this.mutating ? 'outcome_unknown' : 'aborted'));
  fail(reason: FileTransportError): void {
    if (this.ended || this.failed) return;
    this.failed = reason; this.rejectFailure(reason); this.close();
  }
  check(): void { if (this.failed) throw this.failed; if (this.ended) throw error('network'); }
  async run<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    const timer = setTimeout(() => this.fail(error(this.mutating ? 'outcome_unknown' : 'network')), this.timeoutMs); timer.unref();
    try { return await Promise.race([Promise.resolve().then(work), this.failure]); }
    catch (failure) { throw mapError(failure, this.mutating); }
    finally { clearTimeout(timer); this.mutating = false; }
  }
  finish(): void { this.ended = true; this.signal?.removeEventListener('abort', this.abort); this.close(); }
}

function sequential(session: FileSession, life: Lifetime): FileSession {
  let queue: Promise<unknown> = Promise.resolve();
  const call = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(() => life.run(work)); queue = next.catch(() => {}); return next;
  };
  return {
    ...(session.statvfs ? { statvfs: () => call(() => session.statvfs!()) } : {}),
    list: path => call(() => session.list(path)), stat: path => call(() => session.stat(path)), read: (path, limit) => call(() => session.read(path, limit)),
    mkdir: path => call(() => session.mkdir(path)), write: (path, contents) => call(() => session.write(path, contents)), rename: (from, to) => call(() => session.rename(from, to)), remove: path => call(() => session.remove(path)),
  };
}

export class NodeFileTransport implements FileTransport {
  private readonly timeoutMs: number;
  constructor(options: { timeoutMs?: number } = {}) { this.timeoutMs = options.timeoutMs ?? 30_000; }
  async probeFingerprint(connection: FileConnection, signal?: AbortSignal): Promise<string> {
    validateConnection(connection);
    if (connection.protocol !== 'sftp') return '';
    const client = new ssh2.Client(); const life = new Lifetime(() => client.destroy(), this.timeoutMs, signal);
    try {
      return await life.run(() => new Promise<string>((resolve, reject) => {
        let observed = false;
        client.on('error', () => { if (!observed) reject(error('network')); }).on('close', () => { if (!observed) reject(error('network')); });
        client.connect({ host: connection.host, port: connection.port, username: 'orqestria-probe', readyTimeout: this.timeoutMs, algorithms: { serverHostKey: HOST_KEYS }, authHandler: [], tryKeyboard: false,
          hostVerifier: (key: Buffer) => { observed = true; resolve(fingerprintOf(key)); return false; } });
      }));
    } finally { life.finish(); }
  }
  async withSession<T>(connection: FileConnection, credentials: FileCredentials, work: (session: FileSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    validateConnection(connection);
    if (connection.protocol === 'sftp') return this.sftp(connection, credentials, work, signal);
    return this.ftp(connection, credentials, work, signal);
  }
  private async sftp<T>(connection: FileConnection, credentials: FileCredentials, work: (session: FileSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!connection.fingerprint) throw error('host_changed');
    if ((connection.auth === 'key' && !credentials.privateKey) || (connection.auth === 'password' && credentials.password === undefined)) throw error('authentication');
    const client = new ssh2.Client(); const life = new Lifetime(() => client.destroy(), this.timeoutMs, signal); let mismatch = false;
    client.on('error', failure => life.fail(mismatch ? error('host_changed') : mapError(failure, life.mutating)));
    client.on('close', () => life.fail(error(mismatch ? 'host_changed' : life.mutating ? 'outcome_unknown' : 'network')));
    try {
      const sftp = await life.run(() => new Promise<SFTPWrapper>((resolve, reject) => {
        client.once('ready', () => client.sftp((failure, channel) => failure ? reject(failure) : resolve(channel)));
        client.connect({ host: connection.host, port: connection.port, username: connection.username,
          ...(connection.auth === 'key' ? { privateKey: credentials.privateKey, passphrase: credentials.passphrase } : { password: credentials.password }),
          algorithms: { serverHostKey: HOST_KEYS }, readyTimeout: this.timeoutMs, tryKeyboard: false, keepaliveInterval: 10_000, keepaliveCountMax: 2,
          hostVerifier: (key: Buffer) => { mismatch = fingerprintOf(key) !== connection.fingerprint; return !mismatch; } });
      }));
      const session = await life.run(() => makeSftpSession(sftp, connection.root, life));
      return await Promise.race([work(sequential(session, life)), life.failure]);
    } finally { life.finish(); }
  }
  private async ftp<T>(connection: FileConnection, credentials: FileCredentials, work: (session: FileSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (connection.auth !== 'password' || credentials.password === undefined || /[\r\n\0]/u.test(credentials.password)) throw error('authentication');
    const client = new FtpClient(this.timeoutMs, { allowSeparateTransferHost: false, maxListingBytes: MAX_LIST_BYTES });
    const life = new Lifetime(() => client.close(), this.timeoutMs, signal);
    try {
      await life.run(async () => {
        await client.connect(connection.host, connection.port);
        if (connection.protocol === 'ftps') {
          try { await client.useTLS({ rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(isIP(connection.host) ? {} : { servername: connection.host }), host: connection.host }); }
          catch { throw error('tls'); }
        }
        await client.sendIgnoringError('OPTS UTF8 ON');
        await client.login(connection.username, credentials.password);
        await client.useDefaultSettings();
        if (connection.protocol === 'ftps') {
          // basic-ftp ignores server failures for these defaults; require encrypted data connections explicitly.
          try { await client.send('PBSZ 0'); await client.send('PROT P'); }
          catch { throw error('tls'); }
        }
      });
      const session = await life.run(() => makeFtpSession(client, connection.root, life));
      return await Promise.race([work(sequential(session, life)), life.failure]);
    } finally { life.finish(); }
  }
}

type Callback<T> = (failure: Error | null | undefined, value: T) => void;
function sftpCall<T>(invoke: (callback: Callback<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => invoke((failure, value) => failure ? reject(failure) : resolve(value)));
}
function sftpVoid(invoke: (callback: (failure?: Error | null) => void) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => invoke(failure => failure ? reject(failure) : resolve()));
}
function fromStats(stats: Stats): Omit<FileEntry, 'name'> {
  if (!Number.isSafeInteger(stats.size) || stats.size < 0) throw error('invalid_response');
  const type = stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : undefined;
  if (!type) throw error('invalid_path');
  return { type, size: stats.size };
}
async function makeSftpSession(sftp: SFTPWrapper, configuredRoot: string, life: Lifetime): Promise<FileSession> {
  const lstat = async (path: string): Promise<Stats | null> => {
    try { return await sftpCall<Stats>(callback => sftp.lstat(path, callback)); }
    catch (failure) { if (errorCode(failure) === 2) return null; throw failure; }
  };
  const realpath = (path: string) => sftpCall<string>(callback => sftp.realpath(path, callback));
  const base = canonicalPath(await realpath('.')); const configured = rootPath(configuredRoot);
  const root = configured === '.' ? base : posix.resolve(base, configured);
  const verify = async (full: string, allowMissing = false, missingAncestor = false): Promise<Stats | null> => {
    const components = full.split('/').filter(Boolean); let path = '/'; let found: Stats | null = null;
    for (let index = 0; index <= components.length; index++) {
      if (index) path = posix.join(path, components[index - 1]!);
      found = await lstat(path);
      if (!found) { if (allowMissing && (missingAncestor || index === components.length)) return null; throw error('folder_missing'); }
      if (found.isSymbolicLink() || (index < components.length && !found.isDirectory())) throw error('invalid_path');
      if (canonicalPath(await realpath(path)) !== path) throw error('invalid_path');
    }
    return found;
  };
  if (!(await verify(root))?.isDirectory()) throw error('folder_missing');
  const checked = async (path: string, missing = false, empty = false, missingAncestor = false) => {
    const full = posix.join(root, relativePath(path, empty)); if (!inRoot(root, full)) throw error('invalid_path');
    return { full, stats: await verify(full, missing, missingAncestor) };
  };
  const close = (handle: Buffer) => sftpVoid(callback => sftp.close(handle, callback));
  return {
    async statvfs() {
      // Recheck the configured root. No caller-controlled path or directory enumeration.
      const { full, stats } = await checked('', false, true);
      if (!stats?.isDirectory()) throw error('invalid_path');
      try {
        // ssh2 sends this request only if statvfs@openssh.com version 2 was advertised.
        const value = await sftpCall<unknown>(callback => sftp.ext_openssh_statvfs(full, callback));
        return parseFileSystemCapacity(value);
      } catch (failure) {
        if (errorCode(failure) === 8 || (failure instanceof Error && failure.message === 'Server does not support this extended request')) return null;
        throw failure;
      }
    },
    async list(path) {
      const { full, stats } = await checked(path, false, true); if (!stats?.isDirectory()) throw error('invalid_path');
      const handle = await sftpCall<Buffer>(callback => sftp.opendir(full, callback)); const entries: FileEntry[] = []; let bytes = 0;
      try {
        for (;;) {
          const batch = await sftpCall<ssh2.FileEntryWithStats[]>(callback => sftp.readdir(handle, (failure, value) => errorCode(failure) === 1 ? callback(undefined, []) : callback(failure, value)));
          if (!batch || batch.length === 0) break;
          for (const item of batch) {
            if (item.filename === '.' || item.filename === '..') continue;
            bytes += Buffer.byteLength(item.filename) + Buffer.byteLength(item.longname);
            if (entries.length >= MAX_ENTRIES || bytes > MAX_LIST_BYTES) throw error('too_large');
            entries.push(validateEntry({ name: item.filename, ...fromStats(item.attrs) }));
          }
        }
      } finally { await close(handle); }
      return entries;
    },
    async stat(path) { const { stats } = await checked(path, true, true, true); return stats ? fromStats(stats) : null; },
    async read(path, maxBytes) {
      const limit = readLimit(maxBytes); const { full, stats } = await checked(path);
      if (!stats?.isFile()) throw error('invalid_path'); if (stats.size > limit) throw error('too_large');
      const handle = await sftpCall<Buffer>(callback => sftp.open(full, 'r', callback)); const chunks: Buffer[] = []; let offset = 0;
      try {
        const opened = await sftpCall<Stats>(callback => sftp.fstat(handle, callback));
        if (!opened.isFile()) throw error('invalid_path'); if (opened.size > limit) throw error('too_large');
        for (;;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, limit - offset + 1));
          const count = await sftpCall<number>(callback => sftp.read(handle, buffer, 0, buffer.length, offset, (failure, read) => callback(failure, read)));
          if (!count) break;
          if (!Number.isInteger(count) || count < 0 || count > buffer.length) throw error('invalid_response');
          offset += count; if (offset > limit) throw error('too_large'); chunks.push(buffer.subarray(0, count));
        }
      } finally { await close(handle); }
      return Buffer.concat(chunks, offset);
    },
    async mkdir(path) {
      const { full, stats } = await checked(path, true);
      if (stats?.isDirectory()) return; if (stats) throw error('already_exists');
      life.mutating = true; await sftpVoid(callback => sftp.mkdir(full, { mode: 0o755 }, callback));
    },
    async write(path, contents) {
      readLimit(contents.length); const { full, stats } = await checked(path, true);
      if (stats) throw error('already_exists');
      life.mutating = true; const handle = await sftpCall<Buffer>(callback => sftp.open(full, 'wx', { mode: 0o644 }, callback));
      try { for (let offset = 0; offset < contents.length; offset += 64 * 1024) await sftpVoid(callback => sftp.write(handle, contents, offset, Math.min(64 * 1024, contents.length - offset), offset, callback)); }
      finally { await close(handle); }
    },
    async rename(from, to) {
      const source = await checked(from); const target = await checked(to, true);
      if (!source.stats?.isFile() || (target.stats && !target.stats.isFile())) throw error('invalid_path');
      life.mutating = true;
      try { await sftpVoid(callback => sftp.ext_openssh_rename(source.full, target.full, callback)); }
      catch (failure) {
        // Old servers lack POSIX rename. Standard rename is still safe; never unlink the destination as a workaround.
        if (errorCode(failure) !== 8 && !(failure instanceof Error && failure.message === 'Server does not support this extended request')) throw failure;
        await sftpVoid(callback => sftp.rename(source.full, target.full, callback));
      }
    },
    async remove(path) {
      const { full, stats } = await checked(path, true); if (!stats) return;
      if (!stats.isFile()) throw error('invalid_path'); life.mutating = true; await sftpVoid(callback => sftp.unlink(full, callback));
    },
  };
}

/** OpenSSH statvfs uses f_frsize, f_bavail (non-root), and f_ffree (allocated inodes). */
export function parseFileSystemCapacity(value: unknown): FileSystemCapacity {
  if (!value || typeof value !== 'object') throw error('invalid_response');
  const raw = value as Record<string, unknown>;
  const number = (field: string): number => {
    const value = raw[field];
    const parsed = typeof value === 'bigint' ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0) throw error('invalid_response');
    return parsed;
  };
  const size = number('f_frsize'), blocks = number('f_blocks'), free = number('f_bfree'), available = number('f_bavail');
  const total = size * blocks, used = size * (blocks - free), availableBytes = size * available;
  if (size <= 0 || blocks <= 0 || free > blocks || available > free || ![total, used, availableBytes].every(Number.isSafeInteger)) throw error('invalid_response');
  const capacity: FileSystemCapacity = { totalBytes: total, usedBytes: used, availableBytes };
  const inodes = number('f_files'), freeInodes = number('f_ffree');
  if (freeInodes > inodes) throw error('invalid_response');
  if (inodes > 0) Object.assign(capacity, { totalInodes: inodes, usedInodes: inodes - freeInodes });
  return capacity;
}

async function makeFtpSession(client: FtpClient, configuredRoot: string, life: Lifetime): Promise<FileSession> {
  const base = canonicalPath(await client.pwd()); const configured = rootPath(configuredRoot);
  const root = configured === '.' ? base : posix.resolve(base, configured);
  const listing = async (path: string): Promise<FileEntry[]> => {
    const entries = await client.list(path); if (entries.length > MAX_ENTRIES) throw error('too_large');
    return entries.filter(item => item.name !== '.' && item.name !== '..').map(item => {
      const type = item.isSymbolicLink ? 'link' : item.isDirectory ? 'directory' : item.isFile ? 'file' : undefined;
      if (!type) throw error('invalid_path');
      return validateEntry({ name: item.name, type, size: item.size });
    });
  };
  const verify = async (full: string, missing = false, missingAncestor = false): Promise<Omit<FileEntry, 'name'> | null> => {
    const parts = full.split('/').filter(Boolean); let parent = '/'; let item: Omit<FileEntry, 'name'> = { type: 'directory', size: 0 };
    for (let index = 0; index < parts.length; index++) {
      const entry = (await listing(parent)).find(value => value.name === parts[index]);
      if (!entry) { if (missing && (missingAncestor || index === parts.length - 1)) return null; throw error('folder_missing'); }
      if (entry.type === 'link' || (index < parts.length - 1 && entry.type !== 'directory')) throw error('invalid_path');
      parent = posix.join(parent, parts[index]!); item = { type: entry.type, size: entry.size };
      if (entry.type === 'directory') {
        await client.cd(parent); if (canonicalPath(await client.pwd()) !== parent) throw error('invalid_path');
      }
    }
    return item;
  };
  if ((await verify(root))?.type !== 'directory') throw error('folder_missing');
  await client.cd(root); if (canonicalPath(await client.pwd()) !== root) throw error('invalid_path');
  const checked = async (path: string, missing = false, empty = false, missingAncestor = false) => {
    const full = posix.join(root, relativePath(path, empty)); if (!inRoot(root, full)) throw error('invalid_path');
    return { full, stats: await verify(full, missing, missingAncestor) };
  };
  return {
    async list(path) { const { full, stats } = await checked(path, false, true); if (stats?.type !== 'directory') throw error('invalid_path'); return listing(full); },
    async stat(path) { return (await checked(path, true, true, true)).stats; },
    async read(path, maxBytes) {
      const limit = readLimit(maxBytes); const { full, stats } = await checked(path); if (stats?.type !== 'file') throw error('invalid_path'); if (stats.size > limit) throw error('too_large');
      let bytes = 0; const chunks: Buffer[] = [];
      const sink = new Writable({ write(chunk: Buffer, _encoding, callback) { bytes += chunk.length; if (bytes > limit) callback(error('too_large')); else { chunks.push(chunk); callback(); } } });
      await client.downloadTo(sink, full); return Buffer.concat(chunks, bytes);
    },
    async mkdir(path) { const { full, stats } = await checked(path, true); if (stats?.type === 'directory') return; if (stats) throw error('already_exists'); life.mutating = true; await client.send('MKD ' + full); },
    async write(path, contents) {
      readLimit(contents.length); const { full, stats } = await checked(path, true); if (stats) throw error('already_exists');
      // FTP has no portable exclusive STOR. Use the caller's unique staging name and fail on observed collisions.
      life.mutating = true; await client.uploadFrom(Readable.from([contents]), full);
    },
    async rename(from, to) { const source = await checked(from); const target = await checked(to, true); if (source.stats?.type !== 'file' || (target.stats && target.stats.type !== 'file')) throw error('invalid_path'); life.mutating = true; await client.rename(source.full, target.full); },
    async remove(path) { const { full, stats } = await checked(path, true); if (!stats) return; if (stats.type !== 'file') throw error('invalid_path'); life.mutating = true; await client.remove(full); },
  };
}
