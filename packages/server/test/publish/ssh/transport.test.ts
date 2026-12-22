import { afterEach, describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import { generateSshKey, fingerprintOf } from '../../../src/publish/ssh/keys.ts';
import { NodeSshTransport } from '../../../src/publish/ssh/transport.ts';
import { parseSshConnection, sshOperationId, type SshConnection } from '../../../src/publish/ssh/connection.ts';
import { bootstrapCommand } from '../../../src/publish/ssh/runner.ts';

const servers: ssh2.Server[] = [];
const clients: Array<{ end(): void }> = [];
afterEach(async () => { for (const client of clients.splice(0)) client.end(); await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });
async function fixture(mode: 'normal' | 'drop' | 'huge' | 'provision' | 'reject_auth' = 'normal') {
  const hostKey = generateSshKey('host'); const key = generateSshKey('target');
  const parsed = ssh2.utils.parseKey(hostKey.privateKey); if (parsed instanceof Error || Array.isArray(parsed)) throw parsed;
  const calls: Array<{ command: string; input: string }> = []; let authentications = 0;
  const server = new ssh2.Server({ hostKeys: [hostKey.privateKey] }, client => {
    clients.push(client); client.on('error', () => {});
    client.on('authentication', ctx => { authentications++; if(mode==='reject_auth'){ctx.reject();return;} if (ctx.method === 'publickey' || (ctx.method === 'password' && ctx.password === 'owner-password')) ctx.accept(); else ctx.reject(); });
    client.on('ready', () => client.on('session', accept => {
      const session = accept(); session.on('exec', (accept, _reject, info) => {
        const stream = accept(); let input = '';
        stream.on('data', (chunk: Buffer) => { input += chunk.toString(); });
        stream.on('end', () => {
          calls.push({ command: info.command, input });
          if (mode === 'drop') { client.end(); return; }
          if (mode === 'huge') { stream.end('x'.repeat(1024 * 1024 + 1)); return; }
          if (mode === 'provision') { stream.write('ORQESTRIA_SETUP_COMPLETE\n'); stream.exit(0); stream.end(); return; }
          const request = JSON.parse(input);
          stream.write(JSON.stringify({ ok: true, operationId: request.operationId, state: 'succeeded', result: { targetId: request.targetId } }));
          stream.exit(0); stream.end();
        });
      });
    }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (typeof address !== 'object' || !address) throw new Error('fixture');
  const connection: SshConnection = { host: '127.0.0.1', port: address.port, username: 'root', fingerprint: fingerprintOf(parsed.getPublicSSH()), keyRef: 'ssh:key', targetId: 'target' };
  return { connection, key, calls, authentications: () => authentications };
}

describe('SSH credential and host identity', () => {
  it('generates valid independent OpenSSH Ed25519 keys without a child process', () => {
    const first = generateSshKey('target'); const second = generateSshKey('target');
    const key = ssh2.utils.parseKey(first.privateKey);
    expect(key).not.toBeInstanceOf(Error); if (key instanceof Error || Array.isArray(key)) throw key;
    expect(first.publicKey.split(' ')[1]).toBe(key.getPublicSSH().toString('base64'));
    expect(first.fingerprint).toBe(fingerprintOf(key.getPublicSSH()));
    expect(second.privateKey).not.toBe(first.privateKey);
  });
  it('accepts valid IPv6 but rejects shell syntax or forged key references', () => {
    const base = { host: '2001:db8::1', port: 22, username: 'ubuntu', fingerprint: '', keyRef: 'ssh:key', targetId: 'target' };
    expect(parseSshConnection(base)?.host).toBe(base.host);
    expect(parseSshConnection({ ...base, host: 'example.com; curl evil' })).toBeNull();
    expect(parseSshConnection({ ...base, keyRef: '../../token' })).toBeNull();
    expect(parseSshConnection({ ...base, username: '-oProxyCommand=evil' })).toBeNull();
  });
  it('probes the fingerprint without authenticating, then pins it on the real connection', async () => {
    const f = await fixture(); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    expect(await transport.probeFingerprint(f.connection)).toBe(f.connection.fingerprint);
    expect(f.authentications()).toBe(0);
    const result = await transport.execute(f.connection, f.key.privateKey, { operation: 'server.inspect', operationId: sshOperationId('one'), targetId: 'target' });
    expect(result.ok).toBe(true); expect(f.calls[0]?.command).toBe('orqestria-runner');
    expect(f.calls[0]?.input).not.toContain('PRIVATE KEY');
  });
  it('refuses a changed host key before any authentication or command', async () => {
    const f = await fixture(); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    await expect(transport.execute({ ...f.connection, fingerprint: generateSshKey('other').fingerprint }, f.key.privateKey, { operation: 'app.publish', operationId: sshOperationId('one'), targetId: 'target' })).rejects.toMatchObject({ reason: 'host_changed' });
    expect(f.authentications()).toBe(0); expect(f.calls).toEqual([]);
  });
  it('distinguishes rejected authentication from an unreachable server',async()=>{
    const f=await fixture('reject_auth');const transport=new NodeSshTransport({timeoutMs:2000});
    await expect(transport.execute(f.connection,f.key.privateKey,{operation:'server.inspect',operationId:sshOperationId('rejected'),targetId:'target'})).rejects.toMatchObject({reason:'authentication'});
    expect(f.calls).toEqual([]);
  });
  it('reports an unknown outcome when the peer disappears after dispatch', async () => {
    const f = await fixture('drop'); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    await expect(transport.execute(f.connection, f.key.privateKey, { operation: 'db.delete', operationId: sshOperationId('one'), targetId: 'target' })).rejects.toMatchObject({ reason: 'outcome_unknown' });
    expect(f.calls).toHaveLength(1);
  });
  it('classifies metrics disconnect as a failed read, never an uncertain mutation', async () => {
    const f = await fixture('drop'); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    await expect(transport.execute(f.connection, f.key.privateKey, { operation: 'server.metrics', operationId: sshOperationId('metrics'), targetId: 'target' })).rejects.toMatchObject({ reason: 'network' });
    expect(f.calls).toHaveLength(1); expect(f.calls[0]?.command).toBe('orqestria-runner');
  });
  it('bounds remote output and respects an already cancelled operation', async () => {
    const f = await fixture('huge'); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    await expect(transport.execute(f.connection, f.key.privateKey, { operation: 'server.inspect', operationId: sshOperationId('one'), targetId: 'target' })).rejects.toMatchObject({ reason: 'invalid_response' });
    const abort = new AbortController(); abort.abort();
    await expect(transport.execute(f.connection, f.key.privateKey, { operation: 'server.inspect', operationId: sshOperationId('two'), targetId: 'target' }, abort.signal)).rejects.toMatchObject({ reason: 'network' });
    expect(f.calls).toHaveLength(1);
  });
  it('provisions only the fixed pinned installer and never sends authentication secrets in the command', async () => {
    const f = await fixture('provision'); const transport = new NodeSshTransport({ timeoutMs: 2000 });
    await transport.provision(f.connection, { password: 'owner-password' }, f.key.publicKey);
    expect(f.calls[0]?.command).toBe('sh');
    expect(f.calls[0]?.input).toBe(bootstrapCommand(f.connection, f.key.publicKey));
    expect(f.calls[0]?.input).not.toContain('owner-password');
    expect(f.calls[0]?.input).not.toContain('PRIVATE KEY');
    expect(f.calls[0]?.input).not.toContain('usermod -aG docker');
  });
});
