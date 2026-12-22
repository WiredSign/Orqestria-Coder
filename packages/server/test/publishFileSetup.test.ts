import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { fileAddress, fileRoot, filePublicUrl, fileSettings } from '../src/publish/fileHosting/connection.ts';
import { defaultFilePolicy, filePolicyDecision } from '../src/publish/fileHosting/permissions.ts';
import { FileTransportError } from '../src/publish/fileHosting/transport.ts';
import type { FileConnection, FileCredentials, FileSession, FileSetupView, FileTransport } from '../src/publish/fileHosting/types.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

class FixtureFiles implements FileTransport {
  fingerprint = `SHA256:${'a'.repeat(43)}`;
  files = new Map<string, Buffer>(); sessions = 0; mismatch = false;
  failure: 'authentication' | 'tls' | 'folder_missing' | 'permission_denied' | null = null;
  async probeFingerprint() { return this.fingerprint; }
  async withSession<T>(c: FileConnection, credentials: FileCredentials, work: (session: FileSession) => Promise<T>): Promise<T> {
    if (c.protocol === 'sftp' && c.fingerprint !== this.fingerprint) throw new FileTransportError('host_changed');
    if (this.failure) throw new FileTransportError(this.failure);
    expect(credentials.password || credentials.privateKey).toBeTruthy(); this.sessions++;
    return work({
      list: async path => { expect(path).toBe(''); return [{ name: 'public_html', type: 'directory', size: 0 }, { name: '.private', type: 'directory', size: 0 }]; },
      stat: async path => this.files.has(path) ? { type: 'file', size: this.files.get(path)!.length } : null,
      read: async (path, max) => { const value = this.files.get(path)!; expect(value.length).toBeLessThanOrEqual(max); return value; },
      write: async (path, bytes) => { expect(this.files.has(path)).toBe(false); this.files.set(path, bytes); },
      remove: async path => { expect(path).toMatch(/^orqestria-check-[\da-f-]+\.txt$/); this.files.delete(path); },
      mkdir: async () => { throw new Error('setup must not create directories'); },
      rename: async () => { throw new Error('setup must not replace files'); },
    });
  }
  fetch: typeof fetch = async input => {
    const name = new URL(String(input)).pathname.split('/').at(-1)!;
    return new Response(this.mismatch ? 'old website' : this.files.get(name)?.toString() ?? 'missing');
  };
}
let dir: string, rt: Runtime, server: Server, base: string, token: string, targetId: string, transport: FixtureFiles;
let enable: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
beforeEach(async () => {
  dir = scratchDir(); transport = new FixtureFiles();
  enable = vi.fn(async () => { writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n'); rotateOwnerToken(rt.config.tokenPath); return true; });
  rt = makeRuntime(dir, {}, { publishFileTransport: transport, publishFileFetch: transport.fetch, enableManagedSsh: enable });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
  targetId = rt.publish.store.createTarget({ projectId: project.id, environment: 'test', provider: 'sftp' }).id;
  token = loadOrCreateToken(rt.config.tokenPath);
  const ui = join(dir, 'ui'); mkdirSync(join(ui, 'app'), { recursive: true }); writeFileSync(join(ui, 'app', 'index.html'), '<meta content="%ORQESTRIA_TOKEN%">');
  server = createHttpServer(rt, { token, uiDir: ui }); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir); });
const action = (body: unknown) => fetch(`${base}/api/publish/targets/${targetId}/files/actions`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'must-not-cache-a-password' }, body: JSON.stringify(body) });
async function configure(protocol: 'sftp' | 'ftps' | 'ftp' = 'sftp', auth: 'key' | 'password' = 'password') {
  expect((await action({ action: 'configure', protocol, host: 'files.example.com', username: 'website@example.com', port: protocol === 'sftp' ? 22 : 21, auth, allowPlainFtp: protocol === 'ftp' })).status).toBe(200);
}
async function connect() {
  await configure(); const result = await action({ action: 'credential', value: 'private-hosting-password' }); expect(result.status).toBe(200);
  const view = await result.json() as FileSetupView; token = readFileSync(rt.config.tokenPath, 'utf8').trim();
  expect(view.reloadRequired).toBe(true); expect(view.hostKey?.trusted).toBe(false); expect(transport.sessions).toBe(0);
  expect((await action({ action: 'trust', fingerprint: transport.fingerprint })).status).toBe(200);
  return (await (await action({ action: 'check' })).json()) as FileSetupView;
}
async function folder() { return (await (await action({ action: 'folder', root: '/public_html', publicUrl: 'https://site.example.com' })).json()) as FileSetupView; }

describe('owner file hosting setup', () => {
  it('walks through password, trust, real folder/address proof and configurable permissions without exposing credentials', async () => {
    const view = await connect(); expect(view.stage).toBe('folder'); expect(view.folders).toEqual(['/public_html']);
    transport.files.set('unrelated.txt', Buffer.from('preserve me'));
    expect((await folder()).stage).toBe('permissions'); expect([...transport.files.keys()]).toEqual(['unrelated.txt']);
    const policy = defaultFilePolicy();
    expect((await action({ action: 'policy', policy })).status).toBe(200); expect(rt.publish.fileSetup(targetId).stage).toBe('ready');
    expect(filePolicyDecision(rt.publish.store.target(targetId)!, ['files.publish']).decision).toBe('ask');
    const current = rt.publish.fileSetup(targetId).policy;
    expect((await action({ action: 'policy', policy: { ...current, publish: 'allow', overwrite: 'allow', rollback: 'deny' } })).status).toBe(200);
    const target = rt.publish.store.target(targetId)!;
    expect(target.accountRef).toEqual({ id: targetId, name: 'website@example.com @ files.example.com' });
    expect(filePolicyDecision(target, ['files.publish', 'files.overwrite']).decision).toBe('allow');
    expect(filePolicyDecision(target, ['files.rollback']).decision).toBe('deny');
    expect(filePolicyDecision(target, ['db.delete']).decision).toBe('deny');
    expect(JSON.stringify([target, rt.publish.fileSetup(targetId), rt.events.readAfter({ after: 0, limit: 1000 })])).not.toContain('private-hosting-password');
    expect(rt.secrets.get(fileSettings(target).connection!.credentialRef)).toBe('private-hosting-password');
    expect(readFileSync(join(rt.config.home, '.managed-ssh-isolation'), 'utf8')).toBe('1\n');
    expect(enable).toHaveBeenCalledTimes(1);
    expect((await action({ action: 'policy', policy })).status).toBe(409);
  });
  it('rotates owner authority and returns a one-use pairing path for password setup', async () => {
    await configure('ftps'); const old = token;
    const response = await action({ action: 'credential', value: 'a-password' }); expect(response.status).toBe(200);
    const view = await response.json() as FileSetupView; expect(view.ownerSessionPath).toMatch(/^\/owner-session\?ticket=/);
    token = readFileSync(rt.config.tokenPath, 'utf8').trim(); expect(token).not.toBe(old);
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${old}` } })).status).toBe(401);
    expect(await (await fetch(`${base}${view.ownerSessionPath}`)).text()).toContain(token);
    expect((await fetch(`${base}${view.ownerSessionPath}`)).status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it('generates one reusable key, requires fingerprint trust, and resumes with public data only', async () => {
    await configure('sftp', 'key');
    const first = await (await action({ action: 'generate_key' })).json() as FileSetupView; token = readFileSync(rt.config.tokenPath, 'utf8').trim();
    expect(first.key?.publicKey).toMatch(/^ssh-ed25519 /); expect(first.stage).toBe('access');
    const again = await (await action({ action: 'generate_key' })).json() as FileSetupView;
    expect(again.key).toEqual(first.key); expect(enable).toHaveBeenCalledTimes(1); expect(transport.sessions).toBe(0);
    expect(JSON.stringify(again)).not.toContain('PRIVATE KEY'); expect(again.connection).not.toHaveProperty('credentialRef');
  });
  it('requires explicit plain FTP opt-in, does not downgrade FTPS, and refuses arbitrary actions', async () => {
    expect((await action({ action: 'configure', protocol: 'ftp', host: 'files.example.com', username: 'site', port: 21, auth: 'password', allowPlainFtp: false })).status).toBe(400);
    await configure('ftps'); await action({ action: 'credential', value: 'private' }); token = readFileSync(rt.config.tokenPath, 'utf8').trim();
    transport.failure = 'tls'; const view = await (await action({ action: 'check' })).json() as FileSetupView;
    expect(view.check.state).toBe('tls_failed'); expect(view.connection?.protocol).toBe('ftps');
    expect((await action({ action: 'delete', path: 'index.html' })).status).toBe(400);
  });
  it('refuses a host key change before authentication and never trusts a stale displayed fingerprint', async () => {
    await connect(); const calls = transport.sessions; const old = transport.fingerprint; transport.fingerprint = `SHA256:${'b'.repeat(43)}`;
    const view = await (await action({ action: 'check' })).json() as FileSetupView;
    expect(view.check.state).toBe('host_changed'); expect(view.stage).toBe('access'); expect(transport.sessions).toBe(calls);
    expect(view.hostKey?.fingerprint).toBe(transport.fingerprint);
    expect((await action({ action: 'trust', fingerprint: old })).status).toBe(409);
  });
  it('requires the public address to serve the selected folder and cleans up only its own proof', async () => {
    await connect(); transport.mismatch = true;
    const view = await folder(); expect(view.stage).toBe('folder'); expect(view.check.state).toBe('address_mismatch'); expect(transport.files.size).toBe(0);
    expect((await action({ action: 'policy', policy: defaultFilePolicy() })).status).toBe(400);
    transport.mismatch = false; expect((await folder()).stage).toBe('permissions');
  });
  it.each([['authentication', 'authentication_failed'], ['folder_missing', 'folder_missing'], ['permission_denied', 'permission_denied']] as const)('explains %s and can retry successfully', async (failure, state) => {
    await connect(); transport.failure = failure;
    expect((await (await action({ action: 'check' })).json() as FileSetupView).check.state).toBe(state);
    transport.failure = null; expect((await (await action({ action: 'check' })).json() as FileSetupView).stage).toBe('folder');
  });
});
describe('file hosting input boundary', () => {
  it('allows IPv6 and hosting usernames but rejects command injection and path escape', () => {
    expect(fileAddress('[2001:db8::1]', 2222, 'site@example.com')).toEqual({ host: '2001:db8::1', port: 2222, username: 'site@example.com' });
    for (const host of ['host;sh', '$(id)', '-oProxyCommand=sh', 'host\nsh']) expect(() => fileAddress(host, 22, 'site')).toThrow();
    expect(() => fileAddress('files.example.com', 22, '-oProxyCommand=sh')).toThrow();
    for (const root of ['../www', '/www/../private', '/www\\private', '/www\nprivate']) expect(() => fileRoot(root)).toThrow();
    for (const url of ['file:///private', 'https://user:password@example.com/', 'https://example.com/?secret=1']) expect(() => filePublicUrl(url)).toThrow();
  });
});
