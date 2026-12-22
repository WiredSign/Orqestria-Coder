import { isIP } from 'node:net';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { isObject } from '../service/core.ts';
import type { DeploymentTarget } from '../types.ts';
import type { FileConnection, FileCredentials, FileSettings } from './types.ts';

export function fileSettings(target: DeploymentTarget): FileSettings {
  const value = isObject(target.configuration) ? target.configuration.files : null;
  return isObject(value) ? structuredClone(value) as unknown as FileSettings
    : { policy: { version: 1, publish: 'ask', overwrite: 'ask', rollback: 'ask' } };
}
export function fileAddress(host: string, port: number, username: string): { host: string; port: number; username: string } {
  host = host.trim().replace(/^\[([^\]]+)\]$/, '$1'); username = username.trim();
  if ((!isIP(host) && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host))
    || !Number.isInteger(port) || port < 1 || port > 65535 || !username || username.startsWith('-') || username.length > 128 || /[\s\x00-\x1f\x7f]/.test(username)) throw fileInvalid();
  return { host: host.toLowerCase(), port, username };
}
export function fileRoot(value: string): string {
  const root = value.trim();
  if (!root || root.length > 1024 || /[\\\x00-\x1f\x7f]/.test(root) || root.split('/').some(part => part === '.' || part === '..')) throw fileInvalid();
  return '/' + root.split('/').filter(Boolean).join('/');
}
export function filePublicUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw fileInvalid();
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.href;
  } catch { throw fileInvalid(); }
}
export function parseFileConnection(value: unknown): FileConnection | null {
  if (!isObject(value)) return null;
  const c = value as unknown as FileConnection;
  try {
    if (!['sftp', 'ftps', 'ftp'].includes(c.protocol) || !['password', 'key'].includes(c.auth)
      || (c.protocol !== 'sftp' && c.auth !== 'password') || typeof c.allowPlainFtp !== 'boolean'
      || typeof c.credentialRef !== 'string' || (c.credentialRef !== '' && !/^file:[a-f0-9-]{36}$/.test(c.credentialRef))
      || (c.passphraseRef !== undefined && !/^file:[a-f0-9-]{36}$/.test(c.passphraseRef))
      || typeof c.fingerprint !== 'string' || (c.fingerprint !== '' && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(c.fingerprint))
      || typeof c.publicUrl !== 'string') return null;
    return { ...fileAddress(c.host, c.port, c.username), protocol: c.protocol, root: fileRoot(c.root),
      publicUrl: c.publicUrl ? filePublicUrl(c.publicUrl) : '', auth: c.auth, credentialRef: c.credentialRef,
      ...(c.passphraseRef ? { passphraseRef: c.passphraseRef } : {}), fingerprint: c.fingerprint, allowPlainFtp: c.allowPlainFtp };
  } catch { return null; }
}
export function fileConnection(target: DeploymentTarget): FileConnection {
  const c = parseFileConnection(fileSettings(target).connection);
  if (target.provider !== 'sftp' || !c?.credentialRef || !c.publicUrl || (c.protocol === 'sftp' && !c.fingerprint) || (c.protocol === 'ftp' && !c.allowPlainFtp)) {
    throw new DomainError('validation_error', m.srv_files_setup_required());
  }
  return c;
}
export function fileCredentials(connection: FileConnection, credential: (ref: string) => string): FileCredentials {
  const value = credential(connection.credentialRef);
  if (!value) throw new DomainError('validation_error', m.srv_files_credential_required());
  return connection.auth === 'password' ? { password: value }
    : { privateKey: value, ...(connection.passphraseRef ? { passphrase: credential(connection.passphraseRef) } : {}) };
}
export function fileInvalid(): DomainError { return new DomainError('validation_error', m.srv_files_invalid(), { reason: 'files_configuration_invalid' }); }
